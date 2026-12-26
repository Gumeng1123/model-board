/**
 * ModelBoard 官方登录引擎（全部通过官方授权 / 扫码 / 手动凭证登录，不读取任何本地软件缓存）
 * - WorkBuddy 国内 / 国际：官方浏览器 OAuth 授权（后台轮询 state token）
 * - QwenWork（千问办公）：官方设备码授权（PKCE S256 轮询 deviceToken）
 * - 豆包工作：专用浏览器窗口扫码登录（CDP 抓取 Cookie 并经官方概览接口验证）+ 手动 Cookie
 */
import path from 'node:path';
import crypto from 'node:crypto';
import { wbSiteOf, wbStartAuthState, wbPollAuthToken, wbFetchLoginAccount, wbFetchCheckinStatus } from './workbuddy-auth.mjs';
import { fetchWorkBuddyPackages } from './workbuddy.mjs';
import { fetchQwenWorkLots } from './qwenwork.mjs';
import { fetchDoubaoOverview, fetchDoubaoAccountIdentity } from './doubao.mjs';
import { launchPipeBrowser, createSessionProfileDir, cleanupProfileDir } from './cdp-pipe.mjs';

function decodeJwtPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return {};
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return JSON.parse(json) || {};
  } catch { return {}; }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function qwHeaders(appVersion = '1.2.1') {
  return {
    'User-Agent': `qoderwork/${appVersion}`,
    Accept: 'application/json',
    'X-Request-Id': crypto.randomUUID(),
    'X-QwenWork-Version': appVersion,
    'X-QwenWork-Release-Version': appVersion,
    'X-QwenWork-Platform': process.platform === 'win32' ? 'win32' : process.platform,
    'X-QwenWork-Arch': process.arch === 'x64' ? 'x64' : process.arch,
    'X-QwenWork-Channel': 'stable',
  };
}

