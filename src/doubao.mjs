// 豆包工作（Doubao Work）官方额度与「天天领额度」签到接口
// 活动组：pc_incentive_task_mvp_v3
// 关键经验（实测）：
// - 活动接口必须使用 PC 客户端/桌面参数（aid=497858, web_platform=desktop），网页参数下 launch 不下发活动码。
// - 签到领取官方接口为 POST /alice/ug/campaign/landing/checkin，body { scene: 'pc_incentive_task_mvp_v3' }。
// - 错误码：710012001 Cookie 失效；710010702 官方判定该账号无今日签到领取资格（常见于未开通 PC 活动的小号/非目标账号）。
// - 额度明细在 overview 的 incentive_quota_entitlements（含 total_amount / used_amount / end_time），
//   汇总剩余量在 quota_balance_overview.total_remaining_amount。

const GROUP_DEFAULT = 'pc_incentive_task_mvp_v3';
const LOGIN_INVALID = 710012001;
const NO_ACTIVITY = 710010702;

const BASE_Q = {
  version_code: '20800', language: 'zh', device_platform: 'web', doubao_device_platform: 'web',
  os: '', pkg_type: 'release_version', device_id: '', pc_version: '2.41.16', doubao_pc_version: '5.78.16',
  region: '', sys_region: '', samantha_web: '1', web_platform: 'desktop', 'use-olympus-account': '1',
};

const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.7727.149 Safari/537.36';

function numAmount(v) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}
function round2(n) { return Math.round(n * 100) / 100; }

