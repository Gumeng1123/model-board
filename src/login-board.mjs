/**
 * 基于用户主动登录凭证的官方数据构建器（ModelBoard 自有凭证，绝不读取本地其他软件文件）
 */
import { fetchWorkBuddyPackages } from './workbuddy.mjs';
import { fetchQwenWorkLots } from './qwenwork.mjs';
import { fetchDoubaoOverview, fetchDoubaoCheckinStatus } from './doubao.mjs';
import { wbFetchCheckinStatus, wbRefreshToken, wbRunDailyCheckin } from './workbuddy-auth.mjs';
import { buildExpirySummary } from './expiry.mjs';
import { todayKey, maskSensitiveText } from './util.mjs';

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const wbRefreshInFlight = new Map();

/** 按账号串行化 WorkBuddy 刷新；拿到新 token 立即原子落盘，避免轮换后的 refresh token 丢失。 */
export async function refreshWbAuthSerialized(engine, provider, accountId, auth) {
  const lockKey = `${provider}:${accountId}`;
  if (wbRefreshInFlight.has(lockKey)) return wbRefreshInFlight.get(lockKey);
  const task = (async () => {
    const stored = engine.authStore.get(provider, accountId)?.auth;
    // 若其他并发调用已用新 refresh token 完成轮换，直接复用最新落盘凭证，不再用旧 token 重复刷新
    if (stored?.refresh && auth?.refresh && stored.refresh !== auth.refresh) {
      return { ...stored, provider };
    }
    const base = stored && stored.access ? stored : auth;
    const nextAuth = { ...(await wbRefreshToken({ ...base, provider })), provider };
    engine.authStore.update(provider, accountId, { auth: nextAuth });
    return nextAuth;
  })();
  wbRefreshInFlight.set(lockKey, task);
  try {
    return await task;
  } finally {
    if (wbRefreshInFlight.get(lockKey) === task) wbRefreshInFlight.delete(lockKey);
  }
}

/** 供手动/定时签到使用：token 明确失效时先串行刷新并落盘，再重试一次签到。 */
export async function runWbCheckinWithAuthRefresh(engine, provider, entry) {
  const current = engine.authStore.get(provider, entry.id);
  let auth = { ...((current?.auth) || entry.auth || {}), provider };
  let r = await wbRunDailyCheckin(auth, provider).catch(e => ({ outcome: 'failed', ok: false, message: e.message }));
  if (!r.ok && r.authFailed && auth.refresh) {
    try {
      auth = await refreshWbAuthSerialized(engine, provider, entry.id, auth);
      r = await wbRunDailyCheckin(auth, provider).catch(e => ({ outcome: 'failed', ok: false, message: e.message }));
    } catch (e) {
      return { outcome: 'failed', ok: false, message: `Token 续期失败：${e?.message || e}` };
    }
  }
  return r;
}

function ownCheckinFallback(engine, provider, entry) {
  const rec = engine.state?.checkin?.[`${provider}|${entry.id}`];
  const today = todayKey();
  if (!rec || rec.date !== today) {
    return {
      supported: true,
      state: 'unknown',
      label: '待核对',
      text: rec ? '上次签到记录非今日，今日状态待同步' : '今日签到状态待同步',
      credit: 0,
    };
  }
  if (rec.outcome === 'done' || rec.outcome === 'claimed') {
    return { supported: true, state: 'done', label: '已签到', text: rec.message || '今日已签到', credit: rec.credit || 0 };
  }
  if (rec.outcome === 'inactive') return { supported: true, state: 'inactive', label: '未开启', text: rec.message || '未开启签到' };
  return { supported: true, state: 'failed', label: '签到异常', text: rec.message || '签到未完成' };
}

