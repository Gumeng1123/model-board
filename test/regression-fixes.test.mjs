// 2026-12-26 审计二轮修复回归测试：全部使用临时目录、内存凭证仓库与模拟上游响应。
// 不读写真实 ~/.config/model-board 凭证，不拉起真实浏览器，不触发真实平台签到。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parsePlatformTimestamp, scnetCheckin } from '../src/scnet.mjs';
import { runDoubaoDailyCheckin } from '../src/doubao.mjs';
import { LoginManager } from '../src/login.mjs';
import { fetchMassPlans, MassBrowserLogin } from '../src/mass.mjs';
import { BoardEngine } from '../src/board.mjs';
import { createModelBoardServer } from '../server.mjs';

const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json' },
});

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-reg-test-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function makeMemoryAuthStore(initial = {}) {
  return {
    data: structuredClone({
      version: 2,
      accounts: { workbuddy: [], 'workbuddy-ai': [], qwenwork: [], 'doubao-work': [], ...initial },
    }),
    saves: 0,
    save() { this.saves++; },
    list(p) { return (this.data.accounts[p] || []).map(a => ({ ...a })); },
    get(p, id) { return (this.data.accounts[p] || []).find(a => a.id === id) || null; },
    update(p, id, patch) {
      const arr = this.data.accounts[p] || [];
      const i = arr.findIndex(a => a.id === id);
      if (i >= 0) arr[i] = { ...arr[i], ...patch };
      return arr[i] || null;
    },
    upsert(p, entry, keyField = 'key') {
      const arr = this.data.accounts[p] || (this.data.accounts[p] = []);
      const kv = entry[keyField] || entry.id;
      const idx = arr.findIndex(a => (a[keyField] || a.id) === kv);
      const merged = { ...(idx >= 0 ? arr[idx] : {}), ...entry, id: idx >= 0 ? arr[idx].id : 'acc_test' + arr.length };
      if (idx >= 0) arr[idx] = merged; else arr.push(merged);
      return { ...merged };
    },
    remove(p, id) {
      if (this.data.accounts[p]) this.data.accounts[p] = id === '*' || !id ? [] : this.data.accounts[p].filter(a => a.id !== id);
      return { ok: true };
    },
  };
}

test('fix: parsePlatformTimestamp 支持数字秒/毫秒时间戳并正确换算', () => {
  assert.equal(parsePlatformTimestamp(1800000000), 1800000000 * 1000);
  assert.equal(parsePlatformTimestamp('1800000000000'), 1800000000000);
  assert.equal(parsePlatformTimestamp('2027-01-22 23:59:59'), Date.parse('2027-01-22T23:59:59+08:00'));
  assert.equal(parsePlatformTimestamp('bad'), undefined);
  assert.equal(parsePlatformTimestamp(0), undefined);
});

test('fix: SCNet 无资格 ineligible 返回 ok:false 且标记不可重试，调度器不误标失败重试也不丢完成日', async (t) => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('current-user-info')) return jsonResponse({ code: '0', data: { userName: 'tester' } });
      if (u.includes('published/list')) {
        return jsonResponse({ code: '0', data: { records: [{ marketActivityId: 'A1', activityName: '活动', status: 'enable', hasResource: true, eligible: false }], pages: 1 } });
      }
      return jsonResponse({ code: '0', data: {} });
    };
    const ck = await scnetCheckin({ cookies: { Token: 'tok' } });
    assert.equal(ck.ok, false);
    assert.equal(ck.outcome, 'ineligible');
    assert.equal(ck.retryable, false);
  } finally { globalThis.fetch = origFetch; }

  // 调度器遇到不可重试结果时不进入 autoRetry
  const dir = makeTmp(t);
  const engine = new BoardEngine({ dataDir: dir, port: 0, pageFile: path.join(dir, 'data.js') });
  t.after(() => engine.stopTimers());
  engine.state.scnetSession = null;
  engine.scnetSession = { cookies: { Token: 'tok' } };
  engine.config = { ...engine.config, time: '09:20', jitterMinutes: 0, autoCheckin: { magpie: false, scnet: true } };
  engine.runCheckin = async () => ({ ok: false, started: true, results: [{ provider: 'scnet', ok: false, outcome: 'ineligible', retryable: false }] });
  const now = new Date(2026, 11, 26, 9, 30).getTime();
  const r = await engine.tickScheduler(now);
  assert.equal(r.ran, true);
  assert.equal(engine.state.autoRetry, null, 'ineligible 不可重试，不应排入重试');
  assert.equal(engine.state.scheduleDoneDate, '2026-12-26');
});

