import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCookieInput, normalizeCookies } from '../src/scnet.mjs';
import { todayKey } from '../src/util.mjs';

test('parseCookieInput parses full cookie string and bare token', () => {
  const a = parseCookieInput('foo=1; Token=abc123xyz; jsessionid=J123; bar=2');
  assert.equal(a.Token, 'abc123xyz');
  assert.equal(a.jsessionid, 'J123');
  const b = parseCookieInput('Cookie: Token=tok_999');
  assert.equal(b.Token, 'tok_999');
  const c = parseCookieInput('bareTokenValue123456');
  assert.deepEqual(c, { Token: 'bareTokenValue123456' });
  assert.equal(parseCookieInput(''), undefined);
});

test('todayKey returns YYYY-MM-DD local format', () => {
  const d = new Date(2026, 11, 26, 9, 5, 0);
  assert.equal(todayKey(d), '2026-12-26');
});

test('parsePlatformTimestamp handles timezone-less ISO strings as Beijing time', async () => {
  const { parsePlatformTimestamp } = await import('../src/scnet.mjs');
  const ms = parsePlatformTimestamp('2027-01-22 23:59:59');
  assert.equal(new Date(ms).getTime(), Date.parse('2027-01-22T23:59:59+08:00'));
  const ms2 = parsePlatformTimestamp('2026-12-26T01:53:36');
  assert.equal(ms2, Date.parse('2026-12-26T01:53:36+08:00'));
});

