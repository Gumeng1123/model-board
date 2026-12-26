// 到期批次归并：与前端 render.js 和 smoke 测试契约一致（nearest / upcoming / allBatches / earliest / zeroBeforeNearest）
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

function validNum(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toMs(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? (v > 1e9 && v < 1e12 ? v * 1000 : v) : 0;
  const s = String(v).trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return toMs(Number(s));
  const iso = s.includes(' ') ? s.replace(' ', 'T') : s;
  const t = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}+08:00`);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function normUnit(u) {
  return String(u || '').trim().toLowerCase();
}

function pad2(n) { return String(n).padStart(2, '0'); }

function bucketLabel(ms, dateOnly) {
  const d = new Date(ms);
  const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return dateOnly ? day : `${day} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 到期汇总：
 * - 正余额未过期项参与 nearest / allBatches / totalRemain；0 余额项仅用于 earliest / zeroBeforeNearest 提示
 * - expireMs > 0 且 <= now 的已过期项一律排除出可用/未知，单独输出 expired / expiredTotal
 * - 无到期时间（expireMs <= 0）的正余额项进入 unknown / unknownTotal（也包含在 totalRemain 中）
 * - 逐项单位校验：与目标 unit 不一致（不区分大小写比较）的条目拒绝混加并计入 unitMismatchCount / excludedUnits
 */
export function buildExpirySummary(items, options = {}) {
  const { title = '到期明细', unit = '', maxUpcoming = 3 } = options;
  const now = options.now != null ? Number(options.now) : Date.now();
  const raw = Array.isArray(items) ? items : [];
  const expectedUnit = String(unit || '').trim() || String(raw.find(it => String(it?.unit || '').trim())?.unit || '').trim();
  const expectedNorm = normUnit(expectedUnit);
  const rejectedUnits = new Set();
  let unitMismatchCount = 0;

  const valid = [];
  for (const it of raw) {
    if (!it) continue;
    const remain = validNum(it.remain);
    if (remain === null || remain < 0) continue;
    const itemUnit = String(it.unit || '').trim();
    const itemNorm = normUnit(itemUnit);
    if (expectedNorm && itemNorm && itemNorm !== expectedNorm) {
      unitMismatchCount++;
      rejectedUnits.add(itemUnit);
      continue;
    }
    valid.push({
      label: String(it.label || '批次'),
      account: String(it.account || ''),
      source: String(it.source || it.label || '批次'),
      amount: round2(remain),
      expireMs: toMs(it.expireMs),
      dateOnly: Boolean(it.dateOnly),
      unit: itemUnit || expectedUnit,
    });
  }

  const isExpired = it => it.expireMs > 0 && it.expireMs <= now;
  const expiredItems = valid.filter(it => it.expireMs > 0 && isExpired(it) && it.amount > 0);
  const nonExpired = valid.filter(it => !isExpired(it));
  const positiveFuture = nonExpired.filter(it => it.expireMs > now && it.amount > 0);
  const unknownItems = nonExpired.filter(it => !(it.expireMs > 0) && it.amount > 0);

  // 正余额未来批次分组（nearest / upcoming / allBatches）
  const posGroupsMap = new Map();
  for (const it of positiveFuture) {
    const key = it.dateOnly ? bucketLabel(it.expireMs, true) : String(it.expireMs);
    if (!posGroupsMap.has(key)) {
      posGroupsMap.set(key, {
        expireMs: it.expireMs, dateOnly: it.dateOnly, label: bucketLabel(it.expireMs, it.dateOnly),
        daysLeft: Math.max(0, Math.ceil((it.expireMs - now) / 86400000)), amount: 0, unit: it.unit, items: [],
      });
    }
    const g = posGroupsMap.get(key);
    g.amount = round2(g.amount + it.amount);
    g.items.push({ label: it.label, account: it.account, source: it.source, amount: it.amount });
  }
  const allBatches = Array.from(posGroupsMap.values())
    .sort((a, b) => a.expireMs - b.expireMs || String(a.label).localeCompare(String(b.label)));

  // 含 0 余额非过期未来项的时间桶（earliest / zeroBeforeNearest）
  const zeroFuture = nonExpired.filter(it => it.expireMs > now && it.amount === 0);
  const allTimeMap = new Map(posGroupsMap);
  for (const it of zeroFuture) {
    const key = it.dateOnly ? bucketLabel(it.expireMs, true) : String(it.expireMs);
    if (allTimeMap.has(key)) continue;
    allTimeMap.set(key, {
      expireMs: it.expireMs, dateOnly: it.dateOnly, label: bucketLabel(it.expireMs, it.dateOnly),
      daysLeft: Math.max(0, Math.ceil((it.expireMs - now) / 86400000)), amount: 0, unit: it.unit,
      items: [{ label: it.label, account: it.account, source: it.source, amount: 0 }],
    });
  }
  const allTimeBatches = Array.from(allTimeMap.values()).sort((a, b) => a.expireMs - b.expireMs || String(a.label).localeCompare(String(b.label)));
  const nearest = allBatches[0] || null;
  const earliest = allTimeBatches[0] || nearest;
  const zeroBeforeNearest = (earliest && (!nearest || earliest.expireMs < nearest.expireMs)) ? earliest : null;

  const upcoming = allBatches.slice(1, 1 + maxUpcoming);
  const rest = allBatches.slice(1 + maxUpcoming);
  const restCount = rest.length;
  const restTotal = round2(rest.reduce((s, g) => s + g.amount, 0));
  const futureTotal = round2(positiveFuture.reduce((s, x) => s + x.amount, 0));
  const unknownTotal = round2(unknownItems.reduce((s, x) => s + x.amount, 0));
  const totalRemain = round2(futureTotal + unknownTotal);
  const unknown = unknownItems.map(x => ({ label: x.label, account: x.account, source: x.source, amount: x.amount, expireMs: 0, unit: x.unit }));
  const expiredTotal = round2(expiredItems.reduce((s, x) => s + x.amount, 0));
  const expired = expiredItems.map(x => ({ label: x.label, account: x.account, amount: x.amount, expireMs: x.expireMs, unit: x.unit }));
  const useUnit = expectedUnit || valid.find(x => x.unit)?.unit || '额度';

  return {
    title, unit: useUnit, now,
    totalRemain,
    nearest,
    earliest,
    zeroBeforeNearest,
    upcoming,
    allBatches,
    restCount,
    restTotal,
    futureTotal,
    unknown,
    unknownTotal,
    expired,
    expiredTotal,
    expiredCount: expired.length,
    empty: totalRemain <= 0 && allTimeBatches.length === 0,
    unitMismatchCount,
    excludedUnits: Array.from(rejectedUnits),
    buckets: [...allBatches.map(b => ({ dateMs: b.expireMs, dayKey: bucketLabel(b.expireMs, true), dayLabel: b.dateOnly ? b.label : b.label.slice(0, 10), amount: b.amount, items: b.items }))],
  };
}
