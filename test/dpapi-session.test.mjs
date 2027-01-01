import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { protectJsonData, unprotectJsonEnvelope, tryWriteProtectedJson } from '../src/secure-store.mjs';
import { BoardEngine } from '../src/board.mjs';

test('secure-store: 原生 dpapi-helper 与 PowerShell ProtectedData 双向兼容且不依赖 PowerShell 主路径', { skip: process.platform !== 'win32' }, () => {
  const secret = { note: '原生通道中文测试', token: 'tok-native-abc' };
  const env = protectJsonData(secret);
  assert.equal(env.protectedBy, 'windows-dpapi-current-user');
  // PowerShell ProtectedData 能解开原生 helper 加密的密文（格式互操作）
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $e=[Text.Encoding]::UTF8.GetBytes('ModelBoard.SecureStore.v2'); $d=[Security.Cryptography.ProtectedData]::Unprotect($b,$e,'CurrentUser'); [Console]::Out.Write([Convert]::ToBase64String($d))",
  ], { input: env.data, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(Buffer.from(r.stdout.trim(), 'base64').toString('utf8')), secret);
  // 原生 helper 能解开 PowerShell 加密的历史密文
  const r2 = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "Add-Type -AssemblyName System.Security; $b=[Text.Encoding]::UTF8.GetBytes('{\"legacy\":42}'); $e=[Text.Encoding]::UTF8.GetBytes('ModelBoard.SecureStore.v2'); $d=[Security.Cryptography.ProtectedData]::Protect($b,$e,'CurrentUser'); [Console]::Out.Write([Convert]::ToBase64String($d))",
  ], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(unprotectJsonEnvelope({ version: 2, protectedBy: env.protectedBy, data: r2.stdout.trim() }), { legacy: 42 });
});

test('会话持久化失败为非阻断：tryWriteProtectedJson 返回错误而不抛异常，BoardEngine save 不向外抛', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-persist-test-'));
  try {
    const blockedPath = path.join(dir, 'is-a-directory.json');
    fs.mkdirSync(blockedPath);
    const r = tryWriteProtectedJson(blockedPath, { a: 1 });
    assert.equal(r.ok, false);
    assert.ok(r.error && r.error.length > 0);

    const e = new BoardEngine({ dataDir: dir, port: 0, pageFile: path.join(dir, 'data.js') });
    e.massSession = { cookie: 'k=v', tenantId: 't' };
    e.massPath = blockedPath;
    assert.equal(e.saveMassSession().ok, false);

    e.scnetSession = { cookies: { Token: 't' }, user: { userName: 'u' } };
    e.scnetPath = blockedPath;
    assert.equal(e.saveScnetSession().ok, false);

    // 正常路径恢复后可重新写入成功并清除错误标记
    e.scnetPath = path.join(dir, 'scnet-ok.json');
    assert.equal(e.saveScnetSession().ok, true);
    assert.equal(e.scnetSessionLoadError, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
