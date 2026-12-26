/**
 * WorkBuddy 国内版 / 国际版：官方网页授权登录、Token 续期与官方签到协议
 * 协议来源：WorkBuddy 官方插件（/v2/plugin/auth/* 与 /v2/billing/meter/*）
 */
import crypto from 'node:crypto';
const CLOUD_HOSTED = [/^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/, /^[a-z0-9-]+\.copilot\.qq\.com$/, /^[a-z0-9-]+\.sso\.codebuddy\.cn$/];
const IOA = new Set(['tencent.sso.copilot.tencent.com', 'tencent.sso.codebuddy.cn']);

export const WB_SITES = {
  workbuddy: {
    provider: 'workbuddy', endpoint: 'https://copilot.tencent.com', platform: 'workbuddy',
    app: '5.13.2', electronName: 'WorkBuddy', electronVersion: '37.10.3', chrome: '138.0.7204.251', billingLanguage: 'zh',
    loginLabel: 'WorkBuddy（国内版）',
  },
  'workbuddy-ai': {
    provider: 'workbuddy-ai', endpoint: 'https://www.workbuddy.ai', platform: 'workbuddy-ai',
    app: '5.12.5', electronName: 'WorkBuddyAI', electronVersion: '37.10.3', chrome: '138.0.7204.251', billingLanguage: 'en',
    loginLabel: 'WorkBuddy AI（国际版）',
  },
};

export function wbSiteOf(provider) {
  return WB_SITES[provider] || WB_SITES.workbuddy;
}

export function wbDomainOf(a) {
  return (a && a.domain) || new URL(wbSiteOf(a?.provider || 'workbuddy').endpoint).host;
}

export function wbEndpointOf(a) {
  const site = wbSiteOf(a?.provider || 'workbuddy');
  const d = typeof a?.domain === 'string' ? a.domain.trim().toLowerCase() : '';
  if (!d || IOA.has(d)) return site.endpoint;
  return CLOUD_HOSTED.some(r => r.test(d)) ? 'https://' + d : site.endpoint;
}

function wbEnterpriseHeaders(a) {
  const id = typeof a?.enterpriseId === 'string' ? a.enterpriseId.trim() : '';
  return id ? { 'X-Enterprise-Id': id, 'X-Tenant-Id': id } : {};
}

export function wbCheckinAgent(site) {
  const names = site.electronName.toLowerCase() === site.platform.toLowerCase()
    ? `${site.electronName}/${site.app}`
    : `${site.electronName}/${site.app} ${site.platform}/${site.app}`;
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${names} Chrome/${site.chrome} Electron/${site.electronVersion} Safari/537.36`;
}

async function postJson(url, body, headers, timeoutMs = 20000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body || {}),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  let env = null;
  try { env = JSON.parse(raw); } catch {}
  return { ok: res.ok, status: res.status, body: env, raw: raw.slice(0, 240) };
}

/** 第 1 步：向官方申请登录 state 与授权 URL */
export async function wbStartAuthState(provider) {
  const site = wbSiteOf(provider);
  const r = await postJson(`${site.endpoint}/v2/plugin/auth/state?platform=${encodeURIComponent(site.platform)}`, {}, {
    'X-No-Authorization': 'true', 'X-No-User-Id': 'true', 'X-No-Enterprise-Id': 'true', 'X-No-Department-Info': 'true',
    'User-Agent': `WorkBuddy/${site.app}`,
  });
  if (!r.ok || !r.body?.data?.state || !r.body?.data?.authUrl) {
    throw new Error(`获取官方登录状态失败（HTTP ${r.status}）`);
  }
  const u = new URL(r.body.data.authUrl);
  u.searchParams.set('version', site.app);
  u.searchParams.set('loginSessionId', (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(16).slice(2).padEnd(32, '0')));
  return { state: r.body.data.state, authUrl: u.href, endpoint: site.endpoint };
}

/** 轮询 1 次 token：未授权完成返回 { pending: true }，成功返回 { pending: false, token } */
export async function wbPollAuthToken(provider, state) {
  const site = wbSiteOf(provider);
  const r = await fetch(`${site.endpoint}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': `WorkBuddy/${site.app}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const env = await r.json().catch(() => ({}));
  const code = Number(env?.code);
  if (code === 11217 || r.status === 408 || r.status === 429) return { pending: true };
  if (code !== 0 || !r.ok || !env?.data?.accessToken) {
    throw new Error(env?.msg || `登录轮询失败（HTTP ${r.status}）`);
  }
  return { pending: false, token: env.data };
}

/** 拉取账号资料（昵称 / 企业信息） */
export async function wbFetchLoginAccount(provider, access, domain, state) {
  const site = wbSiteOf(provider);
  const ep = wbEndpointOf({ provider, domain });
  const url = `${ep}/v2/plugin/login/account${state ? '?state=' + encodeURIComponent(state) : ''}`;
  const r = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json', Authorization: `Bearer ${access}`,
      'X-Domain': domain || new URL(site.endpoint).host,
      'User-Agent': `WorkBuddy/${site.app}`,
    },
    signal: AbortSignal.timeout(12000),
  }).catch(() => null);
  if (!r) return null;
  const env = await r.json().catch(() => ({}));
  return env?.data && typeof env.data === 'object' ? env.data : null;
}

