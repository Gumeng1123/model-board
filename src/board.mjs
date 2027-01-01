// 聚合看板核心：额度查询与 WorkBuddy/SCNet 签到通过官方接口；豆包签到改为拉起本地豆包客户端完成（不调用豆包签到接口）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeJsonAtomic, safeJsonForScript, maskSensitiveText, todayKey, shortId } from './util.mjs';
import { scnetOverview, scnetCheckin, parseCookieInput, resolveSession, createScnetSmsLogin } from './scnet.mjs';
import { fetchMassPlans, normalizeCookieHeader, MassBrowserLogin } from './mass.mjs';
import { findDoubaoClient, launchDoubaoClient, runDoubaoClientCheckin } from './doubao-client.mjs';
import { buildExpirySummary } from './expiry.mjs';
import { createEmptyUsageStore, recordUsageSample, buildUsageSummary } from './usage.mjs';
import { AuthStore } from './auth-store.mjs';
import { LoginManager } from './login.mjs';
import { buildOauthGroupFromLogin, runWbCheckinWithAuthRefresh } from './login-board.mjs';
import { readProtectedJson, tryWriteProtectedJson } from './secure-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FIXED_PAGE_FILE = path.resolve(__dirname, '..', 'page', 'data.js');
const MAX_HISTORY = 150;
const RETRY_INTERVAL_MS = 30 * 60_000;
const RETRY_MAX_COUNT = 10;
// 明确无资格/未开启/登录失效：重试不会改变结果，不应每 30 分钟重复请求上游
const NON_RETRYABLE_OUTCOMES = new Set(['inactive', 'ineligible', 'no_qualification', 'auth_failed']);

const DEFAULT_CONFIG = Object.freeze({
  autoCheckin: Object.freeze({ magpie: true, scnet: true }),
  time: '09:20',
  jitterMinutes: 8,
  refreshMinutes: 5,
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function validTimeString(v) {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim());
}

function validNumberInput(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string' && v.trim() !== '') return Number.isFinite(Number(v));
  return false;
}

/** 严格合并配置：仅白名单字段 + 类型校验，绝不把字符串/对象写进布尔或时间字段。 */
function mergeConfig(saved) {
  const s = isPlainObject(saved) ? saved : {};
  const auto = isPlainObject(s.autoCheckin) ? s.autoCheckin : {};
  return {
    autoCheckin: {
      magpie: typeof auto.magpie === 'boolean' ? auto.magpie : DEFAULT_CONFIG.autoCheckin.magpie,
      scnet: typeof auto.scnet === 'boolean' ? auto.scnet : DEFAULT_CONFIG.autoCheckin.scnet,
    },
    time: validTimeString(s.time) ? s.time.trim() : DEFAULT_CONFIG.time,
    jitterMinutes: validNumberInput(s.jitterMinutes) ? Math.max(0, Math.min(60, Number(s.jitterMinutes))) : DEFAULT_CONFIG.jitterMinutes,
    refreshMinutes: validNumberInput(s.refreshMinutes) ? Math.max(1, Math.min(120, Number(s.refreshMinutes))) : DEFAULT_CONFIG.refreshMinutes,
  };
}

function dayJitter(dateStr, maxMinutes) {
  const max = Math.max(0, Math.min(60, Number(maxMinutes) || 0));
  if (!max) return 0;
  let h = 2166136261;
  for (const ch of String(dateStr || '')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h % (max + 1);
}

/** 显式按 dateStr 的本地日历日构造计划时间，随机抖动被钳制在当天 23:59:59.999 内，绝不跨午夜。 */
export function scheduledTimeMs(timeStr, dateStr, jitterMinutes) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || '').trim());
  const hh = m ? Math.min(23, Number(m[1])) : 9;
  const mm = m ? Math.min(59, Number(m[2])) : 20;
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  const baseDate = dm ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 0, 0, 0, 0) : new Date();
  const y = baseDate.getFullYear(), mo = baseDate.getMonth(), d = baseDate.getDate();
  const base = new Date(y, mo, d, hh, mm, 0, 0).getTime();
  const endOfDay = new Date(y, mo, d, 23, 59, 59, 999).getTime();
  const planKey = `${dateStr}|${timeStr}|${jitterMinutes}`;
  const planned = base + dayJitter(planKey, jitterMinutes) * 60_000;
  return Math.min(planned, endOfDay);
}

export function nextScheduledTimeMs(config, fromMs = Date.now()) {
  const d0 = new Date(fromMs);
  const today = todayKey(d0);
  const d1 = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + 1);
  const tomorrow = todayKey(d1);
  const candToday = scheduledTimeMs(config.time, today, config.jitterMinutes);
  if (fromMs < candToday) return candToday;
  return scheduledTimeMs(config.time, tomorrow, config.jitterMinutes);
}

export function safeUserLabel(raw) {
  let s = maskSensitiveText(raw || '').trim();
  if (s.includes('dingtalk_')) s = s.slice(0, 14) + '…@dingtalk';
  if (s.length > 36) s = s.slice(0, 34) + '…';
  return s;
}

function buildScnetExpiry(scnetState) {
  if (!scnetState?.bound) return [];
  const list = [];
  const now = Date.now();
  const tpActive = (scnetState.tokenPlans || []).filter(p => p.active && Number(p.remainAmount) > 0 && !(p.expireMs > 0 && p.expireMs <= now));
  if (tpActive.length) {
    const s = buildExpirySummary(tpActive.map(p => ({
      label: p.name, remain: p.remainAmount, expireMs: p.expireMs, unit: 'Credits',
    })), { title: 'Token Plan 套餐（Credits）', unit: 'Credits' });
    if (!s.empty) list.push(s);
  }
  const packs = (scnetState.credits?.packs || []).filter(p => Number(p.balance) > 0);
  if (packs.length) {
    const s = buildExpirySummary(packs.map(p => ({
      label: p.model, remain: p.balance, expireMs: p.expireMs, unit: 'Tokens',
    })), { title: '免费量包（Tokens）', unit: 'Tokens' });
    if (!s.empty) list.push(s);
  }
  return list.sort((a, b) => (a.nearest?.expireMs || a.earliest?.expireMs || Infinity) - (b.nearest?.expireMs || b.earliest?.expireMs || Infinity));
}