function qwAuthUrl(verifier, challenge, nonce, machineId) {
  const u = new URL('https://gateway.qwenwork.cn/device/selectAccounts');
  u.searchParams.set('challenge', challenge);
  u.searchParams.set('challenge_method', 'S256');
  u.searchParams.set('nonce', nonce);
  u.searchParams.set('machine_id', machineId);
  u.searchParams.set('client_id', 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb');
  u.searchParams.set('redirect_uri', 'qwenwork-cn://');
  return u.href;
}

export class LoginManager {
  constructor({ authStore, dataDir }) {
    this.authStore = authStore;
    this.dataDir = dataDir;
    this.flows = new Map(); // flowId -> { status, message, url, platform, accountLabel, startedAt, method }
    this.doubaoBrowser = null;
  }

  _newFlow(platform, method) {
    const flowId = crypto.randomBytes(10).toString('hex');
    const flow = { flowId, platform, method, status: 'pending', message: '正在准备官方授权…', url: '', accountLabel: '', startedAt: Date.now() };
    this.flows.set(flowId, flow);
    if (this.flows.size > 40) {
      const oldest = [...this.flows.keys()][0];
      this.flows.delete(oldest);
    }
    return flow;
  }

  getStatus(flowId) {
    const f = this.flows.get(String(flowId || ''));
    if (!f) return { ok: false, status: 'failed', message: '登录会话不存在或已过期，请重新发起登录' };
    return {
      ok: true,
      flowId: f.flowId,
      platform: f.platform,
      status: f.status, // pending | done | failed
      message: f.message,
      url: f.url, // 官方授权链接（公开 URL，不含任何 token）
      accountLabel: f.accountLabel || '',
    };
  }

  /** 发起官方登录：返回 flowId 及前端需要展示/打开的官方 URL */
  async startLogin(platform) {
    if (platform === 'workbuddy' || platform === 'workbuddy-ai') {
      const flow = this._newFlow(platform, 'web-oauth');
      try {
        const st = await wbStartAuthState(platform);
        flow.url = st.authUrl;
        flow.message = '请在打开的官方页面完成登录/授权，看板将自动完成绑定';
        this._pollWorkBuddy(flow, st.state).catch(e => {
          flow.status = 'failed'; flow.message = e.message || '登录超时或已取消';
        });
        return { ok: true, flowId: flow.flowId, method: 'web-oauth', url: flow.url, message: flow.message };
      } catch (e) {
        flow.status = 'failed'; flow.message = e.message || '发起登录失败';
        return { ok: false, flowId: flow.flowId, message: flow.message };
      }
    }

    if (platform === 'qwenwork') {
      const flow = this._newFlow(platform, 'device');
      try {
        const verifier = crypto.randomBytes(64).toString('base64url');
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        const nonce = crypto.randomUUID();
        const machineId = crypto.randomUUID();
        flow.url = qwAuthUrl(verifier, challenge, nonce, machineId);
        flow.message = '请在官方授权页确认账号并授权，完成后自动登录';
        this._pollQwenWork(flow, { nonce, verifier }).catch(e => {
          flow.status = 'failed'; flow.message = e.message || '授权超时或已取消';
        });
        return { ok: true, flowId: flow.flowId, method: 'device', url: flow.url, message: flow.message };
      } catch (e) {
        flow.status = 'failed'; flow.message = e.message || '发起登录失败';
        return { ok: false, flowId: flow.flowId, message: flow.message };
      }
    }

    if (platform === 'doubao-work') {
      // 拉起专用浏览器扫码登录
      if (!this.doubaoBrowser) {
        this.doubaoBrowser = new DoubaoBrowserLogin({
          profileDir: path.join(this.dataDir, 'doubao-login-profile'),
          dataDir: this.dataDir,
          onSuccess: async ({ cookieHeader, userAgent, label }) => {
            const session = {
              cookieHeader, userAgent, clientProfile: 'web', appId: '1044603',
              deviceId: '', webId: '',
            };
            const who = await fetchDoubaoAccountIdentity(session);
            const name = label || who.name || '豆包工作账号';
            const saved = upsertDoubaoAccount(this.authStore, { label: name, uid: who.uid, session });
            return { label: saved.label };
          },
        });
      }
      return this.doubaoBrowser.start();
    }

    return { ok: false, message: '该平台不支持此登录方式' };
  }

  getDoubaoBrowserStatus() {
    return this.doubaoBrowser ? this.doubaoBrowser.getState() : { status: 'idle', message: '' };
  }

  async _pollWorkBuddy(flow, state) {
    const started = Date.now();
    const provider = flow.platform;
    while (Date.now() - started < 5 * 60_000) {
      await sleep(1200);
      if (flow.status !== 'pending') return;
      try {
        const r = await wbPollAuthToken(provider, state);
        if (r.pending) continue;
        const t = r.token;
        const domain = t.domain || new URL(wbSiteOf(provider).endpoint).host;
        const auth = {
          provider,
          access: t.accessToken,
          refresh: t.refreshToken || '',
          expires: t.expiresIn ? Date.now() + Number(t.expiresIn) * 1000 : Date.now() + 28 * 86400_000,
          domain,
          tokenType: t.tokenType || 'Bearer',
          enterpriseId: t.enterpriseId || '',
          uid: '',
        };
        // 拉取 uid 与昵称
        flow.message = '已获取授权凭证，正在读取账号信息…';
        let who = null;
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          who = await wbFetchLoginAccount(provider, auth.access, domain, state).catch(() => null);
          if (who?.uid) break;
          await sleep(1500);
        }
        if (who?.uid) auth.uid = String(who.uid);
        if (who?.enterpriseId) auth.enterpriseId = String(who.enterpriseId);
        if (!auth.uid) throw new Error('未获取到账号 UID，请重试登录');

        // 通过官方接口实测凭证可用性
        const pkg = await fetchWorkBuddyPackages(auth, provider === 'workbuddy-ai' ? 'intl' : 'cn');
        if (!pkg.ok) {
          // 尝试一次官方签到状态校验（部分企业账号 resource 接口略有差异）
          const st = await wbFetchCheckinStatus(auth, provider);
          if (!st.ok) throw new Error(pkg.error || st.error || '官方接口验证未通过');
        }
        const label = who?.nickname || who?.phoneNumber || decodeJwtPayload(auth.access).name || decodeJwtPayload(auth.access).preferred_username || `账号 ·${auth.uid.slice(-4)}`;
        const saved = this.authStore.upsert(provider, { key: `${provider}:${auth.uid}`, uid: auth.uid, label, auth, createdAt: Date.now() }, 'key');
        flow.status = 'done';
        flow.accountLabel = saved.label;
        flow.message = `登录成功：${saved.label}`;
        return;
      } catch (e) {
        // 仅网络瞬时错误继续轮询；明确错误则终止
        if (/abort|timeout|fetch failed|ECONNRESET|ENOTFOUND/i.test(e.message || '')) continue;
        throw e;
      }
    }
    throw new Error('登录超时（5 分钟内未完成授权），请重新发起登录');
  }

  async _pollQwenWork(flow, { nonce, verifier }) {
    const started = Date.now();
    while (Date.now() - started < 5 * 60_000) {
      await sleep(2000);
      if (flow.status !== 'pending') return;
      try {
        const u = `https://gateway.qwenwork.cn/api/v1/deviceToken/poll?nonce=${encodeURIComponent(nonce)}&verifier=${encodeURIComponent(verifier)}&challenge_method=S256`;
        const r = await fetch(u, { headers: qwHeaders(), signal: AbortSignal.timeout(15000) });
        if (r.status === 404 || r.status === 204) continue;
        if (!r.ok) continue;
        const j = await r.json().catch(() => null);
        if (!j || !j.token) continue;
        flow.message = '已获取授权凭证，正在验证账号…';
        const auth = { deviceToken: j.token, access: j.token, refresh: j.refresh_token || '' };
        const check = await fetchQwenWorkLots(auth);
        if (!check.ok) throw new Error(check.error || 'QwenWork 凭证验证失败');
        const label = check.userName || `千问账号 ·${j.token.slice(-4)}`;
        const saved = upsertQwenAccount(this.authStore, { label, uid: check.userId || '', plan: check.plan || '', auth });
        flow.status = 'done';
        flow.accountLabel = saved.label;
        flow.message = `登录成功：${saved.label}`;
        return;
      } catch (e) {
        if (/abort|timeout|fetch failed|ECONNRESET/i.test(e.message || '')) continue;
        throw e;
      }
    }
    throw new Error('授权超时（5 分钟内未完成），请重新发起登录');
  }

  /** 手动粘贴 Token / Cookie 登录（验证通过后才保存） */
  async loginWithToken(platform, body = {}) {
    if (platform === 'workbuddy' || platform === 'workbuddy-ai') {
      const access = String(body.access || body.token || '').trim();
      if (!access) return { ok: false, message: '请粘贴 Access Token' };
      const refresh = String(body.refresh || '').trim();
      const uid = String(body.uid || '').trim() || String(decodeJwtPayload(access).sub || '').trim();
      if (!uid) return { ok: false, message: '无法从 Token 识别账号 UID，请同时填写 UID' };
      const auth = { provider: platform, access, refresh, uid, domain: '', expires: Date.now() + 7 * 86400_000, enterpriseId: '' };
      const pkg = await fetchWorkBuddyPackages(auth, platform === 'workbuddy-ai' ? 'intl' : 'cn');
      if (!pkg.ok) return { ok: false, message: `凭证验证未通过：${pkg.error}` };
      const label = decodeJwtPayload(access).name || decodeJwtPayload(access).preferred_username || `账号 ·${uid.slice(-4)}`;
      const saved = this.authStore.upsert(platform, { key: `${platform}:${uid}`, uid, label, auth, createdAt: Date.now() }, 'key');
      return { ok: true, accountLabel: saved.label };
    }

    if (platform === 'qwenwork') {
      const token = String(body.deviceToken || body.token || body.access || '').trim();
      if (!token) return { ok: false, message: '请粘贴 QwenWork Token' };
      const auth = { deviceToken: token, access: token };
      const check = await fetchQwenWorkLots(auth);
      if (!check.ok) return { ok: false, message: `凭证验证未通过：${check.error}` };
      const label = check.userName || `千问账号 ·${token.slice(-4)}`;
      const saved = upsertQwenAccount(this.authStore, { label, uid: check.userId || '', plan: check.plan || '', auth });
      return { ok: true, accountLabel: saved.label };
    }

    if (platform === 'doubao-work') {
      const cookieHeader = String(body.cookie || body.cookieHeader || '').trim();
      if (cookieHeader.length < 20 || !/sessionid|sid_guard|sid_tt/i.test(cookieHeader)) {
        return { ok: false, message: '请粘贴包含 sessionid 的完整豆包 Cookie' };
      }
      const session = {
        cookieHeader, clientProfile: 'web', appId: '1044603',
        userAgent: String(body.userAgent || '').trim() || undefined,
      };
      const check = await fetchDoubaoOverview(session);
      if (!check.ok) return { ok: false, message: `Cookie 验证未通过：${check.error}` };
      const who = await fetchDoubaoAccountIdentity(session);
      const name = who.name || '豆包工作账号';
      const saved = upsertDoubaoAccount(this.authStore, { label: name, uid: who.uid, session });
      return { ok: true, accountLabel: saved.label };
    }
    return { ok: false, message: '不支持的平台' };
  }

  /** 取消指定平台尚未完成的登录（关闭扫码窗口或停止 OAuth/设备轮询） */
  async cancelLogin(platform) {
    let cancelled = 0;
    for (const f of this.flows.values()) {
      if (f.status === 'pending' && (!platform || f.platform === platform)) {
        f.status = 'failed';
        f.message = '已取消登录';
        cancelled++;
      }
    }
    if ((!platform || platform === 'doubao-work') && this.doubaoBrowser) {
      const st = this.doubaoBrowser.getState().status;
      if (st === 'starting' || st === 'waiting') {
        await this.doubaoBrowser.stop('已取消扫码登录');
        cancelled++;
      }
    }
    return { ok: true, cancelled };
  }

  /** 服务关闭时清理全部后台登录流程与浏览器窗口 */
  async cancelAll() {
    for (const f of this.flows.values()) {
      if (f.status === 'pending') { f.status = 'failed'; f.message = '服务已关闭，登录终止'; }
    }
    if (this.doubaoBrowser) await this.doubaoBrowser.stop('服务已关闭');
  }
}

