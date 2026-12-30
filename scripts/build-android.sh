#!/usr/bin/env bash
# 构建安卓 APK（arm64）。在云主机上跑：
#   bash scripts/build-android.sh
# 依赖 cloud-env.sh 里的 JDK17 / Android SDK / NDK / Gradle，签名用 keystore/mijia.jks。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ -f cloud-env.sh ]; then
  # shellcheck disable=SC1091
  source cloud-env.sh
fi
export MIJIA_KEYSTORE="${MIJIA_KEYSTORE:-$ROOT/keystore/mijia.jks}"

# 工具链与签名文件缺失要在第一步就说清楚，而不是让 cargo/gradle 抛一段看不懂的错，
# 更不能让别的地方默默编出一个没签好的包（审查报告 S15）。
require_dir() {
  [ -d "$1" ] || { echo "缺少 $2：$1（在 cloud-env.sh 或同名环境变量里指定）" >&2; exit 1; }
}
require_dir "$JAVA_HOME" "JDK"
require_dir "$ANDROID_HOME" "Android SDK"
require_dir "$ANDROID_NDK_HOME" "Android NDK"
[ -f "$MIJIA_KEYSTORE" ] || { echo "缺少签名 keystore：$MIJIA_KEYSTORE（或设置 MIJIA_KEYSTORE）" >&2; exit 1; }
[ -f "$ROOT/src-tauri/gen/android/keystore.properties" ] || {
  echo "缺少 src-tauri/gen/android/keystore.properties（签名口令文件，不入库；内容为 storePassword/keyPassword/keyAlias 三行）" >&2
  exit 1
}

# APK 的 versionCode/versionName 以仓库里的 android-version.json 为准，再落到
# 被 gitignore 的 tauri.properties。以前只读 properties，仓库根本查不到当前 versionCode。
python3 - "$ROOT" <<'PY'
import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
spec = json.loads((root / "android-version.json").read_text())
props = root / "src-tauri/gen/android/app/tauri.properties"
props.parent.mkdir(parents=True, exist_ok=True)
props.write_text(
    f"tauri.android.versionCode={spec['versionCode']}\n"
    f"tauri.android.versionName={spec['versionName']}\n"
)
PY

# 这台构建机只有 2 核 3G，release 的 LTO + codegen-units=1 会把机器拖死，
# 安卓包改用轻量优化组合，体积略大但能稳定出包。
export CARGO_PROFILE_RELEASE_LTO="${CARGO_PROFILE_RELEASE_LTO:-false}"
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CARGO_PROFILE_RELEASE_CODEGEN_UNITS:-16}"

echo "== 1/3 构建移动端前端 =="
# 前端版本号与 APK versionName 保持一致，检查更新时按这个版本和 Release 比对。
export VITE_APP_VERSION="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["versionName"])' "$ROOT/android-version.json")"
npm run build:mobile

echo "== 2/3 把前端资源放进 APK assets =="
ASSETS=src-tauri/gen/android/app/src/main/assets
rm -rf "$ASSETS"
mkdir -p "$ASSETS"
cp -r dist-mobile/. "$ASSETS/"
cp src-tauri/tauri.conf.json "$ASSETS/tauri.conf.json"
# Android 运行期读的是这份 assets 配置，identifier 与 devUrl 同样要按移动端口径修正。
python3 - "$ASSETS/tauri.conf.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    config = json.load(handle)
config["identifier"] = "io.mijiadesktop.monitor"
build = config.setdefault("build", {})
for key in ("devUrl", "beforeDevCommand", "beforeBuildCommand"):
    build.pop(key, None)
build["frontendDist"] = "../dist-mobile"
with open(path, "w", encoding="utf-8") as handle:
    json.dump(config, handle, ensure_ascii=False, indent=2)
PY

# 安卓端配置覆盖（桌面端 tauri.conf.json 不动）：
#   identifier 必须与 Kotlin 包名一致，否则 JNI 符号对不上直接闪退；
#   frontendDist 指向移动端产物，devUrl 置空，避免被当成调试模式去连 localhost:1420。
export TAURI_CONFIG='{"identifier":"io.mijiadesktop.monitor","build":{"frontendDist":"../dist-mobile","devUrl":null,"beforeDevCommand":null,"beforeBuildCommand":null}}'

echo "== 3/3 Gradle 打包 arm64 release =="
cd src-tauri/gen/android
./gradlew :app:assembleArm64Release --no-daemon -Dorg.gradle.jvmargs=-Xmx768m

APK="app/build/outputs/apk/arm64/release/app-arm64-release.apk"
echo
echo "APK: $ROOT/src-tauri/gen/android/$APK"
ls -lh "$APK"
# 签名与版本都当场自检，避免手工填的 size/sha256 与真实包对不上。
if command -v apksigner >/dev/null 2>&1; then
  apksigner verify --print-certs "$APK" | head -5
else
  echo "提示：未找到 apksigner，跳过验签（Android build-tools 里有）" >&2
fi
"$ANDROID_HOME/build-tools/34.0.0/aapt2" dump badging "$APK" | grep -E "^package:|^application-label:" || true
