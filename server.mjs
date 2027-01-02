// 本地独立后台服务：同时服务于 Magpie 侧栏页面（通过固定 data.js 快照）与本机浏览器 Web 面板。
// 安全模型：固定 127.0.0.1 监听 + Host 白名单 + 本机能力令牌（所有 /api/*）+ Origin/CSRF 校验 + 安全响应头。
// 兼容 Bun（Magpie 插件宿主运行时）与 Node.js 22+。

import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BoardEngine, FIXED_PAGE_FILE } from './src/board.mjs';
import { writeJsonAtomic, maskSensitiveText } from './src/util.mjs';
import { loadOrCreateApiToken, checkDataDirPermissions } from './src/secure-store.mjs';
import { createPhoneLink, addFirewallRule } from './src/phone-link.mjs';
import { createCredExporter } from './src/cred-export.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.0.0';
const PLATFORM_NAMES = {
  workbuddy: 'WorkBuddy（国内版）', 'workbuddy-ai': 'WorkBuddy AI（国际版）',
  qwenwork: 'QwenWork（千问办公）', 'doubao-work': '豆包工作', scnet: '国家超算 SCNet', mass: '蚂蚁 Mass',
};

function argVal(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

export function openInBrowser(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('invalid protocol');
    if (process.platform === 'win32') {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', u.href], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

function tokenMatches(req, token) {
  if (!token) return false;
  let supplied = '';
  const auth = String(req.headers.authorization || '');
  if (/^Bearer\s+/i.test(auth)) supplied = auth.replace(/^Bearer\s+/i, '').trim();
  else supplied = String(req.headers['x-model-board-token'] || '').trim();
  if (!supplied || supplied.length !== token.length) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function securityHeaders() {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  };
}

export function createModelBoardServer(options = {}) {
  const dataDir = options.dataDir || path.join(process.env.USERPROFILE || process.env.HOME || '', '.config', 'model-board');
  fs.mkdirSync(dataDir, { recursive: true });
  const permWarning = checkDataDirPermissions(dataDir);
  if (permWarning) console.warn(`[model-board] ${permWarning}`);

  const pageFile = options.pageFile ? path.resolve(options.pageFile) : FIXED_PAGE_FILE;
  const token = options.token || loadOrCreateApiToken(dataDir);
  const engine = options.engine || new BoardEngine({ dataDir, port: Number(options.port || 3457), pageFile });
  engine.pageFile = pageFile; // 固定快照路径，绝不从 page-target.json 或请求体读取

  const activePortFile = path.join(dataDir, 'active-port.json');
  const openBrowserFn = options.openBrowser || openInBrowser;
  const exitOnShutdown = options.exitOnShutdown !== false;
  const webHtmlFile = path.join(__dirname, 'web', 'index.html');
  const gzCache = new Map();
  // 侧栏 options.request 幂等去重：宿主在 10 分钟有效期内重复转发同一 req.id 时不再重复执行动作
  const handledPageReqIds = new Set();
  const handledPageReqOrder = [];

  let lastSnapshot = null;
  let lastBuildAt = 0;
  let inflight = null;
  let inflightIsForce = false;

  function getSnapshot({ forceUpstream = false, bypassCache = false } = {}) {
    if (!bypassCache && !forceUpstream && lastSnapshot && Date.now() - lastBuildAt < 20_000) {
      return Promise.resolve(lastSnapshot);
    }
    if (inflight && (!forceUpstream || inflightIsForce)) return inflight;
    const prev = inflight || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      if (!forceUpstream && !bypassCache && lastSnapshot && Date.now() - lastBuildAt < 20_000) return lastSnapshot;
      const snap = await engine.buildSnapshot({ refreshUpstream: forceUpstream });
      lastSnapshot = snap;
      lastBuildAt = Date.now();
      engine.writePageSnapshot(snap);
      return snap;
    });
    inflight = run;
    inflightIsForce = forceUpstream;
    run.then(
      () => { if (inflight === run) { inflight = null; inflightIsForce = false; } },
      () => { if (inflight === run) { inflight = null; inflightIsForce = false; } },
    );
    return run;
  }

  engine.refreshRunner = () => getSnapshot({ forceUpstream: true });
  engine.emitChange = () => {
    clearTimeout(engine.emitChange._t);
    engine.emitChange._t = setTimeout(() => {
      getSnapshot({ forceUpstream: false, bypassCache: true }).catch(() => {});
    }, 300);
  };

  // 手机桥接（Phone Link）：独立端口监听局域网，二维码配对 + SSE 实时推送快照
  const credExporter = createCredExporter({
    engine,
    authStore: engine.authStore,
    logHistory: entry => engine.logHistory(entry),
  });
  const phoneLink = createPhoneLink({
    engine,
    getSnapshot,
    dataDir,
    logHistory: entry => engine.logHistory(entry),
    credExporter,
  });
  const _baseGetSnapshot = getSnapshot;
  getSnapshot = (async (opts = {}) => {
    const snap = await _baseGetSnapshot(opts);
    if (phoneLink.clientsCount > 0 && (opts.forceUpstream || opts.bypassCache)) {
      phoneLink.broadcastSnapshot(snap);
    }
    return snap;
  });
  engine.refreshRunner = () => getSnapshot({ forceUpstream: true });

  function withTokenUrl(urlPathAndQuery) {
    return `http://127.0.0.1:${engine.port}${urlPathAndQuery}#token=${encodeURIComponent(token)}`;
  }

  async function handlePageRequest(req) {
    const id = String(req?.id || '');
    const action = String(req?.action || '');
    const reply = (msg, ok = true) => ({ id, ok, message: msg || (ok ? '已完成' : '操作失败') });
    if (!id || !action) return { id, ok: false, message: '请求格式不完整' };
    if (handledPageReqIds.has(id)) {
      return engine.pageReceipt?.id === id
        ? { ...engine.pageReceipt, duplicate: true }
        : { id, ok: true, message: '请求已受理，不重复执行', duplicate: true };
    }
    handledPageReqIds.add(id);
    handledPageReqOrder.push(id);
    if (handledPageReqOrder.length > 200) handledPageReqIds.delete(handledPageReqOrder.shift());

    if (action === 'checkin') {
      if (engine.jobs.running) return reply('已有签到任务正在执行中，请稍候', false);
      const target = String(req.target || 'all');
      if (target === 'doubao-work') {
        // 同步等待拉起结果，确保侧栏 pageReceipt 能立即给出「未安装/启动失败/已拉起」的明确提示
        const r = await engine.runCheckin('doubao-work', 'sidebar');
        getSnapshot({ forceUpstream: true }).catch(() => {});
        return reply(r.message || (r.ok ? '已拉起豆包客户端' : '豆包客户端拉起失败'), Boolean(r.ok));
      }
      engine.runCheckin(target, 'sidebar').then(() => getSnapshot({ forceUpstream: true })).catch(e => {
        engine.logHistory({ type: 'checkin', target, provider: target, outcome: 'failed', ok: false, message: e.message });
      });
      return reply('已发起签到，结果将自动更新（豆包请使用卡片上的「客户端签到」单独拉起客户端）');
    }
    if (action === 'refresh') {
      await getSnapshot({ forceUpstream: true }).catch(() => {});
      return reply('已刷新');
    }
    if (action === 'config') {
      try {
        engine.updateConfig(req.patch || {});
      } catch (e) {
        return reply(e.message || '配置无效', false);
      }
      await getSnapshot({ bypassCache: true }).catch(() => {});
      return reply('设置已保存');
    }
    if (action === 'platform-login') {
      const p = String(req.platform || 'workbuddy');
      const okP = ['workbuddy', 'workbuddy-ai', 'qwenwork', 'doubao-work', 'scnet', 'mass'].includes(p) ? p : 'workbuddy';
      return openBrowserFn(withTokenUrl(`/?login=${encodeURIComponent(okP)}`));
    }
    if (action === 'open-panel') {
      return openBrowserFn(withTokenUrl('/'));
    }
    if (action === 'open-url') {
      const target = String(req.url || '');
      try {
        const u = new URL(target);
        const okHosts = ['scnet.cn', 'antdigital.com', 'workbuddy.cn', 'workbuddy.ai', 'qwenwork.cn', 'qianwen.com', 'doubao.com'];
        if (u.protocol === 'https:' && okHosts.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) {
          return openBrowserFn(u.href);
        }
        return reply('出于安全考虑，仅允许打开白名单平台官网', false);
      } catch { return reply('无效的链接地址', false); }
    }
    return reply(`不支持的操作：${action}`, false);
  }

  function readBody(req, limit = 256 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let finished = false;
      req.on('data', c => {
        if (finished) return;
        size += c.length;
        if (size > limit) {
          finished = true;
          const err = new Error('请求体过大');
          err.statusCode = 413;
          reject(err);
          req.resume(); // 排空剩余字节，避免直接 destroy 导致响应无法返回
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (finished) return;
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) return resolve({});
        try { resolve(JSON.parse(raw)); } catch { resolve({ _raw: raw }); }
      });
      req.on('error', err => { if (!finished) { finished = true; reject(err); } });
    });
  }

  const acceptsGzip = req => String(req.headers['accept-encoding'] || '').includes('gzip');

  function sendJson(req, res, status, obj) {
    if (typeof status === 'object' || obj === undefined) { obj = status; status = res; res = req; req = null; }
    const raw = Buffer.from(JSON.stringify(obj));
    const headers = {
      ...securityHeaders(),
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    };
    if (req && raw.length > 1024 && acceptsGzip(req)) {
      headers['content-encoding'] = 'gzip';
      headers['vary'] = 'Accept-Encoding';
      res.writeHead(status, headers);
      res.end(zlib.gzipSync(raw, { level: 6 }));
    } else {
      res.writeHead(status, headers);
      res.end(raw);
    }
  }

  function readStaticCached(file) {
    const st = fs.statSync(file);
    const hit = gzCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit;
    const raw = fs.readFileSync(file);
    const gz = zlib.gzipSync(raw, { level: 6 });
    const entry = { mtimeMs: st.mtimeMs, raw, gz };
    gzCache.set(file, entry);
    return entry;
  }

  function validHostHeader(req) {
    const host = String(req.headers.host || '').toLowerCase();
    const addr = server.address();
    const actualPort = (addr && typeof addr === 'object' && addr.port) ? addr.port : engine.port;
    return host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}`;
  }

  function checkCsrf(req) {
    if (req.headers['x-model-board'] !== '1') return '缺少 X-Model-Board 请求头';
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      const addr = server.address();
      const actualPort = (addr && typeof addr === 'object' && addr.port) ? addr.port : engine.port;
      try {
        const u = new URL(origin);
        const originPort = u.port || (u.protocol === 'http:' ? '80' : '443');
        if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') || String(originPort) !== String(actualPort)) {
          return '不允许的 Origin 来源';
        }
      } catch { return '非法 Origin'; }
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!validHostHeader(req)) {
        return sendJson(req, res, 421, { ok: false, error: '非法 Host 请求头' });
      }
      const rawUrl = String(req.url || '');
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\') || rawUrl.length > 8192) {
        return sendJson(req, res, 400, { ok: false, error: '非法请求 URL' });
      }
      let url;
      try { url = new URL(rawUrl, 'http://127.0.0.1'); } catch {
        return sendJson(req, res, 400, { ok: false, error: '无法解析请求 URL' });
      }
      const p = url.pathname;

      // 无鉴权健康探针：只暴露最小存活信息，不含账号/配置/路径
      if (p === '/healthz' && req.method === 'GET') {
        return sendJson(req, res, 200, { service: 'model-board', version: VERSION, ok: true });
      }

      if (p === '/' || p === '/index.html') {
        if (!fs.existsSync(webHtmlFile)) return sendJson(req, res, 404, { ok: false, error: 'web/index.html not found' });
        const c = readStaticCached(webHtmlFile);
        const headers = {
          ...securityHeaders(),
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        };
        if (acceptsGzip(req)) { headers['content-encoding'] = 'gzip'; headers['vary'] = 'Accept-Encoding'; res.writeHead(200, headers); res.end(c.gz); }
        else { res.writeHead(200, headers); res.end(c.raw); }
        return;
      }
      if (p === '/assets/style.css' || p === '/assets/render.js') {
        const f = path.join(__dirname, 'page', p.endsWith('.css') ? 'style.css' : 'render.js');
        if (fs.existsSync(f)) {
          const c = readStaticCached(f);
          const headers = {
            ...securityHeaders(),
            'content-type': p.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
            'cache-control': 'no-store',
          };
          if (acceptsGzip(req)) { headers['content-encoding'] = 'gzip'; headers['vary'] = 'Accept-Encoding'; res.writeHead(200, headers); res.end(c.gz); }
          else { res.writeHead(200, headers); res.end(c.raw); }
          return;
        }
      }
      if (p === '/assets/qrcode.min.js' && req.method === 'GET') {
        const f = path.join(__dirname, 'page', 'vendor', 'qrcode.min.js');
        if (fs.existsSync(f)) {
          const c = readStaticCached(f);
          const headers = {
            ...securityHeaders(),
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-store',
          };
          if (acceptsGzip(req)) { headers['content-encoding'] = 'gzip'; headers['vary'] = 'Accept-Encoding'; res.writeHead(200, headers); res.end(c.gz); }
          else { res.writeHead(200, headers); res.end(c.raw); }
          return;
        }
      }

      // 所有 /api/* 一律校验能力令牌（含 GET 读接口）
      if (p.startsWith('/api/')) {
        if (!tokenMatches(req, token)) {
          return sendJson(req, res, 401, { ok: false, code: 'UNAUTHORIZED', error: '未授权：缺少或错误的访问令牌' });
        }
      } else {
        return sendJson(req, res, 404, { ok: false, error: 'Not found' });
      }

      if (p === '/api/status' && req.method === 'GET') {
        return sendJson(req, res, 200, {
          service: 'model-board', version: VERSION, ok: true, port: engine.port,
          running: engine.jobs.running, pageTargetSet: Boolean(engine.pageFile),
          phoneLink: { enabled: phoneLink.getInfo().enabled, running: phoneLink.getInfo().running, clients: phoneLink.clientsCount },
        });
      }

      if (p === '/api/mass/login/status' && req.method === 'GET') {
        return sendJson(req, res, 200, { ok: true, ...engine.getMassLoginStatus() });
      }
      if (p === '/api/auth/login/status' && req.method === 'GET') {
        return sendJson(req, res, 200, engine.loginManager.getStatus(url.searchParams.get('flowId')));
      }
      if (p === '/api/auth/doubao/status' && req.method === 'GET') {
        return sendJson(req, res, 200, { ok: true, ...engine.loginManager.getDoubaoBrowserStatus() });
      }

      if (p === '/api/board' && req.method === 'GET') {
        // GET 一律不强制刷新上游（忽略 ?fresh=1），强制刷新走带 CSRF 的 POST /api/refresh
        const snap = await getSnapshot({ forceUpstream: false });
        return sendJson(req, res, 200, snap);
      }

      if (req.method === 'POST') {
        const csrfErr = checkCsrf(req);
        if (csrfErr) return sendJson(req, res, 403, { ok: false, error: csrfErr });
        const body = await readBody(req);

        if (p === '/api/refresh') {
          const snap = await getSnapshot({ forceUpstream: true });
          return sendJson(req, res, 200, { ok: true, snapshot: snap });
        }
        if (p === '/api/checkin') {
          const target = String(body.target || 'all');
          if (!engine.jobs.running) {
            if (target === 'doubao-work') {
              const r = await engine.runCheckin('doubao-work', 'web');
              const first = r.results?.[0] || {};
              getSnapshot({ forceUpstream: true }).catch(() => {});
              return sendJson(req, res, 200, {
                ok: Boolean(r.ok), started: true, clientLaunch: true,
                outcome: first.outcome || r.outcome || '',
                message: first.message || r.message || '',
              });
            }
            engine.runCheckin(target, 'web').then(() => getSnapshot({ forceUpstream: true })).catch(e => {
              engine.logHistory({ type: 'checkin', target, provider: target, outcome: 'failed', ok: false, message: e.message });
            });
            return sendJson(req, res, 202, { ok: true, started: true, message: '已开始签到（豆包请单独点击「客户端签到」）' });
          }
          return sendJson(req, res, 200, { ok: false, busy: true, started: false, message: '已有签到任务正在执行' });
        }
        if (p === '/api/config') {
          const cfg = engine.updateConfig(body || {});
          await getSnapshot({ bypassCache: true });
          return sendJson(req, res, 200, { ok: true, config: cfg });
        }
        if (p === '/api/scnet/bind') {
          const r = await engine.bindScnetCookie(String(body.cookie || body.token || ''));
          await getSnapshot({ forceUpstream: true }).catch(() => {});
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/scnet/unbind') {
          const r = engine.unbindScnet();
          await getSnapshot({ forceUpstream: true }).catch(() => {});
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/scnet/sms/send') {
          return sendJson(req, res, 200, await engine.scnetSendSms(String(body.phone || '')));
        }
        if (p === '/api/scnet/sms/verify') {
          const r = await engine.scnetSubmitSms(String(body.code || ''));
          await getSnapshot({ forceUpstream: true }).catch(() => {});
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/mass/bind') {
          const r = await engine.bindMassCookie(String(body.cookie || ''));
          await getSnapshot({ forceUpstream: true }).catch(() => {});
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/mass/unbind') {
          const r = engine.unbindMass();
          await getSnapshot({ forceUpstream: true }).catch(() => {});
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/mass/login/start') {
          return sendJson(req, res, 200, await engine.startMassLogin());
        }
        if (p === '/api/auth/login/start') {
          const platform = String(body.platform || '');
          const r = await engine.loginManager.startLogin(platform);
          if (r.ok && r.url && body.openBrowser !== false) openBrowserFn(r.url);
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/auth/login/token') {
          const r = await engine.loginManager.loginWithToken(String(body.platform || ''), body);
          await getSnapshot({ forceUpstream: true }).catch(() => {});
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/auth/login/cancel') {
          const platform = String(body.platform || '');
          if (!platform || platform === 'mass') await engine.massLogin?.stop?.();
          const r = await engine.loginManager.cancelLogin(platform);
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/auth/unbind') {
          const platform = String(body.platform || '');
          if (!['workbuddy', 'workbuddy-ai', 'qwenwork', 'doubao-work'].includes(platform)) {
            return sendJson(req, res, 400, { ok: false, error: '不支持的平台' });
          }
          const r = engine.authStore.remove(platform, String(body.accountId || '*'));
          engine.oauthCache.clear();
          engine.logHistory({
            type: 'unbind', target: platform, provider: platform,
            providerLabel: PLATFORM_NAMES[platform] || platform,
            outcome: 'done', ok: true, message: '已退出平台登录：' + (PLATFORM_NAMES[platform] || platform),
          });
          await getSnapshot({ forceUpstream: true }).catch(() => {});
          return sendJson(req, res, 200, r);
        }
        if (p === '/api/page-target') {
          const want = typeof body.file === 'string' && body.file.trim() ? path.resolve(body.file) : engine.pageFile;
          if (want !== path.resolve(engine.pageFile)) {
            return sendJson(req, res, 400, { ok: false, error: '快照输出路径固定为服务端计算的 page/data.js，不支持修改' });
          }
          engine.writePageSnapshot(lastSnapshot || await getSnapshot({ bypassCache: true }));
          return sendJson(req, res, 200, { ok: true, file: engine.pageFile });
        }
        if (p === '/api/page-request') {
          const reply = await handlePageRequest(body);
          engine.pageReceipt = reply;
          await getSnapshot({ bypassCache: true }).catch(() => {});
          return sendJson(req, res, 200, { ok: reply.ok, receipt: reply });
        }
        if (p === '/api/phone-link' && req.method === 'POST') {
          const action = String(body.action || 'status');
          if (action === 'status') {
            return sendJson(req, res, 200, { ok: true, info: phoneLink.getInfo(), qrcode: phoneLink.qrcodePayload() });
          }
          if (action === 'enable' || action === 'disable') {
            const info = await phoneLink.setEnabled(action === 'enable');
            if (action === 'enable' && info.running) phoneLink.addFirewallRule(info.port);
            engine.logHistory({
              type: 'phone-link', target: 'phone-link', provider: 'phone-link', providerLabel: '手机桥接',
              outcome: info.running || !info.enabled ? 'done' : 'failed', ok: Boolean(info.running || !info.enabled),
              message: action === 'enable'
                ? (info.running ? `已开启手机桥接（端口 ${info.port}）` : (info.startError || '手机桥接启动失败'))
                : '已关闭手机桥接服务',
            });
            await getSnapshot({ bypassCache: true }).catch(() => {});
            return sendJson(req, res, 200, { ok: action !== 'enable' || info.running, info: phoneLink.getInfo(), qrcode: phoneLink.qrcodePayload() });
          }
          if (action === 'rotate') {
            const info = phoneLink.rotateToken();
            return sendJson(req, res, 200, { ok: true, info, qrcode: phoneLink.qrcodePayload() });
          }
          if (action === 'firewall') {
            const info = phoneLink.getInfo();
            return sendJson(req, res, 200, addFirewallRule(info.port || 3458));
          }
          if (action === 'cred-export') {
            // 创建一次性凭证导出会话并组装扫码字符串（需桥接已开启）
            const info = phoneLink.getInfo();
            if (!info.enabled || !info.running) {
              return sendJson(req, res, 400, { ok: false, error: '请先开启手机桥接，再同步凭证到手机' });
            }
            const r = credExporter.createSession();
            if (!r.ok) return sendJson(req, res, 400, r);
            const qr = ['MODELBOARD-EXPORT', '1', (info.lanIps || []).join(','), String(info.port || ''), r.token, info.serverName || ''].join('|');
            return sendJson(req, res, 200, { ok: true, token: r.token, counts: r.counts, expiresInMs: r.expiresInMs, qrcode: qr });
          }
          if (action === 'cred-offline') {
            // 离线同步密文：自包含密文包，无需开启手机桥接/同一网络
            const r = credExporter.createOfflineBlob();
            if (!r.ok) return sendJson(req, res, 400, r);
            return sendJson(req, res, 200, { ok: true, blob: r.blob, counts: r.counts, generatedAt: r.generatedAt, expiresInMs: r.expiresInMs });
          }
          if (action === 'cred-revoke') {
            return sendJson(req, res, 200, credExporter.revoke('已手动作废凭证导出会话'));
          }
          if (action === 'cred-status') {
            return sendJson(req, res, 200, { ok: true, ...credExporter.status() });
          }
          return sendJson(req, res, 400, { ok: false, error: `不支持的操作：${action}` });
        }
        if (p === '/api/shutdown') {
          sendJson(req, res, 200, { ok: true });
          setTimeout(async () => {
            await close({ stopTimers: true });
            if (exitOnShutdown) {
              process.exit(0);
              setTimeout(() => process.kill(process.pid, 'SIGKILL'), 2000).unref?.();
            }
          }, 50).unref?.();
          return;
        }
      }

      return sendJson(req, res, 404, { ok: false, error: 'Not found' });
    } catch (e) {
      const status = Number(e?.statusCode) || 500;
      if (status === 500) {
        try { console.error('[model-board] request failed:', e?.stack || e?.message || String(e)); } catch {}
      }
      // 本机接口需令牌鉴权：返回脱敏后的具体异常原因，避免前端只显示笼统的“服务器内部错误”而难以定位
      const msg = maskSensitiveText(String(e?.message || e || '')).slice(0, 300);
      return sendJson(req, res, status, { ok: false, error: msg || (status === 500 ? '服务器内部错误' : '请求失败') });
    }
  });

  server.on('clientError', (err, socket) => {
    try {
      if (socket.writable && !socket.destroyed) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }
    } catch {}
    socket.destroySoon?.();
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  // 只写回固定路径，清理历史上可能存在的自定义路径指向
  try { writeJsonAtomic(path.join(dataDir, 'page-target.json'), { file: engine.pageFile, fixed: true }); } catch {}

  async function close({ stopTimers = true } = {}) {
    if (stopTimers) engine.stopTimers?.();
    try { phoneLink?.stop?.(); } catch {}
    try { engine.massLogin?.stop?.(); } catch {}
    try { await engine.loginManager?.cancelAll?.(); } catch {}
    clearTimeout(engine.emitChange?._t);
    await new Promise(resolve => {
      try { server.close(() => resolve()); server.closeIdleConnections?.(); } catch { resolve(); }
      setTimeout(resolve, 2000).unref?.();
    });
  }

  function listenOnce(port) {
    return new Promise((resolve, reject) => {
      const onErr = err => { server.off('listening', onListen); reject(err); };
      const onListen = () => {
        server.off('error', onErr);
        const actual = server.address()?.port || port;
        engine.port = actual;
        writeJsonAtomic(activePortFile, { port: actual, pid: process.pid, at: Date.now() });
        resolve(actual);
      };
      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(port, '127.0.0.1');
    });
  }

  async function listenWithRetry(desiredPort = Number(options.port || 3457)) {
    // 优先目标端口重试最多 15 秒，被非看板程序占用时才顺延
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${desiredPort}/healthz`, { signal: AbortSignal.timeout(800) });
        if (r.ok) {
          const j = await r.json().catch(() => null);
          if (j?.service === 'model-board') {
            const err = new Error(`端口 ${desiredPort} 已有 ModelBoard 服务在运行`);
            err.code = 'MODEL_BOARD_EXISTS';
            throw err;
          }
        }
      } catch (e) {
        if (e?.code === 'MODEL_BOARD_EXISTS') throw e;
      }
      try {
        const port = await listenOnce(desiredPort);
        return { port, existing: false };
      } catch {}
      await new Promise(r => setTimeout(r, 500));
    }
    for (let i = 1; i <= 20; i++) {
      try {
        const port = await listenOnce(desiredPort + i);
        return { port, existing: false };
      } catch {}
    }
    throw new Error('未找到可用端口（' + desiredPort + ' 起 20 个端口均被占用）');
  }

  async function start({ autoSchedule = true, initialSnapshot = true } = {}) {
    const { port } = await listenWithRetry(Number(options.port || 3457));
    if (autoSchedule) engine.startScheduler();
    if (initialSnapshot) {
      setTimeout(() => getSnapshot({ forceUpstream: false }).catch(() => {}), 300).unref?.();
    }
    // 桥接此前已开启时随主服务自动拉起（engine.port 已就绪）
    setTimeout(() => { phoneLink.start().catch(() => {}); }, 500).unref?.();
    return port;
  }

  return {
    server, engine, token, dataDir, pageFile, phoneLink,
    getSnapshot, listenOnce, listenWithRetry, start, close,
  };
}

async function mainCli() {
  const argv = process.argv.slice(2);
  const desiredPort = Number(argVal(argv, '--port', process.env.MODEL_BOARD_PORT || 3457));
  const dataDir = argVal(argv, '--data-dir', process.env.MODEL_BOARD_DATA_DIR || path.join(process.env.USERPROFILE || process.env.HOME || '', '.config', 'model-board'));
  const app = createModelBoardServer({ dataDir, port: desiredPort, exitOnShutdown: true });
  try {
    const port = await app.start({ autoSchedule: true, initialSnapshot: true });
    console.log(`[model-board] listening on http://127.0.0.1:${port}`);
  } catch (e) {
    if (e?.code === 'MODEL_BOARD_EXISTS') {
      console.log(`[model-board] existing instance already listening on ${desiredPort}`);
      process.exit(0);
    }
    console.error('[model-board] failed to listen:', e.message);
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) mainCli();
