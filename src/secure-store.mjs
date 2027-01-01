// 私有凭证与令牌落盘保护：Windows 使用当前用户 DPAPI + 文件 ACL 收紧；POSIX 使用 0600。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readJsonSafe, writeJsonAtomic } from './util.mjs';
import { DPAPI_HELPER_EXE_B64 } from './dpapi-helper-bin.mjs';

const ENTROPY_B64 = Buffer.from('ModelBoard.SecureStore.v2', 'utf8').toString('base64');
const DPAPI_MARKER = 'windows-dpapi-current-user';

const PS_PROTECT = [
  'Add-Type -AssemblyName System.Security',
  "$in = [Console]::In.ReadToEnd().Trim()",
  '$bytes = [Convert]::FromBase64String($in)',
  `$ent = [Convert]::FromBase64String('${ENTROPY_B64}')`,
  '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $ent, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($enc))',
].join('; ');

const PS_UNPROTECT = [
  'Add-Type -AssemblyName System.Security',
  "$in = [Console]::In.ReadToEnd().Trim()",
  '$bytes = [Convert]::FromBase64String($in)',
  `$ent = [Convert]::FromBase64String('${ENTROPY_B64}')`,
  '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $ent, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($dec))',
].join('; ');

// 内嵌原生 helper 路径缓存（每次进程只释放/校验一次，避免反复磁盘 IO）
let _nativeHelperExe = undefined; // undefined=未初始化, string=可用, null=释放失败

