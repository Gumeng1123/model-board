// 消耗统计（usage.mjs + BoardEngine 集成）测试：全部使用临时目录与合成数据，绝不触碰真实凭证或上游。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createEmptyUsageStore, recordUsageSample, buildUsageSummary } from '../src/usage.mjs';
import { BoardEngine } from '../src/board.mjs';

function wbGroup(itemsByAccount, accounts) {
  const accs = accounts || Object.keys(itemsByAccount).map(user => ({ id: user, user, remainTotal: 0, quotaError: '' }));
  const items = [];
  for (const [user, list] of Object.entries(itemsByAccount)) {
    for (const it of list) items.push({ ...it, account: user, source: it.label, unit: 'credits' });
  }
  const groups = new Map();
  for (const it of items) {
    const key = it.expireMs ? String(it.expireMs) : '0';
    if (!groups.has(key)) groups.set(key, { expireMs: Number(key), label: key, amount: 0, unit: 'credits', items: [] });
    const g = groups.get(key);
    g.amount += it.amount;
    g.items.push({ label: it.label, account: it.account, amount: it.amount });
  }
  const allBatches = [...groups.values()].filter(b => b.expireMs > 0).sort((a, b) => a.expireMs - b.expireMs);
  const unknown = items.filter(i => !i.expireMs).map(i => ({ label: i.label, account: i.account, amount: i.amount, expireMs: 0, unit: 'credits' }));
  return {
    key: 'workbuddy', title: 'WorkBuddy（国内版）', accounts: accs,
    expiry: allBatches.length || unknown.length ? [{ unit: 'credits', empty: false, allBatches, unknown }] : [],
  };
}

function scnetGroup(packs, bound = true, error = '') {
  return {
    key: 'scnet', title: '国家超算 SCNet',
    scnetState: bound && !error ? { bound: true, error: '', credits: { totalBalance: packs.reduce((s, p) => s + p.balance, 0), packs }, tokenPlans: [], user: { userName: 'Gumeng1123' } } : { bound, error, credits: null },
  };
}

test('消耗差分：区分真实消耗、签到/新增发放与过期清零，且多账号互不混淆', () => {
  const store = createEmptyUsageStore();
  const H = 3600_000;
  // 用固定本地时间（今天 08:05）避免测试跨午夜抖动
  const now0 = new Date(); now0.setHours(8, 5, 0, 0);
  const t0 = now0.getTime();
  const expFuture = t0 + 5 * 24 * H;

  // 第一次采样建立基线（包含 0x463 将在 20 分钟后过期的临期包 50，初始本身不产生消耗）
  const expMid = t0 + 20 * 60_000; // 在两次采样之间到期
  const g1init = wbGroup({ '故梦': [{ label: '赠送包', amount: 100, expireMs: expFuture }], '0x463': [{ label: '赠送包', amount: 200, expireMs: expFuture }, { label: '临期包', amount: 50, expireMs: expMid }] });
  recordUsageSample(store, [g1init], t0);
  assert.equal(buildUsageSummary(store, t0).totals.today.credits, 0);

  // 30 分钟后：故梦消耗 12（剩余 88），并新到 100 赠送；0x463 赠送包消耗 5，另有 50 到期清零

  const g2 = wbGroup({
    '故梦': [{ label: '赠送包', amount: 88, expireMs: expFuture }, { label: '签到新包', amount: 100, expireMs: expFuture + H }],
    '0x463': [{ label: '赠送包', amount: 195, expireMs: expFuture }],
  });
  recordUsageSample(store, [g2, scnetGroup([{ id: 'p1', model: 'SCNet-Max', balance: 80_000_000, expireMs: expFuture }])], t0 + 30 * 60_000);

  // 再过 20 分钟：SCNet 消耗 10,000,000 Tokens（新增另一个 Token 包不算负消耗），故梦消耗 8
  const g3 = wbGroup({
    '故梦': [{ label: '赠送包', amount: 80, expireMs: expFuture }, { label: '签到新包', amount: 100, expireMs: expFuture + H }],
    '0x463': [{ label: '赠送包', amount: 195, expireMs: expFuture }],
  });
  const s2 = scnetGroup([
    { id: 'p1', model: 'SCNet-Max', balance: 70_000_000, expireMs: expFuture },
    { id: 'p2', model: 'SCNet-Max', balance: 30_000_000, expireMs: expFuture + H },
  ]);
  recordUsageSample(store, [g3, s2], t0 + 50 * 60_000);

  const sum = buildUsageSummary(store, t0 + 50 * 60_000);
  assert.equal(sum.totals.today.credits, 25, '故梦 12+8=20，0x463 5，合计 25；新增赠送包不计入消耗');
  assert.equal(sum.totals.today.tokens, 10_000_000, 'Tokens 消耗独立统计 10,000,000');
  assert.equal(sum.totals.today.expired, 50, '到期消失的 50 计入过期清零而非消耗');
  assert.equal(sum.totals.today.credits + sum.totals.today.expired, 75);

  const rowGm = sum.rows.find(r => r.account === '故梦');
  const row0x = sum.rows.find(r => r.account === '0x463');
  assert.equal(rowGm.today, 20);
  assert.equal(row0x.today, 5);
  const rowSc = sum.rows.find(r => r.platKey === 'scnet' && r.unit === 'tokens');
  assert.equal(rowSc.today, 10_000_000);
});