export class BoardEngine {
  constructor({ dataDir, port = 3457, authStore, pageFile, doubaoClient } = {}) {
    this.doubaoClient = doubaoClient && typeof doubaoClient === 'object' ? doubaoClient : {};
    this.dataDir = dataDir || path.join(os.homedir(), '.config', 'model-board');
    this.port = port;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.configPath = path.join(this.dataDir, 'config.json');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.scnetPath = path.join(this.dataDir, 'scnet-session.json');
    this.massPath = path.join(this.dataDir, 'mass-session.json');
    this.usagePath = path.join(this.dataDir, 'usage.json');
    this.usageLastSaveAt = 0;
    const savedUsage = readJsonSafe(this.usagePath, null);
    this.usageData = (savedUsage && typeof savedUsage === 'object' && savedUsage.last && savedUsage.hours) ? savedUsage : createEmptyUsageStore();
    // 快照输出固定为服务端计算的 page/data.js，HTTP 客户端不可更改
    this.pageFile = pageFile ? path.resolve(pageFile) : FIXED_PAGE_FILE;
    this.pageReceipt = null;

    this.config = mergeConfig(readJsonSafe(this.configPath, {}));
    const loadedState = readJsonSafe(this.statePath, {}) || {};
    this.state = isPlainObject(loadedState) ? loadedState : {};
    if (!Array.isArray(this.state.history)) this.state.history = [];
    if (!isPlainObject(this.state.checkin)) this.state.checkin = {};

    // 会话文件读取（自动迁移旧明文为 DPAPI/0600 保护）
    const sc = readProtectedJson(this.scnetPath, null);
    this.scnetSessionLoadError = sc.error || '';
    this.scnetSession = sc.value && typeof sc.value === 'object' ? sc.value : { cookies: null, user: null };
    if (sc.needsMigration && sc.value) this.saveScnetSession();

    const ms = readProtectedJson(this.massPath, null);
    this.massSessionLoadError = ms.error || '';
    this.massSession = ms.value && typeof ms.value === 'object' && ms.value.cookie ? ms.value : null;
    if (ms.needsMigration && this.massSession) this.saveMassSession();

    this.authStore = authStore || new AuthStore({ dataDir: this.dataDir });
    this.loginManager = new LoginManager({ authStore: this.authStore, dataDir: this.dataDir });
    this.oauthCache = new Map();
    this.scnetCache = { at: 0, data: null };
    this.massCache = { at: 0, data: null };
    this.scnetVerifiedAt = 0;
    this.scnetSessionError = '';
    this.jobs = { running: false, label: '', startedAt: 0, lastResult: null };
    this.smsLogin = null;
    this.massLogin = null;
    this.timer = null;
    this.refreshTimer = null;
    this.refreshRunner = null; // server 注入：复用单飞构建，避免定时器与 HTTP 各自并发打上游
    this.emitChange = null;
    this._tickRunning = false;
    this._sweepStaleLoginProfiles();
  }

