// 审计修复验收测试：全部使用临时目录、内存/临时凭证仓库与模拟上游响应。
// 绝不读取或修改真实 ~/.config/model-board 凭证，绝不请求真实平台签到接口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  writeProtectedJson, readProtectedJson, loadOrCreateApiToken, readApiToken, restrictPrivateFileAcl,
} from '../src/secure-store.mjs';
import { AuthStore } from '../src/auth-store.mjs';
import { safeJsonForScript, maskSensitiveText, readJsonSafe, todayKey } from '../src/util.mjs';
import { BoardEngine, scheduledTimeMs, nextScheduledTimeMs } from '../src/board.mjs';
import { createModelBoardServer } from '../server.mjs';
import { wbFetchCheckinStatus, wbRunDailyCheckin } from '../src/workbuddy-auth.mjs';
import { refreshWbAuthSerialized, runWbCheckinWithAuthRefresh, buildOauthGroupFromLogin } from '../src/login-board.mjs';
import { fetchWorkBuddyPackages, parseWorkBuddyResources } from '../src/workbuddy.mjs';
import { normalizeCookieHeader, isAllowedMassCookieName, isAllowedMassCookieDomain, parseMassPlanPayload } from '../src/mass.mjs';
import { fetchScnetCredits, fetchScnetTokenPlans } from '../src/scnet.mjs';
import { buildExpirySummary } from '../src/expiry.mjs';
import { fetchQwenWorkLots } from '../src/qwenwork.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-audit-test-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function makeFakeAuthStore(initial = {}) {
  const accounts = structuredClone(initial);
  return {
    accounts,
    list(p) { return (accounts[p] || []).map(a => ({ ...a })); },
    get(p, id) { return (accounts[p] || []).find(a => a.id === id) || null; },
    update(p, id, patch) {
      const arr = accounts[p] || [];
      const i = arr.findIndex(a => a.id === id);
      if (i >= 0) arr[i] = { ...arr[i], ...patch };
      return arr[i] || null;
    },
    remove(p, id) {
      if (accounts[p]) accounts[p] = id === '*' ? [] : accounts[p].filter(a => a.id !== id);
      return { ok: true };
    },
    upsert(p, entry) { (accounts[p] ||= []).push(entry); return entry; },
  };
}

function makeEngine(t, dataDir, extra = {}) {
  const pageFile = path.join(dataDir, 'page-data.js');
  const engine = new BoardEngine({ dataDir, port: 0, authStore: makeFakeAuthStore(), pageFile, ...extra });
  t.after(() => engine.stopTimers());
  return engine;
}

const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json' },
});

function rawHttp(port, rawText) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    s.on('connect', () => s.write(rawText));
    s.on('data', d => { out += d.toString('latin1'); });
    s.on('end', () => resolve(out));
    s.on('error', reject);
    setTimeout(() => { s.destroy(); resolve(out); }, 3000).unref?.();
  });
}

// ---------------------------------------------------------------------------
// 1. 凭证与私有文件加密（M-01 / H-02）
// ---------------------------------------------------------------------------

test('secure-store: Windows DPAPI 整体加密、中文往返、ACL 收紧、明文迁移与损坏不覆盖', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-sec-test-'));
  try {
    const file = path.join(dir, 'credentials-test.json');
    const secret = { token: 'sk-live-秘密令牌-998877', email: 'someone@example.com', nested: { refresh: 'r-token-xyz' } };
    writeProtectedJson(file, secret);
    const rawText = fs.readFileSync(file, 'utf8');
    assert.ok(!rawText.includes('sk-live-秘密令牌-998877'), '落盘文件不得包含明文 token');
    assert.ok(!rawText.includes('someone@example.com'), '落盘文件不得包含明文邮箱');
    const parsed = JSON.parse(rawText);
    if (process.platform === 'win32') {
      assert.equal(parsed.protectedBy, 'windows-dpapi-current-user');
      assert.ok(parsed.data.length > 20);
      const ic = spawnSync('icacls.exe', [file], { encoding: 'utf8' });
      assert.equal(ic.status, 0);
      assert.ok(!/BUILTIN\\Users|Everyone/i.test(ic.stdout), `ACL 不应向普通用户组开放：${ic.stdout}`);
    }
    const back = readProtectedJson(file);
    assert.equal(back.needsMigration, false);
    assert.deepEqual(back.value, secret);

    // 旧明文检测与迁移
    const legacyFile = path.join(dir, 'legacy.json');
    fs.writeFileSync(legacyFile, JSON.stringify({ cookies: { Token: 'plain-secret' } }), 'utf8');
    const leg = readProtectedJson(legacyFile, null);
    assert.equal(leg.needsMigration, true);
    assert.equal(leg.value.cookies.Token, 'plain-secret');

    // 损坏密文不覆盖原文件
    const brokenFile = path.join(dir, 'broken.json');
    const brokenEnv = { version: 2, protectedBy: 'windows-dpapi-current-user', data: '!!!not-valid-base64-ciphertext!!!' };
    fs.writeFileSync(brokenFile, JSON.stringify(brokenEnv), 'utf8');
    const rBroken = readProtectedJson(brokenFile, { fallback: true });
    assert.equal(rBroken.value.fallback, true);
    assert.ok(rBroken.error);
    assert.equal(rBroken.needsMigration, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(brokenFile, 'utf8')), brokenEnv);

    // API 令牌生成幂等与独占读取
    const tok1 = loadOrCreateApiToken(dir);
    const tok2 = loadOrCreateApiToken(dir);
    assert.match(tok1, /^[A-Za-z0-9_-]{32,128}$/);
    assert.equal(tok1, tok2);
    assert.equal(readApiToken(dir), tok1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AuthStore: 旧明文 credentials.json 首次加载自动迁移为密文', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-auth-test-'));
  try {
    const file = path.join(dir, 'credentials.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 2, accounts: { workbuddy: [{ id: 'a1', label: 'acc1', auth: { access: 'plain-access-999' } }] },
    }), 'utf8');
    const store = new AuthStore({ dataDir: dir });
    assert.equal(store.list('workbuddy')[0].auth.access, 'plain-access-999');
    const afterRaw = fs.readFileSync(file, 'utf8');
    assert.ok(!afterRaw.includes('plain-access-999'));
    if (process.platform === 'win32') assert.equal(JSON.parse(afterRaw).protectedBy, 'windows-dpapi-current-user');
    // 再次加载读取一致
    const store2 = new AuthStore({ dataDir: dir });
    assert.equal(store2.list('workbuddy')[0].auth.access, 'plain-access-999');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('序列化转义与脱敏：防 </script> 注入并掩码邮箱与手机号', () => {
  const input = { html: '</script><script>alert(1)</script>', sep: '\u2028\u2029' };
  const s = safeJsonForScript(input);
  assert.ok(!s.includes('<'), '序列化结果不得出现字面 <');
  assert.ok(!s.includes('</script>') && !s.includes('\u2028'), '不得出现未转义的脚本结束标签或行分隔符');
  assert.deepEqual(JSON.parse(s), input);

  assert.equal(maskSensitiveText('mengyunqing1@gmail.com'), 'me***@gmail.com');
  assert.equal(maskSensitiveText('13812345678'), '138****5678');
});