test('账号查询失败与 SCNet 会话异常时不产生虚假消耗，恢复后按区间正确结算', () => {
  const store = createEmptyUsageStore();
  const H = 3600_000;
  const d = new Date(); d.setHours(10, 0, 0, 0);
  const t0 = d.getTime();
  const exp = t0 + 5 * H;

  recordUsageSample(store, [wbGroup({ '故梦': [{ label: '赠送包', amount: 500, expireMs: exp }] }), scnetGroup([{ id: 'p1', model: 'M', balance: 1e8, expireMs: exp }])], t0);

  // 40 分钟后：WB 该账号查询失败（remainTotal=0, quotaError 非空），SCNet 会话异常 → 两者都不得把余额归零当消耗
  const failWb = wbGroup({ '故梦': [] }, [{ id: '1', user: '故梦', remainTotal: 0, quotaError: '上游 502' }]);
  recordUsageSample(store, [failWb, scnetGroup([], true, 'SCNet 登录已过期')], t0 + 40 * 60_000);
  let sum = buildUsageSummary(store, t0 + 40 * 60_000);
  assert.equal(sum.totals.today.credits, 0);
  assert.equal(sum.totals.today.tokens, 0);

  // 60 分钟后恢复：真实剩余为 460（WB 消耗 40），SCNet 剩余 9e7（消耗 1e7）
  recordUsageSample(store, [wbGroup({ '故梦': [{ label: '赠送包', amount: 460, expireMs: exp }] }), scnetGroup([{ id: 'p1', model: 'M', balance: 9e7, expireMs: exp }])], t0 + 60 * 60_000);
  sum = buildUsageSummary(store, t0 + 60 * 60_000);
  assert.equal(sum.totals.today.credits, 40, '恢复后只结算真实差额，不把失败期误计');
  assert.equal(sum.totals.today.tokens, 10_000_000);
});

test('跨午夜 / 跨小时区间按比例拆分到对应小时桶与昨日/今日', () => {
  const store = createEmptyUsageStore();
  const H = 3600_000;
  const d = new Date(); d.setHours(23, 30, 0, 0);
  const t0 = d.getTime();
  const exp = t0 + 2 * 24 * H;
  recordUsageSample(store, [wbGroup({ '故梦': [{ label: '包', amount: 120, expireMs: exp }] })], t0);
  // 次日 00:30：60 分钟消耗了 60（23:30–24:00 30 分钟=30，00:00–00:30 30 分钟=30）
  const t1 = t0 + 60 * 60_000;
  recordUsageSample(store, [wbGroup({ '故梦': [{ label: '包', amount: 60, expireMs: exp }] })], t1);

  const sum = buildUsageSummary(store, t1);
  assert.equal(sum.totals.yesterday.credits, 30, '23:30–24:00 的 30 计入昨日');
  assert.equal(sum.totals.today.credits, 30, '00:00–00:30 的 30 计入今日');
  const h23 = sum.hourly24.find(x => new Date(x.h).getHours() === 23);
  const h00 = sum.hourly24.find(x => new Date(x.h).getHours() === 0);
  assert.equal(h23.cred, 30);
  assert.equal(h00.cred, 30);
});

