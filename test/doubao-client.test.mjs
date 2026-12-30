// 豆包本地客户端签到测试：全部使用注入的 mock，不拉起真实客户端、不读写真实凭证、不请求真实豆包接口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { findDoubaoClient, launchDoubaoClient, runDoubaoClientCheckin } from '../src/doubao-client.mjs';
import { BoardEngine } from '../src/board.mjs';
import { buildOauthGroupFromLogin } from '../src/login-board.mjs';
import { createModelBoardServer } from '../server.mjs';

const EXE = 'D:\\Doubao\\Doubao.exe';
const FAKE_ENV = {
  LOCALAPPDATA: 'C:\\Users\\Tester\\AppData\\Local',
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
};

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-doubao-client-test-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function makeMemoryAuthStore(accounts = []) {
  return {
    list: (p) => (p === 'doubao-work' ? accounts.map(a => ({ ...a })) : []),
    get: (p, id) => (p === 'doubao-work' ? accounts.find(a => a.id === id) || null : null),
  };
}

/** 模拟 ChildProcess EventEmitter */
function fakeChild({ behavior, pid = 4321 }) {
  const c = new EventEmitter();
  c.pid = pid;
  let unrefCalled = false;
  c.unref = () => { unrefCalled = true; };
  c._wasUnref = () => unrefCalled;
  queueMicrotask(() => behavior(c));
  return c;
}

test('findDoubaoClient：环境变量覆盖、注册表 DisplayIcon 与常见目录查找，以及未安装场景', () => {
  // 1) 显式 env 覆盖优先
  const f1 = findDoubaoClient({ platform: 'win32', env: { ...FAKE_ENV, MODEL_BOARD_DOUBAO_EXE: 'E:\\Custom\\Doubao.exe' }, isFile: p => p === 'E:\\Custom\\Doubao.exe', existsSync: () => false, spawnSyncFn: () => ({ status: 1, stdout: '' }) });
  assert.equal(f1.installed, true);
  assert.equal(f1.exePath, 'E:\\Custom\\Doubao.exe');

  // 2) 注册表卸载项 DisplayIcon（D:\Doubao\icon.ico,0）推导出 D:\Doubao\Doubao.exe
  const regOut = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Doubao',
    '    DisplayName    REG_SZ    豆包',
    '    DisplayIcon    REG_SZ    "D:\\Doubao\\icon.ico",0',
    '',
  ].join('\r\n');
  const f2 = findDoubaoClient({
    platform: 'win32', env: FAKE_ENV, existsSync: () => false,
    spawnSyncFn: (cmd, args) => (args[1] === 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' ? { status: 0, stdout: regOut } : { status: 1, stdout: '' }),
    isFile: p => p === EXE,
  });
  assert.equal(f2.installed, true);
  assert.equal(f2.exePath, EXE);

  // 3) 全盘都找不到 -> installed: false
  const f3 = findDoubaoClient({ platform: 'win32', env: FAKE_ENV, existsSync: () => false, isFile: () => false, spawnSyncFn: () => ({ status: 1, stdout: '' }) });
  assert.equal(f3.installed, false);
  assert.equal(f3.reason, 'not_installed');

  // 4) 非 Windows -> 不支持提示
  const f4 = findDoubaoClient({ platform: 'darwin', env: {}, isFile: () => true });
  assert.equal(f4.installed, false);
  assert.equal(f4.reason, 'unsupported_os');
});

