// 构建工具链的版本与哈希固定：gradle-wrapper.jar 是会被下载后执行的字节码，
// NDK/Gradle/build-tools 的版本漂移会让同版本号的 APK 产生不同字节。这些值以前散落在
// 构建机环境里、无从核对；现在集中登记在 tools/toolchain.json，CI 与本地都照它校验。
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import process from 'node:process';

const root = process.cwd();
const pinned = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'toolchain.json'), 'utf8'));
const failures = [];

const wrapperDir = path.join(root, 'src-tauri', 'gen', 'android', 'gradle', 'wrapper');
const properties = fs.readFileSync(path.join(wrapperDir, 'gradle-wrapper.properties'), 'utf8');
const distribution = /distributionUrl=.*gradle-([\d.]+)-(?:bin|all)\.zip/.exec(properties)?.[1];
if (distribution !== pinned.gradle) failures.push(`Gradle 是 ${distribution}，登记的固定版本是 ${pinned.gradle}。`);
const distributionSha = /distributionSha256Sum=([0-9a-f]{64})/.exec(properties)?.[1];
if (distributionSha !== pinned.gradleDistributionSha256) failures.push(`gradle-wrapper.properties 的 distributionSha256Sum 是 ${distributionSha}，与登记的 ${pinned.gradleDistributionSha256} 不符。`);
const jar = fs.readFileSync(path.join(wrapperDir, 'gradle-wrapper.jar'));
const jarSha = createHash('sha256').update(jar).digest('hex');
if (jarSha !== pinned.gradleWrapperSha256) failures.push(`gradle-wrapper.jar 的 sha256 是 ${jarSha}，与登记的 ${pinned.gradleWrapperSha256} 不符。`);

// 本机装了 SDK 就顺带核对 NDK/build-tools 的版本目录，没装只提示（CI 会自己装）。
const androidHome = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? '';
if (androidHome && fs.existsSync(androidHome)) {
  for (const [label, folder, version] of [['NDK', 'ndk', pinned.ndk], ['build-tools', 'build-tools', pinned.buildTools]]) {
    if (!fs.existsSync(path.join(androidHome, folder, version))) failures.push(`缺少 ${label} ${version}（${path.join(androidHome, folder, version)}）。`);
  }
} else {
  console.log('未设置 ANDROID_HOME，跳过 NDK/build-tools 目录核对。');
}

const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
if (fs.existsSync(java)) {
  const result = spawnSync(java, ['-version'], {encoding: 'utf8'});
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const major = /version "?(\d+)/.exec(text)?.[1];
  if (major && Number(major) !== pinned.javaMajor) failures.push(`JDK 主版本是 ${major}，登记的固定版本是 ${pinned.javaMajor}。`);
}

if (failures.length) {
  for (const line of failures) console.error(`toolchain: ${line}`);
  throw Error(`工具链与 tools/toolchain.json 不一致（${failures.length} 处）。`);
}
console.log(`工具链核对通过：Gradle ${pinned.gradle}、NDK ${pinned.ndk}、build-tools ${pinned.buildTools}、JDK ${pinned.javaMajor}，wrapper jar 哈希一致。`);
