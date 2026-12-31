// 安卓出包后的验签与清单生成：一段脚本做三件事，本地和 CI 走同一条路径。
//   1. 断言 APK 的包名、versionCode、versionName 与受控的 android-version.json 完全一致；
//   2. 校验签名证书（默认指向 mijia.jks 的 SHA-256，可用 ANDROID_CERT_SHA256 覆盖），
//      并核对 v1/v2 签名都能通过；
//   3. 按 APK 实际字节算出 size 与 sha256，生成 android-latest.json（更新清单）。
// 清单里的 size 必须是真实字节数、sha256 必须与文件一致，否则客户端更新会一直失败。
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import process from 'node:process';

const root = process.cwd();
const controlled = JSON.parse(fs.readFileSync(path.join(root, 'android-version.json'), 'utf8'));
const apk = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !fs.existsSync(apk)) throw Error('用法：node scripts/verify-apk.mjs <apk 路径>');

const androidHome = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? '';
const buildTools = process.env.ANDROID_BUILD_TOOLS ?? '34.0.0';
const tool = (name) => {
  const local = path.join(androidHome, 'build-tools', buildTools, name);
  return fs.existsSync(local) ? local : name;
};
const run = (command, args) => {
  const result = spawnSync(command, args, {encoding: 'utf8'});
  if (result.error) throw Error(`无法执行 ${command}：${result.error.message}`);
  if (result.status !== 0) throw Error(`${command} 失败：${(result.stderr || result.stdout || '').trim()}`);
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
};

// 1. 包名与版本：badging 的第一行就是 package 行。
const badging = run(tool('aapt2'), ['dump', 'badging', apk]);
const packageLine = badging.split('\n').find((line) => line.startsWith('package:')) ?? '';
const code = Number(/versionCode='(\d+)'/.exec(packageLine)?.[1]);
const name = /versionName='([^']+)'/.exec(packageLine)?.[1] ?? '';
const bundle = /name='([^']+)'/.exec(packageLine)?.[1] ?? '';
if (bundle !== 'io.mijiadesktop.monitor') throw Error(`APK 包名是 ${bundle}，应为 io.mijiadesktop.monitor。`);
if (code !== Number(controlled.versionCode) || name !== controlled.versionName) {
  throw Error(`APK 是 ${name}(${code})，android-version.json 是 ${controlled.versionName}(${controlled.versionCode})。先跑 npm run version:set。`);
}

// 2. 前端版本必须和 versionName 一致。1.3.59 就是只换了版本号、没重新构建前端，
//    包里的 __APP_VERSION__ 还是上一版，于是「已经装到最新却一直提示有新版」。
const bundles = run('unzip', ['-Z1', apk])
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => /^assets\/assets\/index-.*\.js$/.test(line));
if (!bundles.length) throw Error('APK 里没有前端产物（assets/assets/index-*.js），前端没被嵌进包。');
const tag = `mehome-app-version:${controlled.versionName}`;
if (!bundles.some((bundle) => run('unzip', ['-p', apk, bundle]).includes(tag))) {
  throw Error(`APK 里的前端版本不是 ${controlled.versionName}：构建时前端没有按 android-version.json 重新打包。请用 bash scripts/build-android.sh 出包，不要只跑一次 gradle。`);
}

// 2. 签名：证书指纹必须与发布证书一致，验签本身必须通过。
const certs = run(tool('apksigner'), ['verify', '--print-certs', apk]);
const signer = /Signer #1 certificate SHA-256 digest: ([0-9a-f]+)/i.exec(certs)?.[1]?.toUpperCase();
const expected = (process.env.ANDROID_CERT_SHA256 ?? 'E5:B3:80:1B:62:43:DE:47:00:38:1A:16:41:B0:EB:52:5A:15:11:BF:57:D5:BA:1A:D4:4E:B5:30:E9:FD:64:D7').replace(/:/g, '').toUpperCase();
if (!signer) throw Error('apksigner 没读到签名证书，APK 可能没签名。');
if (signer !== expected) throw Error(`签名证书不符：${signer}，应为 ${expected}。`);
run(tool('apksigner'), ['verify', apk]);

// 3. 清单：用 APK 的真实字节算，不用构建日志里的数字。
const bytes = fs.readFileSync(apk);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const file = path.basename(apk);
const previous = fs.existsSync(path.join(root, 'android-latest.json'))
  ? JSON.parse(fs.readFileSync(path.join(root, 'android-latest.json'), 'utf8'))
  : {};
const manifest = {
  ...previous,
  version: controlled.versionName,
  versionCode: controlled.versionCode,
  size: bytes.length,
  sha256,
  file,
  url: previous.url && previous.url.endsWith(`/${file}`)
    ? previous.url
    : `https://github.com/chuYL666/MiHome-win/releases/download/android-v${controlled.versionName}/${file}`,
};
fs.writeFileSync(path.join(root, 'android-latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`APK 校验通过：${name}(${code})，${bytes.length} 字节，sha256 ${sha256.slice(0, 12)}…；已写 android-latest.json。`);
