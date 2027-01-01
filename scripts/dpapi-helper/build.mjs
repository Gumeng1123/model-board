// 重新编译内嵌 dpapi-helper.exe 并刷新 src/dpapi-helper-bin.mjs（仅在 Windows 上需要执行）。
// 用法：node scripts/dpapi-helper/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const cscCandidates = [
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
];
const csc = cscCandidates.find(p => fs.existsSync(p));
if (!csc) {
  console.error('未找到系统自带 csc.exe（.NET Framework 4.x 编译器）');
  process.exit(1);
}
const exe = path.join(here, 'dpapi-helper.exe');
const cs = path.join(here, 'DpapiHelper.cs');
const r = spawnSync(csc, ['-nologo', '-target:exe', '-platform:anycpu', '-optimize+', '-out:' + exe, '-r:System.Security.dll', cs], { encoding: 'utf8' });
if (r.status !== 0) {
  console.error('csc 编译失败：\n' + r.stdout + '\n' + r.stderr);
  process.exit(1);
}
const b64 = fs.readFileSync(exe).toString('base64');
const content = `// 自动生成的内嵌原生 DPAPI 助手（源码与构建脚本见 scripts/dpapi-helper/）。
// 通过 .NET ProtectedData 直接调用 Windows DPAPI，避免每次加解密冷启动 powershell.exe。
// 与 PowerShell [ProtectedData] CurrentUser + entropy "ModelBoard.SecureStore.v2" 完全互操作。
export const DPAPI_HELPER_EXE_B64 =
  ${JSON.stringify(b64)};
`;
fs.writeFileSync(path.join(root, 'src', 'dpapi-helper-bin.mjs'), content, 'utf8');
console.log(`已更新 src/dpapi-helper-bin.mjs（exe ${fs.statSync(exe).size} 字节）`);
