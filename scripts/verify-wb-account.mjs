// WorkBuddy 过期积分「归属账号字段」自动校验脚本（Node >= 22，无第三方依赖）。
// 用法：
//   node scripts/verify-wb-account.mjs [--watch]      # 监听模式：等后台服务重启后自动拉新快照并校验（默认最长等 30 分钟）
//   node scripts/verify-wb-account.mjs --restart      # 主动重启本地后台服务并立即校验
//   node scripts/verify-wb-account.mjs --now          # 不等重启，立即拉当前服务快照校验
//   可选参数：--timeout-min 30   覆盖等待重启的超时时间（分钟）；--data-dir <path>  指定数据目录
// 退出码：0 = 校验通过；1 = 账号字段校验不通过；2 = 等待重启/启动超时或网络错误。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readApiToken } from '../src/secure-store.mjs';
import { readJsonSafe } from '../src/util.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WB_PROVIDERS = new Set(['workbuddy', 'workbuddy-ai']);

function argVal(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

const argv = process.argv.slice(2);
const MODE_RESTART = argv.includes('--restart');
const MODE_NOW = argv.includes('--now');
const timeoutMin = Number(argVal(argv, '--timeout-min', '30'));
const TIMEOUT_MS = (Number.isFinite(timeoutMin) && timeoutMin > 0 ? timeoutMin : 30) * 60_000;

function defaultDataDir() {
  if (process.env.MODEL_BOARD_DATA_DIR) return process.env.MODEL_BOARD_DATA_DIR;
  return path.join(os.homedir(), '.config', 'model-board');
}
const dataDir = path.resolve(argVal(argv, '--data-dir', defaultDataDir()));
const activePortFile = path.join(dataDir, 'active-port.json');
const tokenFileDir = dataDir;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = msg => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);

function getActive() {
  return readJsonSafe(activePortFile, null) || null;
}

function resolvePort() {
  const active = getActive();
  if (active?.port) return Number(active.port);
  const cfg = readJsonSafe(path.join(dataDir, 'config.json'), null);
  return Number(cfg?.port || 3457);
}

