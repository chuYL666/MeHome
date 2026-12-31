// 生成安卓更新清单的 Ed25519 密钥对（审查报告 M2）。只在发版机上手动跑一次：
//   node scripts/manifest-keygen.mjs <仓库外的私钥保存路径>
// 私钥 PEM 写到指定路径（拒绝写进仓库、拒绝覆盖已有文件），公钥 base64 打印出来，
// 粘贴到 src-tauri/src/mobile.rs 的 MANIFEST_PUBKEY_B64；私钥内容再存进
// GitHub secret ANDROID_MANIFEST_SIGNING_KEY。私钥绝不入库、绝不发到聊天里。
import fs from 'node:fs';
import path from 'node:path';
import {generateKeyPairSync} from 'node:crypto';
import process from 'node:process';

const target = process.argv[2];
if (!target) throw Error('用法：node scripts/manifest-keygen.mjs <仓库外的私钥保存路径>');
const resolved = path.resolve(target);
const repoRoot = path.resolve(process.cwd());
if (resolved === repoRoot || resolved.startsWith(repoRoot + path.sep)) {
  throw Error('私钥不许写进仓库目录，请选仓库外路径。');
}
if (fs.existsSync(resolved)) throw Error(`目标已存在，拒绝覆盖：${resolved}`);

const {publicKey, privateKey} = generateKeyPairSync('ed25519');
fs.writeFileSync(resolved, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600});
// raw 32 字节公钥 = SPKI DER 的最后 32 字节，与 Rust ring 的 UnparsedPublicKey 对应。
const spki = publicKey.export({type: 'spki', format: 'der'});
const raw = spki.subarray(spki.length - 32);
console.log(`私钥已写到 ${resolved}（权限 600）。请妥善离线备份，并把其内容存入 GitHub secret ANDROID_MANIFEST_SIGNING_KEY。`);
console.log(`公钥 base64（粘贴到 mobile.rs 的 MANIFEST_PUBKEY_B64）：${raw.toString('base64')}`);
