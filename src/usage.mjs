// 积分 / Tokens 消耗统计：基于本地余额快照差分（无需额外上游账单接口），按批次区分「消耗 / 新增发放 / 过期清零」。
// 每小时分桶持久化到 dataDir/usage.json；查询失败或陈旧缓存的账号跳过采样且不推进基线时间，避免把掉线/过期误算成消耗。

const HOUR = 3600_000;
const DAY = 86400_000;
const MIN_SAMPLE_GAP_MS = 15_000;   // 15 秒内的重复快照不推进基线，累积到下一次差分
const HISTORY_KEEP_DAYS = 14;       // 小时桶保留 14 天（前端展示近 24 小时与近 7 天日均）
const LAST_KEEP_MS = 48 * HOUR;     // 超过 48 小时未再出现的账号序列清理其基线

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const round4 = n => Math.round((Number(n) || 0) * 10000) / 10000;
const pad2 = n => String(n).padStart(2, '0');
function hourStart(ms) { const d = new Date(ms); d.setMinutes(0, 0, 0); return d.getTime(); }
const dayStart = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

const PLAT_NAMES = { workbuddy: 'WB 国内', 'workbuddy-ai': 'WB AI', qwenwork: '千问办公', 'doubao-work': '豆包工作', scnet: 'SCNet', mass: '蚂蚁 Mass' };

export function unitKindOf(u) {
  return /token/i.test(String(u || '')) ? 'tokens' : 'credits';
}

export function createEmptyUsageStore(now = Date.now()) {
  return { version: 1, createdAt: now || 0, last: {}, hours: {} };
}

function addBatch(series, batchKey, remain, expireMs, label) {
  const amt = Number(remain);
  if (!Number.isFinite(amt) || amt <= 0) return;
  const r = round4(amt);
  const prev = series.items[batchKey];
  if (prev) prev.r = round4(prev.r + r);
  else series.items[batchKey] = { r, e: Number(expireMs) > 0 ? Number(expireMs) : 0, l: String(label || '额度') };
}

function getSeries(map, sKey, meta) {
  let s = map.get(sKey);
  if (!s) {
    s = { s: sKey, ...meta, items: {} };
    map.set(sKey, s);
  }
  return s;
}