test('fix: 豆包签到复核未确认绝不虚报 claimed 或编造 200 额度；不可重试错误标识 retryable:false', async (t) => {
  const origFetch = globalThis.fetch;
  const cookie = 'sessionid=sid12345678901234567890';
  function mockDoubao({ checkinCode = 0, idempotent = false, checkedAfter = false, checkedBefore = false, bizError = null } = {}) {
    let detailCalls = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/alice/user/launch')) {
        return jsonResponse({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'g1' }, user_info: { user_id: 'u100', name: '豆子' } } });
      }
      if (u.includes('/campaign/v3/detail/')) {
        detailCalls++;
        const checked = detailCalls === 1 ? checkedBefore : checkedAfter;
        return jsonResponse({ code: 0, data: { tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: checked, reward: { reward_amount: 200 } } }] } });
      }
      if (u.includes('/landing/checkin')) {
        if (checkinCode !== 0) return jsonResponse({ code: checkinCode, message: 'no' });
        return jsonResponse({ code: 0, data: { idempotent, reward_amount: checkedAfter && !idempotent ? 200 : 0 } });
      }
      return jsonResponse({ code: 0, data: {} });
    };
  }
  try {
    // 1) POST code=0 但复核未确认 -> unconfirmed, ok:false，不虚报 200
    mockDoubao({ checkinCode: 0, checkedAfter: false });
    const r1 = await runDoubaoDailyCheckin({ cookieHeader: cookie });
    assert.equal(r1.ok, false);
    assert.equal(r1.outcome, 'unconfirmed');
    assert.ok(!r1.credit, '未确认到账不得编造 credit');

    // 2) 无领取资格 710010702 -> no_qualification, retryable:false
    mockDoubao({ checkinCode: 710010702 });
    const r2 = await runDoubaoDailyCheckin({ cookieHeader: cookie });
    assert.equal(r2.ok, false);
    assert.equal(r2.outcome, 'no_qualification');
    assert.equal(r2.retryable, false);

    // 3) 正常领取 + 复核 confirmed -> claimed, ok:true
    mockDoubao({ checkinCode: 0, checkedAfter: true });
    const r3 = await runDoubaoDailyCheckin({ cookieHeader: cookie });
    assert.equal(r3.ok, true);
    assert.equal(r3.outcome, 'claimed');
    assert.equal(r3.credit, 200);

    // 4) 幂等命中 -> outcome done 而非 claimed
    mockDoubao({ checkinCode: 0, idempotent: true, checkedAfter: true });
    const r4 = await runDoubaoDailyCheckin({ cookieHeader: cookie });
    assert.equal(r4.ok, true);
    assert.equal(r4.outcome, 'done');
  } finally { globalThis.fetch = origFetch; }
});

