import fs from 'node:fs';
import process from 'node:process';
const json = name => JSON.parse(fs.readFileSync(name, 'utf8'));
const files = ['package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json',
  'website/package.json', 'website/package-lock.json'];
// 安卓 APK 的 versionCode/versionName 以前只写在被 gitignore 的 gen/android/app/tauri.properties 里，
// 仓库查不到当前 versionCode，回退或重号会直接失去覆盖升级能力（审查报告 S14）。
// 现在以受控的 android-version.json 为准，properties 只是它的产物。
const androidFile = 'android-version.json';
const androidPropsFile = 'src-tauri/gen/android/app/tauri.properties';
// 1.3.57 -> 10357：主版本*10000 + 次版本*100 + 修订号。
const expectedCode = value => {
  const match = value.match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3]) : NaN;
};
const androidProperties = version => `tauri.android.versionCode=${expectedCode(version)}\ntauri.android.versionName=${version}\n`;
const referenceFile = 'docs/MCP_REFERENCE.md';
const referenceVersion = /(指南版本 \d+，应用版本 )([^。]+)\u3002/;
const reference = fs.readFileSync(referenceFile, 'utf8');
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const cargoVersion = text => text.match(/\[package\][\s\S]*?\nversion\s*=\s*"([^"]+)"/)?.[1];
const lockVersion = text => text.match(/\[\[package\]\]\nname = "mijia-desktop"\nversion = "([^"]+)"/)?.[1];
const [arg] = process.argv.slice(2);
if (arg === '--check') {
  const version = json('package.json').version, lock = json('package-lock.json');
  const siteLock = json(files[6]);
  const versions = [lock.version, lock.packages[''].version, cargoVersion(fs.readFileSync(files[2], 'utf8')), lockVersion(fs.readFileSync(files[3], 'utf8')),
    json(files[4]).version, json(files[5]).version, siteLock.version, siteLock.packages[''].version,
    reference.match(referenceVersion)?.[2]];
  if (!semver.test(version) || versions.some(value => value !== version)) throw Error('Project versions differ. Run npm run version:set -- <version>.');
  const android = json(androidFile);
  if (android.versionName !== version || android.versionCode !== expectedCode(version)) {
    throw Error(`Android ${androidFile} must be ${expectedCode(version)}/${version}. Run npm run version:set -- <version>.`);
  }
  if (fs.existsSync(androidPropsFile) && fs.readFileSync(androidPropsFile, 'utf8').trim() !== androidProperties(version).trim()) {
    throw Error(`Android ${androidPropsFile} does not match ${androidFile}. Regenerate it from ${androidFile}.`);
  }
  if (process.env.GITHUB_REF_TYPE === 'tag' && ![`v${version}`, `android-v${version}`].includes(process.env.GITHUB_REF_NAME)) throw Error('Release tag must exactly match the project version.');
  console.log(`Version ${version}: all manifests and lockfiles match.`);
} else {
  if (!arg || !semver.test(arg)) throw Error('Usage: npm run version:set -- 0.1.1 (or 0.2.0-beta.1)');
  const pkg = json(files[0]), lock = json(files[1]), tauri = json(files[4]);
  const site = json(files[5]), siteLock = json(files[6]);
  pkg.version = lock.version = lock.packages[''].version = tauri.version = arg;
  site.version = siteLock.version = siteLock.packages[''].version = arg;
  const cargo = fs.readFileSync(files[2], 'utf8'), cargoLock = fs.readFileSync(files[3], 'utf8');
  if (!cargoVersion(cargo) || !lockVersion(cargoLock)) throw Error('Cannot locate Cargo package version.');
  if (!referenceVersion.test(reference)) throw Error('Cannot locate the MCP reference application version.');
  const pretty = value => JSON.stringify(value, null, 2) + '\n';
  const outputs = [pretty(pkg), pretty(lock),
    cargo.replace(/(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+/, (_, prefix) => prefix + arg),
    cargoLock.replace(/(\[\[package\]\]\nname = "mijia-desktop"\nversion = ")[^"]+/, (_, prefix) => prefix + arg),
    pretty(tauri), pretty(site), pretty(siteLock)];
  for (let i = 0; i < files.length; i++) fs.writeFileSync(files[i], outputs[i]);
  fs.writeFileSync(androidFile, pretty({ versionCode: expectedCode(arg), versionName: arg }));
  if (fs.existsSync(androidPropsFile)) fs.writeFileSync(androidPropsFile, androidProperties(arg));
  fs.writeFileSync(referenceFile, reference.replace(referenceVersion, (_, prefix) => prefix + arg + '。'));
  console.log(`Set version ${arg}; no commit or tag was created.`);
}
