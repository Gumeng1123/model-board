// 豆包本地桌面客户端查找与拉起（用于客户端内手动签到，替代原服务端签到接口调用）。
// 仅支持 Windows 桌面客户端；所有子进程调用不经过 cmd / shell 拼接，避免参数注入与窗口闪烁。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export const DOUBAO_DOWNLOAD_URL = 'https://www.doubao.com/';
export const DOUBAO_EXE_ENV = 'MODEL_BOARD_DOUBAO_EXE';
const LAUNCH_GRACE_MS = 1200;

const wpath = path.win32;

function defaultIsFile(p) {
  try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
}

function runRegQuery(regKey, spawnSyncFn) {
  if (!regKey || typeof spawnSyncFn !== 'function') return '';
  try {
    const r = spawnSyncFn('reg.exe', ['query', regKey], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024,
    });
    if (!r || r.status !== 0 || typeof r.stdout !== 'string') return '';
    return r.stdout;
  } catch { return ''; }
}

/** 解析 `reg query` 输出为若干键块（value 名称统一转小写键名） */
function parseRegBlocks(text) {
  const blocks = [];
  let cur = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    if (!/^\s/.test(rawLine)) {
      cur = { key: rawLine.trim(), values: {} };
      blocks.push(cur);
      continue;
    }
    if (!cur) { cur = { key: '', values: {} }; blocks.push(cur); }
    const m = rawLine.match(/^\s+(.+?)\s{2,}(REG_[A-Z_]+)\s{2,}(.*)$/);
    if (!m) continue;
    cur.values[m[1].trim().toLowerCase()] = m[3].trim();
  }
  return blocks.filter(b => b.key || Object.keys(b.values).length);
}

/** 从 DisplayIcon 或协议命令行中提取 exe 路径 */
function extractExeFromCommand(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const quoted = s.match(/^"([^"]+\.exe)"/i);
  if (quoted) return quoted[1].trim();
  const plain = s.match(/^(.*?\.exe)(?:\s|$)/i);
  return plain ? plain[1].trim() : '';
}

function iconPathToDir(iconRaw) {
  // 先去掉末尾图标索引（如 ,0），再剥离首尾引号（处理 "D:\path\icon.ico",0 形式）
  const s = String(iconRaw || '').trim().replace(/,\s*-?\d+\s*$/, '').replace(/^"|"$/g, '').trim();
  if (!s) return '';
  if (/\.(ico|dll|exe)$/i.test(s)) return wpath.dirname(s);
  return s;
}