test('fix: 豆包/QwenWork 多账号按稳定 uid 合并：换 Cookie 不重复、同昵称不同 uid 不互相覆盖', async (t) => {
  const authStore = makeMemoryAuthStore();
  const lm = new LoginManager({ authStore, dataDir: makeTmp(t) });
  const origFetch = globalThis.fetch;
  let currentUser = { uid: 'dou-1', name: '同名用户' };
  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('subscription/overview')) return jsonResponse({ code: 0, data: { incentive_quota_entitlements: [], quota_balance_overview: { total_remaining_amount: 10 } } });
      if (u.includes('/alice/user/launch')) return jsonResponse({ code: 0, data: { user_info: { user_id: currentUser.uid, name: currentUser.name } } });
      if (u.includes('account/info')) return jsonResponse({ data: { user_id: currentUser.uid, name: currentUser.name } });
      // QwenWork wallets + context
      if (u.includes('account-context')) return jsonResponse({ code: 0, data: { user: { id: currentUser.qwId, nickname: currentUser.name }, plan: {} } });
      if (u.includes('wallets')) return jsonResponse({ code: 0, data: { active_wallets: { wallets: [{ balance: 5, valid_to: '2027-01-01T00:00:00+08:00' }] } } });
      return jsonResponse({ code: 0, data: {} });
    };

    // 豆包同一 uid 换 Cookie 登录两次：只保留 1 个账号且 entry.id 不变
    const r1 = await lm.loginWithToken('doubao-work', { cookie: 'sessionid=cookieA12345678901234567890' });
    assert.equal(r1.ok, true);
    const firstId = authStore.data.accounts['doubao-work'][0].id;
    currentUser = { uid: 'dou-1', name: '同名用户' };
    const r2 = await lm.loginWithToken('doubao-work', { cookie: 'sessionid=cookieB98765432109876543210' });
    assert.equal(r2.ok, true);
    assert.equal(authStore.data.accounts['doubao-work'].length, 1, '同一 uid 换 Cookie 不应新增重复条目');
    assert.equal(authStore.data.accounts['doubao-work'][0].id, firstId, '应保留原 entry.id 避免签到状态失联');
    assert.match(authStore.data.accounts['doubao-work'][0].session.cookieHeader, /cookieB/);

    // 另一个 uid 但昵称完全相同：必须作为独立第 2 个账号保留，不被覆盖
    currentUser = { uid: 'dou-2', name: '同名用户' };
    await lm.loginWithToken('doubao-work', { cookie: 'sessionid=cookieC55555555555555555555' });
    assert.equal(authStore.data.accounts['doubao-work'].length, 2, '同昵称不同 uid 不得被合并覆盖');

    // QwenWork：同昵称不同 userId 保留 2 个；改名但 userId 相同只更新原条目
    currentUser = { name: '千问同名', qwId: 'qw-1' };
    await lm.loginWithToken('qwenwork', { token: 'qw-token-1' });
    currentUser = { name: '千问同名', qwId: 'qw-2' };
    await lm.loginWithToken('qwenwork', { token: 'qw-token-2' });
    assert.equal(authStore.data.accounts.qwenwork.length, 2, 'QwenWork 同昵称不同 uid 不得合并');
    currentUser = { name: '千问新名字', qwId: 'qw-1' };
    await lm.loginWithToken('qwenwork', { token: 'qw-token-1-new' });
    assert.equal(authStore.data.accounts.qwenwork.length, 2, '同 uid 改昵称不应新增条目');
    assert.ok(authStore.data.accounts.qwenwork.some(a => a.label === '千问新名字'));
  } finally { globalThis.fetch = origFetch; }
});

test('fix: Mass 使用会话 tenantId 查询，零套餐账号扫码轮询可完成登录，getAllCookies 每轮只调一次', async (t) => {
  const origFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.endsWith('/overview')) {
      return jsonResponse({ success: true, data: { totalRemainingCredit: 0, totalCredit: 0 } });
    }
    return jsonResponse({ success: true, data: { packages: [] } });
  };
  try {
    const r = await fetchMassPlans({ cookie: 'authorization=tok123', tenantId: '9999000011112222' });
    assert.equal(r.ok, true);
    assert.equal(r.tenantId, '9999000011112222');
    assert.ok(urls.every(u => u.includes('/tenants/9999000011112222/')), '必须使用会话自己的 tenantId');

    // 模拟浏览器扫码登录 tick：2 个标签页 + 0 套餐，应成功绑定
    let allCookiesCalls = 0;
    let doneArgs = null;
    const mbl = new MassBrowserLogin({
      dataDir: makeTmp(t),
      onSuccess: async (args) => { doneArgs = args; },
    });
    mbl.status = 'waiting';
    mbl.startedAt = Date.now();
    mbl.cdp = {
      async pageTargets() {
        return [
          { targetId: 't1', url: 'https://maas.antdigital.com/console/token-plan-agent' },
          { targetId: 't2', url: 'https://maas.antdigital.com/console/' },
        ];
      },
      async callOnPage(tid, method) {
        if (method === 'Network.getAllCookies') {
          allCookiesCalls++;
          return { cookies: [{ name: 'authorization', value: 'tok123', domain: '.antdigital.com' }] };
        }
        if (method === 'Runtime.evaluate') return { result: { value: '8888777766665555' } };
        return {};
      },
      async close() {},
    };
    await mbl.tick();
    assert.equal(mbl.status, 'done', '零套餐账号也应完成登录而不是等到超时');
    assert.equal(allCookiesCalls, 1, 'Network.getAllCookies 每轮只调用一次');
    assert.ok(doneArgs && doneArgs.tenantId === '8888777766665555');
  } finally { globalThis.fetch = origFetch; }
});

