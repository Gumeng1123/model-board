// QwenWork（千问办公）官方钱包批次接口：/api/v1/adapter/user/wallets
// Magpie 网关把余额合并成单一数字并挂到月度刷新日（next_refresh_date），
// 而官方 active_wallets.wallets 中每一笔积分发放都有自己的 balance 与 valid_to。

function round2(n) { return Math.round(n * 100) / 100; }

function parseTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  const s = String(v || '').trim();
  if (!s) return 0;
  const hasTz = /Z$|[+-]\d{2}:?\d{2}$/.test(s);
  const t = Date.parse(hasTz ? s : s.replace(' ', 'T') + '+08:00');
  return Number.isFinite(t) ? t : 0;
}

function unwrap(v) { return v?.data && typeof v.data === 'object' && !Array.isArray(v.data) ? v.data : (v || {}); }

/**
 * @param {object|null} ctxPayload account-context 响应
 * @param {number} now 当前毫秒时间
 * @param {boolean} ctxAvailable account-context 是否成功返回；false 时不猜测类别，统一标「积分批次」
 */
export function parseQwenWorkWallets(walletsPayload, ctxPayload = null, now = Date.now(), ctxAvailable = true) {
  const d = unwrap(walletsPayload);
  const list = d.active_wallets?.wallets || d.activeWallets?.wallets;
  if (!Array.isArray(list)) throw new Error('QwenWork 钱包接口缺少 active_wallets.wallets 列表');

  let refreshMs = 0;
  if (ctxAvailable && ctxPayload) {
    const ctx = unwrap(ctxPayload);
    const ref = ctx.plan?.next_refresh_date || ctx.plan?.next_due_date;
    if (ref) refreshMs = parseTime(ref);
  }

  const out = [];
  for (const w of list) {
    if (!w || typeof w !== 'object') continue;
    const balance = Number(w.balance);
    if (!Number.isFinite(balance) || balance <= 0) continue;
    const expireMs = parseTime(w.valid_to ?? w.validTo);
    if (expireMs && expireMs <= now) continue; // 跳过已过期批次
    let label = '积分批次';
    if (ctxAvailable) {
      const isMonthly = refreshMs && expireMs && Math.abs(expireMs - refreshMs) < 120_000;
      label = isMonthly ? '月度套餐额度' : '任务/活动赠送积分';
    }
    out.push({
      label,
      remain: round2(balance),
      expireMs: expireMs || null,
      unit: 'credits',
    });
  }
  return out;
}

export async function fetchQwenWorkLots(auth, { fetchImpl = fetch } = {}) {
  const token = auth?.deviceToken || auth?.access;
  if (!token) return { ok: false, error: '缺少 QwenWork 登录凭证' };
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'QwenWork/1.1.59',
    'X-Client-Type': '6',
  };
  const base = 'https://gateway.qwenwork.cn';
  try {
    const [ctxRes, walletRes] = await Promise.all([
      fetchImpl(`${base}/api/v1/adapter/user/account-context?include=user,plan,quota`, { headers, signal: AbortSignal.timeout(15000) }),
      fetchImpl(`${base}/api/v1/adapter/user/wallets`, { headers, signal: AbortSignal.timeout(15000) }),
    ]);
    const ctxJson = ctxRes.ok ? await ctxRes.json().catch(() => null) : null;
    const walletJson = walletRes.ok ? await walletRes.json().catch(() => null) : null;
    if (!walletRes.ok || !walletJson || (walletJson.code !== undefined && walletJson.code !== 'ok' && walletJson.code !== 0)) {
      return { ok: false, error: `QwenWork 钱包查询失败（HTTP ${walletRes.status}）` };
    }
    const ctxOk = Boolean(ctxRes.ok && ctxJson && (ctxJson.code === undefined || ctxJson.code === 'ok' || ctxJson.code === 0));
    const lots = parseQwenWorkWallets(walletJson, ctxOk ? ctxJson : null, Date.now(), ctxOk);
    const ctx = ctxOk ? (ctxJson?.data && typeof ctxJson.data === 'object' ? ctxJson.data : ctxJson) : {};
    const u = ctx.user || {};
    const userName = u.nickname || u.name || u.username || u.email || u.mobile || '';
    const userId = String(u.id || u.user_id || u.userId || u.uid || u.email || u.mobile || u.username || '').trim();
    const plan = ctx.plan?.name || ctx.plan?.title || ctx.plan?.plan_name || ctx.plan?.level_name || '';
    return {
      ok: true,
      lots,
      userName,
      userId,
      plan,
      contextError: ctxOk ? '' : '账户套餐信息接口未成功返回，批次类别暂标为积分批次',
    };
  } catch (e) {
    return { ok: false, error: e?.message || 'QwenWork 接口连接失败' };
  }
}
