// SCNet（国家超算互联网）平台会话、每日福利领取与免费额度查询。
// 接口协议参考开源项目 magpie-scnet-plus（MIT，见 THIRD_PARTY_NOTICES.md）。

import crypto from 'node:crypto';

export const SCNET_BASE = 'https://www.scnet.cn';
const CLIENT_UA = 'scnet-client/4.4.1';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function cleanStr(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function normalizeCookies(input) {
  if (!input || typeof input !== 'object') return undefined;
  const out = {};
  for (const name of ['jsessionid', 'Token']) {
    const v = input[name];
    if (typeof v === 'string' && v.trim() && v.length < 4096) out[name] = v.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

export function parseCookieInput(raw) {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.trim().replace(/^cookie\s*:\s*/i, '').replace(/^['"]|['"]$/g, '').trim();
  if (!cleaned) return undefined;
  if (cleaned.startsWith('{')) {
    try {
      const j = JSON.parse(cleaned);
      if (j && typeof j === 'object') return normalizeCookies(j.cookies || j);
    } catch {}
  }
  if (!cleaned.includes('=') && !cleaned.includes(';')) {
    return normalizeCookies({ Token: cleaned });
  }
  const parsed = {};
  for (const part of cleaned.split(/[;\n]+/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    const canonical = ['jsessionid', 'Token'].find(w => w.toLowerCase() === name.toLowerCase());
    if (canonical && value) parsed[canonical] = value;
  }
  return normalizeCookies(parsed);
}

export function cookieHeader(cookies) {
  return ['Token', 'jsessionid']
    .map(k => (cookies && cookies[k] ? `${k}=${cookies[k]}` : ''))
    .filter(Boolean)
    .join('; ');
}

export function absorbSetCookies(cookies, headers) {
  const setList = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const next = { ...(cookies || {}) };
  for (const raw of setList) {
    if (/max-age\s*=\s*0/i.test(raw)) continue;
    const pair = String(raw).split(';')[0];
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!value) continue;
    if (name.toLowerCase() === 'token') next.Token = value;
    if (name.toLowerCase() === 'jsessionid') next.jsessionid = value;
  }
  return next;
}

async function platformFetch(path, { method = 'GET', cookies, body, timeoutMs = 20000, web = false } = {}) {
  const res = await fetch(`${SCNET_BASE}${path}`, {
    method,
    headers: {
      'user-agent': web ? WEB_UA : CLIENT_UA,
      ...(web ? { referer: `${SCNET_BASE}/ui/acm/index.html#/login`, origin: SCNET_BASE } : { source: 'Electron', version: '4.4.1' }),
      accept: 'application/json, text/plain, */*',
      ...(cookies && cookieHeader(cookies) ? { cookie: cookieHeader(cookies), Token: cookies.Token || '' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json;charset=UTF-8' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, headers: res.headers, json, text };
}

export async function resolveSession(cookies) {
  const valid = normalizeCookies(cookies);
  if (!valid) return { ok: false, reason: 'no-session', error: '缺少会话 Cookie 或 Token' };
  try {
    const r = await platformFetch('/acx/user/users/current-user-info?includeToken=true&refresh=true', { cookies: valid });
    const merged = absorbSetCookies(valid, r.headers);
    const payload = r.json || {};
    if (r.status === 401 || String(payload.code) === '401') {
      return { ok: false, reason: 'expired', error: 'SCNet 会话已过期，请重新绑定' };
    }
    if (r.status !== 200 || !payload.data || String(payload.code) !== '0') {
      return { ok: false, reason: 'rejected', error: payload.msg || payload.message || `验证失败（HTTP ${r.status}）` };
    }
    const u = payload.data;
    const mobile = typeof u.mobilephoneNum === 'string' ? u.mobilephoneNum.replace(/^(\+86)?(\d{3})\d{4}(\d{4})$/, '$1$2****$3') : '';
    return {
      ok: true,
      cookies: merged,
      user: {
        userName: u.userName || u.nickName || 'SCNet 用户',
        mobile,
        id: u.id ? String(u.id) : '',
      },
    };
  } catch (e) {
    return { ok: false, reason: 'network', error: `连接 SCNet 失败：${e?.cause?.code || e.message}` };
  }
}

async function callAcx(session, path, { method = 'POST', body, timeoutMs = 20000 } = {}) {
  const cookies = normalizeCookies(session?.cookies);
  if (!cookies) return { ok: false, reason: 'no-session', error: '尚未绑定 SCNet 平台会话' };
  try {
    const r = await platformFetch(`/acx${path}`, { method, cookies, body, timeoutMs });
    const updated = absorbSetCookies(cookies, r.headers);
    if (Object.keys(updated).length !== Object.keys(cookies).length || updated.Token !== cookies.Token || updated.jsessionid !== cookies.jsessionid) {
      session.cookies = updated; // 自动吸收续期后的 Cookie
    }
    const payload = r.json;
    if (r.status === 401 || String(payload?.code) === '401') {
      return { ok: false, reason: 'expired', error: 'SCNet 登录已过期，请重新绑定会话' };
    }
    if (r.status !== 200 || !payload || typeof payload !== 'object' || payload.code === undefined) {
      return { ok: false, reason: 'invalid-response', error: String(payload?.message || payload?.msg || `HTTP ${r.status}`) };
    }
    const code = String(payload.code);
    if (code !== '0' && code !== '200') {
      return { ok: false, reason: 'rejected', code, error: String(payload.message || payload.msg || `平台返回 code=${code}`) };
    }
    return { ok: true, data: payload.data };
  } catch (e) {
    return { ok: false, reason: 'network', error: e?.name === 'TimeoutError' ? 'SCNet 请求超时' : (e?.cause?.code || e.message) };
  }
}

export function parsePlatformTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (typeof raw === 'number' || /^\d+(\.\d+)?$/.test(String(raw).trim())) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return n < 1e12 ? n * 1000 : n;
  }
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let s = raw.trim().replace(' ', 'T');
  // 平台时间均为北京时间，无时区后缀时补 +08:00（含 2026-12-26T01:53:36 形式）
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += '+08:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : undefined;
}

function parseNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function normalizeActivity(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const id = cleanStr(raw.marketActivityId);
  if (!id || raw.status !== 'enable') return undefined;
  const activity = {
    id,
    name: cleanStr(raw.activityName) || id,
    title: cleanStr(raw.activityGoals) || cleanStr(raw.activityName) || id,
    description: cleanStr(raw.plainActivityContent) || '',
    badge: cleanStr(raw.contentLinkExtra) || '',
    startTime: cleanStr(raw.activityTime),
    endTime: cleanStr(raw.endTime),
    hasResource: raw.hasResource === true,
    eligible: raw.eligible === true,
  };
  // 每日免费 Token 活动判定（与开源项目语义一致）
  const heading = `${activity.name} ${activity.title}`;
  activity.dailyToken =
    activity.hasResource &&
    (activity.badge.includes('每日') ||
      (heading.includes('每日') && (/token/i.test(heading) || heading.includes('免费') || heading.includes('积分'))) ||
      (/scnet-max/i.test(activity.description) && (activity.description.includes('每日') || activity.description.includes('领取'))));
  return activity;
}

function parseClaimed(entry) {
  if (typeof entry === 'boolean') return entry;
  if (!entry || typeof entry !== 'object') return undefined;
  if (entry.status === 0 || entry.status === '0') return false;
  if (entry.status === 20 || entry.status === '20') return true;
  return undefined;
}

export async function fetchActivities(session) {
  const all = [];
  const seen = new Set();
  for (let page = 1; page <= 10; page++) {
    const res = await callAcx(session, '/operation/market/activity/published/list', {
      method: 'POST',
      body: { activityName: '', activityType: 'clientActivity', createBy: '', endTime: '', page, size: 20, startTime: '', status: 'enable', timeType: 'activityTime' },
    });
    if (!res.ok) return res;
    const data = res.data;
    if (!data || !Array.isArray(data.records)) return { ok: false, error: '活动列表返回格式异常' };
    for (const raw of data.records) {
      const a = normalizeActivity(raw);
      if (!a || seen.has(a.id)) continue;
      seen.add(a.id);
      all.push(a);
    }
    const pages = Number(data.pages);
    if (!Number.isFinite(pages) || pages <= 0 || page >= pages) break;
  }
  // 查领取状态
  const results = await Promise.all(all.map(async a => {
    const r = await callAcx(session, '/market/coupon/redeem-status', { method: 'POST', body: { activityCode: a.id } });
    let claimed;
    if (r.ok) {
      const d = r.data;
      if (d && Array.isArray(d.activityStatusList)) {
        const m = d.activityStatusList.find(x => x?.activityCode === a.id);
        claimed = parseClaimed(m);
      } else if (typeof d === 'boolean') {
        claimed = d;
      } else if (d && typeof d === 'object') {
        claimed = parseClaimed(d);
      }
    }
    return { ...a, claimed: claimed === undefined ? null : claimed };
  }));
  return { ok: true, activities: results };
}

async function queryOneClaimed(session, activityId) {
  const v = await callAcx(session, '/market/coupon/redeem-status', { method: 'POST', body: { activityCode: activityId } });
  if (!v.ok) return { ok: false, claimed: null, error: v.error };
  const d = v.data;
  let claimed;
  if (d && Array.isArray(d.activityStatusList)) {
    const m = d.activityStatusList.find(x => x?.activityCode === activityId);
    claimed = parseClaimed(m);
  } else claimed = parseClaimed(d);
  return { ok: true, claimed: claimed === true ? true : (claimed === false ? false : null) };
}

async function claimOne(session, activityId) {
  const c = await callAcx(session, '/market/coupon/claim-and-redeem', { method: 'POST', body: { activityCode: activityId } });
  // 领取后多次复查 redeem-status；只有严格确认 status=20（claimed===true）才算成功
  for (const delay of [250, 500]) {
    await new Promise(r => setTimeout(r, delay));
    const q = await queryOneClaimed(session, activityId);
    if (q.claimed === true) return { ok: true, outcome: 'claimed' };
  }
  if (!c.ok) return { ok: false, outcome: 'failed', error: c.error || '领取请求失败' };
  return { ok: false, outcome: 'unconfirmed', error: '领取请求已提交，但状态复核未确认到账' };
}

export async function fetchScnetCredits(session) {
  const group = await callAcx(session, '/user/customer/group/curuser-group-list?start=0&limit=9999', { method: 'GET', timeoutMs: 15000 });
  if (!group.ok) return group;
  const groups = Array.isArray(group.data) ? group.data : (group.data?.records || group.data?.list || []);
  const leader = groups.find(g => g && g.isGroupLeader === 'Leader') || groups[0];
  const accountId = leader?.accountId != null ? String(leader.accountId).trim() : '';
  if (!accountId) return { ok: false, error: '未找到平台账户 ID' };
  const stat = await callAcx(session, '/charge/account/llmapi/resource/list/statistics', { method: 'POST', body: { accountId }, timeoutMs: 15000 });
  if (!stat.ok) return stat;
  const d = stat.data || {};
  const rawList = Array.isArray(d.records) ? d.records : (Array.isArray(d.list) ? d.list : (Array.isArray(d) ? d : []));
  const now = Date.now();
  const all = rawList
    .filter(it => it && it.status === 'enable')
    .map(it => {
      const balance = parseNum(it.balance) ?? 0;
      const total = parseNum(it.purchaseCount) ?? 0;
      const expireMs = parsePlatformTimestamp(it.expireTime);
      return {
        id: String(it.id || ''),
        model: String(it.resourceId || '未知模型'),
        balance,
        total,
        remainPct: total > 0 ? Math.min(100, Math.max(0, Math.round((balance / total) * 100))) : (balance > 0 ? 100 : 0),
        expireTime: typeof it.expireTime === 'string' ? it.expireTime.slice(0, 16) : '',
        expireMs,
      };
    })
    .filter(p => !(p.expireMs > 0 && p.expireMs <= now))
    .sort((a, b) => {
      if ((b.balance > 0 ? 1 : 0) !== (a.balance > 0 ? 1 : 0)) return (b.balance > 0 ? 1 : 0) - (a.balance > 0 ? 1 : 0);
      return (a.expireMs || Infinity) - (b.expireMs || Infinity);
    });
  const activeList = all.filter(p => p.balance > 0);
  const activeSum = Math.round(activeList.reduce((s, p) => s + p.balance, 0) * 1000) / 1000;
  return {
    ok: true,
    credits: {
      totalBalance: activeSum,
      reportedTotalBalance: parseNum(d.totalBalance) ?? activeSum,
      totalPurchaseCount: parseNum(d.totalPurchaseCount) ?? all.reduce((s, p) => s + p.total, 0),
      totalUsed: parseNum(d.totalUsed) ?? 0,
      packs: all,
      activeList,
    },
  };
}

export async function fetchScnetTokenPlans(session) {
  const r = await callAcx(session, '/charge/account/currentuser/tokenplan/list', { method: 'GET', timeoutMs: 15000 });
  if (!r.ok) return r;
  const rawList = Array.isArray(r.data) ? r.data : (r.data?.records || r.data?.list || []);
  const now = Date.now();
  const plans = rawList.filter(it => it && typeof it === 'object').map(it => {
    const totalAmount = Number(it.totalAmount) || 0;
    const usedAmount = Math.max(0, Number(it.usedAmount) || 0);
    const remainAmount = Math.max(0, Math.round((totalAmount - usedAmount) * 1000) / 1000);
    const endMs = parsePlatformTimestamp(it.maxExpireTime);
    const startMs = parsePlatformTimestamp(it.minValidTime);
    const totalPeriodDays = (startMs && endMs) ? Math.max(1, Math.round((endMs - startMs) / 86400_000)) : undefined;
    return {
      name: String(it.name || 'Token Plan 套餐'),
      code: String(it.resourceId || ''),
      active: it.status === 'enable' && !(endMs > 0 && endMs <= now),
      status: String(it.status || ''),
      totalAmount,
      usedAmount: Math.round(usedAmount * 1000) / 1000,
      remainAmount,
      remainPct: totalAmount > 0 ? Math.min(100, Math.max(0, Math.round((remainAmount / totalAmount) * 1000) / 10)) : 0,
      unit: String(it.unit || 'Credits'),
      startTime: typeof it.minValidTime === 'string' ? it.minValidTime.slice(0, 19) : '',
      endTime: typeof it.maxExpireTime === 'string' ? it.maxExpireTime.slice(0, 19) : '',
      expireMs: endMs,
      remainingDays: endMs ? Math.max(0, Math.ceil((endMs - now) / 86400_000)) : undefined,
      totalPeriodDays,
    };
  }).filter(p => p.active)
    .sort((a, b) => (a.expireMs || Infinity) - (b.expireMs || Infinity));
  return { ok: true, plans };
}

export async function scnetOverview(session, { refreshCredits = true, skipSessionResolve = false } = {}) {
  if (!session?.cookies) return { bound: false };
  let user = session.user || {};
  if (!skipSessionResolve) {
    const s = await resolveSession(session.cookies);
    if (!s.ok) return { bound: true, error: s.error, expired: s.reason === 'expired' };
    session.cookies = s.cookies;
    user = s.user;
  }
  const [acts, creds, tp] = await Promise.all([
    fetchActivities(session),
    refreshCredits ? fetchScnetCredits(session) : Promise.resolve(null),
    refreshCredits ? fetchScnetTokenPlans(session) : Promise.resolve(null),
  ]);
  const activities = acts.ok ? acts.activities : [];
  const dailyPool = activities.some(a => a.dailyToken) ? activities.filter(a => a.dailyToken) : activities;
  const displayActivities = dailyPool;
  const allClaimed = displayActivities.length > 0 && displayActivities.every(a => a.claimed === true);
  return {
    bound: true,
    user,
    activities: displayActivities,
    dailyCount: displayActivities.filter(a => a.dailyToken).length,
    allClaimed,
    activitiesError: acts.ok ? undefined : acts.error,
    credits: creds?.ok ? creds.credits : undefined,
    creditsError: creds && !creds.ok ? creds.error : undefined,
    tokenPlans: tp?.ok ? tp.plans : undefined,
    tokenPlansError: tp && !tp.ok ? tp.error : undefined,
    checkedAt: Date.now(),
  };
}

export async function scnetCheckin(session) {
  if (!session?.cookies) return { ok: false, outcome: 'ineligible', message: '尚未绑定 SCNet 平台会话，请先在面板绑定 Cookie 或短信登录' };
  const s = await resolveSession(session.cookies);
  if (!s.ok) return { ok: false, outcome: 'failed', message: s.error };
  session.cookies = s.cookies;
  const pub = await fetchActivities(session);
  if (!pub.ok) return { ok: false, outcome: 'failed', message: pub.error || '查询 SCNet 活动失败' };
  if (!pub.activities.length) return { ok: true, outcome: 'inactive', retryable: false, message: '当前没有进行中的 SCNet 每日免费活动' };
  const targets = pub.activities.filter(a => a.hasResource && a.eligible);
  if (!targets.length) return { ok: false, outcome: 'ineligible', retryable: false, message: '当前账号没有可领取的 SCNet 活动资格' };
  let dailyPool = targets.some(a => a.dailyToken) ? targets.filter(a => a.dailyToken) : targets;

  // 初始状态为 unknown（null）时先重新查询一次状态，避免把临时查询抖动直接当成未签或已签
  if (dailyPool.some(a => a.claimed === null)) {
    await new Promise(r => setTimeout(r, 250));
    const retry = await fetchActivities(session);
    if (retry.ok) {
      const byId = new Map(retry.activities.map(a => [a.id, a]));
      dailyPool = dailyPool.map(a => byId.has(a.id) ? byId.get(a.id) : a);
    }
  }

  let claimedCount = 0;
  const errors = [];
  for (const act of dailyPool) {
    // 只有明确已领取（claimed === true）才跳过领取请求；false 与 unknown 均进入领取并严格复核
    if (act.claimed === true) continue;
    const r = await claimOne(session, act.id);
    if (r.ok && r.outcome === 'claimed') claimedCount++;
    else errors.push(`${act.name}：${r.error || '领取状态未确认'}`);
  }
  const after = await fetchActivities(session);
  if (!after.ok) {
    return { ok: false, outcome: 'failed', retryable: true, message: errors.join('；') || '签到后状态复核失败' };
  }
  const afterMap = new Map(after.activities.map(a => [a.id, a]));
  // 复核必须逐项确认原目标活动存在且 claimed === true（null/缺项/false 一律不算完成）
  const notConfirmed = dailyPool.filter(act => afterMap.get(act.id)?.claimed !== true);
  if (errors.length || notConfirmed.length) {
    const names = [...new Set([...notConfirmed.map(a => a.name)])].join('、');
    return {
      ok: false,
      outcome: notConfirmed.length && !errors.length ? 'unconfirmed' : 'failed',
      retryable: true,
      message: errors.join('；') || `部分活动领取状态未确认：${names}`,
    };
  }
  return claimedCount > 0
    ? { ok: true, outcome: 'claimed', credit: 0, message: `已领取 ${claimedCount} 项 SCNet 免费 Tokens 活动` }
    : { ok: true, outcome: 'done', credit: 0, message: '今日 SCNet 活动均已领取' };
}



// ---------- 网页短信验证码登录 ----------

function normalizePhone(phone) {
  const raw = String(phone || '').replace(/[\s-]/g, '');
  const digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.length === 11) return `+86${digits}`;
  return digits;
}

const CAPTCHA_SALT = '20250207';
const CAPTCHA_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
function captchaSignature(phone) {
  const t = Date.now();
  let sn = '';
  for (let i = 0; i < 10; i++) sn += CAPTCHA_ALPHABET[Math.floor(Math.random() * CAPTCHA_ALPHABET.length)];
  const md5 = crypto.createHash('md5').update(`${phone}${t}${sn}${CAPTCHA_SALT}`).digest('hex');
  return { t, sn, md5 };
}

export function createScnetSmsLogin() {
  const jar = new Map();
  let pendingPhone = '';
  const absorb = headers => {
    for (const raw of (typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [])) {
      const pair = String(raw).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (v) jar.set(k, v); else jar.delete(k);
    }
  };
  const header = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const serviceUrl = `${SCNET_BASE}/ac/api/auth/loginSsoRedirect.action`;
  const loginUrl = `${SCNET_BASE}/ui/acm/index.html#/login`;

  async function webPost(path, fields, timeoutMs = 20000) {
    const res = await fetch(`${SCNET_BASE}${path}`, {
      method: 'POST',
      headers: {
        'user-agent': WEB_UA,
        referer: loginUrl,
        origin: SCNET_BASE,
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        ...(jar.size ? { cookie: header() } : {}),
      },
      body: new URLSearchParams(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    absorb(res.headers);
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json };
  }

  return {
    async send(phoneInput) {
      const phone = normalizePhone(phoneInput);
      if (!/^\+?\d{6,15}$/.test(phone)) return { ok: false, message: '手机号格式不正确' };
      const { t, sn, md5 } = captchaSignature(phone);
      const r = await webPost('/sso/sendRegisterMessageCode.action', {
        mobilephoneNum: phone, captcha: md5, t, sn, createBy: 'scnet', siteCode: 'sacp',
        service: serviceUrl(), originalUrl: loginUrl, sensorsAnonId: '',
      });
      const code = r.json ? String(r.json.code) : '';
      if (r.json && (code === '0' || code === '1004')) {
        pendingPhone = phone;
        return { ok: true, message: '短信验证码已发送，请查收' };
      }
      const msg = r.json?.msg || `HTTP ${r.status}`;
      const cn = /频繁|often|in 60/i.test(msg) ? '发送太频繁，请稍后再试' : /signature|captcha|验证码/i.test(msg) ? '图形验证码校验未通过，请改用粘贴 Cookie 方式绑定' : msg;
      return { ok: false, message: cn };
    },
    async submit(smsCode) {
      if (!pendingPhone || !String(smsCode || '').trim()) return { ok: false, message: '请先获取并填写短信验证码' };
      const r = await webPost('/sso/auth/login.action', {
        service: serviceUrl(), originalUrl: loginUrl, sensorsAnonId: '', captcha: '',
        mobilephoneNum: pendingPhone, messageCode: String(smsCode).trim(), mode: '2',
      }, 25000);
      if (!r.json || String(r.json.code) !== '0') {
        const msg = r.json?.msg || `HTTP ${r.status}`;
        const cn = /incorrect|password/i.test(msg) ? '提交被误判为密码登录，请重新发送短信验证码' : /expired|invalid|code/i.test(msg) ? '验证码不正确或已过期' : msg;
        return { ok: false, message: cn };
      }
      const target = typeof r.json.data === 'string' ? r.json.data : '';
      if (target) {
        try {
          const u = new URL(target, SCNET_BASE);
          if (u.origin === SCNET_BASE) {
            const res = await fetch(u, { headers: { 'user-agent': WEB_UA, cookie: header() }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
            absorb(res.headers);
            const loc = res.headers.get('location');
            if (loc) {
              const next = new URL(loc, SCNET_BASE);
              if (next.origin === SCNET_BASE) {
                const res2 = await fetch(next, { headers: { 'user-agent': WEB_UA, cookie: header() }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
                absorb(res2.headers);
              }
            }
          }
        } catch {}
      }
      const cookies = normalizeCookies({ Token: jar.get('Token'), jsessionid: jar.get('jsessionid') });
      if (!cookies?.Token) return { ok: false, message: '登录成功但未获取到会话 Token（可能触发平台风控），请改用粘贴 Cookie' };
      return { ok: true, cookies };
    },
  };
}