export function cookieVal(cookieHeader, name) {
  for (const part of String(cookieHeader || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

export function extractDoubaoSession(auth) {
  if (!auth) return null;
  let s = auth.session;
  if (!s && typeof auth.refresh === 'string' && auth.refresh.trim().startsWith('{')) {
    try { s = JSON.parse(auth.refresh)?.session; } catch {}
  }
  return s && typeof s.cookieHeader === 'string' && s.cookieHeader.trim() ? s : null;
}

function buildUrl(pathname, aid, session) {
  const u = new URL(pathname, 'https://www.doubao.com');
  const q = { ...BASE_Q, aid: String(aid || '497858'), real_aid: String(aid || '497858') };
  const webId = cookieVal(session?.cookieHeader, 's_v_web_id') || cookieVal(session?.cookieHeader, 'web_id');
  if (webId) { q.web_id = webId; q.tea_uuid = webId; }
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, String(v ?? ''));
  return u.href;
}

async function doubaoPost(session, pathname, body = {}, { aid = '497858', activityReferer = true, timeoutMs = 20000 } = {}) {
  const r = await fetch(buildUrl(pathname, aid, session), {
    method: 'POST',
    redirect: 'error',
    headers: {
      Cookie: session.cookieHeader,
      Origin: 'https://www.doubao.com',
      Referer: activityReferer ? 'https://www.doubao.com/pc/agent-explore' : 'https://www.doubao.com/chat/',
      'Agw-Js-Conv': 'str',
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'User-Agent': UA_PC,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => null);
  const code = Number(j?.code ?? -1);
  return { httpOk: r.ok, status: r.status, json: j, code };
}

/** 解析 overview 的 incentive_quota_entitlements：只统计仍有剩余且未过期的批次 */
export function parseDoubaoOverview(payload, now = Date.now()) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : (payload || {});
  const list = Array.isArray(data.incentive_quota_entitlements)
    ? data.incentive_quota_entitlements
    : (Array.isArray(data.quota_balance_overview?.top_items) ? data.quota_balance_overview.top_items : []);
  const out = [];
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    let endMs = Number(row.end_time) || 0;
    if (endMs > 0 && endMs < 1e12) endMs *= 1000;
    if (endMs && endMs <= now) continue; // 已过期批次跳过
    const total = numAmount(row.total_amount);
    const used = numAmount(row.used_amount);
    const hasRemain = row.remain_amount !== undefined && row.remain_amount !== null && String(row.remain_amount).trim() !== '';
    const remain = hasRemain ? round2(numAmount(row.remain_amount)) : round2(Math.max(0, total - used));
    const label = String(row.display?.title || row.display_name || row.display?.product_name || '赠送额度').trim() || '赠送额度';
    out.push({ label, remain, total: round2(total), used: round2(used), expireMs: endMs || null, unit: '额度' });
  }
  return out;
}

export async function fetchDoubaoOverview(session) {
  if (!session?.cookieHeader) return { ok: false, error: '缺少豆包 Cookie 会话' };
  try {
    const r = await fetch(buildUrl('/alice/commerce/sale/subscription/overview/', '1044603', session), {
      method: 'POST',
      redirect: 'error',
      headers: {
        Cookie: session.cookieHeader,
        Origin: 'https://www.doubao.com',
        Referer: 'https://www.doubao.com/chat/',
        'Agw-Js-Conv': 'str',
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': UA_PC,
      },
      body: JSON.stringify({ product_line: 'membership' }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => null);
    if (r.ok && j && Number(j.code ?? 0) === 0 && j.data) {
      const d = j.data;
      const batches = parseDoubaoOverview(j);
      const totalRemain = round2(numAmount(d.quota_balance_overview?.total_remaining_amount ?? batches.reduce((s, b) => s + b.remain, 0)));
      const plan = String(d.current_subscription?.display?.short_name || d.current_subscription?.display?.product_name || '').trim();
      return { ok: true, batches, totalRemain, plan };
    }
    return { ok: false, error: `豆包额度接口返回异常（HTTP ${r.status}, code=${j?.code}）` };
  } catch (e) {
    return { ok: false, error: e?.message || '豆包接口连接失败' };
  }
}

/** 查询豆包每日签到活动状态 */
export async function fetchDoubaoCheckinStatus(session) {
  if (!session?.cookieHeader) return { ok: false, error: '未登录豆包工作' };
  try {
    const l = await doubaoPost(session, '/alice/user/launch', {});
    if (Number(l.json?.code) === LOGIN_INVALID) return { ok: false, error: '豆包登录已过期，请重新扫码登录' };
    const group = l.json?.data?.ug_campaign_info?.campaign_group_code || GROUP_DEFAULT;
    const d = await doubaoPost(session, '/alice/ug/campaign/v3/detail/', { campaign_group_code: group });
    if (!d.httpOk || !d.json) return { ok: false, error: `豆包任务面板请求失败（HTTP ${d.status}）` };
    if (d.code === LOGIN_INVALID) return { ok: false, error: '豆包登录已过期，请重新扫码登录' };
    if (d.code !== 0) return { ok: false, error: d.json?.message || d.json?.msg || `任务面板返回异常（code ${d.code}）` };

    const tasks = Array.isArray(d.json?.data?.tasks) ? d.json.data.tasks : [];
    const task = tasks.find(t => t?.task_kind === 'daily_signin') || null;
    const totalAmount = numAmount(d.json?.data?.progress?.total_amount);
    if (!task) {
      return { ok: true, active: false, checked: false, group, totalAmount, noTask: true, message: '当前账号无「每日签到」任务（工作版/飞书企业号不含此玩法）' };
    }
    const c = task.daily_checkin || {};
    return {
      ok: true, active: true,
      checked: c.checked_in_today === true,
      credit: numAmount(c.reward?.reward_amount) || 200,
      continuousDays: numAmount(c.continuous_days),
      totalAmount, group,
    };
  } catch (e) {
    return { ok: false, error: e?.message || '查询签到活动失败' };
  }
}

/** 执行豆包每日签到（官方 landing/checkin 接口，服务端幂等） */
export async function runDoubaoDailyCheckin(session) {
  const st = await fetchDoubaoCheckinStatus(session);
  if (!st.ok) return { outcome: 'failed', ok: false, retryable: true, message: st.error || '查询签到活动失败' };
  if (!st.active) return { outcome: 'inactive', ok: false, retryable: false, message: st.message || '当前账号无每日签到活动' };
  if (st.checked) return { outcome: 'done', ok: true, retryable: false, message: '今日已签到，签到额度已到账', credit: st.credit || 0 };

  try {
    const c = await doubaoPost(session, '/alice/ug/campaign/landing/checkin', { scene: st.group || GROUP_DEFAULT });
    if (c.code === LOGIN_INVALID) return { outcome: 'auth_failed', ok: false, retryable: false, message: '豆包登录已过期，请重新扫码登录' };
    if (c.code === NO_ACTIVITY) {
      return { outcome: 'no_qualification', ok: false, retryable: false, message: '官方判定当前账号无今日签到领取资格（代码 710010702，常见于未开通 PC 活动资格的小号），可换绑常用豆包主账号' };
    }
    const d = c.json?.data || {};
    const again = await fetchDoubaoCheckinStatus(session).catch(() => null);
    if (again?.ok && again.checked) {
      const credit = numAmount(d.reward_amount) || numAmount(again.credit) || numAmount(st.credit || 0);
      const outcome = d.idempotent === true ? 'done' : 'claimed';
      const message = outcome === 'done' ? '今日已签到，签到额度已到账' : `签到成功，+${credit} 额度已发放`;
      return { outcome, ok: true, retryable: false, message, credit };
    }
    if (c.code !== 0 || c.json?.data?.biz_error) {
      const bizMsg = c.json?.data?.biz_error?.message;
      const msg = bizMsg || c.json?.message || c.json?.msg || `签到失败（code ${c.code}）`;
      return { outcome: 'failed', ok: false, retryable: true, message: msg };
    }
    // code=0 但状态复核未确认已签到：绝不虚报成功或编造奖励金额，交由调度器稍后重试核对
    return { outcome: 'unconfirmed', ok: false, retryable: true, message: '签到请求已提交，但官方状态复核暂未确认到账，稍后重试核对' };
  } catch (e) {
    return { outcome: 'failed', ok: false, retryable: true, message: e?.message || '签到请求异常' };
  }
}

/** 读取豆包账号稳定身份（uid + 昵称）；uid 不可得时返回空串由调用方降级处理 */
export async function fetchDoubaoAccountIdentity(session) {
  try {
    const l = await doubaoPost(session, '/alice/user/launch', {});
    const u = l.json?.data?.user_info || l.json?.data?.user || {};
    const uid = u.user_id_str || u.user_id || u.uid || u.id || '';
    const name = u.name || u.nickname || u.screen_name || u.user_name || '';
    if (name || uid) return { uid: String(uid || ''), name: name ? String(name).trim() : '' };
  } catch {}
  try {
    const r = await fetch('https://www.doubao.com/passport/web/account/info/?aid=582478', {
      headers: { Cookie: session.cookieHeader, Accept: 'application/json', 'User-Agent': UA_PC },
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => null);
    const d = j?.data || {};
    const uid = d.user_id_str || d.user_id || d.uid || d.id || '';
    const name = d.name || d.nickname || d.screen_name || '';
    if (uid || name) return { uid: String(uid || ''), name: String(name || '').trim() };
  } catch {}
  const sid = cookieVal(session.cookieHeader, 'sessionid') || '';
  return { uid: '', name: sid ? `豆包账号 ·${sid.slice(-4)}` : '豆包工作账号' };
}

/** 读取豆包账号昵称（尽力而为，失败回退默认名） */
export async function fetchDoubaoAccountName(session) {
  return (await fetchDoubaoAccountIdentity(session)).name;
}
