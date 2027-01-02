#!/usr/bin/env bash
# 拾袋 Android 一键打包：aapt2 + javac + d8 + zipalign + apksigner（无 Gradle）
# 签名 keystore 不随仓库分发：自备 shidai.keystore 放工程根，或用 SHIDAI_KEYSTORE 指定路径；
# 密码通过环境变量 SHIDAI_KEYSTORE_PASSWORD 传入（未设置时脚本自动生成本地 keystore 并提示）。
# 注意：换 keystore 会导致无法覆盖安装旧版，务必自己备份。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
: "${JAVA_HOME:?请设置 JAVA_HOME 指向 JDK 17}"
SDK="${ANDROID_SDK:-${ANDROID_HOME:?请设置 ANDROID_SDK 或 ANDROID_HOME}}"
BT="$SDK/build-tools/34.0.0"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
ASSETS_SRC="$ROOT/app/src/main/assets"
BUILD="$ROOT/build"
OUT_DIR="${SHIDAI_OUT_DIR:-$ROOT/dist}"
OUT_APK="${OUT_APK:-$OUT_DIR/shidai.apk}"
KS="${SHIDAI_KEYSTORE:-$ROOT/shidai.keystore}"
KS_PASS="${SHIDAI_KEYSTORE_PASSWORD:-}"
KS_ALIAS="${SHIDAI_KEY_ALIAS:-shidai}"
if [ -z "$KS_PASS" ]; then echo "请先设置环境变量 SHIDAI_KEYSTORE_PASSWORD（自备 keystore 的密码）" >&2; exit 1; fi

export PATH="$JAVA_HOME/bin:$PATH"

# --- keystore（不存在才新建） ---
if [ ! -f "$KS" ]; then
  echo ">> 生成新 keystore: $KS"
  keytool -genkeypair -keystore "$KS" -alias "$KS_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KS_PASS" -keypass "$KS_PASS" \
    -dname "CN=ShiDai, OU=Local, O=ShiDai, C=CN"
fi

# --- 前端：空间版源码搬运版（web/src）打包成 assets/js/bundle.js+css ---
echo ">> bun web/build.mjs"
bun "$ROOT/web/build.mjs"

# --- 清理并准备 ---
rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$BUILD/assets" "$OUT_DIR"

# assets 暂存：解析器 js 若还没到位，用占位空文件打包验证全链路（不动源文件）
cp -r "$ASSETS_SRC"/. "$BUILD/assets/"
for f in parsers-domestic.js parsers-foreign.js parsers-core.js; do
  if [ ! -s "$BUILD/assets/js/$f" ]; then
    echo ">> 警告: js/$f 缺失或为空，用占位空文件打包（界面会提示解析器缺失）"
    mkdir -p "$BUILD/assets/js"
    printf '/* placeholder: %s not yet integrated */\n' "$f" > "$BUILD/assets/js/$f"
  fi
done

echo ">> aapt2 compile"
"$BT/aapt2" compile --dir "$ROOT/res" -o "$BUILD/res.zip"

echo ">> aapt2 link"
"$BT/aapt2" link -o "$BUILD/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$ROOT/AndroidManifest.xml" \
  -A "$BUILD/assets" \
  --java "$BUILD/gen" \
  --min-sdk-version 24 --target-sdk-version 34 \
  --version-code 30 --version-name 3.9 \
  "$BUILD/res.zip"

echo ">> javac"
find "$ROOT/src" "$BUILD/gen" -name '*.java' > "$BUILD/sources.txt"
javac -source 1.8 -target 1.8 -encoding UTF-8 \
  -bootclasspath "$ANDROID_JAR" \
  -d "$BUILD/classes" @"$BUILD/sources.txt"

echo ">> d8"
jar cf "$BUILD/app.jar" -C "$BUILD/classes" .
"$BT/d8" --min-api 24 --lib "$ANDROID_JAR" --output "$BUILD/dex" "$BUILD/app.jar"

echo ">> 注入 classes.dex + zipalign"
(cd "$BUILD/dex" && zip -q "$BUILD/unsigned.apk" classes.dex)
"$BT/zipalign" -f -p 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

echo ">> apksigner sign"
"$BT/apksigner" sign --ks "$KS" --ks-key-alias "$KS_ALIAS" \
  --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --out "$OUT_APK" "$BUILD/aligned.apk"

echo ">> 验证"
"$BT/apksigner" verify --verbose "$OUT_APK" | head -n 5
"$BT/aapt" dump badging "$OUT_APK" | grep -E "^(package|application-label:|sdkVersion|targetSdkVersion|launchable-activity)" || true
ls -lh "$OUT_APK"
echo ">> 完成: $OUT_APK"
