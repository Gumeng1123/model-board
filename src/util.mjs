import fs from 'node:fs';
import path from 'node:path';

export function readJsonSafe(file, fallback = undefined) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {}
  try {
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, mode); } catch {}
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

/** 用于写入 <script> 或 .js 快照的安全 JSON：转义 <、U+2028、U+2029，避免 </script> 逃逸。 */
export function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** 展示层最小化脱敏：邮箱与连续 11 位手机号不原样进入快照。 */
export function maskSensitiveText(raw) {
  if (raw == null) return '';
  return String(raw)
    .replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (m, domain) => `${m.slice(0, 2)}***@${domain}`)
    .replace(/(?<!\d)(\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, m => {
      const digits = m.replace(/\D/g, '').slice(-11);
      return `${digits.slice(0, 3)}****${digits.slice(7)}`;
    });
}

export function todayKey(now = new Date()) {
  // 以本地时区（本机 UTC+8）为准的 YYYY-MM-DD
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function shortId(len = 10) {
  return Math.random().toString(36).slice(2, 2 + len);
}
