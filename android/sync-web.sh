#!/usr/bin/env bash
# 把桌面版的前端（engine/src）同步到安卓工程的 assets。
#
# 两个平台共用同一套界面：engine/src 是唯一源，安卓只是把它打进 APK。
# 因此 Assets/www 是构建产物，不进版本库；改动界面后跑一次本脚本即可。
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/engine/src"
DST="$ROOT/android/Assets/www"

if [ ! -f "$SRC/index.html" ]; then
  echo "找不到前端源码：$SRC/index.html" >&2
  exit 1
fi

mkdir -p "$DST"
# 逐项覆盖，不整体删除：避免误删 Assets 里其它手写资源
cp -r "$SRC/." "$DST/"

# 版本号随前端一起进 APK：安卓没有 engine/ 这层目录，/api/version 只能从 web 根读
if [ -f "$ROOT/version.txt" ]; then
  cp "$ROOT/version.txt" "$DST/version.txt"
fi

COUNT=$(find "$DST" -type f | wc -l | tr -d ' ')
echo "已同步前端 → android/Assets/www（$COUNT 个文件）"
