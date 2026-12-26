// 基于 Chromium `--remote-debugging-pipe`（fd 3/4）的 CDP 客户端。
// 不开放任何本机 TCP 调试端口，因此不存在固定端口探测、误连其他浏览器或 loopback 端口被扫描读取 Cookie 的问题。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export function findBrowserExe() {
  const candidates = [
    process.env.PROGRAMFILES_X86 && path.join(process.env.PROGRAMFILES_X86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.PROGRAMFILES_X86 && path.join(process.env.PROGRAMFILES_X86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  // 补充从 PATH 环境变量查找 Edge / Chrome
  if (process.platform === 'win32') {
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (!dir.trim()) continue;
      for (const exe of ['msedge.exe', 'chrome.exe']) candidates.push(path.join(dir.trim(), exe));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return null;
}

export function createSessionProfileDir(baseDir, prefix) {
  const root = path.join(baseDir, '.login-profiles');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = path.join(root, `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export class PipeCdpSession {
  constructor(child) {
    this.child = child;
    this.writePipe = child.stdio[3];
    this.readPipe = child.stdio[4];
    this.nextId = 1;
    this.pending = new Map();
    this.sessions = new Map();
    this.buffer = '';
    this.closed = false;

    this.readPipe.on('data', chunk => this._onData(chunk));
    const onDead = () => this._failAll(new Error('CDP 浏览器管道已断开'));
    this.writePipe.on('error', onDead);
    this.readPipe.on('error', onDead);
    this.readPipe.on('end', onDead);
    this.child.on('exit', onDead);
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    // 防御异常超长无分隔数据
    if (this.buffer.length > 32 * 1024 * 1024 && !this.buffer.includes('\0')) {
      this.buffer = '';
      this._failAll(new Error('CDP 管道帧超长'));
      return;
    }
    let idx;
    while ((idx = this.buffer.indexOf('\0')) >= 0) {
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (!frame) continue;
      let msg;
      try { msg = JSON.parse(frame); } catch { continue; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || `CDP 错误 ${msg.error.code}`));
        else resolve(msg.result || {});
      }
    }
  }

  _failAll(err) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    this.sessions.clear();
  }

  send(method, params = {}, sessionId, timeoutMs = 10000) {
    if (this.closed || !this.writePipe.writable) return Promise.reject(new Error('CDP 浏览器管道不可用'));
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writePipe.write(JSON.stringify(msg) + '\0');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async pageTargets() {
    const r = await this.send('Target.getTargets', {}, undefined, 5000);
    const list = Array.isArray(r.targetInfos) ? r.targetInfos : [];
    return list.filter(t => t.type === 'page' && !/^(devtools|edge|chrome):/i.test(String(t.url || '')));
  }

  async sessionFor(targetId) {
    if (this.sessions.has(targetId)) return this.sessions.get(targetId);
    const r = await this.send('Target.attachToTarget', { targetId, flatten: true }, undefined, 5000);
    if (!r.sessionId) throw new Error('无法附加到浏览器标签页');
    this.sessions.set(targetId, r.sessionId);
    return r.sessionId;
  }

  async callOnPage(targetId, method, params = {}, timeoutMs = 8000) {
    const sid = await this.sessionFor(targetId);
    return this.send(method, params, sid, timeoutMs);
  }

  async navigate(url) {
    const pages = await this.pageTargets();
    if (pages.length) {
      await this.send('Page.navigate', { url }, await this.sessionFor(pages[0].targetId), 10000).catch(() => {});
    } else {
      await this.send('Target.createTarget', { url }, undefined, 10000);
    }
  }

  async close() {
    if (!this.closed) {
      try { await this.send('Browser.close', {}, undefined, 2500); } catch {}
    }
    this._failAll(new Error('CDP 会话已关闭'));
    try { this.writePipe.destroy(); } catch {}
    try { this.readPipe.destroy(); } catch {}
    if (this.child.exitCode == null && !this.child.killed) {
      try { this.child.kill(); } catch {}
    }
  }
}

export function launchPipeBrowser({ profileDir, initialUrl }) {
  const exe = findBrowserExe();
  if (!exe) throw new Error('未找到本机 Edge / Chrome 浏览器');
  fs.mkdirSync(profileDir, { recursive: true });
  const child = spawn(exe, [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeOnboarding',
    '--window-size=1100,800',
    initialUrl,
  ], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  const session = new PipeCdpSession(child);
  return { child, session, exe };
}

export async function cleanupProfileDir(profileDir) {
  try {
    await fs.promises.rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 });
  } catch {}
}
