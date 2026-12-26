// 蚂蚁数科 DTMaaS（蚂蚁 Mass）套餐查询：Token Plan for Agent「我的订阅」Credits 套餐。
// 鉴权：maas.antdigital.com 控制台用户会话 Cookie（推理网关 maas-api.antdigital.com 不开放套餐查询接口）。
import path from 'node:path';
import { launchPipeBrowser, createSessionProfileDir, cleanupProfileDir } from './cdp-pipe.mjs';

const BASE = 'https://maas.antdigital.com';
const CONSOLE_URL = `${BASE}/console/token-plan-agent`;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
// 仅当会话与页面均未提供 tenantId 时作为最后探测值（服务端会校验会话对租户的访问权限，跨租户无权访问）
const LAST_RESORT_TENANT_ID = '2088722720061502';

// 仅允许控制台会话/CSRF/WAF 必需字段，剔除跟踪、营销以及支付宝全域 Cookie。
const MASS_COOKIE_ALLOW = new Set([
  'authorization', 'auth_jwt', 'JSESSIONID', 'ALIPAYJSESSIONID', '_CHIPS-ALIPAYJSESSIONID',
  'session.cookieNameId', '_CHIPS-session.cookieNameId', 'ctoken', '_CHIPS-ctoken', 'rtk', 'spanner',
  'apay_id', 'apay_aid', 'apay_sid', 'zone', 'LoginForm', 'LOCALE', 'locale', 'isEnableLocale',
  'acw_tc', 'acw_sc__v2', 'aliyungf_tc', 'x5sec', 'x5step',
]);

export function isAllowedMassCookieName(name) {
  return MASS_COOKIE_ALLOW.has(String(name || ''));
}

export function isAllowedMassCookieDomain(domain) {
  return /(^|\.)antdigital\.com$/i.test(String(domain || '')) && !/(^|\.)alipay\.com$/i.test(String(domain || ''));
}

function parseCookieMap(cookieStr) {
  const map = new Map();
  for (const part of String(cookieStr || '').split(/[;\n]/)) {
    const s = part.trim();
    if (!s || !s.includes('=')) continue;
    const idx = s.indexOf('=');
    const k = s.slice(0, idx).trim();
    const v = s.slice(idx + 1).trim();
    if (k && isAllowedMassCookieName(k) && !map.has(k)) map.set(k, v);
  }
  return map;
}

function mapToCookieHeader(map) {
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 清洗用户粘贴的 Cookie：剥离前缀、去重，并按名称白名单仅保留控制台会话必需字段。 */
export function normalizeCookieHeader(raw) {
  let s = String(raw || '').trim();
  if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:\s*/i, '');
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      const j = JSON.parse(s);
      const arr = Array.isArray(j) ? j : (Array.isArray(j.cookies) ? j.cookies : null);
      if (arr) {
        // Cookie 对象若带 domain，则同时强制 antdigital 域白名单
        const filtered = arr.filter(c => c && c.name && isAllowedMassCookieName(c.name) && (!c.domain || isAllowedMassCookieDomain(c.domain)));
        s = filtered.map(c => `${c.name}=${c.value}`).join('; ');
      }
    } catch {}
  }
  s = s.replace(/(?:\r?\n)+\s*(?:Cookie:\s*)?/gi, '; ');
  return mapToCookieHeader(parseCookieMap(s));
}

function mergeSetCookies(currentCookie, setCookies) {
  const map = parseCookieMap(currentCookie);
  for (const line of (setCookies || [])) {
    const firstPair = String(line).split(';')[0].trim();
    const eq = firstPair.indexOf('=');
    if (eq > 0) {
      const k = firstPair.slice(0, eq).trim();
      const v = firstPair.slice(eq + 1).trim();
      if (!isAllowedMassCookieName(k)) continue;
      if (v && v !== 'deleted') map.set(k, v);
      else map.delete(k);
    }
  }
  return mapToCookieHeader(map);
}