/** 官方 Token 续期 */
export async function wbRefreshToken(auth) {
  if (!auth?.refresh) throw new Error('缺少 refresh token，请重新登录');
  const site = wbSiteOf(auth.provider || 'workbuddy');
  const r = await postJson(`${site.endpoint}/v2/plugin/auth/token/refresh`, {
    refreshToken: auth.refresh,
    refresh_token: auth.refresh,
  }, {
    Authorization: `Bearer ${auth.refresh}`,
    'User-Agent': `WorkBuddy/${site.app}`,
  });
  if (!r.ok || !r.body?.data?.accessToken) {
    throw new Error(r.body?.msg || `Token 续期失败（HTTP ${r.status}）`);
  }
  const t = r.body.data;
  return {
    ...auth,
    access: t.accessToken,
    refresh: t.refreshToken || auth.refresh,
    expires: t.expiresIn ? Date.now() + Number(t.expiresIn) * 1000 : (t.expiresAt ? Number(t.expiresAt) * (t.expiresAt < 1e12 ? 1000 : 1) : Date.now() + 28 * 86400_000),
  };
}

async function wbMeterCall(auth, provider, path, extraHeaders = {}) {
  const site = wbSiteOf(provider);
  const headers = {
    'User-Agent': wbCheckinAgent(site),
    Authorization: `Bearer ${auth.access}`,
    'X-User-Id': auth.uid || '',
    'X-Domain': wbDomainOf(auth),
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    ...wbEnterpriseHeaders(auth),
    ...extraHeaders,
  };
  return postJson(`${wbEndpointOf(auth)}${path}`, {}, headers, 25000);
}

function isValidBoolish(v) {
  return v === true || v === false || v === 0 || v === 1;
}

/** 官方签到状态查询（今日是否已签到 + 活动是否开启）；查询失败绝不当作未签到。 */
export async function wbFetchCheckinStatus(auth, provider) {
  const r = await wbMeterCall(auth, provider, '/v2/billing/meter/checkin-activity-status');
  if (r.status === 401 || r.status === 403) return { ok: false, invalidToken: true, error: '登录已过期，请重新登录' };
  if (!r.ok || !r.body || typeof r.body !== 'object') {
    return { ok: false, error: r.body?.msg || `签到状态查询失败（HTTP ${r.status}）` };
  }
  if (r.body.code !== undefined && Number(r.body.code) !== 0) {
    const code = Number(r.body.code);
    if (code === 401 || code === 403 || code === 40101) return { ok: false, invalidToken: true, error: '登录已过期，请重新登录' };
    return { ok: false, error: r.body?.msg || `签到状态查询失败（code=${r.body.code}）` };
  }
  const d = r.body.data !== undefined ? r.body.data : r.body;
  if (!d || typeof d !== 'object' || Array.isArray(d)) {
    return { ok: false, error: '签到状态响应缺少 data 对象' };
  }
  const rawChecked = d.today_checked_in ?? d.todayCheckedIn;
  if (!isValidBoolish(rawChecked)) {
    return { ok: false, error: '签到状态响应缺少有效的今日签到字段' };
  }
  return {
    ok: true,
    active: !(d.active === false || d.active === 0),
    todayCheckedIn: rawChecked === true || rawChecked === 1,
    todayCredit: Number(d.today_credit || 0) || 0,
    dailyCredit: Number(d.daily_credit || 0) || 0,
  };
}

/** 官方每日签到执行（先查状态：已签跳过；未签领取；查询失败返回可重试失败，绝不盲目 POST） */
export async function wbRunDailyCheckin(auth, provider) {
  const st = await wbFetchCheckinStatus(auth, provider).catch(e => ({ ok: false, error: e.message }));
  if (!st.ok) {
    if (st.invalidToken) return { outcome: 'auth_failed', ok: false, authFailed: true, message: st.error || '登录已过期' };
    return { outcome: 'failed', ok: false, retryable: true, message: st.error || '签到状态查询失败，暂不执行签到' };
  }
  if (!st.active) return { outcome: 'inactive', ok: false, message: '平台当前未开启每日签到活动' };
  if (st.todayCheckedIn) return { outcome: 'done', ok: true, credit: st.todayCredit || 0, message: `今日已签到${st.todayCredit ? `（已领 ${st.todayCredit} 积分）` : ''}` };
  const r = await wbMeterCall(auth, provider, '/v2/billing/meter/daily-checkin', { 'Accept-Language': 'zh-CN' });
  const code = Number(r.body?.code);
  const msg = r.body?.msg || r.body?.message || '';
  if (r.status === 401 || r.status === 403) return { outcome: 'auth_failed', ok: false, authFailed: true, message: '登录已过期，请重新登录' };
  if (r.ok && code === 0) {
    const d = r.body?.data || {};
    const credit = Number(d.credit ?? d.today_credit ?? 0) || 0;
    return { outcome: 'claimed', ok: true, credit, message: `签到成功${credit ? ` +${credit} 积分` : ''}` };
  }
  if (code === 1001) return { outcome: 'done', ok: true, message: '今日已签到' };
  if (code === 1002 || code === 1003) return { outcome: 'inactive', ok: false, message: msg || '当前账号不符合签到活动条件' };
  return { outcome: 'failed', ok: false, message: msg || `签到失败（HTTP ${r.status} code=${code}）` };
}