/** 从当前快照 groups 提取「健康可追踪」的批次余额序列；key 按系列（平台+账号+单位）隔离 */
export function extractHealthySeries(groups) {
  const map = new Map();

  for (const g of Array.isArray(groups) ? groups : []) {
    if (!g || !g.key) continue;

    if (g.key === 'workbuddy' || g.key === 'workbuddy-ai' || g.key === 'qwenwork' || g.key === 'doubao-work') {
      const accList = Array.isArray(g.accounts) ? g.accounts : [];
      if (!accList.length) continue;
      const badUsers = new Set(accList.filter(a => a.quotaError).map(a => String(a.user || '').trim()));
      const singleUser = accList.length === 1 ? String(accList[0].user || '').trim() : '';
      const pn = PLAT_NAMES[g.key] || g.title || g.key;
      const seenAcc = new Set();

      for (const e of Array.isArray(g.expiry) ? g.expiry : []) {
        if (!e || e.empty) continue;
        const eUnit = e.unit || 'credits';
        const collect = (it, expireMs) => {
          const a = String(it?.account || singleUser || '').trim();
          if (badUsers.has(a)) return; // 该账号本次额度查询失败，跳过采样
          if (badUsers.size && badUsers.size >= accList.length) return;
          const uk = unitKindOf(it?.unit || eUnit);
          const sKey = `${g.key}|${a}|${uk}`;
          seenAcc.add(`${a}|${uk}`);
          const ser = getSeries(map, sKey, { p: g.key, pn, a, u: uk });
          addBatch(ser, `${it?.label || '批次'}|${Number(expireMs) || 0}`, it?.amount, expireMs, it?.label);
        };
        for (const b of e.allBatches || []) for (const it of b.items || []) collect(it, b.expireMs);
        for (const it of e.unknown || []) collect(it, 0);
      }

      // 无批次明细但有账号总余额时的回退（如豆包批次为空但接口给了 totalRemain）
      for (const acc of accList) {
        const user = String(acc.user || '').trim();
        if (badUsers.has(user) || (acc.quotaError)) continue;
        const rem = Number(acc.remainTotal) || 0;
        if (rem <= 0) continue;
        const uk = unitKindOf(g.expiry?.[0]?.unit || (g.key === 'doubao-work' ? '额度' : 'credits'));
        if (seenAcc.has(`${user}|${uk}`)) continue;
        const sKey = `${g.key}|${user}|${uk}`;
        const ser = getSeries(map, sKey, { p: g.key, pn, a: user, u: uk });
        addBatch(ser, 'account-total|0', rem, 0, '账号余额');
      }
    } else if (g.key === 'scnet') {
      const st = g.scnetState;
      if (!st?.bound || st.error || !st.credits) continue;
      const a = String(st.user?.userName || '').trim();
      const tokSer = getSeries(map, `scnet|${a}|tokens`, { p: 'scnet', pn: 'SCNet Tokens', a, u: 'tokens' });
      for (const pk of st.credits.packs || []) {
        const bal = Number(pk.balance) || 0;
        if (bal <= 0) continue;
        addBatch(tokSer, `pack|${pk.id || `${pk.model}|${pk.expireMs || 0}`}`, bal, pk.expireMs, pk.model);
      }
      const planSer = getSeries(map, `scnet|${a}|credits`, { p: 'scnet', pn: 'SCNet 套餐', a, u: 'credits' });
      for (const tp of st.tokenPlans || []) {
        if (!tp || !tp.active) continue;
        addBatch(planSer, `tp|${tp.code || tp.name}`, tp.remainAmount, tp.expireMs, tp.name);
      }
    } else if (g.key === 'mass') {
      const st = g.massState;
      if (!st?.bound || st.stale || st.sessionError || !st.credits) continue;
      const a = String(st.user?.loginName || '').trim();
      const ser = getSeries(map, `mass|${a}|credits`, { p: 'mass', pn: '蚂蚁 Mass', a, u: 'credits' });
      for (const pl of st.credits.plans || []) {
        if (!pl || !pl.active) continue;
        addBatch(ser, `plan|${pl.id || `${pl.name}|${pl.expireMs || 0}`}`, pl.remainAmount, pl.expireMs, pl.name);
      }
    }
  }
  return map;
}

/** 两帧批次差分：同批次余额下降=消耗；提前消失且未到期=消耗；到期时间已过才消失=过期清零；新出现批次不计负消耗 */
export function diffBatchItems(prevItems, curItems, t1) {
  let consumed = 0, expired = 0;
  for (const [k, it] of Object.entries(curItems || {})) {
    const p = prevItems?.[k];
    if (!p) continue;
    const d = (Number(p.r) || 0) - (Number(it.r) || 0);
    if (d > 0.004) consumed += d;
  }
  for (const [k, p] of Object.entries(prevItems || {})) {
    if (Object.prototype.hasOwnProperty.call(curItems || {}, k)) continue;
    const amt = Number(p.r) || 0;
    if (amt <= 0) continue;
    if (Number(p.e) > 0 && Number(p.e) <= t1) expired += amt;
    else consumed += amt;
  }
  return { consumed: round4(consumed), expired: round4(expired) };
}

/** 把 [t0, t1] 区间的消耗按时间重叠比例拆分到各小时桶（跨整点/跨午夜自动归属正确的小时与日期） */
function addDeltaToHours(hoursMap, ser, t0, t1, consumed, expired) {
  const dt = t1 - t0;
  if (dt <= 0 || (consumed <= 0 && expired <= 0)) return;
  for (let h = hourStart(t0); h < t1; h += HOUR) {
    const overlap = Math.max(0, Math.min(t1, h + HOUR) - Math.max(t0, h));
    if (overlap <= 0) continue;
    const frac = overlap / dt;
    const key = `${h}|${ser.s}`;
    const cell = hoursMap[key] || (hoursMap[key] = { h, s: ser.s, p: ser.p, pn: ser.pn, a: ser.a || '', u: ser.u, c: 0, x: 0 });
    cell.c = round4(cell.c + consumed * frac);
    cell.x = round4(cell.x + expired * frac);
  }
}