/** 按稳定 uid / key 合并豆包账号，并清理历史上因 Cookie 哈希或同名产生的重复项；保留原 entry.id */
function upsertDoubaoAccount(authStore, { label, uid, session }) {
  const cookieHash = crypto.createHash('sha1').update(session.cookieHeader).digest('hex').slice(0, 12);
  const key = uid ? `doubao:uid:${uid}` : `doubao:cookie:${cookieHash}`;
  const arr = authStore.data.accounts['doubao-work'] || (authStore.data.accounts['doubao-work'] = []);
  const matches = i => {
    const a = arr[i];
    if (!a) return false;
    if (a.key === key) return true;
    if (uid && a.uid === uid) return true;
    // 旧版无 uid 的条目：在昵称一致时升级为 uid 键，但不把两个已知不同 uid 的账号合并
    if (!a.uid && a.label === label) return true;
    return false;
  };
  return mergeAccountEntries(authStore, 'doubao-work', matches, idx => ({
    ...arr[idx], key, uid: uid || arr[idx].uid || '', label: label || arr[idx].label || '豆包工作账号', session,
  }), { key, uid: uid || '', label: label || '豆包工作账号', session, createdAt: Date.now() });
}

/** 按稳定 uid / key 合并 QwenWork 账号，避免同昵称互相覆盖或改名后重复 */
function upsertQwenAccount(authStore, { label, uid, plan, auth }) {
  const key = uid ? `qwen:uid:${uid}` : `qwen:${label}`;
  const arr = authStore.data.accounts.qwenwork || (authStore.data.accounts.qwenwork = []);
  const matches = i => {
    const a = arr[i];
    if (!a) return false;
    if (a.key === key) return true;
    if (uid && a.uid === uid) return true;
    // 迁移旧版 qwen:<昵称> 键：仅当该条尚无 uid 且昵称一致时升级
    if (uid && !a.uid && a.label === label) return true;
    return false;
  };
  return mergeAccountEntries(authStore, 'qwenwork', matches, idx => ({
    ...arr[idx], key, uid: uid || arr[idx].uid || '', label: label || arr[idx].label, plan: plan || arr[idx].plan || '', auth,
  }), { key, uid: uid || '', label, plan: plan || '', auth, createdAt: Date.now() });
}