function dateOnlyExpireMs(dateStr) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(dateStr || ''));
  if (!m) return 0;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime();
}

export function parseMassPlanPayload(overviewJson, packagesJson, now = Date.now()) {
  const od = overviewJson?.data || {};
  const pd = packagesJson?.data || {};
  const rawList = Array.isArray(pd.packages) ? pd.packages
    : (Array.isArray(od.activePackages) ? od.activePackages : []);

  const plans = rawList.map((it) => {
    const totalAmount = Number(it.totalCredit ?? it.unitCredit) || 0;
    const remainAmount = Math.max(0, Number(it.remainingCredit ?? 0));
    const usedAmount = Math.max(0, Number(it.usedCredit ?? (totalAmount - remainAmount)));
    const expireMs = dateOnlyExpireMs(it.expireTime);
    const status = String(it.status || 'ACTIVE');
    const active = status.toUpperCase() === 'ACTIVE';
    const remainingDays = (it.expireDays !== null && it.expireDays !== undefined && String(it.expireDays).trim() !== '' && Number.isFinite(Number(it.expireDays)))
      ? Number(it.expireDays)
      : (expireMs ? Math.max(0, Math.ceil((expireMs - now) / 86400000)) : undefined);
    const usable = active && remainAmount > 0 && !(expireMs > 0 && expireMs <= now);
    return {
      id: String(it.instanceUniqueId || ''),
      name: String(it.packageDisplayName || it.packageName || 'Token Plan 套餐'),
      code: String(it.packageCode || ''),
      active,
      usable,
      status,
      totalAmount,
      usedAmount: Math.round(usedAmount * 1000) / 1000,
      remainAmount: Math.round(remainAmount * 1000) / 1000,
      remainPct: totalAmount > 0 ? Math.min(100, Math.max(0, Math.round((remainAmount / totalAmount) * 1000) / 10)) : 0,
      unit: 'Credits',
      startTime: String(it.effectiveTime || ''),
      endTime: String(it.expireTime || ''),
      expireMs: expireMs || undefined,
      dateOnly: true,
      remainingDays,
      consumeOrder: Number(it.consumeOrder || 0),
      isCurrentDeducting: Boolean(it.isCurrentDeducting),
      sourceType: String(it.sourceType || ''),
    };
  });
  plans.sort((a, b) => (a.consumeOrder || 999) - (b.consumeOrder || 999));
  const usablePlans = plans.filter(p => p.usable);
  const usableTotal = Math.round(usablePlans.reduce((s, p) => s + p.remainAmount, 0) * 1000) / 1000;

  return {
    totalRemaining: usableTotal,
    reportedTotalRemaining: Number(od.totalRemainingCredit ?? usableTotal) || 0,
    totalCredit: Number(od.totalCredit ?? plans.reduce((s, p) => s + p.totalAmount, 0)) || 0,
    monthlyConsumed: Number(od.monthlyConsumedCredit ?? 0) || 0,
    totalConsumed: Number(od.totalConsumedCredit ?? plans.reduce((s, p) => s + p.usedAmount, 0)) || 0,
    nearestExpireDays: od.nearestExpireDays ?? null,
    nearestExpirePackageName: od.nearestExpirePackageName || '',
    plans,
  };
}

async function fetchPlanEndpoint(tenantId, subPath, cookie, fetchImpl) {
  const r = await fetchImpl(`${BASE}/api/v1/tenants/${encodeURIComponent(tenantId)}/credit/plan/${subPath}`, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Cookie: cookie,
      'User-Agent': UA,
      Referer: CONSOLE_URL,
      Accept: 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(15000),
  });
  const sc = typeof r.headers?.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, setCookies: sc };
}