// ---------------------------------------------------------------------------
// 2. 本地 HTTP 服务边界（H-01 / M-01 / M-02 / M-03）
// ---------------------------------------------------------------------------

test('server: 全 API 令牌、Host/Origin/CSRF/URL 防护、安全响应头、?fresh=1 不强制刷上游、固定快照路径与转义', async (t) => {
  const dir = makeTmp(t);
  const token = 'A'.repeat(43);
  const externalTarget = path.join(dir, 'evil-outside.js');
  fs.writeFileSync(path.join(dir, 'page-target.json'), JSON.stringify({ file: externalTarget }), 'utf8');

  const engine = makeEngine(t, dir);
  const forceFlags = [];
  engine.buildSnapshot = async ({ refreshUpstream } = {}) => {
    forceFlags.push(Boolean(refreshUpstream));
    return { generated: new Date().toISOString(), version: '1.0.0', evil: '</script><img src=x onerror=1>', groups: [], summary: {}, history: [], config: engine.config };
  };

  const ctx = createModelBoardServer({
    dataDir: dir, pageFile: engine.pageFile, token, engine,
    exitOnShutdown: false, openBrowser: () => ({ ok: true }),
  });
  const port = await ctx.listenOnce(0);
  t.after(async () => { try { await ctx.close(); } catch {} });

  const base = `http://127.0.0.1:${port}`;
  const authH = { Authorization: `Bearer ${token}` };

  // /healthz 开放且只返回最小字段
  const hz = await fetch(`${base}/healthz`).then(r => r.json());
  assert.deepEqual(hz, { service: 'model-board', version: '1.0.0', ok: true });

  // HTML 无令牌但带安全头且不含访问令牌
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  assert.match(htmlRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  const htmlText = await htmlRes.text();
  assert.ok(!htmlText.includes(token), 'HTML 绝不能内嵌 API 令牌');

  // 无令牌/错令牌一律 401
  for (const p of ['/api/board', '/api/status']) {
    const r1 = await fetch(base + p);
    assert.equal(r1.status, 401);
    assert.equal((await r1.json()).code, 'UNAUTHORIZED');
    const r2 = await fetch(base + p, { headers: { Authorization: 'Bearer wrong-token' } });
    assert.equal(r2.status, 401);
  }
  // x-model-board-token 头也可通过
  const okAlt = await fetch(`${base}/api/status`, { headers: { 'x-model-board-token': token } });
  assert.equal(okAlt.status, 200);

  // Host 严格校验（Node fetch 覆盖 Host 不稳定，用原生 http.request）
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/api/status', headers: { Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHostStatus, 421);

  // 原始 URL 防护 // 与畸形 Content-Length
  const raw1 = await rawHttp(port, `GET //evil.com/api/status HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  assert.match(raw1, /HTTP\/1\.1 400/);
  const raw2 = await rawHttp(port, `POST /api/status HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 2\r\nContent-Length: 5\r\n\r\nhello`);
  assert.match(raw2, /HTTP\/1\.1 400/);

  // ?fresh=1 不触发上游强制刷新
  forceFlags.length = 0;
  const b1 = await fetch(`${base}/api/board?fresh=1`, { headers: authH });
  assert.equal(b1.status, 200);
  assert.ok(forceFlags.every(v => v === false), `GET /api/board 不应强制刷上游: ${JSON.stringify(forceFlags)}`);
  const bSnap = await b1.json();
  assert.equal(bSnap.evil, '</script><img src=x onerror=1>');

  // 固定 pageFile 与 XSS 转义
  const written = fs.readFileSync(engine.pageFile, 'utf8');
  assert.ok(!/<\/script/i.test(written), 'data.js 不得包含字面 </script>');
  assert.ok(written.includes('\\u003c'), '应转义 < 为 \\u003c');
  assert.ok(!fs.existsSync(externalTarget), '外部 page-target 文件绝不能被写入');
  assert.equal(readJsonSafe(path.join(dir, 'page-target.json')).file, path.resolve(engine.pageFile));

  const badTarget = await fetch(`${base}/api/page-target`, {
    method: 'POST', headers: { ...authH, 'content-type': 'application/json', 'X-Model-Board': '1' },
    body: JSON.stringify({ file: externalTarget }),
  });
  assert.equal(badTarget.status, 400);
  assert.equal(engine.pageFile, path.resolve(engine.pageFile));

  // CSRF 与 Origin
  const noHeader = await fetch(`${base}/api/refresh`, { method: 'POST', headers: authH });
  assert.equal(noHeader.status, 403);
  const badOrigin = await fetch(`${base}/api/refresh`, {
    method: 'POST', headers: { ...authH, 'content-type': 'application/json', 'X-Model-Board': '1', Origin: 'https://evil.example' }, body: '{}',
  });
  assert.equal(badOrigin.status, 403);
  const wrongPortOrigin = await fetch(`${base}/api/refresh`, {
    method: 'POST', headers: { ...authH, 'content-type': 'application/json', 'X-Model-Board': '1', Origin: 'http://127.0.0.1:9999' }, body: '{}',
  });
  assert.equal(wrongPortOrigin.status, 403);
  const goodRefresh = await fetch(`${base}/api/refresh`, {
    method: 'POST', headers: { ...authH, 'content-type': 'application/json', 'X-Model-Board': '1', Origin: `http://127.0.0.1:${port}` }, body: '{}',
  });
  assert.equal(goodRefresh.status, 200);
  assert.ok(forceFlags.includes(true), 'POST /api/refresh 应触发强制刷新');

  // 无令牌 shutdown 401 且服务存活
  const shut401 = await fetch(`${base}/api/shutdown`, { method: 'POST', headers: { 'X-Model-Board': '1' } });
  assert.equal(shut401.status, 401);
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await fetch(`${base}/healthz`)).status, 200);

  // 带令牌 shutdown 正常关闭（exitOnShutdown:false）
  const shutOk = await fetch(`${base}/api/shutdown`, {
    method: 'POST', headers: { ...authH, 'X-Model-Board': '1', 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(shutOk.status, 200);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(ctx.server.listening, false);
});

test('plugin & frontend: 插件 RPC 全部携带令牌、快照固定路径、前端令牌弹窗与无障碍标记', () => {
  const idxSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'index.mjs'), 'utf8');
  assert.ok(idxSrc.includes('Authorization: `Bearer ${t}`'));
  assert.ok(idxSrc.includes('/healthz'));
  assert.ok(idxSrc.includes('safeJsonForScript'));
  assert.ok(idxSrc.includes('export const ModelBoardPlugin ='));
  assert.ok(!idxSrc.includes('export default'), '避免 Magpie 同时加载 default 导致插件重复注册');

  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('headers[\'Authorization\'] = \'Bearer \' + apiToken'));
  assert.ok(html.includes('history.replaceState'));
  assert.ok(html.includes('localStorage'));
  assert.ok(html.includes("rr.started !== true") || html.includes('rr.busy'));
  assert.ok((html.match(/role="dialog"/g) || []).length >= 5);
  assert.ok((html.match(/aria-modal="true"/g) || []).length >= 5);
  assert.ok(html.includes('id="toasts" aria-live="polite"'));
  assert.ok(html.includes('focusin') || html.includes('keydown'));
});