function mergeAccountEntries(authStore, platform, matches, buildMerged, freshEntry) {
  const arr = authStore.data.accounts[platform] || [];
  const matchedIdx = [];
  for (let i = 0; i < arr.length; i++) if (matches(i)) matchedIdx.push(i);
  if (!matchedIdx.length) {
    const entry = { ...freshEntry, id: 'acc_' + crypto.randomBytes(4).toString('hex'), updatedAt: Date.now() };
    arr.push(entry);
    authStore.data.accounts[platform] = arr;
    authStore.save();
    return { ...entry };
  }
  const keepIdx = matchedIdx[0];
  const merged = { ...buildMerged(keepIdx), id: arr[keepIdx].id || freshEntry.id, updatedAt: Date.now() };
  const removeSet = new Set(matchedIdx.slice(1));
  removeSet.add(keepIdx);
  const nextArr = [];
  arr.forEach((a, i) => { if (i === keepIdx) nextArr.push(merged); else if (!removeSet.has(i)) nextArr.push(a); });
  authStore.data.accounts[platform] = nextArr;
  authStore.save();
  return { ...merged };
}

// ---------- 豆包专用浏览器扫码登录（本进程管道 CDP 捕获 Cookie + 官方接口验证，无调试端口） ----------

class DoubaoBrowserLogin {
  constructor({ profileDir, onSuccess, dataDir }) {
    this.baseDir = dataDir || path.dirname(profileDir);
    this.onSuccess = onSuccess;
    this.status = 'idle'; // idle | starting | waiting | done | failed
    this.message = '';
    this.flowId = '';
    this.session = null;
    this.child = null;
    this.sessionProfileDir = '';
  }

