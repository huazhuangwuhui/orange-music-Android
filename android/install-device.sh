#!/usr/bin/env bash
# 一键：同步前端 → 编译 → 装到连着的手机 → 启动 → 拉日志 → 截图
#
# 前提：
#   1. 手机已开 USB 调试并授权（adb devices 显示 device）
#   2. 环境变量 ANDROID_HOME / JAVA_HOME 指向 SDK 与 JDK
#
# 用法：bash android/install-device.sh [截图输出路径]
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ADB="${ANDROID_HOME:-/f/AndroidDev/sdk}/platform-tools/adb.exe"
SHOT="${1:-/tmp/cz-shot.png}"

export MSYS_NO_PATHCONV=1
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-/f/AndroidDev/sdk}"
export JAVA_HOME="${JAVA_HOME:-/c/Program Files/Android/openjdk/jdk-21.0.8}"

if ! "$ADB" devices | grep -q "device$"; then
  echo "没有已授权的设备，先插手机并允许 USB 调试" >&2
  "$ADB" devices
  exit 1
fi

bash "$ROOT/android/sync-web.sh"

APK="$ROOT/android/bin/Release/net11.0-android/android-arm64/publish/cn.chengzhi.orangejuicemusic-Signed.apk"
echo "==> 编译（Release / arm64）"
( cd "$ROOT/android" && dotnet publish -c Release -f net11.0-android \
    -p:RuntimeIdentifier=android-arm64 -p:AndroidPackageFormats=apk -v q --nologo \
    2>&1 | grep -E "error|warning XA[0-9]+:" || true )

if [ ! -f "$APK" ]; then
  echo "编译产物不存在：$APK" >&2
  exit 1
fi

echo "==> 安装 $(du -h "$APK" | cut -f1)"
# adb.exe 是原生 Windows 程序，传不了 MSYS 风格路径（/f/...），必须转成 Windows 路径
"$ADB" install -r -t "$(cygpath -w "$APK")" | tail -1

echo "==> 启动"
"$ADB" shell am force-stop cn.chengzhi.orangejuicemusic
"$ADB" logcat -c
"$ADB" shell monkey -p cn.chengzhi.orangejuicemusic -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1
sleep 12

echo "==> 日志"
"$ADB" logcat -d -s OrangeJuice:V AndroidRuntime:E | tail -20

"$ADB" exec-out screencap -p > "$SHOT"
echo "==> 截图 $SHOT"