// ---------------------------------------------------------------------------
// 3. 调度、重试、中断恢复与严格配置（M-04 / M-05 / L-07）
// ---------------------------------------------------------------------------

test('scheduler: 部分失败不记完成、只重试失败渠道、重试前落盘计数、成功才写 scheduleDoneDate', async (t) => {
  const dir = makeTmp(t);
  const engine = makeEngine(t, dir);
  const today = '2026-12-26';
  const now0 = new Date(2026, 11, 26, 9, 30, 0, 0).getTime();
  assert.equal(todayKey(new Date(now0)), today);
  engine.config = { ...engine.config, autoCheckin: { magpie: true, scnet: true }, time: '09:20', jitterMinutes: 0 };
  engine.scnetSession = { cookies: { Token: 'fake-scnet-token' } };

  const calls = [];
  engine.runCheckin = async (target, trigger) => {
    calls.push({ target, trigger, persistedRetryCount: readJsonSafe(engine.statePath).autoRetry?.count });
    if (calls.length === 1) {
      return { ok: false, started: true, results: [
        { provider: 'workbuddy', ok: true, outcome: 'done' },
        { provider: 'scnet', ok: false, outcome: 'failed' },
      ] };
    }
    return { ok: true, started: true, results: [{ provider: 'scnet', ok: true, outcome: 'done' }] };
  };

  const r1 = await engine.tickScheduler(now0);
  assert.equal(r1.ran, true);
  assert.equal(engine.state.scheduleDoneDate || '', '');
  assert.equal(engine.state.autoRetry.needScnet, true);
  assert.equal(engine.state.autoRetry.needMagpie, false);
  assert.equal(engine.state.autoRetry.count, 0);
  const nextAt = engine.state.autoRetry.nextAt;
  assert.equal(nextAt - now0, 30 * 60_000, '重试间隔应为 30 分钟');

  const rBefore = await engine.tickScheduler(nextAt - 1000);
  assert.equal(calls.length, 1, '未到 nextAt 不应提前重试');
  assert.ok(rBefore);

  const r2 = await engine.tickScheduler(nextAt);
  assert.equal(r2.retried, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].target, 'scnet', '只重试失败的 SCNet 渠道');
  assert.equal(calls[1].persistedRetryCount, 1, '重试运行前次数必须已递增并落盘');
  assert.equal(engine.state.scheduleDoneDate, today);
  assert.equal(engine.state.autoRetry, null);
});

test('scheduler: 最多 10 次重试与 23:30 截止；跨午夜计划时间不串日', async (t) => {
  const dir = makeTmp(t);
  const engine = makeEngine(t, dir);
  const today = '2026-12-26';
  engine.config = { ...engine.config, autoCheckin: { magpie: true, scnet: false }, time: '09:20', jitterMinutes: 0 };
  engine.state.autoRetry = { date: today, nextAt: new Date(2026, 11, 26, 23, 40).getTime(), count: 3, maxCount: 10, needMagpie: true, needScnet: false };
  let called = 0;
  engine.runCheckin = async () => { called++; return { ok: false, results: [{ provider: 'workbuddy', ok: false }] }; };
  const rCutoff = await engine.tickScheduler(new Date(2026, 11, 26, 23, 35).getTime());
  assert.equal(rCutoff.skipped, 'retry_expired_or_exhausted');
  assert.equal(called, 0);
  assert.equal(engine.state.autoRetry, null);
  assert.equal(engine.state.scheduleDoneDate || '', '', '超限/截止绝不误标已完成');

  engine.state.autoRetry = { date: today, nextAt: new Date(2026, 11, 26, 10, 0).getTime(), count: 10, maxCount: 10, needMagpie: true, needScnet: false };
  const rCount = await engine.tickScheduler(new Date(2026, 11, 26, 10, 5).getTime());
  assert.equal(rCount.skipped, 'retry_expired_or_exhausted');
  assert.equal(called, 0);

  // 计划时间钳制在指定本地日历日 23:59:59.999 内
  const lateMs = scheduledTimeMs('23:59', '2026-12-26', 60);
  assert.equal(todayKey(new Date(lateMs)), '2026-12-26');
  const eod = new Date(2026, 11, 26, 23, 59, 59, 999).getTime();
  assert.ok(lateMs <= eod);
  const nextDay = nextScheduledTimeMs({ time: '09:20', jitterMinutes: 0 }, new Date(2026, 11, 26, 10, 0).getTime());
  assert.equal(todayKey(new Date(nextDay)), '2026-12-27');
});