test('fix: getScnetState 不重复调用 resolveSession，且快照与落盘 user 不泄露内部 ID 字段到前端', async (t) => {
  const dir = makeTmp(t);
  const engine = new BoardEngine({ dataDir: dir, port: 0, authStore: makeMemoryAuthStore(), pageFile: path.join(dir, 'data.js') });
  t.after(() => engine.stopTimers());
  engine.scnetSession = { cookies: { Token: 'tok-scnet-1' }, user: { userName: 'tester', mobile: '138****1111', id: 'internal-uid-999' } };
  engine.scnetVerifiedAt = Date.now(); // 刚校验过，ensureScnetSession 直接走 freshEnough
  const origFetch = globalThis.fetch;
  let infoCalls = 0;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('current-user-info')) { infoCalls++; return jsonResponse({ code: '0', data: { userName: 'tester' } }); }
      if (u.includes('curuser-group-list')) return jsonResponse({ code: '0', data: [{ accountId: 'A1' }] });
      if (u.includes('resource/list/statistics')) return jsonResponse({ code: '0', data: { records: [] } });
      if (u.includes('tokenplan/list')) return jsonResponse({ code: '0', data: [] });
      if (u.includes('published/list')) return jsonResponse({ code: '0', data: { records: [], pages: 1 } });
      return jsonResponse({ code: '0', data: {} });
    };
    const st = await engine.getScnetState(true);
    assert.equal(st.bound, true);
    assert.equal(infoCalls, 1, 'force 模式下仅在 ensureScnetSession 校验一次，overview 内不再重复请求 current-user-info（旧版为 2 次）');
    assert.ok(st.user && !('id' in st.user), '前端快照 user 不应包含内部 id');
  } finally { globalThis.fetch = origFetch; }
});