  /** 清理进程崩溃遗留的临时登录浏览器 profile（登录最长 10 分钟，超过 20 分钟必为孤儿目录） */
  _sweepStaleLoginProfiles() {
    try {
      const root = path.join(this.dataDir, '.login-profiles');
      const cutoff = Date.now() - 20 * 60_000;
      for (const name of fs.readdirSync(root)) {
        if (!/^(?:doubao|mass)-\d+-[0-9a-f]{8}$/.test(name)) continue;
        const full = path.join(root, name);
        try {
          const st = fs.statSync(full);
          if (st.isDirectory() && st.mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
        } catch {}
      }
    } catch {}
  }

  logHistory(entry = {}) {
    const outcome = String(entry.outcome || '');
    const ok = entry.ok !== undefined
      ? Boolean(entry.ok)
      : (entry.type === 'bind' || entry.type === 'unbind' ? outcome !== 'failed' : (outcome === 'done' || outcome === 'claimed'));
    const type = entry.type || 'checkin';
    const item = {
      id: shortId(8),
      at: Date.now(),
      type,
      target: String(entry.target || entry.provider || ''),
      provider: String(entry.provider || (entry.target && entry.target !== 'schedule' ? entry.target : '') || ''),
      providerLabel: maskSensitiveText(String(entry.providerLabel || entry.label || '')).slice(0, 120),
      ok,
      outcome,
      message: maskSensitiveText(String(entry.message || '')).slice(0, 500),
    };
    if (entry.trigger) item.trigger = String(entry.trigger);
    this.state.history.unshift(item);
    if (this.state.history.length > MAX_HISTORY) this.state.history.length = MAX_HISTORY;
    this.saveState();
    return item;
  }

  saveState() { writeJsonAtomic(this.statePath, this.state); }
  saveConfig() { writeJsonAtomic(this.configPath, this.config); }
  saveScnetSession() {
    const r = tryWriteProtectedJson(this.scnetPath, this.scnetSession || { cookies: null, user: null });
    if (r.ok) this.scnetSessionLoadError = '';
    return r;
  }
  saveMassSession() {
    if (!this.massSession) return { ok: true, error: '' };
    const r = tryWriteProtectedJson(this.massPath, this.massSession);
    if (r.ok) this.massSessionLoadError = '';
    return r;
  }

  /** 会话落盘失败时的提示后缀（登录态在内存已生效，但需如实告知未持久化） */
  static _persistNote(sr) {
    return sr && !sr.ok ? `（注意：本地加密保存未成功，重启服务后可能需重新登录：${sr.error}）` : '';
  }

  // ---------- 蚂蚁 Mass 套餐会话 ----------

  async getMassState(force = false) {
    const now = Date.now();
    if (!this.massSession?.cookie) {
      return { bound: false, autoBind: true, credits: null, updatedAt: 0, ...(this.massSessionLoadError ? { sessionError: '本地会话解密失败：' + this.massSessionLoadError } : {}) };
    }
    if (!force && this.massCache.data && now - this.massCache.at < Math.max(30, this.config.refreshMinutes * 60) * 1000) {
      return this.massCache.data;
    }
    const r = await fetchMassPlans(this.massSession);
    if (r.ok) {
      this.massSession.cookie = r.cookie || this.massSession.cookie;
      this.massSession.tenantId = r.tenantId;
      this.massSession.updatedAt = now;
      this.massSession.lastSuccessAt = now;
      // 先更新内存缓存与查询结果，再尝试持久化：本地保存失败绝不能把成功的套餐查询变成“查询失败”
      const sr = this.saveMassSession();
      const data = {
        bound: true,
        sessionError: '',
        ...(sr.ok ? {} : { persistWarning: '查询成功，但本地加密保存失败：' + sr.error }),
        user: {
          loginName: maskSensitiveText(this.massSession.userInfo?.loginName || ''),
        },
        credits: r.credits,
        updatedAt: now,
        lastSuccessAt: now,
        lastAttemptAt: now,
        stale: false,
      };
      this.massCache = { at: now, data };
      return data;
    }
    // 查询失败：updatedAt 保持最后一次成功更新时间（供前端「数据截至」提示），本次失败时间单列 lastAttemptAt
    const prev = this.massCache.data;
    const prevSuccessAt = prev && prev.updatedAt && !prev.stale ? prev.updatedAt : (prev?.lastSuccessAt || this.massSession.lastSuccessAt || this.massSession.updatedAt || 0);
    const prevCredits = prev?.credits || null;
    const data = {
      bound: true,
      sessionError: r.error || '套餐查询失败',
      expired: Boolean(r.expired),
      stale: Boolean(prevCredits),
      user: {
        loginName: maskSensitiveText(this.massSession.userInfo?.loginName || ''),
      },
      credits: prevCredits,
      lastSuccessAt: prevSuccessAt,
      updatedAt: prevSuccessAt,
      lastAttemptAt: now,
    };
    this.massCache = { at: now, data };
    return data;
  }

  async bindMassCookie(rawText) {
    const cookie = normalizeCookieHeader(rawText);
    if (!cookie) return { ok: false, message: '未识别到有效 Cookie，请粘贴完整 Cookie 字符串' };
    const tenantId = this.massSession?.tenantId || '';
    const r = await fetchMassPlans({ cookie, ...(tenantId ? { tenantId } : {}) });
    if (!r.ok) return { ok: false, message: r.error || '会话验证未通过，请确认 Cookie 已包含蚂蚁控制台登录态' };
    this.massSession = { cookie: r.cookie, tenantId: r.tenantId || tenantId || '', updatedAt: Date.now(), lastSuccessAt: Date.now(), source: 'manual-cookie', userInfo: this.massSession?.userInfo || {} };
    const sr = this.saveMassSession();
    this.massCache = { at: 0, data: null };
    const msg = `绑定成功：读取到 ${r.credits.plans.filter(p => p.active).length} 个生效套餐，剩余 ${r.credits.totalRemaining} Credits` + BoardEngine._persistNote(sr);
    this.logHistory({ type: 'bind', provider: 'mass', providerLabel: '蚂蚁 Mass', outcome: 'done', ok: true, message: msg });
    return { ok: true, message: msg, ...(sr.ok ? {} : { persistWarning: sr.error }) };
  }

  unbindMass() {
    this.massSession = null;
    try { fs.rmSync(this.massPath, { force: true }); } catch {}
    this.massCache = { at: 0, data: null };
    this.massLogin?.stop();
    this.logHistory({ type: 'unbind', provider: 'mass', providerLabel: '蚂蚁 Mass', outcome: 'done', ok: true, message: '已解绑蚂蚁 Mass 套餐会话' });
    return { ok: true };
  }

  async startMassLogin() {
    if (!this.massLogin) {
      this.massLogin = new MassBrowserLogin({
        dataDir: this.dataDir,
        onSuccess: async ({ cookie, tenantId, credits }) => {
          this.massSession = { cookie, tenantId, updatedAt: Date.now(), lastSuccessAt: Date.now(), source: 'browser-login', userInfo: this.massSession?.userInfo || {} };
          const sr = this.saveMassSession();
          this.massCache = { at: 0, data: null };
          this.logHistory({ type: 'bind', provider: 'mass', providerLabel: '蚂蚁 Mass', outcome: 'done', ok: true, message: `已通过扫码登录绑定蚂蚁 Mass 套餐（${credits.plans.filter(p => p.active).length} 个生效套餐）` + BoardEngine._persistNote(sr) });
          await this.getMassState(true).catch(() => {});
          this.emitChange?.();
        },
      });
    }
    return this.massLogin.start();
  }

  getMassLoginStatus() {
    return this.massLogin ? this.massLogin.getState() : { status: 'idle', message: '' };
  }

  // ---------- SCNet 会话 ----------

  async bindScnetCookie(rawText) {
    const cookies = parseCookieInput(rawText);
    if (!cookies) return { ok: false, message: '未识别到有效的 Token 或 Cookie，请粘贴完整 Cookie 字符串或 Token 值' };
    const s = await resolveSession(cookies);
    if (!s.ok) return { ok: false, message: s.error || '会话验证未通过' };
    this.scnetSession = { cookies: s.cookies, user: s.user, updatedAt: Date.now(), source: 'manual-cookie' };
    const sr = this.saveScnetSession();
    this.scnetCache.at = 0;
    const msg = `绑定成功：${s.user.userName}${s.user.mobile ? ' · ' + s.user.mobile : ''}` + BoardEngine._persistNote(sr);
    this.logHistory({ type: 'bind', provider: 'scnet', providerLabel: '国家超算 SCNet', outcome: 'done', ok: true, message: msg });
    return { ok: true, message: msg, ...(sr.ok ? {} : { persistWarning: sr.error }) };
  }

  scnetSendSms(phone) {
    if (!this.smsLogin) this.smsLogin = createScnetSmsLogin();
    return this.smsLogin.send(phone);
  }

  async scnetSubmitSms(code) {
    if (!this.smsLogin) return { ok: false, message: '会话未初始化，请先点击发送验证码' };
    const r = await this.smsLogin.submit(code);
    if (!r.ok) return r;
    const s = await resolveSession(r.cookies);
    if (!s.ok) return { ok: false, message: s.error || '登录会话验证失败' };
    this.scnetSession = { cookies: s.cookies, user: s.user, updatedAt: Date.now(), source: 'sms' };
    this.smsLogin = null;
    const sr = this.saveScnetSession();
    this.scnetCache.at = 0;
    const msg = `绑定成功：${s.user.userName}${s.user.mobile ? ' · ' + s.user.mobile : ''}` + BoardEngine._persistNote(sr);
    this.logHistory({ type: 'bind', provider: 'scnet', providerLabel: '国家超算 SCNet', outcome: 'done', ok: true, message: msg });
    return { ok: true, message: msg, ...(sr.ok ? {} : { persistWarning: sr.error }) };
  }

  unbindScnet() {
    this.scnetSession = { cookies: null, user: null };
    try { fs.rmSync(this.scnetPath, { force: true }); } catch {}
    this.scnetCache = { at: 0, data: { bound: false } };
    this.scnetVerifiedAt = 0;
    this.scnetSessionError = '';
    this.logHistory({ type: 'unbind', provider: 'scnet', providerLabel: '国家超算 SCNet', outcome: 'done', ok: true, message: '已解绑 SCNet 平台会话' });
    return { ok: true };
  }

  async ensureScnetSession(forceVerify = false) {
    const now = Date.now();
    if (this.scnetSession?.cookies?.Token || this.scnetSession?.cookies?.token) {
      const freshEnough = this.scnetSession?.user && (now - this.scnetVerifiedAt < 10 * 60_000);
      if (freshEnough && !forceVerify) return { ok: true, source: this.scnetSession.source || 'manual' };
      const s = await resolveSession(this.scnetSession.cookies);
      if (s.ok) {
        this.scnetSession.cookies = s.cookies;
        this.scnetSession.user = s.user;
        this.scnetVerifiedAt = now;
        this.scnetSessionError = '';
        this.saveScnetSession();
        return { ok: true, source: this.scnetSession.source || 'manual' };
      }
      this.scnetSessionError = s.error;
      return { ok: false, error: s.error, expired: s.reason === 'expired' };
    }
    return { ok: false, error: this.scnetSessionError || '尚未绑定 SCNet 会话' };
  }

  async getScnetState(force = false) {
    const now = Date.now();
    const hasCookies = Boolean(this.scnetSession?.cookies?.Token || this.scnetSession?.cookies?.token);
    if (!hasCookies) {
      return { bound: false, sessionError: this.scnetSessionError || '', autoCheckin: this.config.autoCheckin.scnet, credits: null };
    }
    const sess = await this.ensureScnetSession(force);
    if (!sess.ok) {
      // 区分「未绑定」与「会话过期/查询失败」：已保存凭证但校验失败时 bound 仍为 true，由前端提示重新登录
      const { id: _internalId, ...restUser } = this.scnetSession.user || {};
      return {
        bound: true,
        expired: Boolean(sess.expired),
        error: sess.error || 'SCNet 会话已过期',
        activities: [],
        user: this.scnetSession.user ? { ...restUser, mobile: maskSensitiveText(restUser.mobile || ''), userName: maskSensitiveText(restUser.userName || '') } : undefined,
        autoCheckin: this.config.autoCheckin.scnet,
      };
    }
    if (!force && this.scnetCache.data && now - this.scnetCache.at < Math.max(1, this.config.refreshMinutes) * 60_000) {
      return { ...this.scnetCache.data, autoCheckin: this.config.autoCheckin.scnet };
    }
    // ensureScnetSession 已完成会话校验并刷新 Cookie，此处跳过重复的 resolveSession；仅 Cookie 变化时才重新加密落盘
    const beforeCookies = JSON.stringify(this.scnetSession.cookies || {});
    let data;
    try {
      data = await scnetOverview(this.scnetSession, { skipSessionResolve: true });
    } catch (e) {
      return { bound: true, error: e?.message || 'SCNet 查询失败', autoCheckin: this.config.autoCheckin.scnet };
    }
    if (data.user) {
      const { id: _internalId, ...restUser } = data.user;
      data.user = { ...restUser, mobile: maskSensitiveText(restUser.mobile || '') };
    }
    data.sessionSource = this.scnetSession.source || 'saved-session';
    if (data.sessionSource === 'desktop-client') data.sessionSource = 'saved-session';
    if (JSON.stringify(this.scnetSession.cookies || {}) !== beforeCookies) this.saveScnetSession();
    if (!data.error) this.scnetCache = { at: now, data };
    return { ...data, autoCheckin: this.config.autoCheckin.scnet };
  }

  // ---------- 看板快照 ----------

  async buildSnapshot({ refreshUpstream = false, forceScnet = false } = {}) {
    const force = Boolean(refreshUpstream || forceScnet);
    const [scnetState, massState, wbCnGroup, wbAiGroup, qwGroup, dbGroup] = await Promise.all([
      this.getScnetState(force).catch(e => ({ bound: Boolean(this.scnetSession?.cookies), error: e.message, autoCheckin: this.config.autoCheckin.scnet })),
      this.getMassState(force).catch(e => ({ bound: Boolean(this.massSession?.cookie), sessionError: e.message })),
      buildOauthGroupFromLogin(this, 'workbuddy', 'workbuddy', 'WorkBuddy（国内版）', 'WB', { externalUrl: 'https://www.workbuddy.cn' }, { force })
        .catch(e => ({ key: 'workbuddy', provider: 'workbuddy', title: 'WorkBuddy（国内版）', icon: 'WB', kind: 'subscription', checkinSupported: true, accounts: [], expiry: [], error: e.message, summary: { count: 0, checked: 0 } })),
      buildOauthGroupFromLogin(this, 'workbuddy-ai', 'workbuddy-ai', 'WorkBuddy AI（国际版）', 'WAI', { externalUrl: 'https://www.workbuddy.ai' }, { force })
        .catch(e => ({ key: 'workbuddy-ai', provider: 'workbuddy-ai', title: 'WorkBuddy AI（国际版）', icon: 'WAI', kind: 'subscription', checkinSupported: true, accounts: [], expiry: [], error: e.message, summary: { count: 0, checked: 0 } })),
      buildOauthGroupFromLogin(this, 'qwenwork', 'qwenwork', 'QwenWork（千问办公）', 'QW', {
        checkinSupported: false, checkinHint: '官方积分通过「任务中心」任务自动发放，无需每日手动签到。登录后自动同步钱包各批次到期时间。', externalUrl: 'https://qwenwork.cn',
      }, { force }).catch(e => ({ key: 'qwenwork', provider: 'qwenwork', title: 'QwenWork（千问办公）', icon: 'QW', kind: 'subscription', checkinSupported: false, accounts: [], expiry: [], error: e.message, summary: { count: 0, checked: 0 } })),
      buildOauthGroupFromLogin(this, 'doubao-work', 'doubao-work', '豆包工作 Doubao Work', '豆', {
        clientCheckinOnly: true, canAuto: false,
        checkinHint: '每日签到领 200 额度（周一翻倍 400）：点击「客户端签到」拉起本机豆包客户端，在客户端内完成签到后点击「刷新」同步状态。',
        externalUrl: 'https://www.doubao.com',
      }, { force }).catch(e => ({ key: 'doubao-work', provider: 'doubao-work', title: '豆包工作 Doubao Work', icon: '豆', kind: 'subscription', checkinSupported: true, clientCheckinOnly: true, accounts: [], expiry: [], error: e.message, summary: { count: 0, checked: 0 } })),
    ]);

    const groups = [wbCnGroup, wbAiGroup, qwGroup, dbGroup];

    // SCNet 三态区分：未绑定 / 会话异常（含过期）/ 活动查询正常
    let scnetClaimedState;
    if (!scnetState.bound) {
      scnetClaimedState = { supported: true, state: 'unbound', label: '未登录', text: '点击右上角「登录 SCNet」使用手机号验证码或 Cookie 登录' };
    } else if (scnetState.error) {
      scnetClaimedState = { supported: true, state: 'failed', label: scnetState.expired ? '会话已过期' : '会话异常', text: scnetState.error };
    } else if (scnetState.activities?.length) {
      const unknownCount = scnetState.activities.filter(a => a.claimed !== true && a.claimed !== false).length;
      const unclaimedCount = scnetState.activities.filter(a => a.claimed === false).length;
      scnetClaimedState = scnetState.allClaimed
        ? { supported: true, state: 'done', label: '已领取', text: '今日 ' + scnetState.activities.length + ' 项免费 Token 活动均已领取' }
        : unknownCount > 0
          ? { supported: true, state: 'unknown', label: '状态待确认', text: '有 ' + unknownCount + ' 项活动领取状态暂未确认，将自动重试核对' }
          : { supported: true, state: 'pending', label: '待领取', text: '有 ' + unclaimedCount + ' 项免费活动待领取' };
    } else {
      scnetClaimedState = { supported: true, state: 'unknown', label: scnetState.activitiesError ? '查询失败' : '无活动', text: scnetState.activitiesError || '当前暂无进行中的每日活动' };
    }

    groups.push({
      key: 'scnet', provider: 'scnet', title: '国家超算 SCNet', icon: '超',
      kind: 'api-key-group', checkinSupported: true,
      checkinHint: '每日签到领 3000 万免费 Tokens（作用于 SCNet-Max 等平台模型量包，有效期 7 天）。通过看板登录后自动同步量包与套餐。',
      externalUrl: 'https://www.scnet.cn',
      scnetState: { ...scnetState, autoCheckin: this.config.autoCheckin.scnet },
      checkin: scnetClaimedState,
      expiry: buildScnetExpiry(scnetState),
      children: [],
      summary: { count: scnetState.bound ? 1 : 0, checked: scnetClaimedState.state === 'done' ? 1 : 0 },
      actions: { canCheckin: true, canAuto: true, autoEnabled: !!this.config.autoCheckin.scnet, canBind: true },
    });

    // Mass：仅把 ACTIVE 且未过期、正余额批次计入可用与到期汇总
    const nowMs = Date.now();
    const massPlans = (massState.credits?.plans || []).filter(p =>
      p.active && String(p.status || 'ACTIVE').toUpperCase() === 'ACTIVE' && Number(p.remainAmount) > 0 && !(p.expireMs > 0 && p.expireMs <= nowMs));
    const massExpiry = massPlans.length
      ? buildExpirySummary(massPlans.map(p => ({
        label: p.name, remain: p.remainAmount, expireMs: p.expireMs, dateOnly: true, unit: 'Credits',
      })), { title: 'Token Plan 套餐（Credits）', unit: 'Credits' })
      : null;
    groups.push({
      key: 'mass', provider: 'mass', title: '蚂蚁 Mass（DTMaaS）', icon: '蚂',
      kind: 'api-key-group', checkinSupported: false,
      checkinHint: massState.bound
        ? 'Token Plan 套餐按「先买先扣」顺序展示官方实时到期数据；平台无每日签到活动。'
        : '登录蚂蚁控制台后自动读取 Token Plan 套餐与余额；平台无每日签到活动。',
      externalUrl: 'https://maas.antdigital.com',
      massState,
      expiry: massExpiry && !massExpiry.empty ? [massExpiry] : [],
      children: [],
      summary: { count: massState.bound ? 1 : 0, checked: 0 },
      actions: { canCheckin: false, canAuto: false, canBind: true },
    });

    let totalCheckTargets = 0, totalChecked = 0, totalCredits = 0;
    for (const g of groups) {
      if (g.kind === 'subscription' && g.checkinSupported) {
        for (const a of g.accounts) {
          totalCheckTargets++;
          if (a.checkin.state === 'done') { totalChecked++; totalCredits += a.checkin.credit || 0; }
        }
      } else if (g.key === 'scnet' && g.scnetState?.bound) {
        totalCheckTargets++;
        if (g.checkin.state === 'done') totalChecked++;
      }
    }

    const now = Date.now();
    const today = todayKey(new Date(now));
    let nextRunAt = nextScheduledTimeMs(this.config, now);
    const retry = this.state.autoRetry;
    if (retry?.nextAt && retry.date === today && retry.nextAt > now) nextRunAt = Math.min(nextRunAt, retry.nextAt);

    const publicHistory = this.state.history.slice(0, 30).map(h => ({
      id: h.id, at: h.at, type: h.type, target: h.target, provider: h.provider || '',
      providerLabel: maskSensitiveText(h.providerLabel || ''),
      ok: h.ok !== undefined ? Boolean(h.ok) : (h.outcome === 'done' || h.outcome === 'claimed'),
      outcome: h.outcome, message: maskSensitiveText(h.message || ''), trigger: h.trigger || '',
    }));

    // 积分 / Tokens 消耗采样：失败不阻塞主快照；无消耗时每 60 秒最多落盘一次，有消耗立即落盘
    let usageSummary = null;
    try {
      const rec = recordUsageSample(this.usageData, groups, now);
      if (rec.changed && (rec.consumptionFound || now - this.usageLastSaveAt >= 60_000)) {
        writeJsonAtomic(this.usagePath, this.usageData);
        this.usageLastSaveAt = now;
      }
      usageSummary = buildUsageSummary(this.usageData, now);
    } catch (e) {
      usageSummary = null;
    }

    return {
      generated: new Date().toISOString(),
      version: '1.0.0',
      port: this.port,
      panelUrl: 'http://127.0.0.1:' + this.port,
      config: this.config,
      summary: {
        totalCheckTargets, totalChecked, todayCredits: totalCredits,
        nextRunAt,
        autoMagpie: this.config.autoCheckin.magpie,
        autoScnet: this.config.autoCheckin.scnet,
      },
      jobs: { ...this.jobs },
      groups,
      usage: usageSummary,
      history: publicHistory,
    };
  }

  // ---------- 签到执行 ----------

  /** 豆包客户端签到：查找并拉起本地豆包客户端，不调用任何豆包签到接口；写入运行历史但不伪造「已签到」状态。 */
  async runDoubaoClientCheckin(trigger = 'manual') {
    const r = await runDoubaoClientCheckin({
      find: this.doubaoClient.find || findDoubaoClient,
      launch: this.doubaoClient.launch || launchDoubaoClient,
    });
    this.logHistory({
      type: 'checkin', target: 'doubao-work', provider: 'doubao-work',
      providerLabel: '豆包工作（本地客户端）', ok: r.ok, outcome: r.outcome, message: r.message, trigger,
    });
    return { provider: 'doubao-work', account: '本地豆包客户端', ...r };
  }

  async runCheckin(target = 'all', trigger = 'manual') {
    if (this.jobs.running) return { ok: false, busy: true, started: false, message: '已有签到任务正在执行中，请稍候' };
    this.jobs = { running: true, label: '正在执行官方签到…', startedAt: Date.now(), lastResult: this.jobs.lastResult };
    this.emitChange?.();
    const results = [];
    const saveOwnCk = (provider, entry, r, okFlag) => {
      this.state.checkin ||= {};
      this.state.checkin[provider + '|' + entry.id] = {
        date: todayKey(), at: Date.now(), outcome: r.outcome, ok: Boolean(okFlag), message: r.message || '', credit: r.credit || 0,
      };
      this.saveState();
    };

    try {
      // 1) WorkBuddy 国内 / 国际（401 时先串行续期并落盘）
      for (const provider of ['workbuddy', 'workbuddy-ai']) {
        const isWanted = target === 'all' || target === 'oauth' || target === provider;
        if (!isWanted) continue;
        const entries = this.authStore.list(provider);
        const label = provider === 'workbuddy' ? 'WorkBuddy（国内版）' : 'WorkBuddy AI（国际版）';
        if (!entries.length) {
          if (target === provider) results.push({ provider, ok: false, outcome: 'unbound', message: '尚未登录账号' });
          continue;
        }
        for (const entry of entries) {
          this.jobs.label = `正在签到 ${label}（${entry.label || '账号'}）…`;
          this.emitChange?.();
          const r = await runWbCheckinWithAuthRefresh(this, provider, entry);
          const okFlag = Boolean(r.ok || r.outcome === 'done' || r.outcome === 'claimed');
          saveOwnCk(provider, entry, r, okFlag);
          this.logHistory({
            type: trigger === 'schedule' ? 'schedule' : 'checkin',
            target: provider, provider, providerLabel: label + ' · ' + (entry.label || ''),
            ok: okFlag, outcome: r.outcome, message: r.message || (okFlag ? '今日已签到' : '已执行'), trigger,
          });
          results.push({ ...r, provider, account: entry.label, ok: okFlag });
        }
      }
      for (const k of [...this.oauthCache.keys()]) {
        if (k.startsWith('workbuddy:') && (target === 'all' || target === 'oauth' || target === 'workbuddy')) this.oauthCache.delete(k);
        if (k.startsWith('workbuddy-ai:') && (target === 'all' || target === 'oauth' || target === 'workbuddy-ai')) this.oauthCache.delete(k);
      }

      // 2) 豆包工作：仅在用户显式点击豆包「客户端签到」时拉起本地客户端；
      //    all / oauth 批量与定时调度均不再调用豆包签到接口，也不在后台自动弹出桌面窗口。
      if (target === 'doubao-work') {
        if (trigger === 'schedule') {
          results.push({
            provider: 'doubao-work', ok: false, outcome: 'manual_client', retryable: false,
            message: '豆包已改为本地客户端手动签到，定时任务不会自动拉起客户端或调用接口领取',
          });
        } else {
          this.jobs.label = '正在拉起本地豆包客户端…';
          this.emitChange?.();
          results.push(await this.runDoubaoClientCheckin(trigger));
        }
      }

      // 3) SCNet
      if (target === 'scnet' || target === 'all') {
        if (this.scnetSession?.cookies?.Token || this.scnetSession?.cookies?.token) {
          this.jobs.label = '正在领取国家超算 SCNet 每日福利…';
          this.emitChange?.();
          const r = await scnetCheckin(this.scnetSession).catch(e => ({ ok: false, outcome: 'failed', message: e.message }));
          const sr = this.saveScnetSession();
          this.scnetCache.at = 0;
          const okFlag = r.ok !== undefined ? Boolean(r.ok) : (r.outcome === 'claimed' || r.outcome === 'done');
          const ckMsg = (r.message || (okFlag ? '今日已领取' : '')) + BoardEngine._persistNote(sr);
          const rec = { date: todayKey(), outcome: r.outcome, ok: okFlag, message: ckMsg, at: Date.now() };
          this.state.scnet = rec;
          this.saveState();
          results.push({ ...r, provider: 'scnet', ok: okFlag, message: ckMsg });
          this.logHistory({
            type: trigger === 'schedule' ? 'schedule' : 'checkin',
            target: 'scnet', provider: 'scnet', providerLabel: '国家超算 SCNet',
            ok: okFlag, outcome: r.outcome, message: rec.message, trigger,
          });
        } else if (target === 'scnet') {
          results.push({ provider: 'scnet', ok: false, outcome: 'unbound', message: '尚未登录 SCNet 平台会话' });
        }
      }

      const overallOk = results.every(r => r.ok || r.outcome === 'inactive');
      this.jobs.lastResult = { at: Date.now(), target, ok: overallOk, results };
      const singleMessage = results.length === 1 ? (results[0].message || '') : '';
      return { ok: overallOk, started: true, clientLaunch: target === 'doubao-work', results, message: singleMessage };
    } catch (e) {
      const resultsErr = [{ provider: target, ok: false, outcome: 'failed', message: e?.message || String(e) }];
      this.jobs.lastResult = { at: Date.now(), target, ok: false, results: resultsErr };
      this.logHistory({ type: trigger === 'schedule' ? 'schedule' : 'checkin', target, outcome: 'failed', ok: false, message: e?.message || String(e), trigger });
      return { ok: false, started: true, results: resultsErr, error: e?.message || String(e) };
    } finally {
      this.jobs.running = false;
      this.jobs.label = '';
      this.emitChange?.();
    }
  }

  // ---------- 定时调度（计划时间 -> 运行 -> 成功才置完成；失败 30 分钟重试最多 10 次，最晚 23:30；崩溃可恢复） ----------

  /** 由服务端配置触发，严格校验类型与范围；无效值抛 400 错误且整次更新不落盘。 */
  updateConfig(patch = {}) {
    if (!isPlainObject(patch)) throw httpError(400, '配置必须是 JSON 对象');
    const next = mergeConfig(this.config);
    if ('autoCheckin' in patch) {
      if (!isPlainObject(patch.autoCheckin)) throw httpError(400, 'autoCheckin 必须是对象');
      for (const k of ['magpie', 'scnet']) {
        if (k in patch.autoCheckin) {
          if (typeof patch.autoCheckin[k] !== 'boolean') throw httpError(400, `autoCheckin.${k} 必须是布尔值`);
          next.autoCheckin[k] = patch.autoCheckin[k];
        }
      }
    }
    if ('time' in patch) {
      if (!validTimeString(patch.time)) throw httpError(400, 'time 必须是有效的 HH:MM（00:00-23:59）');
      next.time = patch.time.trim();
    }
    if ('jitterMinutes' in patch) {
      if (!validNumberInput(patch.jitterMinutes)) throw httpError(400, 'jitterMinutes 必须是数值');
      next.jitterMinutes = Math.max(0, Math.min(60, Number(patch.jitterMinutes)));
    }
    if ('refreshMinutes' in patch) {
      if (!validNumberInput(patch.refreshMinutes)) throw httpError(400, 'refreshMinutes 必须是数值');
      next.refreshMinutes = Math.max(1, Math.min(120, Number(patch.refreshMinutes)));
    }
    const oldRefresh = this.config.refreshMinutes;
    this.config = next;
    this.saveConfig();
    if (next.refreshMinutes !== oldRefresh && this.refreshTimer) this.startRefreshTimer();
    return this.config;
  }

  _plannedForDate(dateStr) {
    const cache = this.state.schedulePlan;
    if (cache && cache.date === dateStr && cache.time === this.config.time && cache.jitterMinutes === this.config.jitterMinutes && Number.isFinite(cache.plannedAt)) {
      return cache.plannedAt;
    }
    const plannedAt = scheduledTimeMs(this.config.time, dateStr, this.config.jitterMinutes);
    this.state.schedulePlan = { date: dateStr, time: this.config.time, jitterMinutes: this.config.jitterMinutes, plannedAt };
    this.saveState();
    return plannedAt;
  }

  _autoChannels(now) {
    const wantMagpie = Boolean(this.config.autoCheckin.magpie);
    const wantScnet = Boolean(this.config.autoCheckin.scnet && (this.scnetSession?.cookies?.Token || this.scnetSession?.cookies?.token));
    return { wantMagpie, wantScnet };
  }

  async runScheduledCheckins(wantMagpie, wantScnet) {
    if (!wantMagpie && !wantScnet) return { ok: true, failedMagpie: false, failedScnet: false, results: [] };
    const target = wantMagpie && wantScnet ? 'all' : (wantScnet ? 'scnet' : 'oauth');
    this.state.scheduleInProgress = { date: todayKey(), plannedAt: Date.now(), startedAt: Date.now(), wantMagpie, wantScnet };
    this.saveState();
    let res;
    try {
      res = await this.runCheckin(target, 'schedule');
    } catch (e) {
      res = { ok: false, results: [{ provider: target, ok: false, outcome: 'failed', message: e?.message || String(e) }], error: e?.message || String(e) };
    } finally {
      this.state.scheduleInProgress = null;
      this.saveState();
    }
    const results = Array.isArray(res?.results) ? res.results : [];
    const magResults = results.filter(r => r.provider !== 'scnet');
    const scResults = results.filter(r => r.provider === 'scnet');
    const isRetryableFailure = r => !r.ok && !NON_RETRYABLE_OUTCOMES.has(r.outcome) && r.retryable !== false;
    const failedMagpie = wantMagpie && (!magResults.length || Boolean(res?.error) || magResults.some(isRetryableFailure));
    const failedScnet = wantScnet && (Boolean(res?.error) || (scResults.length
      ? scResults.some(isRetryableFailure)
      : true));
    return { ok: !failedMagpie && !failedScnet, failedMagpie, failedScnet, results };
  }

  async tickScheduler(now = Date.now()) {
    if (this._tickRunning) return { skipped: 'tick_running' };
    this._tickRunning = true;
    try {
      const today = todayKey(new Date(now));
      const d = new Date(now);
      const cutoff = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 30, 0, 0).getTime();

      // 进程中断恢复：上一次运行遗留的 scheduleInProgress（且当前没有任务在跑）不应永久卡住或被视为已完成
      if (this.state.scheduleInProgress && !this.jobs.running) {
        this.logHistory({ type: 'schedule', target: 'schedule', provider: 'schedule', outcome: 'interrupted', ok: false, message: '检测到上次定时签到中断，将按调度策略恢复执行' });
        this.state.scheduleInProgress = null;
        this.saveState();
      }

      const { wantMagpie, wantScnet } = this._autoChannels(now);
      const retry = this.state.autoRetry;
      if (retry) {
        if (retry.date !== today) {
          this.state.autoRetry = null;
          this.saveState();
        } else if (now >= cutoff || Number(retry.count || 0) >= (retry.maxCount || RETRY_MAX_COUNT)) {
          // 跨日或超过最晚重试时间/次数：清理重试，绝不把未完成的渠道标记为已完成，也不立即重复全量跑
          this.state.autoRetry = null;
          this.saveState();
          return { skipped: 'retry_expired_or_exhausted' };
        } else {
          const needM = Boolean(retry.needMagpie && wantMagpie);
          const needS = Boolean(retry.needScnet && wantScnet);
          if (!needM && !needS) {
            this.state.autoRetry = null;
            this.saveState();
            return { skipped: 'retry_no_remaining_targets' };
          } else if (now < Number(retry.nextAt || 0) || this.jobs.running) {
            // 重试间隔内绝不穿透到下方首次计划分支全量重跑
            return { skipped: 'retry_not_due' };
          } else {
            // 运行前先推进次数与下一次时间并持久化，崩溃重启不会疯狂连刷
            const prev = { ...retry, needMagpie: needM, needScnet: needS };
            this.state.autoRetry = {
              ...prev,
              count: Number(prev.count || 0) + 1,
              nextAt: Math.min(cutoff, now + RETRY_INTERVAL_MS),
            };
            this.saveState();

            const r = await this.runScheduledCheckins(prev.needMagpie, prev.needScnet);
            // 若运行期间 autoRetry 未被外部清空则更新剩余待重试渠道
            if (this.state.autoRetry && this.state.autoRetry.date === today) {
              const remainM = prev.needMagpie && r.failedMagpie;
              const remainS = prev.needScnet && r.failedScnet;
              if (!remainM && !remainS) {
                this.state.autoRetry = null;
                this.state.scheduleDoneDate = today;
              } else {
                this.state.autoRetry = {
                  ...prev,
                  needMagpie: remainM, needScnet: remainS,
                  count: this.state.autoRetry.count,
                  nextAt: Math.min(cutoff, now + RETRY_INTERVAL_MS),
                };
              }
              this.saveState();
            }
            return { retried: true, result: r };
          }
        }
      }

      if (this.state.scheduleDoneDate === today || this.jobs.running) return { skipped: 'not_due_or_running' };
      const plannedAt = this._plannedForDate(today);
      if (now < plannedAt) return { skipped: 'not_due' };
      if (!wantMagpie && !wantScnet) {
        // 没有任何已绑定且启用的自动渠道：无需签到，直接记今日完成
        this.state.scheduleDoneDate = today;
        this.saveState();
        return { skipped: 'no_targets' };
      }

      const r = await this.runScheduledCheckins(wantMagpie, wantScnet);
      if (r.ok) {
        this.state.scheduleDoneDate = today;
        this.state.autoRetry = null;
      } else {
        // 部分或全部失败：不设置 scheduleDoneDate，只重试失败渠道；23:30 后不再排新重试
        if (now < cutoff) {
          this.state.autoRetry = {
            date: today,
            nextAt: Math.min(cutoff, now + RETRY_INTERVAL_MS),
            count: 0,
            maxCount: RETRY_MAX_COUNT,
            needMagpie: wantMagpie && r.failedMagpie,
            needScnet: wantScnet && r.failedScnet,
          };
        }
      }
      this.saveState();
      return { ran: true, result: r };
    } catch (e) {
      this.logHistory({ type: 'schedule', target: 'schedule', provider: 'schedule', outcome: 'failed', ok: false, message: `定时调度异常：${e.message}` });
      return { error: e.message };
    } finally {
      this._tickRunning = false;
    }
  }

