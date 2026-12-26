import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from './src/util.mjs';
import { readApiToken } from './src/secure-store.mjs';

const major = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(major) || major < 22) {
  console.error(`[model-board] 需要 Node.js >= 22（当前 ${process.version}）`);
  process.exit(1);
}

const root = path.dirname(fileURLToPath(import.meta.url));
const home = process.env.USERPROFILE || process.env.HOME || '';
const dataDir = process.env.MODEL_BOARD_DATA_DIR || path.join(home, '.config', 'model-board');
const logFile = path.join(dataDir, 'service.log');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function preferredPort() {
  const active = readJsonSafe(path.join(dataDir, 'active-port.json'), null);
  if (active?.port > 0) return Number(active.port);
  const cfg = readJsonSafe(path.join(dataDir, 'config.json'), null);
  if (cfg?.port > 0) return Number(cfg.port);
  return 3457;
}

async function isUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1200) });
    if (!r.ok) return false;
    const j = await r.json().catch(() => null);
    return j?.service === 'model-board';
  } catch { return false; }
}

function openPanel(port, token) {
  const url = `http://127.0.0.1:${port}/${token ? '#token=' + encodeURIComponent(token) : ''}`;
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

fs.mkdirSync(dataDir, { recursive: true });
let port = preferredPort();

if (!(await isUp(port))) {
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(root, 'server.mjs'), '--port', String(port), '--data-dir', dataDir], {
    detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
  });
  child.unref();
  fs.closeSync(fd);

  let up = false;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const active = readJsonSafe(path.join(dataDir, 'active-port.json'), null);
    if (active?.port && await isUp(active.port)) { port = Number(active.port); up = true; break; }
    if (await isUp(port)) { up = true; break; }
  }
  if (!up) {
    console.error(`[model-board] 后台服务未能在预期时间内启动，请查看日志：${logFile}`);
    process.exit(1);
  }
}

let token = '';
for (let i = 0; i < 10 && !token; i++) {
  token = readApiToken(dataDir) || '';
  if (!token) await sleep(200);
}
const noOpen = process.argv.includes('--no-open') || process.env.MODEL_BOARD_NO_OPEN === '1';
if (!noOpen) openPanel(port, token);
process.exit(0);