  getState() {
    return { status: this.status, message: this.message, flowId: this.flowId };
  }

  async _closeBrowser() {
    const s = this.session;
    this.session = null;
    try { await s?.close(); } catch {}
    const dir = this.sessionProfileDir;
    this.sessionProfileDir = '';
    if (dir) setTimeout(() => cleanupProfileDir(dir), 800).unref?.();
  }

  async start() {
    if (this.status === 'starting' || this.status === 'waiting') {
      return { ok: true, flowId: this.flowId, method: 'browser-qr', message: this.message };
    }
    await this._closeBrowser();
    this.flowId = crypto.randomBytes(8).toString('hex');
    this.status = 'starting';
    this.message = '正在打开豆包官方登录窗口，请在窗口中扫码登录…';
    try {
      // 每次使用独立全新 profile 目录，不读取或复用任何旧 Cookie，也不复用其他调试浏览器
      this.sessionProfileDir = createSessionProfileDir(this.baseDir, 'doubao');
      const { child, session } = launchPipeBrowser({
        profileDir: path.resolve(this.sessionProfileDir),
        initialUrl: 'https://www.doubao.com/chat/',
      });
      this.child = child;
      this.session = session;
      this.status = 'waiting';
      this.pollLoop();
      return { ok: true, flowId: this.flowId, method: 'browser-qr', message: this.message };
    } catch (e) {
      this.status = 'failed';
      this.message = e.message || '无法启动登录窗口';
      await this._closeBrowser();
      return { ok: false, message: this.message };
    }
  }

  async pollLoop() {
    const deadline = Date.now() + 4 * 60_000;
    let verifiedCookie = '';
    let triesSinceVerified = 0;
    while (Date.now() < deadline && this.status === 'waiting') {
      await sleep(2000);
      if (!this.session) break;
      try {
        const targets = await this.session.pageTargets();
        const p = targets.find(x => /doubao\.com/.test(x.url || '')) || targets[0];
        if (!p?.targetId) continue;
        const ck = await this.session.callOnPage(p.targetId, 'Network.getAllCookies', {}, 6000).catch(() => null);
        if (this.status !== 'waiting' || !this.session) break;
        const cookies = ck?.cookies || [];
        const mine = cookies.filter(c => /(^|\.)doubao\.com$/i.test(c.domain || ''));
        const map = new Map();
        for (const c of mine) map.set(c.name, c.value);
        const hasSession = map.has('sessionid') || map.has('sid_guard') || map.has('sessionid_ss');
        if (!hasSession) {
          verifiedCookie = ''; triesSinceVerified = 0;
          continue;
        }
        const cookieHeader = [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        if (cookieHeader !== verifiedCookie) {
          verifiedCookie = cookieHeader; triesSinceVerified = 0;
        } else {
          triesSinceVerified++;
          if (triesSinceVerified < 1) continue;
        }
        this.message = '正在验证登录会话与额度接口…';
        const session = { cookieHeader, clientProfile: 'web', appId: '1044603' };
        const ov = await fetchDoubaoOverview(session);
        if (this.status !== 'waiting') break;
        if (ov.ok) {
          const res = await this.onSuccess({ cookieHeader, userAgent: undefined, label: '' });
          this.status = 'done';
          this.message = `登录成功：${res?.label || '豆包账号'}`;
          await this._closeBrowser();
          return;
        } else {
          verifiedCookie = '';
          this.message = `已读取 Cookie，验证未通过（${ov.error}），请确认已完成登录…`;
        }
      } catch {
        if (!this.session || this.session.closed) {
          if (this.status === 'waiting') {
            this.message = '登录窗口已关闭（未完成登录）。如需登录请再次点击「登录获取信息」。';
            this.status = 'failed';
          }
          break;
        }
      }
    }
    if (this.status === 'waiting') {
      this.status = 'failed';
      this.message = '扫码登录超时，请重新发起登录';
    }
    if (this.session) await this._closeBrowser();
  }

  async stop(reason = '已取消扫码登录') {
    if (this.status !== 'starting' && this.status !== 'waiting') return { ok: true, cancelled: false };
    this.status = 'failed';
    this.message = reason;
    await this._closeBrowser();
    return { ok: true, cancelled: true };
  }
}
