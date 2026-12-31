#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "=========================================="
echo "  📦  正在打包「会中军师」Mac 安装包 (.dmg)"
echo "=========================================="

if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未检测到 Node.js，请先安装 Node.js（brew install node）"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "📦 正在安装依赖..."
  npm install
fi

if command -v swiftc >/dev/null 2>&1 && [ ! -x "native-asr/mac_ocr" ]; then
  npm run compile-ocr
fi

if command -v swiftc >/dev/null 2>&1; then
  echo "🔧 正在编译 macOS 原生语音识别组件..."
  swiftc -O native-asr/mac_speech.swift -o native-asr/mac_speech -framework AVFoundation -framework Speech -framework Foundation || true
fi

echo "🏗️  正在构建 .dmg 与 .app..."
npm run build:mac

echo ""
echo "✅ 打包完成！请在 dist/ 目录中找到 .dmg 安装包，拖进「应用程序」即可永久使用！"
open dist
