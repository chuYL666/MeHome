// identifier 漂移守门（审查报告 M24）：桌面 .client 与安卓 .monitor 这一对值
// 散落在多处硬编码，任一漂移 JNI 符号对不上就闪退。两个值都不能改名
// （改安卓包名无法覆盖升级、凭据与数据成孤儿；改桌面 identifier 同理），
// 这里只断言各处仍与口径一致，漂移即在 CI 变红。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const failures = [];
const expect = (rel, needle, label) => {
  if (!read(rel).includes(needle)) failures.push(`${rel} 缺少 ${label}（${needle}）`);
};
expect('src-tauri/tauri.conf.json', '"identifier": "io.mijiadesktop.client"', '桌面 identifier');
expect('src-tauri/tauri.android.conf.json', '"identifier": "io.mijiadesktop.monitor"', '安卓 identifier 单一源');
expect('src-tauri/build.rs', 'io.mijiadesktop.monitor', 'build.rs 注入');
expect('scripts/build-android.sh', 'io.mijiadesktop.monitor', '出包脚本');
expect('src-tauri/gen/android/app/build.gradle.kts', 'applicationId = "io.mijiadesktop.monitor"', 'applicationId');
expect('scripts/verify-apk.mjs', "io.mijiadesktop.monitor", '包名断言');
if (failures.length) {
  for (const line of failures) console.error(`identifier: ${line}`);
  throw Error(`identifier 口径漂移（${failures.length} 处）。`);
}
console.log('identifier 口径一致：桌面 .client、安卓 .monitor。');