async function loadWbAccount(engine, provider, entry, realm, force) {
  const ckKey = `${provider}:${entry.id}`;
  const cached = engine.oauthCache.get(ckKey);
  if (!force && cached && Date.now() - cached.at < 3 * 60_000) return cached.data;

  let auth = { ...(engine.authStore.get(provider, entry.id)?.auth || entry.auth || {}), provider };
  let pkg = await fetchWorkBuddyPackages(auth, realm).catch(e => ({ ok: false, error: e.message, authInvalid: false }));
  let refreshed = false;

  // 仅在明确的 token 失效（401/403）时刷新；5xx/超时/畸形响应不触发续期
  if (!pkg.ok && pkg.authInvalid && auth.refresh) {
    try {
      auth = await refreshWbAuthSerialized(engine, provider, entry.id, auth);
      refreshed = true;
      // 新凭证已落盘，单次重试验证并直接使用其结果，不再重复请求两遍
      pkg = await fetchWorkBuddyPackages(auth, realm).catch(e => ({ ok: false, error: e.message }));
    } catch (e) {
      pkg = { ok: false, error: `Token 续期失败：${e?.message || e}` };
    }
  }

  let st = await wbFetchCheckinStatus(auth, provider).catch(e => ({ ok: false, error: e.message }));
  if (!st.ok && st.invalidToken && auth.refresh && !refreshed) {
    try {
      auth = await refreshWbAuthSerialized(engine, provider, entry.id, auth);
      pkg = await fetchWorkBuddyPackages(auth, realm).catch(e => ({ ok: false, error: e.message }));
      st = await wbFetchCheckinStatus(auth, provider).catch(e => ({ ok: false, error: e.message }));
    } catch {}
  }

  let ck;
  if (st.ok) {
    if (!st.active) {
      ck = { supported: true, state: 'inactive', label: '未开启', text: '平台签到活动当前未开启', credit: 0 };
    } else if (st.todayCheckedIn) {
      ck = { supported: true, state: 'done', label: '已签到', text: `今日已签到${st.todayCredit ? ` · 已领 ${st.todayCredit} 积分` : ''}`, credit: st.todayCredit || 0 };
    } else {
      ck = { supported: true, state: 'pending', label: '待签到', text: st.dailyCredit ? `今日签到可领 ${st.dailyCredit} 积分` : '今日尚未签到', credit: 0 };
    }
  } else if (st.invalidToken) {
    ck = { supported: true, state: 'failed', label: '登录失效', text: '登录已过期，请点击「账号登录」重新授权', credit: 0 };
  } else {
    ck = ownCheckinFallback(engine, provider, entry);
    if (ck.state === 'unknown') ck.text = `签到状态查询暂时失败（${st.error || '网络异常'}），暂不盲目签到，可点击「签到 / 核对」重试`;
  }

  const pkgs = (pkg.ok && Array.isArray(pkg.packages)) ? pkg.packages : [];
  const items = pkgs.filter(p => Number(p.remain) > 0).map(p => ({
    label: p.label || '赠送额度', remain: p.remain, expireMs: p.expireMs, unit: 'credits',
  }));
  const remainTotal = round2(items.reduce((s, x) => s + Number(x.remain || 0), 0));
  const data = {
    items, remainTotal,
    quotaError: pkg.ok ? '' : (pkg.error || '额度查询失败'),
    checkin: ck,
  };
  engine.oauthCache.set(ckKey, { at: Date.now(), data });
  return data;
}

async function loadQwAccount(engine, provider, entry, force) {
  const ckKey = `${provider}:${entry.id}`;
  const cached = engine.oauthCache.get(ckKey);
  if (!force && cached && Date.now() - cached.at < 3 * 60_000) return cached.data;

  const r = await fetchQwenWorkLots(entry.auth || {}).catch(e => ({ ok: false, error: e.message }));
  const lots = (r.ok && Array.isArray(r.lots)) ? r.lots : [];
  const items = lots.filter(l => Number(l.remain) > 0).map(l => ({
    label: l.label || '积分批次', remain: l.remain, expireMs: l.expireMs, unit: 'credits',
  }));
  const remainTotal = round2(items.reduce((s, x) => s + Number(x.remain || 0), 0));
  const label = entry.label || r.userName || '已登录账号';
  const plan = entry.plan || r.plan || '';
  if ((!entry.label && r.userName) || (!entry.plan && r.plan)) {
    engine.authStore.update(provider, entry.id, { label, plan });
  }
  const data = {
    items, remainTotal, label, plan,
    quotaError: r.ok ? '' : (r.error || 'QwenWork 查询失败'),
    checkin: { supported: false, state: 'none', label: '任务中心发放', text: '积分通过官方任务中心活动自动发放' },
  };
  engine.oauthCache.set(ckKey, { at: Date.now(), data });
  return data;
}

async function loadDbAccount(engine, provider, entry, force) {
  const ckKey = `${provider}:${entry.id}`;
  const cached = engine.oauthCache.get(ckKey);
  if (!force && cached && Date.now() - cached.at < 3 * 60_000) return cached.data;

  const session = entry.session || {};
  const [ov, st] = await Promise.all([
    fetchDoubaoOverview(session).catch(e => ({ ok: false, error: e.message })),
    fetchDoubaoCheckinStatusSafe(session),
  ]);
  let ck;
  if (st.ok && st.active) {
    if (st.checked) ck = { supported: true, state: 'done', label: '已签到', text: '今日已签到，签到额度已到账', credit: st.credit || 0 };
    else ck = { supported: true, state: 'pending', label: '待签到', text: '今日尚未签到（点击签到领取 +' + (st.credit || 200) + ' 额度）', credit: st.credit || 0 };
  } else if (st.ok && st.noTask) {
    ck = { supported: false, state: 'inactive', label: '无签到任务', text: st.message || '当前账号无每日签到任务', credit: 0 };
  } else {
    const fb = ownCheckinFallback(engine, provider, entry);
    ck = { supported: true, state: 'unknown', label: '状态待核对', text: st.error || '点击「客户端签到」拉起豆包客户端签到，完成后点「刷新」同步状态', credit: fb.state === 'done' ? fb.credit : 0 };
  }
  const batches = (ov.ok && Array.isArray(ov.batches)) ? ov.batches : [];
  const items = batches.filter(b => Number(b.remain) > 0).map(b => ({
    label: b.label || '赠送额度', remain: b.remain, expireMs: b.expireMs, unit: '额度',
  }));
  const itemsSum = round2(items.reduce((s, x) => s + Number(x.remain || 0), 0));
  const remainTotal = items.length ? itemsSum : (ov.ok ? round2(ov.totalRemain || 0) : 0);
  const data = {
    items, remainTotal, plan: ov.plan || '',
    quotaError: ov.ok ? '' : (ov.error || '豆包额度查询失败'),
    checkin: ck,
  };
  engine.oauthCache.set(ckKey, { at: Date.now(), data });
  return data;
}

