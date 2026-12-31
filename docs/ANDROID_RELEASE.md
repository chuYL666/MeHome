# 安卓发版：三段式（package → verify → publish）

安卓包的出包、验签、更新清单现在都由 `.github/workflows/android-release.yml` 一段接一段完成，
任何一段失败，后面一段都不会跑。手工发版时照下面三步走同一条路，别绕过。

## 1. package：用受控版本出包

版本号只有一个来源：仓库里的 `android-version.json`（`versionCode` 由 `1.3.x` 推成 `103xx`，
避免回退后失去覆盖升级）。改版本必须走 `npm run version:set <版本>`，它同时写 `tauri.properties`
并让 `npm run version:check` 通过；不要手改 `gen/android/.../tauri.properties`。

CI 里 package 需要仓库 Secrets：

| Secret | 含义 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | `keystore/mijia.jks` 的 base64 |
| `ANDROID_KEYSTORE_PASSWORD` | store 口令 |
| `ANDROID_KEY_ALIAS` | 密钥别名 |
| `ANDROID_KEY_PASSWORD` | 密钥口令 |

四项缺任何一项，package 会直接报「缺少仓库 Secret」并停下，不会产出未签名的包。

## 2. verify：不信任构建日志

`scripts/verify-apk.mjs <apk>` 只看 APK 字节本身：

- 包名必须是 `io.mijiadesktop.monitor`；
- `versionCode`/`versionName` 必须与 `android-version.json` 完全一致；
- 签名证书 SHA-256 必须是发布证书（可用 `ANDROID_CERT_SHA256` 覆盖比对值）；
- `size` 与 `sha256` 由 APK 真实字节算出，并写进 `android-latest.json`。

工具链版本与 `gradle-wrapper.jar` 的哈希固定在 `tools/toolchain.json`，用
`node scripts/check-toolchain.mjs` 校验，避免同一版本号出出不同字节的包。

## 3. publish：先发布，再反查

publish 只用 verify 上传的那份 APK 建 release（`android-v<版本>`），发布后再把资产下回来，
按 `android-latest.json` 的 `size`/`sha256` 反向核对一遍。清单对不上，发版就算没完成。

## environment 审批（可选但建议）

publish job 绑在 `environment: android-release` 上。第一次运行会自动创建这个 environment，
此时它没有保护规则，行为与以前一样；要在发版前多一道人工确认，去
仓库 Settings → Environments → `android-release` 加 **Required reviewers** 即可，无需改 workflow。

## 双端同步

GitHub 的 release 建完后，按项目惯例同步码云：同一份 APK 传码云发行版附件，
`android-latest.json` 推回仓库，两端下载回来的 sha256 必须一致。
