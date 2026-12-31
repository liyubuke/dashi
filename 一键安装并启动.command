#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "=========================================="
echo "  🎙️  会中军师 · Mac 桌面软件启动向导"
echo "=========================================="

if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未检测到 Node.js，请先安装 Node.js（推荐: brew install node 或访问 https://nodejs.org）"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "📦 首次运行，正在安装 Electron 依赖（约 1 分钟）..."
  npm install
fi

if command -v swiftc >/dev/null 2>&1 && [ ! -x "native-asr/mac_ocr" ]; then
  npm run compile-ocr
fi

if command -v swiftc >/dev/null 2>&1 && [ ! -x "native-asr/mac_speech" ]; then
  echo "🔧 正在编译 macOS 原生语音识别组件 (SFSpeechRecognizer)..."
  swiftc -O native-asr/mac_speech.swift -o native-asr/mac_speech -framework AVFoundation -framework Speech -framework Foundation || echo "⚠️ 原生语音组件编译跳过（你仍可使用 Gemini 音频或本机 Whisper 转写）"
fi

echo "🚀 正在启动「会中军师」桌面软件..."
npm start
