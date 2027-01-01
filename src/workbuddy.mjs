// WorkBuddy（国内 / 国际版）积分包批次查询：官方计费资源接口 /billing/meter/get-user-resource。
// 同一包名下包含多笔独立发放的积分（如每次签到奖励都是有效期 20 天的赠送包），
// 网关聚合窗口只给 Extra credits 汇总值，这里按官方 Accounts 明细还原每笔剩余与到期时间。
// 接口与字段参考 MIT 开源项目 magpie-workbuddy-plus（client.mjs / board.mjs）。

const SITES = {
  cn: { origin: 'https://www.workbuddy.cn', host: 'www.workbuddy.cn', bases: [
    'https://www.codebuddy.cn/billing/meter/get-user-resource',
    'https://www.codebuddy.cn/v2/billing/meter/get-user-resource',
    'https://copilot.tencent.com/v2/billing/meter/get-user-resource',
  ] },
  intl: { origin: 'https://www.workbuddy.ai', host: 'www.workbuddy.ai', bases: [
    'https://www.workbuddy.ai/billing/meter/get-user-resource',
  ] },
};

const FAR_FUTURE = 730 * 86400_000; // 上游用 2049 等占位日期表示「无固定到期」，过滤掉

function beijingMs(text) {
  if (typeof text === 'number' && Number.isFinite(text)) return text > 1e9 && text < 1e12 ? text * 1000 : text;
  const s = String(text || '').trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 1e9 && n < 1e12 ? n * 1000 : n;
  }
  const iso = s.replace(' ', 'T');
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso);
  const t = Date.parse(hasTz ? iso : `${iso}+08:00`);
  return Number.isFinite(t) ? t : 0;
}

function meterNum(...vals) {
  for (const v of vals) {
    if ((typeof v === 'number' || (typeof v === 'string' && v.trim())) && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

function round2(n) { return Math.round(n * 100) / 100; }

/** 解析官方 Accounts 行列表，返回尚未过期的积分包批次 */
export function parseWorkBuddyResources(payload, now = Date.now()) {
  const found = payload?.data?.Response?.Data ?? payload?.data?.Response ?? payload?.data ?? payload;
  const rows = Array.isArray(found?.Accounts) ? found.Accounts : [];
  const out = [];
  for (const a of rows) {
    if (!a || typeof a !== 'object') continue;
    const unit = String(a.CapacityUnit || a.OriginUnit || '').trim().toLowerCase();
    if (unit && unit !== 'credit' && unit !== 'credits') continue; // CapacityUnit 为空串时回退 OriginUnit；明确非 Credits 才排除
    const end = beijingMs(a.CycleEndTime);
    if (end && end <= now) continue; // 跳过已过期批次

    const cycleSize = meterNum(a.CycleCapacitySizePrecise, a.CycleCapacitySize);
    const cycleUsed = meterNum(a.CycleCapacityUsedPrecise, a.CycleCapacityUsed);
    let remain = meterNum(a.CycleCapacityRemainPrecise, a.CycleCapacityRemain);
    if (remain === undefined && cycleSize !== undefined && cycleUsed !== undefined) remain = Math.max(0, cycleSize - cycleUsed);
    if (remain === undefined) {
      const grantSize = meterNum(a.CapacitySizePrecise, a.CapacitySize);
      const used = meterNum(a.CapacityUsedPrecise, a.CapacityUsed);
      remain = meterNum(a.CapacityRemainPrecise, a.CapacityRemain) ?? (grantSize !== undefined && used !== undefined ? Math.max(0, grantSize - used) : 0);
    }

    const lapseCandidates = [end, beijingMs(a.DeductionEndTime), beijingMs(a.ExpiredTime)].filter(t => t > 0 && t <= now + FAR_FUTURE);
    const expireMs = lapseCandidates.length ? Math.min(...lapseCandidates) : 0;
    const rawName = String(a.PackageName || a.ProductName || '积分包').trim();
    const shortName = rawName.replace(/^Buddy\s*AI\s*个人/, '').trim() || rawName;

    out.push({
      name: rawName,
      label: shortName,
      remain: round2(remain),
      size: round2(cycleSize ?? meterNum(a.CapacitySizePrecise, a.CapacitySize) ?? 0),
      expireMs: expireMs || null,
    });
  }
  return out;
}

export async function fetchWorkBuddyPackages(auth, realm = 'cn', { fetchImpl = fetch, now = Date.now() } = {}) {
  if (!auth?.access) return { ok: false, error: '缺少 WorkBuddy 登录凭证' };
  const site = SITES[realm] || SITES.cn;
  const headers = {
    Authorization: `Bearer ${auth.access}`,
    'X-User-Id': String(auth.uid || auth.accountId || ''),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    Origin: site.origin,
    Referer: `${site.origin}/profile/growth-center`,
    'X-Domain': auth.domain || site.host,
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': '5.9.3',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': `WorkBuddy/5.9.3 ${realm === 'intl' ? 'workbuddy-ai' : 'WorkBuddy'}/5.9.3 CLI/2.165.0`,
    ...(auth.enterpriseId ? { 'X-Enterprise-Id': auth.enterpriseId, 'X-Tenant-Id': auth.enterpriseId } : { 'X-No-Enterprise-Id': '1' }),
  };

  let lastError = '查询失败';
  let authInvalid = false;
  let lastStatus = 0;
  for (const url of site.bases) {
    try {
      const r = await fetchImpl(url, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(12000) });
      lastStatus = r.status;
      if (r.status === 401 || r.status === 403) authInvalid = true;
      const text = await r.text();
      let j = null;
      try { j = JSON.parse(text); } catch {}
      if (r.ok && j && (j.code === 0 || j.code === undefined) && j.data) {
        return { ok: true, packages: parseWorkBuddyResources(j, now) };
      }
      lastError = `HTTP ${r.status} ${j?.msg || j?.message || ''}`.trim();
    } catch (e) {
      lastError = e?.name === 'TimeoutError' ? 'WorkBuddy 积分包查询超时' : (e?.message || '连接失败');
    }
  }
  return { ok: false, error: lastError, authInvalid, status: lastStatus };
}