test('findDoubaoClient：优先纯文件解析 .lnk 快捷方式（不触发 reg.exe）；reg 被拦截时优雅降级', () => {
  const lnkPath = 'C:\\Users\\Tester\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\豆包.lnk';
  // 构造包含 ASCII 目标路径的最小 lnk 字节串（真实 lnk 在 LinkInfo 区含明文本路径）
  const lnkBuf = Buffer.from(`xx\x00${EXE}\x00yy`, 'latin1');
  let regCalled = 0;
  const f = findDoubaoClient({
    platform: 'win32', env: { ...FAKE_ENV, APPDATA: 'C:\\Users\\Tester\\AppData\\Roaming' },
    existsSync: () => false,
    isFile: p => p === EXE,
    readFileSync: p => { if (p === lnkPath) return lnkBuf; throw new Error('ENOENT'); },
    readdirSync: p => (p.endsWith('Programs') ? ['豆包.lnk'] : []),
    spawnSyncFn: () => { regCalled++; throw new Error('reg.exe blocked'); },
  });
  assert.equal(f.installed, true);
  assert.equal(f.exePath, EXE);
  assert.equal(regCalled, 0, '已通过快捷方式定位客户端时不应再调用 reg.exe');

  // 快捷方式未命中且 reg.exe 被拦截/抛错 -> 返回 installed:false 而不是抛出异常
  const f2 = findDoubaoClient({
    platform: 'win32', env: FAKE_ENV, existsSync: () => false, isFile: () => false,
    readFileSync: () => { throw new Error('ENOENT'); }, readdirSync: () => [],
    spawnSyncFn: () => { throw new Error('PROGRAM BLOCKED BY SECURITY POLICY'); },
  });
  assert.equal(f2.installed, false);
});

test('launchDoubaoClient：区分持续运行/单实例移交、异步 error、立即非零退出与同步异常', async () => {
  // 1) 超过宽限期仍在运行 -> client_launched
  const r1 = await launchDoubaoClient({
    exePath: EXE, graceMs: 40,
    spawnFn: () => fakeChild({ behavior: () => {} }),
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.outcome, 'client_launched');

  // 2) 宽限期内退出码 0（已有客户端实例，激活窗口后移交） -> client_launched
  const r2 = await launchDoubaoClient({
    exePath: EXE, graceMs: 80,
    spawnFn: () => fakeChild({ behavior: c => setImmediate(() => c.emit('exit', 0, null)) }),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.handedOff, true);

  // 3) 触发 error 事件（如 EACCES） -> client_launch_failed
  const r3 = await launchDoubaoClient({
    exePath: EXE, graceMs: 80,
    spawnFn: () => fakeChild({ behavior: c => setImmediate(() => c.emit('error', Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }))) }),
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.outcome, 'client_launch_failed');
  assert.match(r3.message, /EPERM/);

  // 4) ENOENT -> 提示找不到客户端可执行文件
  const r4 = await launchDoubaoClient({
    exePath: EXE, graceMs: 80,
    spawnFn: () => fakeChild({ behavior: c => setImmediate(() => c.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }))) }),
  });
  assert.equal(r4.ok, false);
  assert.match(r4.message, /找不到客户端可执行文件/);

  // 5) 宽限期内非零退出（退出码 5） -> client_launch_failed
  const r5 = await launchDoubaoClient({
    exePath: EXE, graceMs: 80,
    spawnFn: () => fakeChild({ behavior: c => setImmediate(() => c.emit('exit', 5, null)) }),
  });
  assert.equal(r5.ok, false);
  assert.equal(r5.outcome, 'client_launch_failed');
  assert.match(r5.message, /退出码 5/);

  // 6) spawn 同步抛异常 -> client_launch_failed（不向外抛出裸异常）
  const r6 = await launchDoubaoClient({ exePath: EXE, graceMs: 40, spawnFn: () => { throw new Error('spawnSync blocked'); } });
  assert.equal(r6.ok, false);
  assert.match(r6.message, /spawnSync blocked/);
});