test('fetchScnetCredits parses records field and fetchScnetTokenPlans parses Credits', async () => {
  const { fetchScnetCredits, fetchScnetTokenPlans, parsePlatformTimestamp } = await import('../src/scnet.mjs');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    let payload;
    if (u.includes('curuser-group-list')) {
      payload = { code: '0', data: [{ accountId: 'A1', isGroupLeader: 'Leader' }] };
    } else if (u.includes('resource/list/statistics')) {
      payload = { code: '0', data: { totalBalance: '40000000', totalPurchaseCount: '50000000', totalUsed: '10000000', records: [
        { id: '1', resourceId: 'GLM-5.3-Flash', balance: '10000000', purchaseCount: '10000000', expireTime: '2027-01-21T23:59:59', status: 'enable' },
        { id: '2', resourceId: 'SCNet-Max', balance: '0', purchaseCount: '30000000', expireTime: '2099-12-26T23:59:59', status: 'enable' }
      ] } };
    } else if (u.includes('tokenplan/list')) {
      payload = { code: '0', data: [{ name: 'GLM-5.3-Flash首单5000万', resourceId: 'TP-Event-023', status: 'enable', usedAmount: 0.014, totalAmount: 50000, unit: 'CREDITS', minValidTime: '2026-12-22 15:36:37', maxExpireTime: '2099-01-22 23:59:59' }] };
    }
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const sess = { cookies: { Token: 'test-token-123' } };
    const c = await fetchScnetCredits(sess);
    assert.equal(c.ok, true);
    assert.equal(c.credits.packs.length, 2);
    assert.equal(c.credits.activeList.length, 1);
    assert.equal(c.credits.totalBalance, 10000000); // 仅汇总 enable 且未过期的正余额批次，不采用上游含耗尽项的 totalBalance
    assert.equal(c.credits.packs[1].balance, 0); // 耗尽的排最后
    const tp = await fetchScnetTokenPlans(sess);
    assert.equal(tp.ok, true);
    assert.equal(tp.plans.length, 1);
    assert.equal(tp.plans[0].remainAmount, 49999.986);
    assert.equal(tp.plans[0].active, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('mass: normalizeCookieHeader dedupes and strips prefix', async () => {
  const { normalizeCookieHeader } = await import('../src/mass.mjs');
  const s = normalizeCookieHeader('Cookie: authorization=abc; acw_tc=1;\nauthorization=xyz; b=2');
  assert.equal(s, 'authorization=abc; acw_tc=1'); // 非白名单跟踪/未知字段不持久化
  assert.equal(normalizeCookieHeader(''), '');
});

test('mass: parseMassPlanPayload and fetchMassPlans parse real DTMaaS response', async () => {
  const { fetchMassPlans } = await import('../src/mass.mjs');
  const ovJson = { success: true, data: { totalRemainingCredit: 5000, totalCredit: 5000, monthlyConsumedCredit: 0, nearestExpireDays: 23, nearestExpirePackageName: '邀请奖励(被推荐人)' } };
  const pkJson = { success: true, data: { packages: [
    { instanceUniqueId: 'a1', packageCode: 'Free2', packageDisplayName: '免费版', totalCredit: 1000, remainingCredit: 1000, usedCredit: 0, effectiveTime: '2026-12-19', expireTime: '2027-01-20', status: 'ACTIVE', consumeOrder: 2, expireDays: 25 },
    { instanceUniqueId: 'b2', packageCode: 'Referral', packageDisplayName: '邀请奖励(被推荐人)', totalCredit: 2000, remainingCredit: 2000, usedCredit: 0, effectiveTime: '2026-12-19', expireTime: '2027-01-18', status: 'ACTIVE', consumeOrder: 1, isCurrentDeducting: true, expireDays: 23 },
    { instanceUniqueId: 'c3', packageCode: 'zfb1215-0', packageDisplayName: '冬促专属试用token包', totalCredit: 2000, remainingCredit: 2000, usedCredit: 0, effectiveTime: '2026-12-19', expireTime: '2027-01-20', status: 'ACTIVE', consumeOrder: 3, expireDays: 25 },
  ] } };
  const mockFetch = async (url) => new Response(JSON.stringify(String(url).endsWith('/overview') ? ovJson : pkJson), { status: 200, headers: { 'content-type': 'application/json' } });
  const r = await fetchMassPlans({ cookie: 'authorization=tok1', tenantId: '2088722720061502' }, { fetchImpl: mockFetch });
  assert.equal(r.ok, true);
  assert.equal(r.credits.totalRemaining, 5000);
  assert.equal(r.credits.plans.length, 3);
  assert.equal(r.credits.plans[0].name, '邀请奖励(被推荐人)');
  assert.equal(r.credits.plans[0].remainingDays, 23);
  assert.equal(r.credits.plans[0].endTime, '2027-01-18');

  // 同时测试到期汇总：最近 2027-01-18 到期 2000（邀请奖励），下一批 2027-01-20 到期 3000（免费版+冬促）
  const { buildExpirySummary } = await import('../src/expiry.mjs');
  const now = Date.parse('2026-12-26T12:00:00+08:00');
  const s = buildExpirySummary(r.credits.plans.map(p => ({ label: p.name, remain: p.remainAmount, expireMs: p.expireMs, dateOnly: true, daysLeft: p.remainingDays })), { unit: 'Credits', now });
  assert.equal(s.nearest.label, '2027-01-18');
  assert.equal(s.nearest.amount, 2000);
  assert.equal(s.nearest.items.length, 1);
  assert.equal(s.upcoming.length, 1);
  assert.equal(s.upcoming[0].label, '2027-01-20');
  assert.equal(s.upcoming[0].amount, 3000);
  assert.equal(s.upcoming[0].items.length, 2);
});

import { parseWorkBuddyResources, fetchWorkBuddyPackages } from '../src/workbuddy.mjs';

test('WorkBuddy 积分包按每笔真实到期时间拆分（含时区、备用到期字段与 2049 占位过滤）', async () => {
  // 固定时间基准，避免测试数据中的到期日期随真实时间流逝而失效（时间炸弹）
  const now = Date.parse('2026-12-26T12:00:00+08:00');
  const payload = {
    code: 0,
    data: {
      Accounts: [
        { PackageName: 'Buddy AI个人国内运营裂变包', CycleEndTime: '2026-12-20 10:00:00', CycleCapacityRemain: '50' },
        { PackageName: 'Buddy AI个人国内运营裂变包', CycleEndTime: '2027-01-01 09:47:59', CycleCapacityRemainPrecise: '57.6' },
        { PackageName: 'Buddy AI个人国内运营裂变包', CycleEndTime: '2027-01-05 09:47:59', DeductionEndTime: String(Date.parse('2027-01-02T13:14:00+08:00')), CycleCapacityRemain: '100' },
        { PackageName: '永久礼包', CycleEndTime: '2049-01-01 00:00:00', CapacityRemain: '88' },
        { PackageName: '非积分单位', CapacityUnit: 'tokens', CycleEndTime: '2027-01-03 00:00:00', CapacityRemain: '99999' },
      ],
    },
  };
  const parsed = parseWorkBuddyResources(payload, now);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].label, '国内运营裂变包');
  assert.equal(parsed[0].remain, 57.6);
  assert.equal(parsed[0].expireMs, Date.parse('2027-01-01T09:47:59+08:00'));
  assert.equal(parsed[1].expireMs, Date.parse('2027-01-02T13:14:00+08:00'));
  assert.equal(parsed[2].expireMs, null);
  assert.equal(parsed[2].remain, 88);

  // 过期批次必须被过滤：以晚于 2027-01-05 的固定基准时间验证
  const laterParsed = parseWorkBuddyResources(payload, Date.parse('2027-01-06T12:00:00+08:00'));
  assert.equal(laterParsed.length, 1); // 仅 2049 永久礼包保留
  assert.equal(laterParsed[0].remain, 88);

  let calls = 0;
  const mockFetch = async (url) => {
    calls++;
    if (calls === 1) return { ok: false, status: 500, text: async () => '{}' };
    assert.match(url, /\/v2\/billing/);
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  const res = await fetchWorkBuddyPackages({ access: 'tok', uid: 'u1' }, 'cn', { fetchImpl: mockFetch, now });
  assert.equal(res.ok, true);
  assert.equal(calls, 2);
  assert.equal(res.packages[0].remain, 57.6);
});



import { parseQwenWorkWallets, fetchQwenWorkLots } from '../src/qwenwork.mjs';
import { parseDoubaoOverview, extractDoubaoSession, cookieVal } from '../src/doubao.mjs';

test('QwenWork 按 active_wallets 各笔真实 valid_to 拆分到期间', async () => {
  const ctx = { data: { plan: { next_refresh_date: '2027-01-16T16:10:24+08:00' }, quota: { remaining: 541.1888 } } };
  const wallets = {
    data: {
      active_wallets: {
        wallets: [
          { balance: 225.3723, valid_to: '2027-01-16T16:10:24+08:00' },
          { balance: 15.8165, valid_to: '2027-01-20T00:36:07.608+08:00' },
          { balance: 30, valid_to: '2027-01-20T01:03:07.784+08:00' },
          { balance: 0, valid_to: '2027-01-21T00:00:00+08:00' },
          { balance: 50, valid_to: '2026-01-01T00:00:00+08:00' },
        ],
      },
    },
  };
  const lots = parseQwenWorkWallets(wallets, ctx, Date.parse('2026-12-26T12:00:00+08:00'));
  assert.equal(lots.length, 3);
  assert.equal(lots[0].label, '月度套餐额度');
  assert.equal(lots[0].remain, 225.37);
  assert.equal(lots[1].label, '任务/活动赠送积分');
  assert.equal(lots[1].remain, 15.82);
  assert.equal(lots[1].expireMs, Date.parse('2027-01-20T00:36:07.608+08:00'));

  let n = 0;
  const res = await fetchQwenWorkLots({ access: 'tok' }, {
    fetchImpl: async (url) => {
      n++;
      return { ok: true, status: 200, json: async () => (String(url).includes('wallets') ? wallets : ctx) };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(n, 2);
  assert.equal(res.lots.length, 3);
});

test('豆包 incentive_quota_entitlements 逐笔解析（保留已耗尽 0 批供提示、千分位金额）', () => {
  const payload = {
    code: 0,
    data: {
      incentive_quota_entitlements: [
        { display: { title: '活动赠送额度' }, total_amount: '200', used_amount: '200', end_time: 1798299178180 },
        { display: { title: '活动赠送额度' }, total_amount: '200', used_amount: '178', end_time: 1798301089217 },
        { display: { title: '每日签到赠送' }, total_amount: '1,200', used_amount: '0', end_time: 1800806398906 },
        { display: { title: '已过期包' }, total_amount: '100', used_amount: '0', end_time: 1700000000000 },
      ],
    },
  };
  const now = Date.parse('2026-12-26T18:00:00+08:00');
  const batches = parseDoubaoOverview(payload, now);
  assert.equal(batches.length, 3);
  assert.equal(batches[0].remain, 0);
  assert.equal(batches[1].remain, 22);
  assert.equal(batches[1].expireMs, 1798301089217);
  assert.equal(batches[2].remain, 1200);
  assert.equal(batches[2].label, '每日签到赠送');

  const session = extractDoubaoSession({ refresh: JSON.stringify({ version: 1, session: { cookieHeader: 'a=1; sessionid=abc123; b=2' } }) });
  assert.ok(session);
  assert.equal(doubaoAccountKeyTest(session), 'abc123');
  function doubaoAccountKeyTest(s) { return cookieVal(s.cookieHeader, 'sessionid'); }
});