/** 纯文件解析 .lnk 快捷方式中的目标 exe 路径（不调用 COM / 不拉起子进程） */
function extractExePathsFromLnkBuffer(buf) {
  const out = [];
  try {
    const ascii = buf.toString('latin1');
    for (const m of ascii.matchAll(/[A-Za-z]:\\[^\x00\r\n"]{3,240}?\.exe/gi)) out.push(m[0]);
  } catch {}
  return out.filter(p => !/uninstall/i.test(p));
}

function collectLnkCandidates(env, readFileFn, readdirSyncFn) {
  const dirs = [];
  if (env.APPDATA) dirs.push(wpath.join(env.APPDATA, 'Microsoft\\Windows\\Start Menu\\Programs'));
  if (env.ProgramData) dirs.push(wpath.join(env.ProgramData, 'Microsoft\\Windows\\Start Menu\\Programs'));
  if (env.USERPROFILE) dirs.push(wpath.join(env.USERPROFILE, 'Desktop'));
  if (env.PUBLIC) dirs.push(wpath.join(env.PUBLIC, 'Desktop'));

  const lnkFiles = [];
  const seen = new Set();
  for (const d of dirs) {
    if (!d || seen.has(d.toLowerCase())) continue;
    seen.add(d.toLowerCase());
    // 常见固定文件名 + 目录内按名称匹配（一层目录，开销极小）
    for (const fixed of ['豆包.lnk', 'Doubao.lnk']) lnkFiles.push(wpath.join(d, fixed));
    try {
      for (const f of readdirSyncFn(d) || []) {
        if (/豆包|doubao/i.test(f) && /\.lnk$/i.test(f)) lnkFiles.push(wpath.join(d, f));
      }
    } catch {}
  }

  const found = [];
  const seenLnk = new Set();
  for (const f of lnkFiles) {
    const k = f.toLowerCase();
    if (seenLnk.has(k)) continue;
    seenLnk.add(k);
    try {
      const buf = readFileFn(f);
      if (!buf || !buf.length || buf.length > 256 * 1024) continue;
      for (const exe of extractExePathsFromLnkBuffer(buf)) {
        if (!found.some(x => x.toLowerCase() === exe.toLowerCase())) found.push(exe);
      }
    } catch {}
  }
  return found;
}

/**
 * 查找本机已安装的豆包客户端主程序（Doubao.exe）。
 * 优先纯文件方式（环境变量覆盖 -> .lnk 快捷方式解析 -> 常见安装目录 -> 各盘符根目录 Doubao），
 * 全部未命中时才查询注册表卸载项（避免依赖可能被安全策略限制的 reg.exe 子进程）。
 * 支持依赖注入，便于单元测试模拟未安装、自定义安装目录、reg 被拦截等场景。
 */
export function findDoubaoClient(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const spawnSyncFn = opts.spawnSyncFn || spawnSync;
  const isFile = opts.isFile || defaultIsFile;
  const existsSync = opts.existsSync || ((p) => { try { return fs.existsSync(p); } catch { return false; } });
  const readFileFn = opts.readFileSync || (p => fs.readFileSync(p));
  const readdirSyncFn = opts.readdirSync || (p => fs.readdirSync(p));

  if (platform !== 'win32') {
    return { installed: false, exePath: '', reason: 'unsupported_os' };
  }

  const candidates = [];
  const seen = new Set();
  const pushCandidate = (p) => {
    const clean = String(p || '').trim().replace(/^"|"$/g, '');
    if (!clean || !/\.exe$/i.test(clean) || /uninstall/i.test(clean)) return;
    const k = clean.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    candidates.push(clean);
  };
  const pushDir = (dir) => {
    const d = String(dir || '').trim().replace(/^"|"$/g, '');
    if (!d) return;
    pushCandidate(wpath.join(d, 'Doubao.exe'));
    pushCandidate(wpath.join(d, 'app', 'Doubao.exe'));
  };

  // 1) 显式参数 / 环境变量覆盖（若有效立即返回）
  for (const explicit of [opts.exePath, env[DOUBAO_EXE_ENV]]) {
    const p = String(explicit || '').trim().replace(/^"|"$/g, '');
    if (p && isFile(p)) return { installed: true, exePath: p, source: 'option' };
  }

  // 2) 纯文件候选：快捷方式 -> 常见安装目录 -> 非系统盘根目录
  for (const exe of collectLnkCandidates(env, readFileFn, readdirSyncFn)) pushCandidate(exe);

  const localAppData = env.LOCALAPPDATA || '';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  if (localAppData) {
    pushDir(wpath.join(localAppData, 'Doubao'));
    pushDir(wpath.join(localAppData, 'Programs', 'Doubao'));
  }
  pushDir(wpath.join(pf, 'Doubao'));
  pushDir(wpath.join(pf86, 'Doubao'));
  for (let c = 68; c <= 90; c++) { // D..Z
    const letter = String.fromCharCode(c);
    const rootDir = `${letter}:\\`;
    try { if (existsSync(rootDir)) pushDir(`${letter}:\\Doubao`); } catch {}
  }

  for (const exe of candidates) {
    if (isFile(exe)) return { installed: true, exePath: exe, source: 'auto' };
  }

  // 3) 纯文件未命中时才查注册表卸载项（DisplayIcon / InstallLocation）
  const uninstallRoots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const regCandidates = [];
  for (const root of uninstallRoots) {
    const blocks = parseRegBlocks(runRegQuery(root, spawnSyncFn));
    for (const b of blocks) {
      const name = b.values.displayname || '';
      if (!/豆包|doubao/i.test(name)) continue;
      const iconDir = iconPathToDir(b.values.displayicon || '');
      for (const d of [iconDir, b.values.installlocation].filter(Boolean)) {
        for (const sub of [d, wpath.join(d, 'app')]) {
          const p = wpath.join(sub, 'Doubao.exe');
          if (!regCandidates.includes(p)) regCandidates.push(p);
        }
      }
      const iconExe = extractExeFromCommand(b.values.displayicon || '');
      if (iconExe && /\.exe$/i.test(iconExe) && !/uninstall/i.test(iconExe) && !regCandidates.includes(iconExe)) regCandidates.push(iconExe);
    }
  }
  for (const exe of regCandidates) {
    if (isFile(exe)) return { installed: true, exePath: exe, source: 'registry' };
  }

  return { installed: false, exePath: '', reason: 'not_installed', checkedCandidates: candidates.length + regCandidates.length };
}

/**
 * 拉起豆包客户端主程序并做短暂存活确认：
 * - spawn 抛错 / 触发 'error' 事件 / 宽限期内非零退出 -> client_launch_failed
 * - 宽限期内退出码为 0（单实例移交激活已有窗口）或宽限期结束仍在运行 -> client_launched
 */
export function launchDoubaoClient({ exePath, spawnFn = spawn, graceMs = LAUNCH_GRACE_MS } = {}) {
  return new Promise(resolve => {
    if (!exePath) {
      resolve({ ok: false, launched: false, outcome: 'client_launch_failed', retryable: false, message: '豆包客户端启动失败：缺少可执行文件路径' });
      return;
    }
    let settled = false;
    let timer = null;
    let child = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { child?.unref?.(); } catch {}
      resolve(res);
    };
    try {
      // windowsHide 仅影响控制台窗口；GUI 客户端保持正常可见弹出
      child = spawnFn(exePath, [], { detached: true, stdio: 'ignore', windowsHide: false });
    } catch (e) {
      finish({
        ok: false, launched: false, outcome: 'client_launch_failed', retryable: false,
        message: `豆包客户端启动失败：${e?.message || String(e)}`,
      });
      return;
    }
    if (!child || typeof child.once !== 'function') {
      finish({ ok: false, launched: false, outcome: 'client_launch_failed', retryable: false, message: '豆包客户端启动失败：未能创建客户端进程' });
      return;
    }
    child.once('error', err => {
      const detail = err?.code === 'ENOENT' ? '找不到客户端可执行文件（文件可能已被移动、删除或卸载）' : (err?.message || String(err));
      finish({ ok: false, launched: false, outcome: 'client_launch_failed', retryable: false, message: `豆包客户端启动失败：${detail}` });
    });
    child.once('exit', (code, signal) => {
      if (code === 0) {
        finish({ ok: true, launched: true, outcome: 'client_launched', retryable: false, pid: child.pid, handedOff: true });
      } else {
        const detail = signal ? `客户端进程异常终止（信号 ${signal}）` : `客户端启动后立即退出（退出码 ${code}）`;
        finish({ ok: false, launched: false, outcome: 'client_launch_failed', retryable: false, message: `豆包客户端启动失败：${detail}` });
      }
    });
    // 注意：不 unref 该短定时器，确保单测/短生命周期宿主中 Promise 一定按时结算
    timer = setTimeout(() => {
      finish({ ok: true, launched: true, outcome: 'client_launched', retryable: false, pid: child.pid, handedOff: false });
    }, Math.max(0, graceMs));
  });
}

/**
 * 完整客户端签到流程：定位客户端 -> 拉起 -> 返回面向用户的明确提示。
 * outcome 取值：client_launched（已拉起，需用户在客户端内点签到）/ client_not_found / client_launch_failed。
 */
export async function runDoubaoClientCheckin({ find, launch } = {}) {
  const findFn = find || findDoubaoClient;
  const launchFn = launch || launchDoubaoClient;
  let found;
  try { found = await findFn(); } catch { found = null; }

  if (!found || !found.installed || !found.exePath) {
    return {
      ok: false, launched: false, outcome: 'client_not_found', retryable: false,
      message: `未检测到本机已安装的豆包客户端（Doubao.exe），无法拉起客户端签到。请先下载并安装豆包桌面客户端（${DOUBAO_DOWNLOAD_URL}），安装后再点击「客户端签到」；若已安装在自定义目录，可设置环境变量 ${DOUBAO_EXE_ENV} 指向 Doubao.exe 后重启看板。`,
    };
  }

  let lr;
  try { lr = await launchFn({ exePath: found.exePath }); } catch (e) {
    lr = { ok: false, message: `豆包客户端启动失败：${e?.message || String(e)}` };
  }
  if (!lr || !lr.ok) {
    return {
      ok: false, launched: false, outcome: 'client_launch_failed', retryable: false, exePath: found.exePath,
      message: `${lr?.message || '豆包客户端启动失败'}。请尝试手动双击桌面「豆包」图标确认客户端能正常打开（或重新安装客户端），再回来看板点击「客户端签到」。`,
    };
  }
  return {
    ok: true, launched: true, outcome: 'client_launched', retryable: false, exePath: found.exePath,
    message: '已拉起本地豆包客户端，请在客户端内完成「签到 / 天天领额度」领取；完成后回到看板点击「刷新」同步最新签到状态。',
  };
}
