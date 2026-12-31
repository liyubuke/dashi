# AGENTS.md - 会中军师 (meeting-copilot-desktop) 项目协作约定

## 架构铁律（迭代时必须遵守）
1. **代码与记忆库严格分离**：所有用户配置、项目记忆、会议记录和初稿必须保存在外部自定义根目录（默认 `~/Documents/MeetingCopilot` 或 `MEETING_COPILOT_ROOT`），切勿写入本代码仓库内。
2. **绝不留存原始录音文件**：语音仅在内存或系统临时目录中瞬时转写，转写后立即清理，只保存文字 `.md`。
3. **保持大小窗双形态**：任何 UI 修改都必须同时兼容完整双栏大窗与 `body.mini-mode`（380px 置顶迷你浮窗）。
4. **保持四层记忆与 MCP 兼容**：所有写入 `meetings/`、`knowledge/`、`drafts/`、`inbox/` 的 Markdown 文件必须保留 YAML Frontmatter 与 `distilled` 状态字段，确保 `mcp/mcp-server.js` 的每日提炼工具正常工作。
5. **双通道算力默认走 Antigravity Ultra (`agy` CLI)**：保留快/深双通道配置与备用 API（Gemini / DeepSeek / Claude / 本地 Ollama）。

## 模块速查
- `main.js`：Electron 主进程、窗口/小窗/托盘/全局快捷键、macOS Swift 语音子进程管理、全部 `ai:*` IPC 处理器
- `preload.js`：安全 IPC 桥接 (`window.copilotAPI`)
- `renderer/`：界面 (`index.html`, `style.css`, `app.js`)
- `native-asr/mac_speech.swift`：macOS 原生 `SFSpeechRecognizer` 连续识别组件（修改后需在 Mac 运行 `npm run compile-asr`）
- `services/storage-service.js`：三层 Markdown 记忆库、分项目隔离、外部目录挂载、Antigravity 移交包
- `services/doc-parser.js`：PDF / Word (`.docx`) / PPT (`.pptx`) / SRT / Markdown 解析
- `services/pptx-builder.js`：基于 `pptxgenjs` 的原生 `.pptx` 生成与讲稿导出
- `services/llm-service.js`：Antigravity Ultra (`agy` CLI) 与多模型流式引擎
- `mcp/mcp-server.js`：本地 stdio MCP Server（5 个每日提炼与检索工具）

## 修改后必跑验证
- 对修改过的 `.js` 文件执行 `node --check <file>`
- 若改动存储或 MCP 工具，执行 MCP stdio JSON-RPC 自测验证 `list_undistilled_work` 与 `commit_daily_distillation`