  startRefreshTimer() {
    if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
    const runRefresh = async () => {
      try {
        if (typeof this.refreshRunner === 'function') await this.refreshRunner();
        else {
          const snap = await this.buildSnapshot({ refreshUpstream: true });
          this.writePageSnapshot(snap);
          this.emitChange?.();
        }
      } catch {}
    };
    this.refreshTimer = setInterval(runRefresh, Math.max(1, this.config.refreshMinutes) * 60_000);
    this.refreshTimer.unref?.();
    return this.refreshTimer;
  }

  startScheduler() {
    if (this.timer) clearInterval(this.timer);
    const tick = () => this.tickScheduler().catch(e => {
      this.logHistory({ type: 'schedule', outcome: 'failed', message: `定时调度异常：${e.message}` });
    });
    this.timer = setInterval(tick, 30_000);
    this.timer.unref?.();
    setTimeout(tick, 15_000).unref?.();
    this.startRefreshTimer();
  }

  stopTimers() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
  }

  writePageSnapshot(snap) {
    if (!this.pageFile) return false;
    const file = path.resolve(this.pageFile);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const payload = { ...snap, pageReceipt: this.pageReceipt || null };
      fs.writeFileSync(tmp, `window.MODEL_BOARD = ${safeJsonForScript(payload)};\n`, 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      return false;
    }
  }
}
