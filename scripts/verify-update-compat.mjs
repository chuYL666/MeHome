// 发布后自检：分别用「旧版客户端（≤1.8.3）」和「新版客户端（1.8.4）」的校验规则，
// 核对线上发行版、码云镜像清单与附件是否都能通过，确保老用户能继续自动更新。
// 用法：node scripts/verify-update-compat.mjs 1.8.4
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {verifyUpdateSignature} from './updater-signatures.mjs';

const version = process.argv[2];
if (!version) throw Error('用法：node scripts/verify-update-compat.mjs <版本号>');
const tag = `v${version}`;
const REPOSITORY = 'chuYL666/MiHome-win';
const GITEE_REPOSITORY = 'CHUYONGLIN/mihome-wins';
const token = process.env.GH_TOKEN ?? '';
const headers = token ? {Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json'} : {Accept: 'application/vnd.github+json'};

const clients = [
  {id: '旧版客户端', prefix: 'MiHome-win', manifest: 'latest.json'},
  {id: '新版客户端', prefix: 'MeHome', manifest: 'latest-mehome.json'},
];
const kinds = [
  {suffix: 'setup.exe', target: 'windows-x86_64'},
  {suffix: 'portable.zip', target: 'windows-x86_64-portable'},
];

const results = [];
const record = (client, kind, check, ok, detail = '') => results.push({client, kind, check, ok, detail});

const github = async url => (await fetch(url, {headers})).json();
const release = await github(`https://api.github.com/repos/${REPOSITORY}/releases/tags/${tag}`);
if (release.message) throw Error(`读取发行版失败：${release.message}`);
const assetNames = new Set(release.assets.map(a => a.name));
const assetByName = new Map(release.assets.map(a => [a.name, a]));

const releaseAssetOk = (url, name) => {
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && parsed.host === 'github.com'
    && parsed.pathname === `/${REPOSITORY}/releases/download/${tag}/${name}`;
};
const giteeAssetOk = url => {
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && parsed.host === 'gitee.com'
    && (parsed.pathname.startsWith(`/${GITEE_REPOSITORY}/raw/downloads/`)
      || parsed.pathname.startsWith(`/${GITEE_REPOSITORY}/releases/download/`));
};

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
for (const client of clients) {
  for (const kind of kinds) {
    const name = `${client.prefix}-v${version}-windows-x64-${kind.suffix}`;
    // 1. GitHub 清单
    const manifestUrl = `https://github.com/${REPOSITORY}/releases/download/${tag}/${client.manifest}`;
    record(client.id, kind.suffix, 'GitHub 清单地址可信', releaseAssetOk(manifestUrl, client.manifest), manifestUrl);
    const manifest = await (await fetch(manifestUrl)).json();
    record(client.id, kind.suffix, 'GitHub 清单版本', manifest.version === version, manifest.version);
    const entry = manifest.platforms?.[kind.target];
    record(client.id, kind.suffix, '清单含对应平台条目', Boolean(entry), kind.target);
    if (!entry) continue;
    record(client.id, kind.suffix, '清单包地址匹配命名', entry.url.endsWith(`/${name}`) && releaseAssetOk(entry.url, name), entry.url);
    record(client.id, kind.suffix, '发行版含该附件', assetNames.has(name) && assetNames.has(`${name}.sig`), name);
    const asset = assetByName.get(name);
    if (asset) record(client.id, kind.suffix, '附件地址与清单一致', asset.browser_download_url === entry.url, asset.browser_download_url);

    // 2. 码云镜像清单与附件
    const mirrorUrl = `https://gitee.com/${GITEE_REPOSITORY}/raw/downloads/${client.manifest}`;
    const mirror = await (await fetch(mirrorUrl)).json();
    record(client.id, kind.suffix, '码云清单版本', mirror.version === version, mirror.version);
    const mirrorEntry = mirror.platforms?.[kind.target];
    record(client.id, kind.suffix, '码云清单含对应平台条目', Boolean(mirrorEntry), kind.target);
    if (mirrorEntry) {
      const trusted = giteeAssetOk(mirrorEntry.url) || releaseAssetOk(mirrorEntry.url, name);
      record(client.id, kind.suffix, '码云清单包地址可信', trusted && mirrorEntry.url.endsWith(`/${name}`), mirrorEntry.url);
    }
    const giteeDownload = `https://gitee.com/${GITEE_REPOSITORY}/releases/download/${tag}/${name}`;
    const head = await fetch(giteeDownload, {method: 'GET', headers: {Range: 'bytes=0-1023'}});
    record(client.id, kind.suffix, '码云附件可匿名下载', head.ok, `HTTP ${head.status}`);

    // 3. 签名校验（与客户端一致：用清单里的签名校验下载内容与版本）
    if (asset) {
      const file = path.join(workdir, name);
      execFileSync('curl', ['-sL', '-o', file, entry.url], {stdio: 'pipe'});
      try {
        verifyUpdateSignature(file, entry.signature, version);
        record(client.id, kind.suffix, '清单签名校验通过', true);
      } catch (error) {
        record(client.id, kind.suffix, '清单签名校验通过', false, String(error.message));
      }
      const sigAsset = assetByName.get(`${name}.sig`);
      if (sigAsset) {
        const sigText = execFileSync('curl', ['-sL', sigAsset.browser_download_url], {encoding: 'utf8'}).trim();
        record(client.id, kind.suffix, '签名文件与清单一致', sigText === entry.signature.trim());
      }
      fs.rmSync(file, {force: true});
    }
  }
}
fs.rmSync(workdir, {recursive: true, force: true});

const failed = results.filter(r => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.client}  ${r.kind}  ${r.check}${r.detail ? `  (${r.detail})` : ''}`);
}
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项。`);
if (failed.length) process.exitCode = 1;