test('fix: /api/page-request 按 req.id 幂等去重；/api/auth/login/cancel 可用', async (t) => {
  const dir = makeTmp(t);
  const engine = new BoardEngine({ dataDir: dir, port: 0, authStore: makeMemoryAuthStore(), pageFile: path.join(dir, 'data.js') });
  t.after(() => engine.stopTimers());
  let checkinRuns = 0;
  let cancelCalledWith = '';
  engine.runCheckin = async () => { checkinRuns++; await new Promise(r => setTimeout(r, 50)); return { ok: true }; };
  engine.loginManager.cancelLogin = async p => { cancelCalledWith = p; return { ok: true, cancelled: 1 }; };
  engine.buildSnapshot = async () => ({ generated: new Date().toISOString(), groups: [], summary: {} });

  const app = createModelBoardServer({
    dataDir: dir, port: 0, token: 'testtoken_123456789012345678901234', engine, pageFile: path.join(dir, 'data.js'),
    exitOnShutdown: false, initialSnapshot: false,
  });
  const port = await app.listenOnce(0);
  t.after(() => app.close({ stopTimers: true }));
  const headers = { Authorization: 'Bearer testtoken_123456789012345678901234', 'X-Model-Board': '1', 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` };

  const p1 = fetch(`http://127.0.0.1:${port}/api/page-request`, { method: 'POST', headers, body: JSON.stringify({ id: 'req-1', action: 'checkin', target: 'all' }) });
  const p2 = fetch(`http://127.0.0.1:${port}/api/page-request`, { method: 'POST', headers, body: JSON.stringify({ id: 'req-1', action: 'checkin', target: 'all' }) });
  const [j1, j2] = await Promise.all([(await p1).json(), (await p2).json()]);
  assert.equal(checkinRuns, 1, '并发/重复转发的同一 req.id 只能触发一次签到');
  assert.ok(j1.ok || j2.ok);
  await new Promise(r => setTimeout(r, 80));
  // 间隔后重放同 id（模拟宿主 10 分钟内重载插件）也不再触发
  await fetch(`http://127.0.0.1:${port}/api/page-request`, { method: 'POST', headers, body: JSON.stringify({ id: 'req-1', action: 'checkin', target: 'all' }) });
  assert.equal(checkinRuns, 1, '延迟重放同 req.id 也不得再次执行');

  const rc = await fetch(`http://127.0.0.1:${port}/api/auth/login/cancel`, { method: 'POST', headers, body: JSON.stringify({ platform: 'doubao-work' }) });
  assert.equal(rc.status, 200);
  assert.equal(cancelCalledWith, 'doubao-work');
});

test('前端 renderDashboard 在含非空到期批次的快照上完整渲染不抛错（覆盖 now 依赖与增量重绘）', async () => {
  const vm = await import('node:vm');
  const code = fs.readFileSync(new URL('../page/render.js', import.meta.url), 'utf8');
  class FakeEl {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase(); this.nodeType = 1; this.id = ''; this.className = '';
      this.dataset = {}; this.children = []; this.parentNode = null;
      this.style = { setProperty() {}, removeProperty() {} }; this._innerHTML = '';
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v);
      this.children.forEach(c => { c.parentNode = null; });
      this.children = [];
      const re = /id="([^"]+)"/g; let m;
      while ((m = re.exec(this._innerHTML))) {
        const child = new FakeEl('div'); child.id = m[1]; child.parentNode = this; this.children.push(child);
      }
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.children.indexOf(this);
      return i >= 0 ? (this.parentNode.children[i + 1] || null) : null;
    }
    appendChild(n) { return this.insertBefore(n, null); }
    insertBefore(n, anchor) {
      if (n.parentNode) n.parentNode.removeChild(n);
      const i = anchor ? this.children.indexOf(anchor) : -1;
      if (i >= 0) this.children.splice(i, 0, n); else this.children.push(n);
      n.parentNode = this; return n;
    }
    removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); n.parentNode = null; return n; }
    _walk(out = []) { for (const c of this.children) { out.push(c); c._walk(out); } return out; }
    _matches(sel) {
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      const m = sel.match(/^\[data-bento="([^"]+)"\]$/);
      return m ? this.dataset.bento === m[1] : false;
    }
    querySelector(sel) { return this._walk().find(el => el._matches(sel)) || null; }
    querySelectorAll(sel) { return this._walk().filter(el => el._matches(sel)); }
    addEventListener() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 40 }; }
  }
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: () => 1, performance: { now: () => Date.now() }, matchMedia: () => ({ matches: true }),
    document: { hidden: false, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, createElement: t => new FakeEl(t), body: new FakeEl('body') },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  const expireMs = Date.now() + 2 * 3600 * 1000;
  const snap = {
    generated: new Date().toISOString(),
    summary: { totalChecked: 0, totalCheckTargets: 1, autoMagpie: false, autoScnet: true, nextRunAt: Date.now() + 60000 },
    groups: [
      { key: 'workbuddy', title: 'WorkBuddy 国内', checkinSupported: true, checkin: { state: 'idle' }, summary: { count: 1, checked: 0 }, accounts: [{ user: 'u1' }], expiry: [{ nearest: { expireMs, items: [{ account: 'u1', label: '积分', amount: 100 }] } }] },
      { key: 'scnet', title: 'SCNet', checkinSupported: true, checkin: { state: 'done' }, scnetState: { bound: true }, expiry: [] },
    ],
    history: [{ at: Date.now(), providerLabel: 'WorkBuddy', message: 'ok', ok: true }],
  };
  const app = new FakeEl('main');
  sandbox.BoardRender.renderDashboard(snap, app);
  const ov = app.querySelector('#mb-overview');
  assert.equal(ov.children.length, 4);
  assert.equal(app.querySelector('#mb-platforms').children.length, 2);
  assert.match(ov.querySelector('[data-bento="ov-b2"]').innerHTML, /due-list/);
  assert.match(ov.querySelector('[data-bento="ov-b1"]').innerHTML, /（部分自动已关）/, 'autoMagpie=false 时应显示部分自动已关');
  sandbox.BoardRender.renderDashboard({ ...snap, summary: { ...snap.summary, totalChecked: 1, autoMagpie: true } }, app);
  assert.doesNotMatch(ov.querySelector('[data-bento="ov-b1"]').innerHTML, /（部分自动已关）/, 'autoMagpie 改为 true 后增量签名应触发更新并移除提示');
  assert.match(app.querySelector('#mb-runlog').innerHTML, /1 条记录/);
});