async function fetchJson(port, pathname, { method = 'GET', body, timeoutMs = 5000 } = {}) {
  const token = readApiToken(tokenFileDir);
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'X-Model-Board': '1',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${j?.error || ''}`.trim());
  return j;
}

async function probeHealthz(port, timeoutMs = 1200) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return j?.service === 'model-board' ? j : null;
  } catch { return null; }
}

/** 在 active-port.json 记录的端口与 3457 之间找到健康的服务端口 */
async function findLivePort() {
  const candidates = [...new Set([resolvePort(), 3457])];
  for (const p of candidates) {
    if (await probeHealthz(p)) return p;
  }
  return 0;
}

function readPageDataSnapshot() {
  const file = path.join(ROOT, 'page', 'data.js');
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^window\.MODEL_BOARD\s*=\s*/, '').replace(/;\s*$/, '');
    return JSON.parse(raw);
  } catch { return null; }
}

/**
 * 校验一组快照里的 WorkBuddy 账号字段：
 * - 每个到期批次 items / unknown 明细的 account 必须非空
 * - account 必须属于该分组已绑定账号的脱敏昵称（防未脱敏邮箱泄漏或串号）
 * 返回 { ok, errors, stats }
 */
function checkWbAccountsInSnapshot(snap, label) {
  const errors = [];
  const stats = [];
  const groups = (Array.isArray(snap?.groups) ? snap.groups : []).filter(g => WB_PROVIDERS.has(g.key));

  for (const g of groups) {
    const accList = Array.isArray(g.accounts) ? g.accounts : [];
    const knownUsers = new Set(accList.map(a => String(a.user || '').trim()).filter(Boolean));
    const summaryByAcc = new Map();
    let totalItems = 0;
    let missing = 0;
    let unknownUser = 0;

    if (!accList.length) {
      log(`[${label}] ${g.key} 未绑定账号，跳过该组`);
      continue;
    }

    const exList = Array.isArray(g.expiry) ? g.expiry : [];
    const rows = [];
    for (const e of exList) {
      for (const b of e?.allBatches || []) for (const it of b.items || []) rows.push(it);
      for (const it of e?.unknown || []) rows.push(it);
    }

    for (const it of rows) {
      totalItems++;
      const acc = String(it?.account || '').trim();
      const amt = Number(it?.amount) || 0;
      if (!acc) {
        missing++;
        errors.push(`[${label}] ${g.key} 批次「${it?.label || '?'}」(${amt}) 缺少 account 字段`);
      } else if (!knownUsers.has(acc)) {
        unknownUser++;
        errors.push(`[${label}] ${g.key} 批次「${it?.label || '?'}」的 account="${acc}" 不在当前绑定账号列表 [${[...knownUsers].join(', ')}] 内`);
      } else {
        summaryByAcc.set(acc, (summaryByAcc.get(acc) || 0) + amt);
      }
    }

    const brokenQuota = accList.filter(a => a.quotaError);
    if (totalItems === 0 && brokenQuota.length) {
      errors.push(`[${label}] ${g.key} 无到期批次且存在账号查询失败：${brokenQuota.map(a => `${a.user}(${a.quotaError})`).join('; ')}`);
    }

    stats.push({ key: g.key, totalItems, missing, unknownUser, byAccount: Object.fromEntries([...summaryByAcc].map(([k, v]) => [k, Math.round(v * 100) / 100])) });
    const byText = [...summaryByAcc].map(([k, v]) => `${k}: ${Math.round(v * 100) / 100}`).join('，') || '无明细';
    log(`[${label}] ${g.key} 共 ${totalItems} 条批次明细，缺账号 ${missing} 条，账号不匹配 ${unknownUser} 条 → 各账号到期额度：${byText}`);
  }

  if (!groups.some(g => (g.accounts || []).length)) {
    errors.push(`[${label}] 未找到任何已绑定账号的 WorkBuddy 分组`);
  }
  return { ok: errors.length === 0, errors, stats };
}

async function restartService(port) {
  log(`请求旧实例（端口 ${port}）优雅关闭…`);
  await fetchJson(port, '/api/shutdown', { method: 'POST', body: {}, timeoutMs: 5000 }).catch(e => log(`关闭请求提示：${e.message}（继续等待端口释放）`));
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (!(await probeHealthz(port, 500))) break;
  }

  const serverFile = path.join(ROOT, 'server.mjs');
  const logFile = path.join(dataDir, 'service.log');
  log(`拉起新后台服务（${process.execPath}）…`);
  if (process.platform === 'win32') {
    // 与 index.mjs 一致：写 .cmd 启动器并通过 WMI 创建脱离进程树的进程
    const batFile = path.join(dataDir, 'run-service.cmd');
    const q = s => '"' + String(s).replace(/[\r\n"]/g, '') + '"';
    fs.writeFileSync(batFile, `@echo off\r\n${q(process.execPath)} ${q(serverFile)} --port ${q(String(port))} --data-dir ${q(dataDir)} >> ${q(logFile)} 2>&1\r\n`, { encoding: 'utf8' });
    const psCmd = `(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '"${batFile.replace(/'/g, "''")}"' }).ProcessId`;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { timeout: 20000, windowsHide: true });
    } catch {
      const { spawn } = await import('node:child_process');
      const outFd = fs.openSync(logFile, 'a');
      spawn(process.execPath, [serverFile, '--port', String(port), '--data-dir', dataDir], { detached: true, stdio: ['ignore', outFd, outFd], windowsHide: true }).unref();
    }
  } else {
    const { spawn } = await import('node:child_process');
    const outFd = fs.openSync(logFile, 'a');
    spawn(process.execPath, [serverFile, '--port', String(port), '--data-dir', dataDir], { detached: true, stdio: ['ignore', outFd, outFd] }).unref();
  }

  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const p = await findLivePort();
    if (p && await fetchJson(p, '/api/status', { timeoutMs: 2000 }).catch(() => null)) return p;
  }
  throw new Error(`服务重启后未能在预期时间内就绪，请查看日志 ${logFile}`);
}