export async function fetchMassPlans(session, { fetchImpl = fetch } = {}) {
  const cookie = normalizeCookieHeader(session?.cookie || '');
  if (!cookie) return { ok: false, error: '未配置蚂蚁平台会话 Cookie' };
  let tenantId = String(session.tenantId || '').trim() || LAST_RESORT_TENANT_ID;

  try {
    const ov = await fetchPlanEndpoint(tenantId, 'overview', cookie, fetchImpl);
    if (ov.status === 401 || ov.status === 403 || (ov.json && ov.json.success === false)) {
      const detail = ov.json?.errorDetail || ov.json?.errorMsg || ov.text?.slice(0, 120) || '';
      const expired = ov.status === 401 || ov.status === 403 || /verifyUserSession|登录|session/i.test(detail);
      return { ok: false, expired, error: expired ? '蚂蚁平台会话已过期或未登录，请重新扫码绑定' : `套餐接口返回异常（HTTP ${ov.status}）：${detail}` };
    }
    let finalCookie = ov.setCookies?.length ? mergeSetCookies(cookie, ov.setCookies) : cookie;
    const pk = await fetchPlanEndpoint(tenantId, 'packages', finalCookie, fetchImpl);
    if (pk.setCookies?.length) finalCookie = mergeSetCookies(finalCookie, pk.setCookies);
    if (pk.status === 401 || pk.status === 403 || (pk.json && pk.json.success === false)) {
      return { ok: false, expired: true, error: '蚂蚁平台会话已失效，请重新扫码绑定' };
    }
    if (!ov.json?.success || !pk.json?.success || !pk.json?.data) {
      return { ok: false, error: '蚂蚁套餐接口返回格式异常' };
    }
    const reportedTenant = ov.json?.data?.tenantId || pk.json?.data?.tenantId;
    if (reportedTenant) tenantId = String(reportedTenant);
    const credits = parseMassPlanPayload(ov.json, pk.json);
    return { ok: true, credits, cookie: normalizeCookieHeader(finalCookie), tenantId };
  } catch (e) {
    return { ok: false, error: e?.name === 'TimeoutError' ? '蚂蚁套餐查询超时' : `查询失败：${e?.message || e}` };
  }
}

// ---------- 专用浏览器扫码登录绑定（仅本进程管道 CDP，无本机调试端口） ----------

export class MassBrowserLogin {
  constructor({ dataDir, onSuccess, onLog }) {
    this.dataDir = dataDir;
    this.onSuccess = onSuccess;
    this.onLog = onLog || (() => {});
    this.status = 'idle'; // idle | starting | waiting | done | failed
    this.message = '';
    this.startedAt = 0;
    this.timer = null;
    this.cdp = null;
    this.browserChild = null;
    this.sessionProfileDir = '';
    this._closing = false;
  }

  getState() {
    return { status: this.status, message: this.message, startedAt: this.startedAt };
  }

  async _closeBrowser() {
    if (this._closing) return;
    this._closing = true;
    try { await this.cdp?.close(); } catch {}
    this.cdp = null;
    const dir = this.sessionProfileDir;
    this.sessionProfileDir = '';
    if (dir) setTimeout(() => cleanupProfileDir(dir), 800).unref?.();
    setTimeout(() => { this._closing = false; }, 1500).unref?.();
  }

  async start() {
    if (this.status === 'starting' || this.status === 'waiting') {
      return { ok: true, ...this.getState() };
    }
    this.status = 'starting';
    this.message = '正在打开蚂蚁数科登录窗口…';
    this.startedAt = Date.now();

    try {
      this.sessionProfileDir = createSessionProfileDir(this.dataDir, 'mass');
      const { child, session } = launchPipeBrowser({
        profileDir: path.resolve(this.sessionProfileDir),
        initialUrl: CONSOLE_URL,
      });
      this.browserChild = child;
      this.cdp = session;
      this.status = 'waiting';
      this.message = '请在打开的浏览器窗口中扫码（手机支付宝）或账号密码登录，成功后看板会自动完成绑定';
      clearInterval(this.timer);
      this.timer = setInterval(() => this.tick().catch(() => {}), 3500);
      this.timer.unref?.();
      setTimeout(() => this.tick(), 4000).unref?.();
      return { ok: true, ...this.getState() };
    } catch (e) {
      clearInterval(this.timer);
      this.status = 'failed';
      this.message = e?.message || String(e);
      await this._closeBrowser();
      return { ok: false, message: this.message };
    }
  }