/** 记录一次采样并更新小时桶；返回是否产生需要落盘的变更 */
export function recordUsageSample(store, groups, now = Date.now()) {
  if (!store || typeof store !== 'object') return { changed: false, consumptionFound: false };
  if (!store.last || typeof store.last !== 'object') store.last = {};
  if (!store.hours || typeof store.hours !== 'object') store.hours = {};

  const cur = extractHealthySeries(groups);
  let changed = false, consumptionFound = false;

  for (const [sKey, ser] of cur) {
    if (!store.createdAt) store.createdAt = now;
    const prev = store.last[sKey];
    if (!prev) {
      store.last[sKey] = { at: now, p: ser.p, pn: ser.pn, a: ser.a, u: ser.u, items: ser.items };
      changed = true;
      continue;
    }
    const dt = now - Number(prev.at || 0);
    if (dt < MIN_SAMPLE_GAP_MS) continue; // 太密的采样不推进基线，差额留给下次
    const { consumed, expired } = diffBatchItems(prev.items, ser.items, now);
    addDeltaToHours(store.hours, ser, Number(prev.at), now, consumed, expired);
    store.last[sKey] = { at: now, p: ser.p, pn: ser.pn, a: ser.a, u: ser.u, items: ser.items };
    if (consumed > 0 || expired > 0) consumptionFound = true;
    changed = true;
  }

  const minHour = hourStart(now - HISTORY_KEEP_DAYS * DAY);
  for (const [k, v] of Object.entries(store.hours)) {
    if (!v || Number(v.h) < minHour) { delete store.hours[k]; changed = true; }
  }
  for (const [k, v] of Object.entries(store.last)) {
    if (!cur.has(k) && now - Number(v?.at || 0) > LAST_KEEP_MS) { delete store.last[k]; changed = true; }
  }
  return { changed, consumptionFound };
}

function emptyTotals() { return { credits: 0, tokens: 0, expired: 0 }; }

function sumBuckets(list, pred) {
  const out = emptyTotals();
  for (const b of list) {
    if (!pred(b)) continue;
    if (b.u === 'tokens') out.tokens += Number(b.c) || 0;
    else out.credits += Number(b.c) || 0;
    out.expired += Number(b.x) || 0;
  }
  out.credits = round2(out.credits);
  out.tokens = round2(out.tokens);
  out.expired = round2(out.expired);
  return out;
}

