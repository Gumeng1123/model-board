// 局域网手机桥接服务（Phone Link）：
// 手机 App 通过扫码获得「局域网地址 + 配对令牌」后连接本服务，实时接收看板快照（SSE 推送）并可触发刷新 / 签到。
// 安全模型：独立端口监听（默认主端口+1）、独立配对令牌（与本地 API 令牌隔离，DPAPI 落盘）、
// /api/pair 限流、Bearer 令牌校验、CORS 仅回显来源、绝不返回任何密钥与未脱敏数据。
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { readProtectedJson, writeProtectedJson } from './secure-store.mjs';

const VERSION = '1.0.0';
const PAIR_WINDOW_MS = 5 * 60_000;
const PAIR_MAX_ATTEMPTS = 10;
const HEARTBEAT_MS = 20_000;
const FIREWALL_RULE_NAME = 'ModelBoard Phone Link';

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function listLanIpv4s() {
  const out = [];
  const seen = new Set();
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const ni of list || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      const addr = String(ni.address || '');
      if (!addr || seen.has(addr)) continue;
      seen.add(addr);
      out.push(addr);
    }
  }
  // 常见家庭/办公网段优先，其余保持系统顺序
  out.sort((a, b) => {
    const rank = ip => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
    return rank(a) - rank(b);
  });
  return out;
}

/** 以当前用户身份弹 UAC 授权添加防火墙入站放行规则（netsh）。返回尽力而为的结果描述。 */
export function addFirewallRule(port) {
  if (process.platform !== 'win32') return { ok: false, message: '仅 Windows 需要防火墙放行脚本' };
  const ps = [
    `$act = Start-Process -FilePath 'netsh.exe' -ArgumentList @('advfirewall','firewall','add','rule','name=${FIREWALL_RULE_NAME}','dir=in','action=allow','protocol=TCP','localport=${Number(port) || 3458}') -Verb RunAs -PassThru;`,
    "if ($act) { exit $act.ExitCode } else { exit 1 }",
  ].join(' ');
  try {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      detached: true, stdio: 'ignore', windowsHide: true,
    }).unref?.();
  } catch (e) {
    return { ok: false, message: `启动授权进程失败：${e.message}` };
  }
  return { ok: true, message: `已弹出 UAC 授权窗口：请在弹窗中点击「是」以放行 TCP ${port} 端口入站。若未看到弹窗请查看任务栏闪烁图标。` };
}