function getNativeHelperExe() {
  if (_nativeHelperExe !== undefined) return _nativeHelperExe;
  _nativeHelperExe = null;
  if (process.platform !== 'win32') return _nativeHelperExe;
  try {
    const buf = Buffer.from(DPAPI_HELPER_EXE_B64, 'base64');
    const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
    const dir = path.join(os.tmpdir(), 'model-board-dpapi');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `dpapi-helper-${sha}.exe`);
    let needWrite = true;
    try {
      if (fs.existsSync(target) && fs.statSync(target).size === buf.length) needWrite = false;
    } catch {}
    if (needWrite) {
      const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.exe`);
      fs.writeFileSync(tmp, buf, { mode: 0o700 });
      try {
        fs.renameSync(tmp, target);
      } catch (renameErr) {
        try { fs.unlinkSync(tmp); } catch {}
        if (!fs.existsSync(target)) throw renameErr;
      }
    }
    _nativeHelperExe = target;
  } catch {
    _nativeHelperExe = null;
  }
  return _nativeHelperExe;
}

function runNativeDpapi(mode, inputBase64) {
  const exe = getNativeHelperExe();
  if (!exe) return { ok: false, canFallback: true, detail: '原生 helper 释放失败' };
  const r = spawnSync(exe, [mode], {
    input: inputBase64,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 10_000,
  });
  if (!r.error && r.status === 0 && r.stdout?.trim()) {
    return { ok: true, buf: Buffer.from(r.stdout.trim(), 'base64') };
  }
  const detail = r.error?.message || r.stderr?.trim()
    || `helper status=${r.status} signal=${r.signal || 'none'}`;
  // 若 exe 正常执行并返回了明确错误（如密文损坏 CryptographicException），不再无谓重试 PowerShell；
  // 仅当进程无法启动 / 异常无输出退出（系统拒绝等）时才回退 PowerShell。
  const canFallback = Boolean(r.error) || (!r.stderr && !r.stdout);
  return { ok: false, canFallback, detail };
}

function runPowerShellDpapi(script, inputBase64) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    input: inputBase64,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
  });
  if (r.error || r.status !== 0 || !r.stdout?.trim()) {
    const detail = r.error?.message || r.stderr?.trim()
      || `powershell status=${r.status} signal=${r.signal || 'none'} stdoutLen=${r.stdout?.length || 0}`;
    return { ok: false, detail };
  }
  return { ok: true, buf: Buffer.from(r.stdout.trim(), 'base64') };
}

function runDpapiNative(script, mode, inputBase64) {
  const native = runNativeDpapi(mode, inputBase64);
  if (native.ok) return native.buf;
  if (!native.canFallback) throw new Error(`DPAPI 处理失败：${native.detail}`);
  const ps = runPowerShellDpapi(script, inputBase64);
  if (ps.ok) return ps.buf;
  throw new Error(`DPAPI 处理失败：${ps.detail}（原生通道：${native.detail}）`);
}

// Bun 生产运行时优先使用进程内 crypt32 DPAPI（避免后台守护进程拉起 powershell 被系统/沙箱策略拒绝）；
// 文件格式与 PowerShell ProtectedData 完全一致（CurrentUser + 相同 entropy，均带 CRYPTPROTECT_UI_FORBIDDEN 语义）。
const ENTROPY_BYTES = Buffer.from('ModelBoard.SecureStore.v2', 'utf8');
let _bunDpapi = undefined; // undefined=未初始化, null=不可用, object=可用

function getBunDpapi() {
  if (_bunDpapi !== undefined) return _bunDpapi;
  _bunDpapi = null;
  if (process.platform !== 'win32' || !process.versions.bun) return _bunDpapi;
  try {
    const req = createRequire(import.meta.url);
    const { dlopen, FFIType, ptr, toArrayBuffer } = req('bun:ffi');
    const crypt32 = dlopen('crypt32.dll', {
      CryptProtectData: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      CryptUnprotectData: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    }).symbols;
    const LocalFree = dlopen('kernel32.dll', {
      LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
    }).symbols.LocalFree;

    const fillBlob = (ab, buf) => {
      const dv = new DataView(ab);
      dv.setUint32(0, buf.length, true);
      dv.setBigUint64(8, BigInt(ptr(buf)), true);
    };
    const readOutBlob = (outAb) => {
      const dv = new DataView(outAb);
      const p = Number(dv.getBigUint64(8, true));
      const len = dv.getUint32(0, true);
      try {
        return Buffer.from(new Uint8Array(toArrayBuffer(p, 0, len)));
      } finally {
        if (p) LocalFree(BigInt(p));
      }
    };

    _bunDpapi = {
      protect(plain) {
        const inBuf = Buffer.from(plain);
        const inAb = new ArrayBuffer(16), entAb = new ArrayBuffer(16), outAb = new ArrayBuffer(16);
        fillBlob(inAb, inBuf); fillBlob(entAb, ENTROPY_BYTES);
        if (!crypt32.CryptProtectData(ptr(inAb), null, ptr(entAb), null, null, 1, ptr(outAb))) {
          throw new Error('CryptProtectData 返回失败');
        }
        return readOutBlob(outAb);
      },
      unprotect(enc) {
        const inBuf = Buffer.from(enc);
        const inAb = new ArrayBuffer(16), entAb = new ArrayBuffer(16), outAb = new ArrayBuffer(16);
        fillBlob(inAb, inBuf); fillBlob(entAb, ENTROPY_BYTES);
        if (!crypt32.CryptUnprotectData(ptr(inAb), null, ptr(entAb), null, null, 1, ptr(outAb))) {
          throw new Error('CryptUnprotectData 返回失败');
        }
        return readOutBlob(outAb);
      },
    };
  } catch {
    _bunDpapi = null;
  }
  return _bunDpapi;
}

export function restrictPrivateFileAcl(file) {
  if (process.platform === 'win32') {
    const account = process.env.USERDOMAIN && process.env.USERNAME
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
      : '';
    if (account) {
      spawnSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${account}:(F)`], {
        encoding: 'utf8', windowsHide: true, timeout: 15_000,
      });
    }
  } else {
    try { fs.chmodSync(file, 0o600); } catch {}
  }
}

export function restrictPrivateDirAcl(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
}