/** 生成前端快照使用的消耗汇总（纯函数，不改 store） */
export function buildUsageSummary(store, now = Date.now()) {
  const hours = store && store.hours && typeof store.hours === 'object' ? Object.values(store.hours) : [];
  const createdAt = Number(store?.createdAt || 0);
  const t0 = dayStart(now);
  const y0 = t0 - DAY;
  const curH0 = hourStart(now);
  const prevH0 = curH0 - HOUR;

  // 近 N 个完整自然日日均：只统计「追踪已开始过的完整日」（昨天往前最多 7 天）
  let validDays = 0;
  const dailyTotals = [];
  for (let i = 1; i <= 7; i++) {
    const ds = t0 - i * DAY;
    const de = ds + DAY;
    if (createdAt && (ds < createdAt || de <= createdAt)) continue; // 非完整追踪日（含追踪开始当天的半天）不计入日均分母
    const sum = sumBuckets(hours, b => b.h >= ds && b.h < de);
    dailyTotals.push(sum);
    validDays++;
  }
  const avgSum = emptyTotals();
  if (validDays > 0) {
    for (const s of dailyTotals) {
      avgSum.credits += s.credits / validDays;
      avgSum.tokens += s.tokens / validDays;
      avgSum.expired += s.expired / validDays;
    }
  }

  const curHour = sumBuckets(hours, b => b.h >= curH0 && b.h < curH0 + HOUR);
  const prevHour = sumBuckets(hours, b => b.h >= prevH0 && b.h < prevH0 + HOUR);
  const today = sumBuckets(hours, b => b.h >= t0 && b.h < t0 + DAY);
  const yesterday = sumBuckets(hours, b => b.h >= y0 && b.h < t0);

  // 近 24 小时逐小时序列（含当前小时）
  const hourly24 = [];
  for (let i = 23; i >= 0; i--) {
    const h = curH0 - i * HOUR;
    const s = sumBuckets(hours, b => b.h >= h && b.h < h + HOUR);
    const d = new Date(h);
    hourly24.push({ h, label: pad2(d.getHours()) + ':00', cred: s.credits, tok: s.tokens, exp: s.expired, isCurrent: i === 0 });
  }

  // 平台/账号维度行
  const seriesKeys = new Set();
  for (const b of hours) seriesKeys.add(b.s);
  for (const [k, v] of Object.entries(store?.last || {})) {
    if (v && Number(v.at || 0) >= now - LAST_KEEP_MS) seriesKeys.add(k);
  }
  const rowMetrics = (sKey, pred) => {
    let c = 0, x = 0, u = '';
    for (const b of hours) {
      if (b.s !== sKey || !pred(b)) continue;
      c += Number(b.c) || 0;
      x += Number(b.x) || 0;
      u = b.u;
    }
    return { c: round2(c), x: round2(x), u };
  };
  const metaOf = sKey => {
    const last = store?.last?.[sKey];
    if (last) return { platKey: last.p, platName: last.pn, account: last.a || '', unit: last.u };
    const hit = hours.find(b => b.s === sKey);
    return hit ? { platKey: hit.p, platName: hit.pn, account: hit.a || '', unit: hit.u } : { platKey: '', platName: sKey, account: '', unit: 'credits' };
  };
  const rows = [];
  for (const sKey of seriesKeys) {
    const m = metaOf(sKey);
    const r = (() => {
      const ch = rowMetrics(sKey, b => b.h >= curH0 && b.h < curH0 + HOUR);
      const ph = rowMetrics(sKey, b => b.h >= prevH0 && b.h < prevH0 + HOUR);
      const td = rowMetrics(sKey, b => b.h >= t0 && b.h < t0 + DAY);
      const yd = rowMetrics(sKey, b => b.h >= y0 && b.h < t0);
      let avg = 0;
      for (let i = 1; i <= 7; i++) {
        const ds = t0 - i * DAY, de = ds + DAY;
        if (createdAt && (ds < createdAt || de <= createdAt)) continue;
        avg += rowMetrics(sKey, b => b.h >= ds && b.h < de).c / Math.max(1, validDays);
      }
      return { ch, ph, td, yd, avg: round2(avg) };
    })();
    rows.push({
      key: sKey, platKey: m.platKey, platName: m.platName, account: m.account, unit: m.unit,
      curHour: r.ch.c, prevHour: r.ph.c, today: r.td.c, yesterday: r.yd.c, avg7d: r.avg, expiredToday: r.td.x,
    });
  }
  rows.sort((a, b) => (b.today - a.today) || (b.curHour - a.curHour) || a.key.localeCompare(b.key));

  return {
    updatedAt: now,
    createdAt,
    meta: {
      todayPartial: Boolean(createdAt && createdAt > t0),
      todaySince: createdAt ? Math.max(t0, createdAt) : now,
      curHourElapsedMin: Math.max(1, Math.floor((now - curH0) / 60000)),
      validDays,
      seriesCount: seriesKeys.size,
    },
    totals: { curHour, prevHour, today, yesterday, avg7d: { credits: round2(avgSum.credits), tokens: round2(avgSum.tokens), expired: round2(avgSum.expired) } },
    hourly24,
    rows,
  };
}