function fetchDoubaoCheckinStatusSafe(session) {
  return fetchDoubaoCheckinStatus(session).catch(e => ({ ok: false, error: e.message }));
}

export async function buildOauthGroupFromLogin(engine, provider, groupKey, title, icon, extra = {}, { force = false } = {}) {
  const entries = engine.authStore.list(provider);
  const supported = extra.checkinSupported !== false;
  const accounts = [];
  const allItems = [];
  let loadError = '';

  if (entries.length) {
    const results = await Promise.all(entries.map(async entry => {
      try {
        if (provider === 'workbuddy' || provider === 'workbuddy-ai') {
          return await loadWbAccount(engine, provider, entry, provider === 'workbuddy-ai' ? 'intl' : 'cn', force);
        }
        if (provider === 'qwenwork') return await loadQwAccount(engine, provider, entry, force);
        if (provider === 'doubao-work') return await loadDbAccount(engine, provider, entry, force);
      } catch (e) {
        return { items: [], remainTotal: 0, quotaError: e.message || '加载异常', checkin: ownCheckinFallback(engine, provider, entry) };
      }
      return null;
    }));

    // WorkBuddy 过期积分必须始终标注归属账号（即使只绑定 1 个账号），多账号平台同理
    const showAcc = entries.length > 1 || provider === 'workbuddy' || provider === 'workbuddy-ai';
    entries.forEach((entry, idx) => {
      const r = results[idx] || { items: [], remainTotal: 0, quotaError: '加载失败', checkin: { supported, state: 'unknown', label: '未知', text: '' } };
      for (const it of r.items) allItems.push({ ...it, account: showAcc ? (maskSensitiveText(entry.label || '') || `账号${idx + 1}`) : '' });
      if (r.quotaError && !loadError) loadError = r.quotaError;
      const ck = { ...r.checkin, supported };
      if (!supported) { ck.label = '任务中心发放'; }
      accounts.push({
        id: entry.id,
        provider,
        name: title,
        user: maskSensitiveText(entry.label || r.label || '') || `已登录账号 ${idx + 1}`,
        plan: entry.plan || r.plan || '',
        kind: 'subscription',
        windows: [],
        remainTotal: r.remainTotal,
        quotaError: r.quotaError || '',
        checkin: ck,
      });
    });
  }

  const batchProviders = provider === 'workbuddy' || provider === 'workbuddy-ai' || provider === 'qwenwork';
  const groupUnit = provider === 'doubao-work' ? '额度' : 'credits';
  const expSummary = allItems.length
    ? buildExpirySummary(allItems, { title, unit: groupUnit, maxUpcoming: batchProviders ? 3 : 2 })
    : null;
  const expiry = expSummary && !expSummary.empty ? [expSummary] : [];
  const doneCount = accounts.filter(a => a.checkin.state === 'done').length;

  return {
    key: groupKey,
    provider,
    title,
    icon,
    kind: 'subscription',
    checkinSupported: supported,
    clientCheckinOnly: extra.clientCheckinOnly === true,
    checkinHint: extra.checkinHint || '',
    externalUrl: extra.externalUrl || '',
    loggedOut: accounts.length === 0,
    loginHint: '未登录本地缓存，仅展示通过看板官方登录流程绑定的账号。点击「登录获取信息」授权绑定后自动拉取额度。',
    accounts,
    expiry,
    error: loadError,
    summary: {
      count: accounts.length,
      checked: supported ? doneCount : 0,
      todayCredit: supported ? accounts.reduce((s, a) => s + (a.checkin.state === 'done' ? Number(a.checkin.credit || 0) : 0), 0) : 0,
    },
    actions: {
      canCheckin: supported,
      canAuto: extra.canAuto !== undefined ? Boolean(extra.canAuto) : supported,
      autoEnabled: extra.canAuto === false ? false : !!engine.config.autoCheckin.magpie,
    },
  };
}
