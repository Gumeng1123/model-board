// Magpie 插件入口：自动拉起本地后台服务，注册侧栏页面快照，转发侧栏请求，并导出 MCP 工具。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, safeJsonForScript } from './src/util.mjs';
import { readApiToken } from './src/secure-store.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pageFile = path.join(__dirname, 'page', 'data.js'); // 与 board.mjs FIXED_PAGE_FILE 一致
const serverFile = path.join(__dirname, 'server.mjs');

function defaultDataDir() {
  if (process.env.MODEL_BOARD_DATA_DIR) return process.env.MODEL_BOARD_DATA_DIR;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return path.join(home, '.config', 'model-board');
}

function resolvePort(options) {
  if (Number.isFinite(Number(options?.port)) && Number(options.port) > 0) return Number(options.port);
  const dataDir = defaultDataDir();
  const active = readJsonSafe(path.join(dataDir, 'active-port.json'), null);
  if (active?.port) return Number(active.port);
  const savedCfg = readJsonSafe(path.join(dataDir, 'config.json'), null);
  if (savedCfg?.port) return Number(savedCfg.port);
  return 3457;
}

async function isOurService(port, timeoutMs = 2000) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return false;
    const j = await r.json();
    return j?.service === 'model-board' && j?.version === '1.0.0';
  } catch { return false; }
}

function apiToken() {
  return readApiToken(defaultDataDir());
}

async function authHeaders(extra = {}) {
  const t = apiToken();
  return { 'content-type': 'application/json', 'X-Model-Board': '1', ...(t ? { Authorization: `Bearer ${t}` } : {}), ...extra };
}

async function shutdownOldService(port) {
  try {
    let isOurs = false;
    const hr = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(800) }).catch(() => null);
    if (hr?.ok) {
      const j = await hr.json().catch(() => null);
      isOurs = j?.service === 'model-board';
    } else {
      // 兼容升级前未带 /healthz 的旧版看板实例
      const sr = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (sr?.ok) {
        const j = await sr.json().catch(() => null);
        isOurs = j?.service === 'model-board';
      }
    }
    if (!isOurs) return;
    await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
      method: 'POST',
      headers: await authHeaders(),
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
    for (let i = 0; i < 20; i++) {
      await new Promise(r2 => setTimeout(r2, 250));
      const probe = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => null);
      const statusProbe = probe?.ok ? null : await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (!probe?.ok && !statusProbe?.ok) break;
    }
  } catch {}
}

async function ensureService(port, magpieDir) {
  if (await isOurService(port, 1800)) return port;

  const dataDir = defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const logFile = path.join(dataDir, 'service.log');
  const args = [serverFile, '--port', String(port), '--data-dir', dataDir];
  if (magpieDir) args.push('--magpie-dir', magpieDir);

  // 旧版本服务若在同一端口，先请它退出（旧实例升级场景由外部重启脚本处理）
  await shutdownOldService(port);

  if (process.platform === 'win32') {
    // 用 WMI 拉起脱离 Magpie 进程树 / Job Object；启动命令写入 .cmd 启动器，避免 cmd/PowerShell 多层引号转义出错
    const batFile = path.join(dataDir, 'run-service.cmd');
    const q = s => '"' + String(s).replace(/[\r\n"]/g, '') + '"';
    fs.writeFileSync(batFile, `@echo off\r\n${q(process.execPath)} ${args.map(q).join(' ')} >> ${q(logFile)} 2>&1\r\n`, { encoding: 'utf8' });
    const psCmd = `(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '"${batFile.replace(/'/g, "''")}"' }).ProcessId`;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { timeout: 20000, windowsHide: true });
    } catch {
      const outFd = fs.openSync(logFile, 'a');
      spawn(process.execPath, args, { detached: true, stdio: ['ignore', outFd, outFd], windowsHide: true }).unref();
    }
  } else {
    const outFd = fs.openSync(logFile, 'a');
    spawn(process.execPath, args, { detached: true, stdio: ['ignore', outFd, outFd] }).unref();
  }

  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (i % 4 === 3) {
      const active = readJsonSafe(path.join(dataDir, 'active-port.json'), null);
      if (active?.port && active.at > Date.now() - 30000 && await isOurService(active.port, 800)) return active.port;
    }
    if (await isOurService(port, 1000)) return port;
  }
  throw new Error(`ModelBoard 后台服务未能在端口 ${port} 启动，请查看日志 ${logFile}`);
}