test('scheduler: 遗留 scheduleInProgress 中断恢复执行并记录 interrupted 日志；快照历史不含 detail', async (t) => {
  const dir = makeTmp(t);
  const engine = makeEngine(t, dir);
  const now = new Date(2026, 11, 26, 11, 0).getTime();
  const today = todayKey(new Date(now));
  engine.config = { ...engine.config, autoCheckin: { magpie: true, scnet: false }, time: '09:20', jitterMinutes: 0 };
  engine.state.scheduleInProgress = { date: today, startedAt: now - 3600_000 };
  let called = 0;
  engine.runCheckin = async () => { called++; return { ok: true, started: true, results: [{ provider: 'workbuddy', ok: true, outcome: 'done' }] }; };
  await engine.tickScheduler(now);
  assert.equal(called, 1);
  assert.equal(engine.state.scheduleInProgress, null);
  assert.equal(engine.state.scheduleDoneDate, today);
  assert.ok(engine.state.history.some(h => h.outcome === 'interrupted' && h.ok === false));
  assert.ok(engine.state.history.every(h => !('detail' in h)));
});

test('config: L-07 严格 schema 原子拒绝非法值（statusCode 400）并在 refreshMinutes 变化时重建定时器', (t) => {
  const dir = makeTmp(t);
  const engine = makeEngine(t, dir);
  const before = structuredClone(engine.config);
  for (const bad of [
    { autoCheckin: 'yes' },
    { autoCheckin: { magpie: 'true', scnet: false } },
    { time: '25:00' }, { time: '12:60' }, { time: 930 }, { time: '9:20' },
    { jitterMinutes: 'abc' }, { jitterMinutes: NaN },
    { refreshMinutes: {} },
    null, [],
  ]) {
    assert.throws(() => engine.updateConfig(bad), err => err?.statusCode === 400, `应拒绝: ${JSON.stringify(bad)}`);
    assert.deepEqual(engine.config, before, `失败后配置不得部分生效: ${JSON.stringify(bad)}`);
  }

  engine.startRefreshTimer();
  const timer1 = engine.refreshTimer;
  engine.updateConfig({ refreshMinutes: 15 });
  assert.equal(engine.config.refreshMinutes, 15);
  assert.ok(engine.refreshTimer && engine.refreshTimer !== timer1, 'refreshMinutes 变更后应重建 refreshTimer');
});

// ---------------------------------------------------------------------------
// 4. WorkBuddy 续期与严格签到状态（M-06 / M-07）
// ---------------------------------------------------------------------------