test('runDoubaoClientCheckin：未安装、启动失败、成功拉起三类返回均带明确可操作提示且 retryable:false', async () => {
  const nf = await runDoubaoClientCheckin({ find: () => ({ installed: false }), launch: async () => { throw new Error('must not launch'); } });
  assert.equal(nf.ok, false);
  assert.equal(nf.outcome, 'client_not_found');
  assert.equal(nf.retryable, false);
  assert.match(nf.message, /未检测到本机已安装的豆包客户端/);
  assert.match(nf.message, /https:\/\/www\.doubao\.com\//);
  assert.match(nf.message, /MODEL_BOARD_DOUBAO_EXE/);

  const lf = await runDoubaoClientCheckin({
    find: () => ({ installed: true, exePath: EXE }),
    launch: async () => ({ ok: false, message: '豆包客户端启动失败：权限被拒绝' }),
  });
  assert.equal(lf.ok, false);
  assert.equal(lf.outcome, 'client_launch_failed');
  assert.equal(lf.retryable, false);
  assert.match(lf.message, /权限被拒绝/);
  assert.match(lf.message, /手动双击桌面/);

  const ok = await runDoubaoClientCheckin({
    find: () => ({ installed: true, exePath: EXE }),
    launch: async () => ({ ok: true }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.outcome, 'client_launched');
  assert.equal(ok.retryable, false);
  assert.match(ok.message, /请在客户端内完成/);
  assert.match(ok.message, /点击「刷新」/);
});

test('BoardEngine：豆包签到改为拉起客户端且不请求任何豆包接口、不虚报已签到；all/定时任务不触发客户端或接口签到', async (t) => {
  const dir = makeTmp(t);
  const authStore = makeMemoryAuthStore([{ id: 'db1', label: '豆包A', session: { cookieHeader: 'sessionid=fakecookie123' } }]);
  const origFetch = globalThis.fetch;
  const fetchUrls = [];
  globalThis.fetch = async (u) => { fetchUrls.push(String(u)); return new Response('{}', { status: 200 }); };
  t.after(() => { globalThis.fetch = origFetch; });

  // 1) 客户端未安装
  let findCalls = 0;
  const engNotFound = new BoardEngine({
    dataDir: dir, pageFile: path.join(dir, 'data1.js'), authStore,
    doubaoClient: { find: () => { findCalls++; return { installed: false }; }, launch: async () => { throw new Error('must not call launch'); } },
  });
  t.after(() => engNotFound.stopTimers());
  const r1 = await engNotFound.runCheckin('doubao-work', 'manual');
  assert.equal(r1.ok, false);
  assert.equal(r1.clientLaunch, true);
  assert.equal(r1.results[0].outcome, 'client_not_found');
  assert.equal(findCalls, 1);
  assert.equal(fetchUrls.length, 0, '豆包客户端签到流程不得发起任何网络接口请求');
  assert.deepEqual(engNotFound.state.checkin, {}, '拉起结果不应写入已签到状态');

  // 2) 客户端拉起成功
  const engOk = new BoardEngine({
    dataDir: path.join(dir, 'ok'), pageFile: path.join(dir, 'data2.js'), authStore,
    doubaoClient: { find: () => ({ installed: true, exePath: EXE }), launch: async () => ({ ok: true }) },
  });
  t.after(() => engOk.stopTimers());
  const r2 = await engOk.runCheckin('doubao-work', 'web');
  assert.equal(r2.ok, true);
  assert.equal(r2.clientLaunch, true);
  assert.equal(r2.results[0].outcome, 'client_launched');
  assert.deepEqual(engOk.state.checkin, {}, '拉起客户端不等于已签到完成，状态须由只读状态查询确认');
  assert.equal(engOk.state.history[0].outcome, 'client_launched');
  assert.equal(fetchUrls.length, 0);

  // 3) 一键全部 / 定时调度：不调用豆包客户端也不调用豆包接口
  let allFindCalls = 0;
  const engAll = new BoardEngine({
    dataDir: path.join(dir, 'all'), pageFile: path.join(dir, 'data3.js'), authStore,
    doubaoClient: { find: () => { allFindCalls++; return { installed: true, exePath: EXE }; }, launch: async () => ({ ok: true }) },
  });
  t.after(() => engAll.stopTimers());
  const r3 = await engAll.runCheckin('all', 'schedule');
  assert.equal(r3.results.some(r => r.provider === 'doubao-work'), false, 'all 调度结果不应包含豆包待重试项');
  assert.equal(allFindCalls, 0);
  assert.equal(fetchUrls.length, 0);

  // 4) 快照分组元数据：clientCheckinOnly = true 且 canAuto/autoEnabled 为 false
  const g = await buildOauthGroupFromLogin(engOk, 'doubao-work', 'doubao-work', '豆包工作 Doubao Work', '豆', { clientCheckinOnly: true, canAuto: false });
  assert.equal(g.clientCheckinOnly, true);
  assert.equal(g.actions.canAuto, false);
  assert.equal(g.actions.autoEnabled, false);
});

test('HTTP 接口与侧栏回执：豆包客户端签到同步返回未安装/启动失败/成功提示，并受 Token 保护', async (t) => {
  const dir = makeTmp(t);
  let mode = 'not_found';
  const engine = new BoardEngine({
    dataDir: dir, port: 0, pageFile: path.join(dir, 'data.js'), authStore: makeMemoryAuthStore(),
    doubaoClient: {
      find: () => (mode === 'not_found' ? { installed: false } : { installed: true, exePath: EXE }),
      launch: async () => (mode === 'fail' ? { ok: false, message: '豆包客户端启动失败：客户端启动后立即退出（退出码 1）' } : { ok: true }),
    },
  });
  t.after(() => engine.stopTimers());
  engine.buildSnapshot = async () => ({ generated: new Date().toISOString(), groups: [], summary: {} });
  const token = 'testtoken_doubao_client_1234567890';
  const app = createModelBoardServer({
    dataDir: dir, port: 0, token, engine, pageFile: path.join(dir, 'data.js'),
    exitOnShutdown: false, initialSnapshot: false,
  });
  const port = await app.listenOnce(0);
  t.after(() => app.close({ stopTimers: true }));
  const headers = { Authorization: `Bearer ${token}`, 'X-Model-Board': '1', 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` };

  // 未授权访问 -> 401
  const unauth = await fetch(`http://127.0.0.1:${port}/api/checkin`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Model-Board': '1' }, body: JSON.stringify({ target: 'doubao-work' }) });
  assert.equal(unauth.status, 401);

  // 1) 未安装：HTTP 200 + ok:false + clientLaunch:true + 明确 message
  const r1 = await (await fetch(`http://127.0.0.1:${port}/api/checkin`, { method: 'POST', headers, body: JSON.stringify({ target: 'doubao-work' }) })).json();
  assert.equal(r1.clientLaunch, true);
  assert.equal(r1.ok, false);
  assert.equal(r1.outcome, 'client_not_found');
  assert.match(r1.message, /未检测到本机已安装的豆包客户端/);

  // 2) 启动失败
  mode = 'fail';
  const r2 = await (await fetch(`http://127.0.0.1:${port}/api/checkin`, { method: 'POST', headers, body: JSON.stringify({ target: 'doubao-work' }) })).json();
  assert.equal(r2.ok, false);
  assert.equal(r2.outcome, 'client_launch_failed');
  assert.match(r2.message, /退出码 1/);

  // 3) 成功拉起
  mode = 'ok';
  const r3 = await (await fetch(`http://127.0.0.1:${port}/api/checkin`, { method: 'POST', headers, body: JSON.stringify({ target: 'doubao-work' }) })).json();
  assert.equal(r3.ok, true);
  assert.equal(r3.clientLaunch, true);
  assert.equal(r3.outcome, 'client_launched');

  // 4) 侧栏 page-request：未安装时同步回执 ok:false 并写入 pageReceipt
  mode = 'not_found';
  const sr = await (await fetch(`http://127.0.0.1:${port}/api/page-request`, {
    method: 'POST', headers, body: JSON.stringify({ id: 'db-side-1', action: 'checkin', target: 'doubao-work' }),
  })).json();
  assert.equal(sr.ok, false);
  assert.equal(sr.receipt.ok, false);
  assert.equal(engine.pageReceipt.id, 'db-side-1');
  assert.match(engine.pageReceipt.message, /未检测到本机已安装的豆包客户端/);
});

test('前端 render.js 为豆包客户端签到卡片渲染「客户端签到」按钮与说明文案', async () => {
  const code = fs.readFileSync(new URL('../page/render.js', import.meta.url), 'utf8');
  assert.ok(code.includes('客户端签到'));
  const web = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(web.includes('render.js?v=7'), '前端静态资源版本号应升级避免旧缓存');
  assert.ok(web.includes('rr?.clientLaunch'), 'web 面板应处理客户端签到返回提示');
});