async function rpc(port, pathName, body, method = 'POST') {
  const r = await fetch(`http://127.0.0.1:${port}${pathName}`, {
    method,
    headers: await authHeaders(),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || j.message || `后台返回 HTTP ${r.status}`);
  return j;
}

function writeFaultSnapshot(port, err) {
  try {
    const payload = {
      generated: new Date().toISOString(),
      fault: { message: `后台未启动：${String(err?.message || err).slice(0, 200)}`, port },
      groups: [], summary: {}, history: [],
    };
    fs.mkdirSync(path.dirname(pageFile), { recursive: true });
    fs.writeFileSync(pageFile, `window.MODEL_BOARD = ${safeJsonForScript(payload)};\n`, 'utf8');
  } catch {}
}

export const ModelBoardPlugin = async (input, options = {}) => {
  const magpieDir = input?.magpie && typeof input.directory === 'string' && path.isAbsolute(input.directory) ? input.directory : undefined;
  let port = resolvePort(options);

  const ready = ensureService(port, magpieDir).then(async realPort => {
    port = realPort;
    await rpc(port, '/api/page-target', { file: pageFile }).catch(() => {});
    return port;
  });

  // 侧栏请求异步转发，不阻塞 ready（MCP 工具无需等待侧栏触发的上游刷新完成）；服务端按 req.id 幂等去重
  const req = options?.request;
  if (req && typeof req.id === 'string' && req.action && Date.now() - Number(req.at || 0) < 10 * 60_000) {
    ready.then(p => rpc(p, '/api/page-request', req)).catch(e => {
      console.error('[model-board] 侧栏请求处理失败:', e.message);
    });
  }

  ready.catch(e => {
    console.error('[model-board] 后台连接失败:', e.message);
    writeFaultSnapshot(resolvePort(options), e);
  });

  const authFetchJson = async (portNum, pathName, method = 'GET') => {
    const r = await fetch(`http://127.0.0.1:${portNum}${pathName}`, {
      method,
      headers: await authHeaders(),
      signal: AbortSignal.timeout(30000),
    });
    return r.json();
  };

  return {
    tool: {
      board: {
        description: '查询积分看板 ModelBoard 中各模型渠道（WorkBuddy 多账号、WorkBuddy AI、QwenWork、豆包工作、国家超算 SCNet、蚂蚁 Mass）的额度、签到状态与到期时间。不返回任何密钥。',
        args: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          const p = await ready;
          return authFetchJson(p, '/api/board');
        },
      },
      checkin: {
        description: '对模型渠道执行签到：workbuddy / workbuddy-ai / scnet 调官方接口；all 为全部接口渠道（不含豆包）；doubao-work 改为拉起本机已安装的豆包桌面客户端，由用户在客户端内完成签到（若未安装或启动失败会返回明确错误提示）。',
        args: {
          type: 'object',
          properties: {
            target: { type: 'string', enum: ['all', 'workbuddy', 'workbuddy-ai', 'doubao-work', 'scnet'], description: '要签到的渠道，默认 all' },
          },
          additionalProperties: false,
        },
        async execute(args = {}) {
          const p = await ready;
          return rpc(p, '/api/checkin', { target: args.target || 'all' });
        },
      },
      schedules: {
        description: '查看或修改每日自动签到设置。不传参数时只读取当前配置。',
        args: {
          type: 'object',
          properties: {
            time: { type: 'string', description: '每日签到时间 HH:MM，如 09:20' },
            magpieAuto: { type: 'boolean', description: '是否自动执行 WorkBuddy / WorkBuddy AI 接口签到（豆包已改为本地客户端手动签到，不参与自动签到）' },
            scnetAuto: { type: 'boolean', description: '是否自动执行 SCNet 平台活动领取（需已绑定会话）' },
          },
          additionalProperties: false,
        },
        async execute(args = {}) {
          const p = await ready;
          const autoCheckin = {};
          if (typeof args.magpieAuto === 'boolean') autoCheckin.magpie = args.magpieAuto;
          if (typeof args.scnetAuto === 'boolean') autoCheckin.scnet = args.scnetAuto;
          const patch = {};
          if (args.time) patch.time = args.time;
          if (Object.keys(autoCheckin).length) patch.autoCheckin = autoCheckin;
          if (!Object.keys(patch).length) {
            const j = await authFetchJson(p, '/api/board');
            return j.config;
          }
          return rpc(p, '/api/config', patch);
        },
      },
      status: {
        description: '查看积分看板 ModelBoard 本地服务状态与浏览器面板地址。',
        args: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          const p = await ready;
          const j = await authFetchJson(p, '/api/status');
          const t = apiToken();
          return { ...j, panelUrl: `http://127.0.0.1:${p}/${t ? '#token=' + encodeURIComponent(t) : ''}` };
        },
      },
    },
  };
};