  async tick() {
    if (this.status !== 'waiting' || !this.cdp) return;
    if (Date.now() - this.startedAt > 10 * 60_000) {
      clearInterval(this.timer);
      this.status = 'failed';
      this.message = '扫码登录超时（10 分钟），请重新点击绑定';
      await this._closeBrowser();
      return;
    }

    try {
      const pages = await this.cdp.pageTargets();
      if (!pages.length) return;

      // 仅采集 antdigital.com 域下白名单字段的 Cookie，绝不收集或发送 alipay.com 全域 Cookie
      // Network.getAllCookies 返回整个浏览器上下文 Cookie，每个 tick 只调用一次即可
      const ckRes = await this.cdp.callOnPage(pages[0].targetId, 'Network.getAllCookies', {}, 5000).catch(() => null);
      const cookies = Array.isArray(ckRes?.cookies) ? ckRes.cookies : [];
      cookies.sort((a, b) => {
        const rank = d => (d === 'maas.antdigital.com' ? 2 : (d === '.antdigital.com' ? 1 : 0));
        return rank(b.domain || '') - rank(a.domain || '');
      });
      const cookieMap = new Map();
      for (const c of cookies) {
        if (!isAllowedMassCookieDomain(c.domain) || !isAllowedMassCookieName(c.name)) continue;
        if (!cookieMap.has(c.name)) cookieMap.set(c.name, c.value);
      }
      const rawCookie = normalizeCookieHeader(mapToCookieHeader(cookieMap));
      if (!/authorization=|ALIPAYJSESSIONID=|session\.cookieNameId=|auth_jwt=/.test(rawCookie)) return;

      let tenantId = '';
      for (const p of pages) {
        if (String(p.url || '').includes('maas.antdigital.com')) {
          const ev = await this.cdp.callOnPage(p.targetId, 'Runtime.evaluate', {
            expression: `(() => { try { for (const k of Object.getOwnPropertyNames(localStorage)) { if (k.length > 120) continue; try { const v = JSON.parse(localStorage.getItem(k) || 'null'); if (v && typeof v === 'object' && v.tenantId) return String(v.tenantId); } catch {} if (/tenant/i.test(k)) { const raw = localStorage.getItem(k) || ''; if (/^\\d{6,}$/.test(raw)) return raw; } } } catch {} return ''; })()`,
            returnByValue: true,
          }, 4000).catch(() => null);
          const tid = ev?.result?.value;
          if (tid) { tenantId = String(tid); break; }
        }
      }

      const r = await fetchMassPlans({ cookie: rawCookie, ...(tenantId ? { tenantId } : {}) });
      // 只要会话验证与套餐接口成功即可判定登录成功：未购买任何套餐（totalCredit=0）的账号也能正常绑定
      if (r.ok && r.credits) {
        clearInterval(this.timer);
        this.status = 'done';
        this.message = r.credits.plans.filter(p => p.active).length
          ? `登录成功！已读取到 ${r.credits.plans.filter(p => p.active).length} 个生效套餐`
          : '登录成功！当前账号暂无生效中的 Token Plan 套餐';
        await this._closeBrowser();
        if (this.onSuccess) await this.onSuccess({ cookie: r.cookie, tenantId: r.tenantId || tenantId, credits: r.credits });
      }
    } catch {
      // 单次轮询异常忽略，等待下一轮
    }
  }

  stop() {
    clearInterval(this.timer);
    if (this.status === 'waiting' || this.status === 'starting') {
      this.status = 'idle';
      this.message = '已取消扫码登录';
      return this._closeBrowser();
    }
    return Promise.resolve();
  }
}