test('WorkBuddy: 状态接口 500、空 {} 或非布尔字段绝不发签到 POST', async () => {
  const origFetch = globalThis.fetch;
  try {
    for (const scenario of [
      { status: 500, body: {} },
      { status: 200, body: {} },
      { status: 200, body: { code: 0, data: {} } },
      { status: 200, body: { code: 0, data: { today_checked_in: 'false' } } },
      { status: 200, body: { code: 0, data: null } },
    ]) {
      let checkinPosts = 0;
      globalThis.fetch = async (url) => {
        if (String(url).includes('/daily-checkin')) { checkinPosts++; return jsonResponse({ code: 0 }); }
        return jsonResponse(scenario.body, scenario.status);
      };
      const r = await wbRunDailyCheckin({ access: 'a', uid: 'u1' }, 'workbuddy');
      assert.equal(r.ok, false);
      assert.equal(checkinPosts, 0, `状态查询失败绝不可发起签到 POST: ${JSON.stringify(scenario)}`);
    }

    // 正常未签 -> 发签到；0/1 与布尔接受
    let posts = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/daily-checkin')) { posts++; return jsonResponse({ code: 0, data: { credit: 25 } }); }
      return jsonResponse({ code: 0, data: { today_checked_in: 0, active: true } });
    };
    const okR = await wbRunDailyCheckin({ access: 'a', uid: 'u1' }, 'workbuddy');
    assert.equal(okR.ok, true);
    assert.equal(okR.outcome, 'claimed');
    assert.equal(posts, 1);

    // 401 标记 invalidToken
    globalThis.fetch = async () => jsonResponse({}, 401);
    const st401 = await wbFetchCheckinStatus({ access: 'bad' }, 'workbuddy');
    assert.equal(st401.ok, false);
    assert.equal(st401.invalidToken, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('WorkBuddy: 并发续期按账号串行合并、复用已轮换落盘 token 且立即持久化', async () => {
  const origFetch = globalThis.fetch;
  let refreshCalls = 0;
  let storedAuth = { access: 'old-a', refresh: 'old-r', uid: 'u1', provider: 'workbuddy' };
  let updateCalls = 0;
  const store = {
    get: () => ({ auth: { ...storedAuth } }),
    update: (p, id, patch) => { updateCalls++; storedAuth = patch.auth; return { auth: storedAuth }; },
  };
  const engine = { authStore: store };
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/v2\/plugin\/auth\/token\/refresh$/);
    refreshCalls++;
    await new Promise(r => setTimeout(r, 40));
    return jsonResponse({ data: { accessToken: 'new-a-1', refreshToken: 'new-r-1', expiresIn: 3600 } });
  };
  try {
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      refreshWbAuthSerialized(engine, 'workbuddy', 'u1', { access: 'old-a', refresh: 'old-r', provider: 'workbuddy' })));
    assert.equal(refreshCalls, 1, '5 个并发刷新必须合并为 1 次 HTTP 请求');
    assert.equal(updateCalls, 1, '新凭证必须立即落盘一次');
    assert.equal(storedAuth.access, 'new-a-1');
    assert.ok(results.every(r => r.access === 'new-a-1'));

    // 调用方仍持旧 refresh 再请求：复用已轮换落盘 token，不重复请求官方接口
    const reuse = await refreshWbAuthSerialized(engine, 'workbuddy', 'u1', { access: 'old-a', refresh: 'old-r', provider: 'workbuddy' });
    assert.equal(refreshCalls, 1);
    assert.equal(reuse.refresh, 'new-r-1');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('WorkBuddy: 仅明确 401/403 触发签到刷新重试；网络/500 错误不触发 token 续期', async () => {
  const origFetch = globalThis.fetch;
  try {
    // 场景 A：401 -> 刷新 -> 落盘 -> 重试签到成功
    let refreshCount = 0, statusCount = 0, checkinCount = 0;
    let currentAuth = { access: 'expired-a', refresh: 'valid-r', uid: 'u1', provider: 'workbuddy' };
    const engine = {
      authStore: {
        get: () => ({ auth: { ...currentAuth } }),
        update: (p, id, patch) => { currentAuth = patch.auth; },
      },
    };
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const bearer = init?.headers?.Authorization || '';
      if (u.endsWith('/token/refresh')) {
        refreshCount++;
        assert.equal(bearer, 'Bearer valid-r');
        return jsonResponse({ data: { accessToken: 'fresh-a', refreshToken: 'rotated-r', expiresIn: 3600 } });
      }
      if (u.includes('checkin-activity-status')) {
        statusCount++;
        if (bearer !== 'Bearer fresh-a') return jsonResponse({}, 401);
        // 断言重试前新凭证已落盘
        assert.equal(currentAuth.access, 'fresh-a');
        return jsonResponse({ code: 0, data: { today_checked_in: false, active: true } });
      }
      if (u.endsWith('/daily-checkin')) { checkinCount++; return jsonResponse({ code: 0, data: { credit: 40 } }); }
      throw new Error('unexpected url ' + u);
    };
    const rA = await runWbCheckinWithAuthRefresh(engine, 'workbuddy', { id: 'u1', label: 'acc' });
    assert.equal(rA.ok, true);
    assert.equal(refreshCount, 1);
    assert.equal(checkinCount, 1);
    assert.equal(currentAuth.refresh, 'rotated-r');

    // 场景 B：状态接口 500 -> 不刷新 token，不盲目 POST
    let ref500 = 0, post500 = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/token/refresh')) { ref500++; return jsonResponse({ data: { accessToken: 'x' } }); }
      if (String(url).endsWith('/daily-checkin')) { post500++; return jsonResponse({ code: 0 }); }
      return jsonResponse({ error: 'server' }, 500);
    };
    const rB = await runWbCheckinWithAuthRefresh(engine, 'workbuddy', { id: 'u1' });
    assert.equal(rB.ok, false);
    assert.equal(ref500, 0, '500 不触发 token 刷新');
    assert.equal(post500, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('WorkBuddy 额度包：401/403 才标 authInvalid，CapacityUnit 空串回退单位，ISO Z 时间精确', async () => {
  const auth = { access: 't', uid: 'u1' };
  const r401 = await fetchWorkBuddyPackages(auth, 'cn', { fetchImpl: async () => new Response('{}', { status: 401 }) });
  assert.equal(r401.ok, false);
  assert.equal(r401.authInvalid, true);
  const r500 = await fetchWorkBuddyPackages(auth, 'cn', { fetchImpl: async () => new Response('{}', { status: 500 }) });
  assert.equal(r500.authInvalid, false);

  const now = Date.parse('2026-12-26T12:00:00+08:00');
  const pk = parseWorkBuddyResources({ data: { Accounts: [
    { PackageName: 'A', CapacityUnit: '', OriginUnit: 'tokens', CycleCapacityRemain: 10, CycleEndTime: '2027-01-01T00:00:00Z' },
    { PackageName: 'B', CapacityUnit: '', OriginUnit: 'Credits', CycleCapacityRemain: 20, CycleEndTime: '2027-01-01T00:00:00Z' },
  ] } }, now);
  assert.equal(pk.some(p => p.label === 'A'), false, 'OriginUnit tokens 的包不能混入 Credits');
  assert.equal(pk.length, 1);
  assert.equal(pk[0].expireMs, Date.parse('2027-01-01T00:00:00Z'));
});

// ---------------------------------------------------------------------------
// 5. Mass / SCNet 状态与 Cookie 安全（M-08 / L-06）
// ---------------------------------------------------------------------------

test('Mass: Cookie 域名与字段名白名单过滤', () => {
  assert.equal(isAllowedMassCookieDomain('maas.antdigital.com'), true);
  assert.equal(isAllowedMassCookieDomain('antdigital.com'), true);
  assert.equal(isAllowedMassCookieDomain('auth.alipay.com'), false);
  assert.equal(isAllowedMassCookieDomain('antdigital.com.evil.com'), false);
  assert.equal(isAllowedMassCookieName('authorization'), true);
  assert.equal(isAllowedMassCookieName('ctoken'), true);
  assert.equal(isAllowedMassCookieName('_ga'), false);

  const norm = normalizeCookieHeader('Cookie: authorization=abc; _ga=G1; ctoken=ct1; marketing_id=x; JSESSIONID=js1; ALIPAYJSESSIONID=al1');
  assert.ok(norm.includes('authorization=abc') && norm.includes('ctoken=ct1') && norm.includes('JSESSIONID=js1'));
  assert.ok(!norm.includes('_ga=') && !norm.includes('marketing_id='));
});

test('Mass: CANCELLED/过期套餐不计可用；查询失败保留上次成功余额与更新时间、不覆盖 Cookie', async (t) => {
  const now = Date.parse('2027-01-10T12:00:00+08:00');
  const parsed = parseMassPlanPayload(
    { success: true, data: { totalRemainingCredit: 900, totalCredit: 500 } },
    { success: true, data: { packages: [
      { instanceUniqueId: 'c1', packageDisplayName: '已取消套餐', remainingCredit: 80, totalCredit: 80, status: 'CANCELLED', expireTime: '2027-02-01' },
      { instanceUniqueId: 'e1', packageDisplayName: '已过期套餐', remainingCredit: 70, totalCredit: 70, status: 'ACTIVE', expireTime: '2026-12-31' },
      { instanceUniqueId: 'a1', packageDisplayName: '生效套餐', remainingCredit: 5, totalCredit: 100, status: 'ACTIVE', expireTime: '2027-01-20' },
    ] } },
    now,
  );
  assert.equal(parsed.totalRemaining, 5, '可用余额只算 active + usable 且未过期的套餐');
  assert.equal(parsed.reportedTotalRemaining, 900, '上游原始汇总另存');
  assert.equal(parsed.plans.find(p => p.code || p.name === '已取消套餐').usable, false);

  // 引擎级缓存保留验证
  const dir = makeTmp(t);
  const engine = makeEngine(t, dir);
  engine.massSession = { cookie: 'authorization=orig-cookie', tenantId: 'tenant-1', updatedAt: 1000, userInfo: { loginName: 'sytong1123@163.com' } };

  const origFetch = globalThis.fetch;
  try {
    let failMode = false;
    globalThis.fetch = async (url) => {
      if (failMode) return jsonResponse({ success: false, message: 'session expired' }, 401);
      const u = String(url);
      const body = u.endsWith('/overview')
        ? { success: true, data: { totalRemainingCredit: 50, totalCredit: 100 } }
        : { success: true, data: { packages: [{ instanceUniqueId: 'p1', packageDisplayName: '套餐A', totalCredit: 100, remainingCredit: 50, status: 'ACTIVE', expireTime: '2099-01-01' }] } };
      return jsonResponse(body);
    };
    const first = await engine.getMassState(true);
    assert.equal(first.sessionError, '');
    assert.ok(first.credits && first.updatedAt > 1000);
    assert.ok(!JSON.stringify(first).includes('sytong1123@163.com'), 'Mass loginName 需脱敏');

    failMode = true;
    const second = await engine.getMassState(true);
    assert.ok(second.sessionError, '失败时应给出 sessionError');
    assert.ok(second.expired || second.sessionError);
    assert.deepEqual(second.credits, first.credits, '失败不得清空上次成功套餐缓存');
    assert.equal(second.updatedAt, first.updatedAt, 'updatedAt 保持最后成功时间不被 now 覆盖');
    assert.ok(second.lastAttemptAt >= first.updatedAt);
    assert.equal(engine.massSession.cookie, 'authorization=orig-cookie', '失败不得改写 Cookie');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SCNet: 过滤过期与未启用包、totalBalance 只算有效余额、不输出 keyMask/tokenPlanMeta', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    let payload;
    if (u.includes('curuser-group-list')) payload = { code: '0', data: [{ accountId: 'A1', isGroupLeader: 'Leader' }] };
    else if (u.includes('resource/list/statistics')) {
      payload = { code: '0', data: { totalBalance: 99999999, records: [
        { id: '1', resourceId: 'M1', balance: '10000000', purchaseCount: '10000000', status: 'enable', expireTime: '2099-01-01 00:00:00' },
        { id: '2', resourceId: 'M2', balance: '50000000', purchaseCount: '50000000', status: 'disable', expireTime: '2099-01-01 00:00:00' },
        { id: '3', resourceId: 'M3', balance: '30000000', purchaseCount: '30000000', status: 'enable', expireTime: '2020-01-01 00:00:00' },
      ] } };
    } else if (u.includes('tokenplan/list')) {
      payload = { code: '0', data: [
        { name: '有效套餐', resourceId: 'TP1', status: 'enable', usedAmount: 1, totalAmount: 100, unit: 'CREDITS', maxExpireTime: '2099-01-01 00:00:00', keyMask: 'sk-****-1234' },
        { name: '停用套餐', resourceId: 'TP2', status: 'disable', usedAmount: 0, totalAmount: 100, unit: 'CREDITS', maxExpireTime: '2099-01-01 00:00:00' },
        { name: '过期套餐', resourceId: 'TP3', status: 'enable', usedAmount: 0, totalAmount: 100, unit: 'CREDITS', maxExpireTime: '2020-01-01 00:00:00' },
      ] };
    } else payload = { code: '0', data: [] };
    return jsonResponse(payload);
  };
  try {
    const sess = { cookies: { Token: 'test-token' } };
    const c = await fetchScnetCredits(sess);
    assert.equal(c.ok, true);
    assert.equal(c.credits.totalBalance, 10000000);
    assert.equal(c.credits.reportedTotalBalance, 99999999);
    assert.ok(c.credits.packs.every(p => p.id !== '2'), 'disable 包不进入可用量包列表');

    const tp = await fetchScnetTokenPlans(sess);
    assert.equal(tp.ok, true);
    assert.equal(tp.plans.length, 1);
    assert.equal(tp.plans[0].name, '有效套餐');
    assert.ok(!('keyMask' in tp.plans[0]));
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 6. 到期聚合与 QwenWork 边界（PoC A/D、L-05）
// ---------------------------------------------------------------------------

test('expiry: 已过期与混单位严格隔离不混加', () => {
  const now = Date.parse('2026-12-26T12:00:00+08:00');
  const s = buildExpirySummary([
    { label: '未来包', remain: 50, expireMs: now + 86400_000, unit: 'Credits' },
    { label: '无到期时间', remain: 20, expireMs: null, unit: 'Credits' },
    { label: '已过期包', remain: 100, expireMs: now - 1000, unit: 'Credits' },
    { label: 'Tokens 包', remain: 999, expireMs: now + 86400_000, unit: 'Tokens' },
  ], { unit: 'Credits', now });
  assert.equal(s.totalRemain, 70, 'totalRemain 只含未过期正余额（未来+无到期时间）');
  assert.equal(s.expiredTotal, 100);
  assert.equal(s.unknownTotal, 20);
  assert.equal(s.unitMismatchCount, 1);
  assert.equal(s.nearest.amount, 50);
  assert.ok(!JSON.stringify(s.allBatches).includes('已过期包'));
  assert.ok(!JSON.stringify(s.allBatches).includes('Tokens 包'));
});

test('QwenWork: account-context 失败时批次标「积分批次」且不伪装月度到期', async () => {
  const r = await fetchQwenWorkLots({ access: 'tok' }, {
    fetchImpl: async (url) => {
      if (String(url).includes('account-context')) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ data: { active_wallets: { wallets: [
        { balance: 50, valid_to: '2027-02-01T00:00:00+08:00' },
      ] } } }) };
    },
  });
  assert.equal(r.ok, true);
  assert.ok(r.contextError);
  assert.equal(r.lots.length, 1);
  assert.equal(r.lots[0].label, '积分批次');
});

// ---------------------------------------------------------------------------
// 7. 快照账号标签脱敏与前端渲染输出验证（M-09 / L-01 / L-02 / L-09）
// ---------------------------------------------------------------------------

test('buildOauthGroupFromLogin: 邮箱标签在 user 与批次 account 中均脱敏，quotaError 保留', async (t) => {
  const dir = makeTmp(t);
  const fakeStore = makeFakeAuthStore({
    workbuddy: [
      { id: 'u1', label: 'mengyunqing1@gmail.com', auth: {} },
      { id: 'u2', label: '故梦', auth: {} },
    ],
  });
  const engine = makeEngine(t, dir, { authStore: fakeStore });
  for (const id of ['u1', 'u2']) {
    engine.oauthCache.set(`workbuddy:${id}`, {
      at: Date.now(),
      data: { items: [{ label: '赠送包', remain: 10, expireMs: null, unit: 'credits' }], remainTotal: 10, checkin: { supported: true, state: 'unknown', label: '待核对' }, quotaError: '上游超时' },
    });
  }
  const group = await buildOauthGroupFromLogin(engine, 'workbuddy', 'workbuddy', 'WorkBuddy', '', {}, { force: false });
  const users = group.accounts.map(a => a.user).join('|');
  const accFields = group.expiry.flatMap(e => (e.allBatches || []).flatMap(b => b.items.map(i => i.account))).join('|');
  assert.ok(!users.includes('mengyunqing1@gmail.com'));
  assert.ok(users.includes('me***@gmail.com'));
  assert.ok(!accFields.includes('mengyunqing1@gmail.com'));
  assert.equal(group.accounts[0].quotaError, '上游超时');
});

test('render.js: Mass 失败态/非生效套餐过滤、SCNet 会话异常、quotaError、已过期提示与运行日志字段', () => {
  const src = fs.readFileSync(path.join(PROJECT_ROOT, 'page', 'render.js'), 'utf8');
  const patched = src.replace(
    'window.BoardRender = {',
    'window.__internals = { massCardInner, scnetCardInner, oauthCardInner, batchTimelineHtml }; window.BoardRender = {',
  );
  assert.notEqual(patched, src);
  const sandbox = { window: {}, document: { addEventListener() {}, querySelectorAll: () => [] }, setInterval, setTimeout, console };
  vm.createContext(sandbox);
  vm.runInContext(patched, sandbox);
  const { massCardInner, scnetCardInner, oauthCardInner, batchTimelineHtml } = sandbox.window.__internals;

  const now = Date.now();
  const msHtml = massCardInner({
    key: 'mass', title: '蚂蚁 Mass',
    massState: {
      bound: true, sessionError: 'verifyUserSession failed', expired: true, updatedAt: now - 60000, lastAttemptAt: now,
      credits: { totalRemaining: 500, plans: [
        { name: '有效生效套餐X', active: true, status: 'ACTIVE', remainAmount: 5, totalAmount: 100, expireMs: now + 86400_000 },
        { name: '已取消隐藏套餐Y', active: false, status: 'CANCELLED', remainAmount: 495, totalAmount: 500 },
      ] },
    },
    expiry: [], checkin: { label: '' },
  });
  assert.ok(msHtml.includes('查询失败'));
  assert.ok(msHtml.includes('verifyUserSession failed'));
  assert.ok(msHtml.includes('最后成功更新'));
  assert.ok(msHtml.includes('有效生效套餐X'));
  assert.ok(!msHtml.includes('已取消隐藏套餐Y'), '非 active 套餐不得作为可用套餐卡展示');

  const scHtml = scnetCardInner({
    key: 'scnet', title: '国家超算 SCNet',
    scnetState: { bound: true, error: 'SCNet 登录已过期', credits: { packs: [], totalBalance: 888888 } },
    expiry: [], checkin: { label: '会话过期' },
  });
  assert.ok(scHtml.includes('SCNet 会话异常') && scHtml.includes('SCNet 登录已过期'));
  assert.ok(!scHtml.includes('888888'), '会话异常时不能把旧余额当实时 KPI 展示');

  const wbHtml = oauthCardInner({
    key: 'workbuddy', title: 'WorkBuddy', error: '', checkinSupported: true,
    summary: { count: 1, checked: 0, totalCredits: 10 }, expiry: [],
    accounts: [{ id: 'a1', user: 'me***@gmail.com', remainTotal: 10, quotaError: 'billing 502', checkin: { supported: true, state: 'unknown', label: '待核对' } }],
  });
  assert.ok(wbHtml.includes('billing 502'));
  assert.ok(wbHtml.includes('待核对'));

  const tlHtml = batchTimelineHtml({ totalRemain: 0, unknownTotal: 0, expiredTotal: 66, unit: 'Credits', allBatches: [] }, 'g', 0);
  assert.ok(tlHtml.includes('66') && tlHtml.includes('已过期'), '空剩余时也须提示已过期隔离数量');

  assert.ok(src.includes('tabindex="0" role="button"'));
  assert.ok(src.includes("addEventListener('focusin'") && src.includes("addEventListener('click'"));
  assert.ok(src.includes("h.providerLabel || h.label"));
  assert.ok(src.includes("h.type === 'checkin' || h.type === 'schedule'"));

  const css = fs.readFileSync(path.join(PROJECT_ROOT, 'page', 'style.css'), 'utf8');
  assert.ok(css.includes('--muted: #9aaac3') && css.includes('--muted: #475569'));
  // index.mjs 的 Windows 脱离进程树启动：不得再用 cmd/PowerShell 双引号转义（改用 dataDir 下 .cmd 启动器 + 单引号字面量）
  const idxSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'index.mjs'), 'utf8');
  assert.ok(idxSrc.includes("run-service.cmd"));
  assert.ok(!idxSrc.includes('cmd.exe /c ${quote(inner)}'), '避免 cmd /c 多层反斜杠引号转义');

  assert.ok(css.includes('linear-gradient(120deg, #4f46e5, #6d28d9 55%, #0369a1)'));
  assert.ok(css.includes('.trend-col:focus-visible'));
});

// ---------------------------------------------------------------------------
// 8. H-02：SCNet 领取状态三态（true / false / unknown），未知绝不判已领、不静默跳过
// ---------------------------------------------------------------------------

test('H-02 SCNet: redeem-status 5xx/超时/缺项/未知状态码时 allClaimed=false、签到返回失败并进入重试；已确认 status=20 才算已领', async (t) => {
  const { scnetOverview, scnetCheckin } = await import('../src/scnet.mjs');
  const origFetch = globalThis.fetch;
  const ACT = {
    marketActivityId: 'ACT-1', activityName: '每日免费领取 Tokens', activityGoals: '每日免费领 3000 万 Token',
    contentLinkExtra: '每日免费', plainActivityContent: '每日领取', status: 'enable', hasResource: true, eligible: true,
  };

  function installMock(redeemMode) {
    const stats = { claims: 0, statusQueries: 0 };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('current-user-info')) return jsonResponse({ code: '0', data: { userName: 'tester', mobilephoneNum: '13800001111' } });
      if (u.includes('published/list')) return jsonResponse({ code: '0', data: { records: [ACT], pages: 1 } });
      if (u.includes('redeem-status')) {
        stats.statusQueries++;
        if (redeemMode === '500') return jsonResponse({ msg: 'upstream error' }, 500);
        if (redeemMode === 'timeout') throw Object.assign(new Error('aborted due to timeout'), { name: 'TimeoutError' });
        if (redeemMode === 'missing') return jsonResponse({ code: '0', data: { activityStatusList: [] } }); // 缺项
        if (redeemMode === 'unknown-code') return jsonResponse({ code: '0', data: { activityStatusList: [{ activityCode: 'ACT-1', status: 77 }] } });
        return jsonResponse({ code: '0', data: { activityStatusList: [{ activityCode: 'ACT-1', status: 20 }] } });
      }
      if (u.includes('claim-and-redeem')) {
        stats.claims++;
        return jsonResponse({ code: '0', data: true });
      }
      if (u.includes('curuser-group-list')) return jsonResponse({ code: '0', data: [{ accountId: 'A1', isGroupLeader: 'Leader' }] });
      if (u.includes('resource/list/statistics')) return jsonResponse({ code: '0', data: { records: [] } });
      if (u.includes('tokenplan/list')) return jsonResponse({ code: '0', data: [] });
      return jsonResponse({ code: '0', data: [] });
    };
    return stats;
  }

  try {
    for (const mode of ['500', 'timeout', 'missing', 'unknown-code']) {
      const stats = installMock(mode);
      const sess = { cookies: { Token: 'tok-test', jsessionid: 'js-test' } };
      const ov = await scnetOverview(sess, { refreshCredits: false });
      assert.equal(ov.bound, true);
      assert.equal(ov.activities[0].claimed, null, `${mode}: 查询失败应为 unknown(null)`);
      assert.equal(ov.allClaimed, false, `${mode}: allClaimed 必须只在全为 true 时为 true`);

      const ck = await scnetCheckin(sess);
      assert.equal(ck.ok, false, `${mode}: 未确认到账绝不可返回 ok:true`);
      assert.notEqual(ck.outcome, 'done');
      assert.notEqual(ck.outcome, 'claimed');
      assert.ok(stats.claims >= 1, `${mode}: 不可静默跳过领取请求（0 次 claim）`);
    }

    // 正常已领取（status=20）跳过 POST 并返回 done ok:true
    {
      const stats = installMock('confirmed');
      const ck = await scnetCheckin({ cookies: { Token: 'tok-test' } });
      assert.equal(ck.ok, true);
      assert.equal(ck.outcome, 'done');
      assert.equal(stats.claims, 0);
    }

    // 未领取 false -> 领取一次 -> 复核 status=20 -> 返回 claimed ok:true
    {
      let claimedFlag = false;
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('current-user-info')) return jsonResponse({ code: '0', data: { userName: 'tester' } });
        if (u.includes('published/list')) return jsonResponse({ code: '0', data: { records: [ACT], pages: 1 } });
        if (u.includes('claim-and-redeem')) { claimedFlag = true; return jsonResponse({ code: '0', data: true }); }
        if (u.includes('redeem-status')) return jsonResponse({ code: '0', data: { activityStatusList: [{ activityCode: 'ACT-1', status: claimedFlag ? 20 : 0 }] } });
        return jsonResponse({ code: '0', data: {} });
      };
      const ck = await scnetCheckin({ cookies: { Token: 'tok-test' } });
      assert.equal(ck.ok, true);
      assert.equal(ck.outcome, 'claimed');
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 11. WorkBuddy 过期积分必须注明归属账号（单账号与多账号、趋势明细栏）
// ---------------------------------------------------------------------------

test('WorkBuddy 过期积分标注归属账号：单账号也写 account，趋势明细按账号拆分', async (t) => {
  const dir = makeTmp(t);
  const fakeStore = makeFakeAuthStore({
    'workbuddy-ai': [{ id: 'u1', label: 'me***@gmail.com', auth: {} }],
  });
  const engine = makeEngine(t, dir, { authStore: fakeStore });
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const expireMs = dayStart.getTime() + 5 * 86400_000 + 3600_000;
  engine.oauthCache.set('workbuddy-ai:u1', {
    at: Date.now(),
    data: {
      items: [{ label: 'Bonus Pack', remain: 116, expireMs, unit: 'credits' }],
      remainTotal: 116,
      checkin: { supported: true, state: 'unknown', label: '待核对' },
    },
  });
  const single = await buildOauthGroupFromLogin(engine, 'workbuddy-ai', 'workbuddy-ai', 'WorkBuddy AI（国际版）', 'WAI', {}, { force: false });
  const accs = single.expiry.flatMap(e => (e.allBatches || []).flatMap(b => b.items.map(i => i.account)));
  assert.deepEqual(accs, ['me***@gmail.com'], '单账号 WorkBuddy 积分批次也必须带账号名');

  const src = fs.readFileSync(path.join(PROJECT_ROOT, 'page', 'render.js'), 'utf8');
  const patched = src.replace(
    'window.BoardRender = {',
    'window.__internals = { buildOverviewBlocks, getTrendDayDetails: () => trendDayDetails }; window.BoardRender = {',
  );
  assert.notEqual(patched, src);
  const FixedDate = class extends Date {
    constructor(...args) { if (!args.length) super(dayStart.getTime() + 3600_000); else super(...args); }
    static now() { return dayStart.getTime() + 3600_000; }
  };
  const sandbox = { window: {}, document: { addEventListener() {}, querySelectorAll: () => [] }, setInterval, setTimeout, console, Date: FixedDate };
  vm.createContext(sandbox);
  vm.runInContext(patched, sandbox);
  const { buildOverviewBlocks, getTrendDayDetails } = sandbox.window.__internals;
  buildOverviewBlocks({
    summary: { totalCheckTargets: 1, totalChecked: 0 },
    groups: [
      { ...single, accounts: single.accounts.map(a => ({ ...a, user: 'me***@gmail.com' })) },
      {
        key: 'workbuddy', title: 'WorkBuddy（国内版）',
        accounts: [{ id: 'a1', user: '故梦' }, { id: 'a2', user: '0x463' }],
        expiry: [{
          unit: 'credits', empty: false, totalRemain: 20,
          allBatches: [{ expireMs, amount: 20, unit: 'credits', items: [
            { label: '赠送包', account: '故梦', amount: 8 },
            { label: '赠送包', account: '0x463', amount: 12 },
          ] }],
        }],
      },
    ],
  });
  const details = getTrendDayDetails().filter(x => x.hasVal);
  assert.equal(details.length, 1);
  const html = details[0].html;
  assert.ok(html.includes('WB AI') && html.includes('me***@gmail.com'), 'WB AI 趋势明细需注明单账号');
  assert.ok(html.includes('WB 国内') && html.includes('故梦') && html.includes('0x463'), 'WB 国内多账号到期需分别标注账号');
  assert.ok(html.includes('class="trend-pill-acc"'));
});