export function firewallRuleExists() {
  if (process.platform !== 'win32') return true;
  try {
    const out = execFileSync('netsh.exe', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    return out.includes(FIREWALL_RULE_NAME);
  } catch { return false; }
}

export function createPhoneLink(options = {}) {
  const {
    engine,                      // BoardEngine 实例
    getSnapshot,                 // (opts) => Promise<snapshot>：复用主服务单飞构建
    dataDir,
    logHistory = () => {},
    credExporter = null,         // 凭证导出服务（cred-export.mjs），可选
  } = options;

  const stateFile = path.join(dataDir, 'phone-link.json');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // ---------- 持久化状态（DPAPI 信封加密） ----------
  let state = { version: 1, enabled: false, port: 0, token: '', updatedAt: 0 };
  try {
    const loaded = readProtectedJson(stateFile, null);
    if (loaded.value && typeof loaded.value === 'object' && typeof loaded.value.token === 'string' && loaded.value.token.length >= 20) {
      state = {
        version: 1,
        enabled: Boolean(loaded.value.enabled),
        port: Number(loaded.value.port) > 0 ? Number(loaded.value.port) : 0,
        token: loaded.value.token,
        updatedAt: Number(loaded.value.updatedAt) || 0,
      };
    }
  } catch { /* 损坏则重建 */ }

  function saveState() {
    state.updatedAt = Date.now();
    try { writeProtectedJson(stateFile, state); } catch {}
  }
  if (!state.token) {
    state.token = crypto.randomBytes(32).toString('base64url');
    saveState();
  }

  // ---------- 运行时状态 ----------
  let server = null;
  let runningPort = 0;
  let startError = '';
  const clients = new Set();          // SSE 响应集合
  let heartbeatTimer = null;
  const pairAttempts = new Map();     // ip -> [timestamp]

  function newToken() {
    state.token = crypto.randomBytes(32).toString('base64url');
    saveState();
  }

  function closeAllClients() {
    for (const res of [...clients]) {
      try { res.end(); } catch {}
      clients.delete(res);
    }
    stopHeartbeat();
  }

  function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }
  function ensureHeartbeat() {
    if (heartbeatTimer || !clients.size) return;
    heartbeatTimer = setInterval(() => {
      for (const res of [...clients]) {
        try { res.write(`: hb ${Date.now()}\n\n`); } catch { clients.delete(res); }
      }
      if (!clients.size) stopHeartbeat();
    }, HEARTBEAT_MS);
    heartbeatTimer.unref?.();
  }

  function sseWrite(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /** 向所有在线手机推送一份快照（无客户端时零开销） */
  function broadcastSnapshot(snapshot) {
    if (!clients.size || !snapshot) return;
    const payload = JSON.stringify(snapshot);
    for (const res of [...clients]) {
      try { res.write(`event: snapshot\ndata: ${payload}\n\n`); } catch { clients.delete(res); }
    }
  }

  // ---------- 配对限流 ----------
  function pairRateLimited(ip) {
    const now = Date.now();
    const list = (pairAttempts.get(ip) || []).filter(t => now - t < PAIR_WINDOW_MS);
    list.push(now);
    pairAttempts.set(ip, list);
    if (pairAttempts.size > 500) { // 粗略清理，防止极端环境无限增长
      for (const [k, v] of pairAttempts) {
        if (!v.some(t => now - t < PAIR_WINDOW_MS)) pairAttempts.delete(k);
      }
    }
    return list.length > PAIR_MAX_ATTEMPTS;
  }

  // ---------- HTTP ----------
  function corsHeaders(req) {
    const origin = String(req.headers.origin || '');
    if (!/^https?:\/\//i.test(origin)) return {};
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type, X-Model-Board, Last-Event-ID',
      'access-control-max-age': '600',
      'vary': 'Origin',
    };
  }

  function sendJson(req, res, status, obj) {
    const raw = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, {
      ...corsHeaders(req),
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': raw.length,
    });
    res.end(raw);
  }

  function readBody(req, limit = 16 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let done = false;
      req.on('data', c => {
        if (done) return;
        size += c.length;
        if (size > limit) {
          done = true;
          const err = new Error('请求体过大');
          err.statusCode = 413;
          reject(err);
          req.resume();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) return resolve({});
        try { resolve(JSON.parse(raw)); } catch { resolve({}); }
      });
      req.on('error', err => { if (!done) { done = true; reject(err); } });
    });
  }

  function tokenOk(req) {
    const auth = String(req.headers.authorization || '');
    const supplied = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : String(req.headers['x-model-board-token'] || '').trim();
    return supplied && timingSafeEqualStr(supplied, state.token);
  }

  async function handle(req, res) {
    const url = new URL(String(req.url || '/'), 'http://link');
    const p = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...corsHeaders(req), 'access-control-allow-headers': 'Authorization, Content-Type, X-Model-Board, Last-Event-ID' });
      return res.end();
    }

    if (p === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(req, res, 200, { ok: true, service: 'model-board-link', version: VERSION });
    }

    // ---------- 凭证同步（扫码导入）：challenge 无需令牌，payload 需一次性 Bearer ----------
    if (p === '/cred-challenge' && req.method === 'POST') {
      if (!credExporter) return sendJson(req, res, 404, { ok: false, error: '本机未启用凭证同步' });
      const ip = req.socket?.remoteAddress || 'unknown';
      if (pairRateLimited(ip)) {
        return sendJson(req, res, 429, { ok: false, error: '请求过于频繁，请 5 分钟后再试' });
      }
      const body = await readBody(req);
      const r = credExporter.challenge(String(body.token || ''));
      return sendJson(req, res, r.ok ? 200 : 401, r);
    }

    if (p === '/cred-payload' && req.method === 'POST') {
      if (!credExporter) return sendJson(req, res, 404, { ok: false, error: '本机未启用凭证同步' });
      const ip = req.socket?.remoteAddress || 'unknown';
      if (pairRateLimited(ip)) {
        return sendJson(req, res, 429, { ok: false, error: '请求过于频繁，请 5 分钟后再试' });
      }
      const auth = String(req.headers.authorization || '');
      const supplied = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
      const body = await readBody(req);
      const token = supplied || String(body.token || '');
      const r = credExporter.payloadFor(token);
      return sendJson(req, res, r.ok ? 200 : 401, r);
    }

    if (p === '/cred-status' && req.method === 'GET') {
      if (!credExporter) return sendJson(req, res, 200, { ok: true, active: false });
      return sendJson(req, res, 200, { ok: true, ...credExporter.status() });
    }

    if (p === '/api/pair' && req.method === 'POST') {
      const ip = req.socket?.remoteAddress || 'unknown';
      if (pairRateLimited(ip)) {
        return sendJson(req, res, 429, { ok: false, error: '配对尝试过于频繁，请 5 分钟后再试' });
      }
      const body = await readBody(req);
      if (!body.token || !timingSafeEqualStr(body.token, state.token)) {
        return sendJson(req, res, 401, { ok: false, error: '配对码无效：请重新扫码' });
      }
      const snapshot = await getSnapshot({}).catch(e => ({ generated: '', error: e.message, groups: [], summary: {}, history: [] }));
      return sendJson(req, res, 200, {
        ok: true,
        serverName: os.hostname(),
        version: VERSION,
        refreshMinutes: engine.config?.refreshMinutes ?? 5,
        snapshot,
      });
    }

    if (!tokenOk(req)) {
      return sendJson(req, res, 401, { ok: false, code: 'UNAUTHORIZED', error: '配对令牌无效：请重新扫码绑定' });
    }

    if (p === '/api/board' && req.method === 'GET') {
      const snapshot = await getSnapshot({}).catch(e => ({ generated: '', error: e.message, groups: [], summary: {}, history: [] }));
      return sendJson(req, res, 200, { ok: true, serverName: os.hostname(), snapshot });
    }

    if (p === '/api/refresh' && req.method === 'POST') {
      const snapshot = await getSnapshot({ forceUpstream: true }).catch(e => ({ generated: '', error: e.message, groups: [], summary: {}, history: [] }));
      return sendJson(req, res, 200, { ok: true, snapshot });
    }

    if (p === '/api/checkin' && req.method === 'POST') {
      const body = await readBody(req);
      const target = String(body.target || 'all');
      if (engine.jobs.running) {
        return sendJson(req, res, 200, { ok: false, busy: true, started: false, message: '已有签到任务正在执行' });
      }
      // 异步执行；主服务在签到流程内会触发强制刷新并广播快照
      engine.runCheckin(target, 'web').catch(e => {
        logHistory({ type: 'checkin', target, provider: target, outcome: 'failed', ok: false, message: e?.message || String(e) });
      });
      return sendJson(req, res, 202, { ok: true, started: true, message: '已开始签到，结果将自动推送' });
    }

    if (p === '/api/stream' && req.method === 'GET') {
      res.writeHead(200, {
        ...corsHeaders(req),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(': linked\n\n');
      clients.add(res);
      ensureHeartbeat();
      try {
        const snapshot = await getSnapshot({}).catch(() => null);
        if (snapshot) sseWrite(res, 'snapshot', snapshot);
        sseWrite(res, 'hello', { serverName: os.hostname(), clients: clients.size, at: Date.now(), refreshMinutes: engine.config?.refreshMinutes ?? 5 });
      } catch { /* 客户端可能已断开 */ }
      req.on('close', () => {
        clients.delete(res);
        if (!clients.size) stopHeartbeat();
      });
      return;
    }

    return sendJson(req, res, 404, { ok: false, error: 'Not found' });
  }

  // ---------- 生命周期 ----------
  function tryListen(port) {
    return new Promise(resolve => {
      const s = http.createServer((req, res) => {
        Promise.resolve(handle(req, res)).catch(e => {
          try {
            sendJson(req, res, Number(e?.statusCode) || 500, { ok: false, error: e?.message || '内部错误' });
          } catch { try { res.destroy(); } catch {} }
        });
      });
      s.on('error', () => { try { s.close(); } catch {} resolve(false); });
      s.listen(port, '0.0.0.0', () => { server = s; resolve(true); });
    });
  }

  async function start() {
    if (!state.enabled) { runningPort = 0; return 0; }
    const mainPort = Number(engine.port) || 3457;
    const candidates = [];
    if (state.port && state.port !== mainPort) candidates.push(state.port);
    for (let i = 0; i < 20; i++) {
      const p = mainPort + 1 + i;
      if (p !== mainPort && !candidates.includes(p)) candidates.push(p);
    }
    for (const p of candidates) {
      if (await tryListen(p)) {
        runningPort = p;
        startError = '';
        if (state.port !== p) { state.port = p; saveState(); }
        return p;
      }
    }
    startError = `未找到可用端口（尝试 ${candidates[0]} 起 21 个均被占用），手机桥接未启动`;
    runningPort = 0;
    return 0;
  }

  function stop() {
    closeAllClients();
    if (server) { try { server.close(); } catch {} server = null; }
    runningPort = 0;
  }

  async function setEnabled(next) {
    state.enabled = Boolean(next);
    saveState();
    if (state.enabled) {
      if (!server) await start();
    } else {
      stop();
      logHistory({ type: 'phone-link', target: 'phone-link', provider: 'phone-link', providerLabel: '手机桥接', outcome: 'done', ok: true, message: '已关闭手机桥接服务' });
    }
    return getInfo();
  }

  function rotateToken() {
    newToken();
    closeAllClients(); // 旧令牌的已连接手机将被强制下线，需要重新扫码
    logHistory({ type: 'phone-link', target: 'phone-link', provider: 'phone-link', providerLabel: '手机桥接', outcome: 'done', ok: true, message: '已重置配对码，已绑定的手机需要重新扫码' });
    return getInfo();
  }

  function getInfo() {
    return {
      enabled: state.enabled,
      running: Boolean(server),
      port: runningPort || state.port || 0,
      lanIps: listLanIpv4s(),
      token: state.token,
      serverName: os.hostname(),
      clients: clients.size,
      updatedAt: state.updatedAt,
      startError,
      platform: process.platform,
    };
  }

  function qrcodePayload() {
    const ips = listLanIpv4s();
    return ['MODELBOARD', '1', ips.join(','), String(getInfo().port || ''), state.token, os.hostname()].join('|');
  }

  return {
    start, stop, setEnabled, rotateToken, getInfo, qrcodePayload,
    broadcastSnapshot, addFirewallRule, stateFile,
    get clientsCount() { return clients.size; },
  };
}
