/**
 * ModelBoard 自有凭证仓库（独立于 Magpie 本地文件）
 * Windows：整体 JSON 经当前用户 DPAPI 加密并收紧文件 ACL；POSIX：0600 权限。
 * 所有凭证均由用户通过看板的官方登录流程（网页授权 / 设备授权 / 扫码 / 手动粘贴 Cookie）主动获得。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readProtectedJson, writeProtectedJson } from './secure-store.mjs';

const PLATFORM_KEYS = ['workbuddy', 'workbuddy-ai', 'qwenwork', 'doubao-work'];

export class AuthStore {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'credentials.json');
    this.data = { version: 2, accounts: { workbuddy: [], 'workbuddy-ai': [], qwenwork: [], 'doubao-work': [] } };
    this.load();
  }

  load() {
    try {
      const { value: raw, needsMigration } = readProtectedJson(this.file, null);
      if (raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object') {
        this.data = raw;
        for (const k of PLATFORM_KEYS) {
          if (!Array.isArray(this.data.accounts[k])) this.data.accounts[k] = [];
        }
        if (needsMigration) this.save(); // 旧明文立即迁移为加密存储
      }
    } catch {
      // 读取或解密损坏时保持空状态，绝不自动从外部目录兜底导入，也不覆盖原文件
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeProtectedJson(this.file, this.data);
  }

  list(provider) {
    return (this.data.accounts[provider] || []).map(a => ({ ...a }));
  }

  /** 内部使用：返回带凭证的引用对象（含最新 token） */
  raw(provider) {
    return this.data.accounts[provider] || [];
  }

  get(provider, id) {
    return (this.data.accounts[provider] || []).find(a => a.id === id) || null;
  }

  /** 保存或更新账号（按 keyField 去重：同一账号重新登录只更新凭证不重复添加） */
  upsert(provider, entry, keyField = 'key') {
    if (!this.data.accounts[provider]) this.data.accounts[provider] = [];
    const arr = this.data.accounts[provider];
    const keyVal = entry[keyField] || entry.id || crypto.randomBytes(6).toString('hex');
    const idx = arr.findIndex(a => (a[keyField] || a.id) === keyVal);
    const id = idx >= 0 ? arr[idx].id : ('acc_' + crypto.randomBytes(4).toString('hex'));
    const merged = { ...(idx >= 0 ? arr[idx] : {}), ...entry, id, updatedAt: Date.now() };
    if (idx >= 0) arr[idx] = merged;
    else arr.push(merged);
    this.save();
    return { ...merged };
  }

  update(provider, id, patch) {
    const arr = this.data.accounts[provider] || [];
    const idx = arr.findIndex(a => a.id === id);
    if (idx < 0) return null;
    arr[idx] = { ...arr[idx], ...patch, updatedAt: Date.now() };
    this.save();
    return { ...arr[idx] };
  }

  remove(provider, id) {
    if (!this.data.accounts[provider]) return { ok: true, removed: false };
    if (id === '*' || !id) {
      const n = this.data.accounts[provider].length;
      this.data.accounts[provider] = [];
      this.save();
      return { ok: true, removed: n };
    }
    const before = this.data.accounts[provider].length;
    this.data.accounts[provider] = this.data.accounts[provider].filter(a => a.id !== id);
    const removed = this.data.accounts[provider].length !== before;
    if (removed) this.save();
    return { ok: true, removed };
  }
}
