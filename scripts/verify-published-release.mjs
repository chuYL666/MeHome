//! 发布后自检：把 GitHub 发行版上真正挂出去的资产逐个下回来，核对大小与 SHA-256，
//! 再确认两份更新清单（新旧命名的客户端各读一份）都指向这一版、并且地址都在本版 tag 下。
//! 目的只有一个——用户下载到的东西必须和 SHA256.json 里记的完全一致，清单不能指向别的版本。
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import process from 'node:process';

const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const dir = path.resolve('release-assets');
const record = JSON.parse(fs.readFileSync(path.join(dir, 'SHA256.json'), 'utf8'));
if (record.version !== version) throw Error(`SHA256.json 版本 ${record.version} 与项目版本 ${version} 不一致。`);
if (!Array.isArray(record.artifacts) || !record.artifacts.length) throw Error('SHA256.json 没有记录任何资产。');

const repository = process.env.GITHUB_REPOSITORY ?? 'chuYL666/MiHome-win';
const base = `https://github.com/${repository}/releases/download/v${version}/`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

for (const artifact of record.artifacts) {
  if (path.basename(artifact.file) !== artifact.file) throw Error(`资产名不合法：${artifact.file}`);
  const response = await fetch(base + encodeURIComponent(artifact.file), {redirect: 'follow'});
  if (!response.ok) throw Error(`下载发行版资产失败：${artifact.file}（HTTP ${response.status}）`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== artifact.bytes) throw Error(`发行版资产大小不符：${artifact.file}（${bytes.length} ≠ ${artifact.bytes}）`);
  const digest = sha256(bytes);
  if (digest !== artifact.sha256) throw Error(`发行版资产哈希不符：${artifact.file}（${digest} ≠ ${artifact.sha256}）`);
}

for (const name of ['latest.json', 'latest-mehome.json']) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  if (manifest.version !== version) throw Error(`${name} 的版本 ${manifest.version} 与项目版本 ${version} 不一致。`);
  const entries = Object.entries(manifest.platforms ?? {});
  if (!entries.length) throw Error(`${name} 没有平台条目。`);
  for (const [platform, entry] of entries) {
    if (typeof entry?.url !== 'string' || !entry.url.startsWith(base)) throw Error(`${name} 的 ${platform} 指向了别的版本：${entry?.url}`);
    if (typeof entry.signature !== 'string' || !entry.signature.trim()) throw Error(`${name} 的 ${platform} 缺少签名。`);
    if (!record.artifacts.some((artifact) => entry.url.endsWith(`/${artifact.file}`))) throw Error(`${name} 的 ${platform} 指向了未校验的资产。`);
  }
}

console.log(`已核对 ${record.artifacts.length} 个发行版资产的大小与 SHA-256，两份更新清单均指向 v${version}。`);