test('近 7 天日均只统计已开始追踪的完整日，本小时/上一小时口径独立', () => {
  const store = createEmptyUsageStore();
  const H = 3600_000;
  const tToday10 = (() => { const d = new Date(); d.setHours(10, 30, 0, 0); return d.getTime(); })();
  const day1 = tToday10 - 2 * 24 * H; // 前天 10:30 开始追踪
  store.createdAt = day1;
  const exp = tToday10 + 5 * 24 * H;

  const yH = tToday10 - 24 * H;          // 昨天同一时刻（10:30，属昨日小时桶）
  const prevH = tToday10 - H;            // 今天上一小时（09:30）
  store.hours[`${yH}|k`] = { h: yH, s: 'k', p: 'workbuddy', pn: 'WB 国内', a: 'u', u: 'credits', c: 80, x: 0 };
  store.hours[`${prevH}|k`] = { h: prevH, s: 'k', p: 'workbuddy', pn: 'WB 国内', a: 'u', u: 'credits', c: 8, x: 0 };
  store.hours[`${tToday10}|k`] = { h: tToday10, s: 'k', p: 'workbuddy', pn: 'WB 国内', a: 'u', u: 'credits', c: 12, x: 2 };

  const sum = buildUsageSummary(store, tToday10);
  assert.equal(sum.meta.validDays, 1, '只有昨天 1 个完整日已完整追踪');
  assert.equal(sum.totals.yesterday.credits, 80);
  assert.equal(sum.totals.avg7d.credits, 80);
  assert.equal(sum.totals.curHour.credits, 12);
  assert.equal(sum.totals.prevHour.credits, 8);
  assert.equal(sum.totals.today.credits, 20);
});

test('BoardEngine 快照包含 usage 字段并持久化 usage.json（重启加载后差分连续）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-usage-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const authStore = {
    list: p => p === 'workbuddy' ? [{ id: 'a1', label: '故梦', auth: {} }] : [],
    get: () => null,
  };
  const expFixed = Date.now() + 5 * 86400000;
  const mkEngine = (remain = 100) => {
    const e = new BoardEngine({ dataDir: dir, port: 0, pageFile: path.join(dir, 'data.js'), authStore });
    e.oauthCache.set('workbuddy:a1', {
      at: Date.now(),
      data: { items: [{ label: '包', remain, expireMs: expFixed, unit: 'credits' }], remainTotal: remain, quotaError: '', checkin: { supported: true, state: 'unknown', label: '待核对' } },
    });
    return e;
  };
  // 拦截上游签到状态请求，避免测试发真实网络请求
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
  try {
    const e1 = mkEngine();
    const s1 = await e1.buildSnapshot({ refreshUpstream: false });
    assert.ok(s1.usage && s1.usage.totals);
    assert.ok(fs.existsSync(path.join(dir, 'usage.json')));

    // 新实例加载 usage.json，模拟余额减少 30
    const e2 = mkEngine(70);
    // 手动把基线时间往前拨 2 分钟，使差分越过 15 秒最小间隔
    const k = Object.keys(e2.usageData.last)[0];
    e2.usageData.last[k].at = Date.now() - 120_000;
    const s2 = await e2.buildSnapshot({ refreshUpstream: false });
    assert.equal(s2.usage.totals.today.credits, 30);
    assert.equal(s2.usage.rows[0].account, '故梦');

    // 前端 buildOverviewBlocks 渲染 usage 模块不抛错且包含表格/柱带
    const code = fs.readFileSync(new URL('../page/render.js', import.meta.url), 'utf8');
    const patched = code.replace('window.BoardRender = {', 'window.__usageHtml = () => buildUsageBlockHtml; window.BoardRender = {');
    const sb = { window: {}, document: { addEventListener() {}, querySelectorAll: () => [] }, setInterval, setTimeout, console };
    vm.createContext(sb);
    vm.runInContext(patched, sb);
    const html = sb.window.__usageHtml()(s2.usage);
    assert.ok(html.includes('积分 / Tokens 消耗统计') && html.includes('故梦') && html.includes('usage-bars'));
  } finally {
    globalThis.fetch = origFetch;
  }
});
