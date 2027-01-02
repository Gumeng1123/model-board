// 手工构建签名 ModelBoard-Mobile（无 Gradle）：
// aapt2 compile → aapt2 link → javac --release 8 → d8 → zip 注入 assets/dex → zipalign → apksigner
// 用法：node android-v2/build-apk.mjs [keystorePath] [storePass] [keyAlias] [keyPass]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(__dirname, 'app', 'src', 'main');

const home = process.env.USERPROFILE || os.homedir();
const buildTools = process.env.MB_ANDROID_BUILD_TOOLS
  || (fs.existsSync('C:/android-sdk/build-tools/35.0.0') ? 'C:/android-sdk/build-tools/35.0.0' : '');
const prevBuild = path.join(home, 'WorkBuddy AI', '2027-01-02-01-43-43');
const androidJar = process.env.MB_ANDROID_JAR
  || path.join(prevBuild, 'sdk-dl', 'sdk', 'android-34', 'android.jar');
// D8 候选：某些 build-tools 自带的旧版 d8 在 JDK21 下会内部 NPE，故支持逐个回退
const d8Jars = [
  process.env.MB_D8_JAR,
  path.join(prevBuild, 'sdk-dl', 'r8.jar'),
  path.join(buildTools, 'lib', 'd8.jar'),
].filter(p => p && fs.existsSync(p));

const keystore = process.argv[2] || path.join(prevBuild, 'apk-build', 'debug.keystore');
const storePass = process.argv[3] || 'modelboard';
const keyAlias = process.argv[4] || 'mb';
const keyPass = process.argv[5] || storePass;

if (!buildTools || !fs.existsSync(androidJar)) {
  console.error('缺少 Android build-tools 或 android.jar，请用环境变量 MB_ANDROID_BUILD_TOOLS / MB_ANDROID_JAR 指定');
  process.exit(1);
}

const mf = fs.readFileSync(path.join(srcDir, 'AndroidManifest.xml'), 'utf8');
const versionName = (mf.match(/android:versionName="([^"]+)"/) || [])[1];
if (!versionName) throw new Error('无法从 AndroidManifest.xml 读取 versionName');

const work = path.join(os.tmpdir(), 'modelboard-apk-build-' + versionName);
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });

const run = (cmd, args, opts = {}) => {
  console.log(`> ${path.basename(cmd)} ${args.slice(0, 3).join(' ')}...`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true, ...opts });
  if (r.error || r.status !== 0) {
    throw new Error(`命令失败（${r.status || r.error?.message}）：${cmd}`);
  }
};

const aapt2 = path.join(buildTools, process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
const zipalign = path.join(buildTools, process.platform === 'win32' ? 'zipalign.exe' : 'zipalign');
const apksigner = path.join(buildTools, process.platform === 'win32' ? 'apksigner.bat' : 'apksigner');
const javaBin = path.join(process.env.JAVA_HOME || '', 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
const javacBin = path.join(process.env.JAVA_HOME || '', 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac');

// 1. 资源编译与链接（含 AndroidManifest 二进制化）
const resZip = path.join(work, 'res.zip');
run(aapt2, ['compile', '--dir', path.join(srcDir, 'res'), '-o', resZip]);
const genDir = path.join(work, 'gen');
const baseApk = path.join(work, 'base.apk');
run(aapt2, ['link', '-o', baseApk, '-I', androidJar, '--manifest', path.join(srcDir, 'AndroidManifest.xml'),
  '--java', genDir, '--min-sdk-version', '26', '--target-sdk-version', '34', resZip]);

// 2. Java 编译
const objDir = path.join(work, 'obj');
fs.mkdirSync(objDir, { recursive: true });
const collect = (dir, pred, out = []) => {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) collect(p, pred, out);
    else if (pred(name)) out.push(p);
  }
  return out;
};
const javaFiles = [...collect(path.join(srcDir, 'java'), n => n.endsWith('.java')), ...collect(genDir, n => n.endsWith('.java'))];
run(javacBin, ['--release', '8', '-encoding', 'UTF-8', '-classpath', androidJar, '-d', objDir, ...javaFiles]);

// 3. dex 生成
const dexOut = path.join(work, 'dexout');
fs.mkdirSync(dexOut, { recursive: true });
const classes = collect(objDir, n => n.endsWith('.class'));
// D8 用 @argfile 传类路径：命令行直接展开大量 class（含空格路径）会触发 D8 内部 NPE
const dexArgsFile = path.join(work, 'dexargs.txt');
fs.writeFileSync(dexArgsFile, classes.map(p => p.replace(/\\/g, '/')).join('\n'), 'utf8');
let dexBuilt = false;
for (const jar of d8Jars) {
  try {
    run(javaBin, ['-cp', jar, 'com.android.tools.r8.D8', '--release', '--min-api', '26', '--lib', androidJar, '--output', dexOut, '@' + dexArgsFile]);
    dexBuilt = true;
    console.log(`dex 生成成功（D8: ${jar}）`);
    break;
  } catch (e) {
    console.warn(`D8 失败（${jar}）：${e.message.split('\n')[0]}`);
    fs.rmSync(dexOut, { recursive: true, force: true });
    fs.mkdirSync(dexOut, { recursive: true });
  }
}
if (!dexBuilt) throw new Error('所有 D8 候选均失败，无法生成 classes.dex');
const dexFile = path.join(dexOut, 'classes.dex');

// 4. 组装 unsigned.apk（Python zipfile 保留 base.apk 原条目，追加 classes.dex 与 assets/...）
const unsigned = path.join(work, 'unsigned.apk');
const py = [
  'import zipfile, sys, os',
  'base, dex, assets, out = sys.argv[1:5]',
  'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:',
  '    with zipfile.ZipFile(base) as b:',
  '        for info in b.infolist():',
  '            if info.filename in ("classes.dex",) or info.filename.startswith("assets/"): continue',
  '            z.writestr(info, b.read(info.filename))',
  '    z.write(dex, "classes.dex")',
  '    for root, _, files in os.walk(assets):',
  '        for f in files:',
  '            p = os.path.join(root, f)',
  '            arc = "assets/" + os.path.relpath(p, assets).replace("\\\\", "/")',
  '            z.write(p, arc)',
].join('\n');
run('python', ['-c', py, baseApk, dexFile, path.join(srcDir, 'assets'), unsigned]);

// 5. 对齐 + 签名
const aligned = path.join(work, 'aligned.apk');
run(zipalign, ['-f', '4', unsigned, aligned]);
const outApk = path.join(rootDir, `ModelBoard-Mobile-v${versionName}.apk`);
if (fs.existsSync(outApk)) fs.rmSync(outApk);
const signerJar = path.join(buildTools, 'lib', 'apksigner.jar');
if (fs.existsSync(signerJar)) {
  run(javaBin, ['-cp', signerJar, 'com.android.apksigner.ApkSignerTool', 'sign', '--ks', keystore, '--ks-pass', 'pass:' + storePass, '--key-pass', 'pass:' + keyPass,
    '--ks-key-alias', keyAlias, '--out', outApk, aligned]);
  run(javaBin, ['-cp', signerJar, 'com.android.apksigner.ApkSignerTool', 'verify', '--print-certs', outApk]);
} else {
  run(apksigner, ['sign', '--ks', keystore, '--ks-pass', 'pass:' + storePass, '--key-pass', 'pass:' + keyPass,
    '--ks-key-alias', keyAlias, '--out', outApk, aligned], { shell: true });
  run(apksigner, ['verify', '--print-certs', outApk], { shell: true });
}
console.log(`\n构建成功：${outApk}（${fs.statSync(outApk).size} 字节）`);