/** 启动时检查数据目录权限（POSIX 检查组/其他用户可读位，Windows 依赖 DPAPI 与文件 ACL）。 */
export function checkDataDirPermissions(dir) {
  if (process.platform === 'win32') return null;
  try {
    const st = fs.statSync(dir);
    if (st.mode & 0o077) {
      return `数据目录权限过于宽松（mode=${(st.mode & 0o777).toString(8)}），建议执行 chmod 700 "${dir}"`;
    }
  } catch {}
  return null;
}

export function isProtectedEnvelope(v) {
  return Boolean(v && typeof v === 'object' && v.protectedBy === DPAPI_MARKER && typeof v.data === 'string');
}

export function protectJsonData(data) {
  if (process.platform === 'win32') {
    const plain = Buffer.from(JSON.stringify(data), 'utf8');
    const bunDpapi = getBunDpapi();
    if (bunDpapi) {
      try {
        return { version: 2, protectedBy: DPAPI_MARKER, data: bunDpapi.protect(plain).toString('base64') };
      } catch { /* 回退到系统子进程方式，保留详细错误 */ }
    }
    const enc = runDpapiNative(PS_PROTECT, 'protect', plain.toString('base64'));
    return { version: 2, protectedBy: DPAPI_MARKER, data: enc.toString('base64') };
  }
  return data;
}

export function unprotectJsonEnvelope(env) {
  if (!isProtectedEnvelope(env)) return env;
  const bunDpapi = getBunDpapi();
  if (bunDpapi) {
    try {
      return JSON.parse(bunDpapi.unprotect(Buffer.from(env.data, 'base64')).toString('utf8'));
    } catch { /* 回退到系统子进程方式 */ }
  }
  const dec = runDpapiNative(PS_UNPROTECT, 'unprotect', env.data);
  return JSON.parse(dec.toString('utf8'));
}

export function writeProtectedJson(file, data) {
  const payload = protectJsonData(data);
  writeJsonAtomic(file, payload, 0o600);
  restrictPrivateFileAcl(file);
}

/** 非阻断写入：加密/落盘失败返回 { ok:false, error } 而不抛异常（由调用方决定是否影响业务流程）。 */
export function tryWriteProtectedJson(file, data) {
  try {
    writeProtectedJson(file, data);
    return { ok: true, error: '' };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 读取受保护 JSON。兼容旧版明文 JSON；返回值附带 needsMigration 供调用方立即重写加密。 */
export function readProtectedJson(file, fallback = null) {
  const raw = readJsonSafe(file, undefined);
  if (raw === undefined || raw === null) return { value: fallback, needsMigration: false };
  if (isProtectedEnvelope(raw)) {
    try {
      return { value: unprotectJsonEnvelope(raw), needsMigration: false };
    } catch (e) {
      return { value: fallback, error: e?.message || '解密失败', needsMigration: false };
    }
  }
  return { value: raw, needsMigration: true };
}

export function loadOrCreateApiToken(dataDir) {
  const tokenFile = path.join(dataDir, 'api-token');
  restrictPrivateDirAcl(dataDir);
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{32,128}$/.test(existing)) {
      restrictPrivateFileAcl(tokenFile);
      return existing;
    }
  } catch {}
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    // 'wx' 独占创建：并发启动时只有首个进程写入成功，其余进程回读已存在的令牌
    fs.writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    restrictPrivateFileAcl(tokenFile);
    return token;
  } catch {
    const raced = fs.readFileSync(tokenFile, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{32,128}$/.test(raced)) {
      restrictPrivateFileAcl(tokenFile);
      return raced;
    }
    fs.writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
    restrictPrivateFileAcl(tokenFile);
    return token;
  }
}

export function readApiToken(dataDir) {
  try {
    const t = fs.readFileSync(path.join(dataDir, 'api-token'), 'utf8').trim();
    return /^[A-Za-z0-9_-]{32,128}$/.test(t) ? t : '';
  } catch { return ''; }
}