async function verifyFreshFromServer(port) {
  log(`等待端口 ${port} 服务健康检查通过…`);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await probeHealthz(port)) break;
    await sleep(500);
  }
  log('触发强制上游刷新（POST /api/refresh）以生成新代码的快照…');
  let snap = null;
  try {
    const r = await fetchJson(port, '/api/refresh', { method: 'POST', body: {}, timeoutMs: 120_000 });
    snap = r?.snapshot || null;
  } catch (e) {
    log(`强制刷新失败（${e.message}），回退读取 GET /api/board 快照…`);
    snap = await fetchJson(port, '/api/board', { timeoutMs: 60_000 });
  }
  if (!snap || !Array.isArray(snap.groups)) throw new Error('服务未返回有效快照（缺少 groups）');

  const resHttp = checkWbAccountsInSnapshot(snap, 'API 快照');
  const fileSnap = readPageDataSnapshot();
  let resFile = { ok: true, errors: [] };
  if (fileSnap) {
    resFile = checkWbAccountsInSnapshot(fileSnap, 'data.js 文件快照');
  } else {
    resFile = { ok: false, errors: ['无法解析 page/data.js 快照文件'] };
  }

  const errors = [...resHttp.errors, ...resFile.errors];
  if (errors.length) {
    console.error('\n❌ 校验未通过：\n' + errors.slice(0, 30).map(x => '  - ' + x).join('\n'));
    return 1;
  }
  console.log('\n✅ 校验通过：WorkBuddy 国内与国际版的所有到期批次均已正确标注归属账号（API 与 data.js 一致）。');
  console.log('各账号到期汇总：');
  for (const s of resHttp.stats) console.log(`  ${s.key}:`, JSON.stringify(s.byAccount));
  return 0;
}

async function main() {
  if (MODE_RESTART) {
    const oldPort = resolvePort();
    const newPort = await restartService(oldPort);
    return verifyFreshFromServer(newPort);
  }

  if (MODE_NOW) {
    const port = await findLivePort();
    if (!port) throw new Error('未找到正在运行的 ModelBoard 后台服务');
    return verifyFreshFromServer(port);
  }

  // 默认监听模式：记录基线 pid/at，等后台服务重启（active-port.json 变化）后再校验
  const base = getActive();
  const baseKey = base ? `${base.pid}:${base.at}` : 'none';
  log(`基线后台进程标识为 ${baseKey}，正在等待后台服务重启（超时 ${Math.round(TIMEOUT_MS / 60000)} 分钟）…`);
  log('提示：在 Magpie 里重载看板插件、或手动重启后台服务均可触发；也可加 --restart 由本脚本直接重启。');
  const startAt = Date.now();
  let restarted = false;
  while (Date.now() - startAt < TIMEOUT_MS) {
    await sleep(1000);
    const cur = getActive();
    const curKey = cur ? `${cur.pid}:${cur.at}` : 'none';
    if (curKey !== baseKey) { restarted = true; break; }
  }
  if (!restarted) {
    console.error(`等待后台服务重启超时（${Math.round(TIMEOUT_MS / 60000)} 分钟内未检测到新进程）`);
    return 2;
  }
  const cur = getActive();
  log(`检测到后台服务已重启：新 pid=${cur?.pid}，端口=${cur?.port}`);
  const port = await findLivePort();
  if (!port) {
    console.error('重启后未找到健康的服务端口');
    return 2;
  }
  return verifyFreshFromServer(port);
}

main()
  .then(code => { process.exitCode = code; })
  .catch(err => { console.error(`脚本执行失败：${err?.message || err}`); process.exitCode = 2; });
