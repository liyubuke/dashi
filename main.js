// main.js - Electron Main Process for 「会中军师」Mac Desktop App

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  clipboard,
  globalShortcut,
  Tray,
  Menu,
  nativeImage,
  screen,
} = require('electron');

const storage = require('./services/storage-service');
const docParser = require('./services/doc-parser');
const pptxBuilder = require('./services/pptx-builder');
const llm = require('./services/llm-service');
const voiceprint = require('./services/voiceprint-service');

let mainWindow = null;
let tray = null;
let isMiniMode = false;
let pinnedBeforeMini = false;
let savedFullBounds = { width: 1200, height: 780 };
let isRecordingActive = false;

// Active subprocesses / AbortControllers
let nativeSpeechProc = null;
const activeStreams = new Map();

function getNativeAsrDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'native-asr');
  }
  return path.join(__dirname, 'native-asr');
}

function createWindow() {
  storage.initVault();

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 920,
    minHeight: 600,
    title: '会中军师',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: '#f6f8fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('close', (e) => {
    if (!app.isQuitting && process.platform === 'darwin') {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'trayTemplate.png');
  let icon = nativeImage.createFromPath(iconPath);
  if (!icon.isEmpty()) {
    icon = icon.resize({ width: 18, height: 18 });
  }
  tray = new Tray(icon);
  tray.setToolTip('会中军师 · Mac 会中实时参谋');
  refreshTrayMenu();

  tray.on('click', () => {
    toggleWindowVisibility();
  });
}

function refreshTrayMenu() {
  if (!tray) return;
  const cfg = storage.loadConfig();
  const menu = Menu.buildFromTemplate([
    {
      label: isRecordingActive ? '🔴 正在实时录音转写中…' : '🎙️ 会中军师待命中',
      enabled: false,
    },
    { type: 'separator' },
    {
      label: `显示 / 隐藏窗口 (${cfg.shortcut || 'Alt+Shift+M'})`,
      click: () => toggleWindowVisibility(),
    },
    {
      label: isMiniMode ? '🖥️ 切换回完整大窗' : '🪶 切换迷你置顶浮窗',
      click: () => setMiniMode(!isMiniMode),
    },
    {
      label: '📂 在 Finder 中打开本地记忆库',
      click: () => shell.openPath(storage.getDataRoot()),
    },
    { type: 'separator' },
    {
      label: '退出会中军师',
      click: () => app.quit(),
    },
  ]);
  tray.setContextMenu(menu);
  if (process.platform === 'darwin') {
    tray.setTitle(isRecordingActive ? ' REC' : '');
  }
}

function toggleWindowVisibility() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

function setMiniMode(enableMini) {
  if (!mainWindow) return;
  if (enableMini === isMiniMode) return;

  if (enableMini) {
    savedFullBounds = mainWindow.getBounds();
    pinnedBeforeMini = mainWindow.isAlwaysOnTop();
    mainWindow.setMinimumSize(380, 460);
    isMiniMode = true;
    const display = screen.getDisplayMatching(savedFullBounds);
    const workArea = display.workArea;
    const miniW = 380;
    const miniH = Math.min(620, workArea.height - 40);
    mainWindow.setAlwaysOnTop(true, 'floating');
    mainWindow.setBounds(
      {
        x: Math.round(workArea.x + workArea.width - miniW - 18),
        y: Math.round(workArea.y + 24),
        width: miniW,
        height: miniH,
      },
      true
    );
  } else {
    isMiniMode = false;
    mainWindow.setAlwaysOnTop(pinnedBeforeMini, pinnedBeforeMini ? 'floating' : 'normal');
    mainWindow.setBounds(savedFullBounds, false);
    mainWindow.setMinimumSize(920, 600);
  }

  mainWindow.webContents.send('window:modeChanged', {
    isMini: isMiniMode,
    alwaysOnTop: mainWindow.isAlwaysOnTop(),
  });
  refreshTrayMenu();
}

function registerGlobalToggleShortcut(accelerator) {
  globalShortcut.unregisterAll();
  const accel = (accelerator || 'Alt+Shift+M').trim();
  if (!accel) return { ok: true, accelerator: '' };
  try {
    const ok = globalShortcut.register(accel, () => {
      toggleWindowVisibility();
    });
    return { ok, accelerator: accel };
  } catch (err) {
    return { ok: false, accelerator: accel, error: err.message };
  }
}

// ==================== macOS Native Speech Helper ====================

function ensureNativeSpeechBinary() {
  const dir = getNativeAsrDir();
  const binPath = path.join(dir, 'mac_speech');
  const srcPath = path.join(dir, 'mac_speech.swift');
  if (fs.existsSync(binPath)) return binPath;

  if (process.platform === 'darwin' && fs.existsSync(srcPath)) {
    try {
      execFileSync(
        'swiftc',
        ['-O', srcPath, '-o', binPath, '-framework', 'AVFoundation', '-framework', 'Speech', '-framework', 'Foundation'],
        { timeout: 60000, stdio: 'pipe' }
      );
      if (fs.existsSync(binPath)) return binPath;
    } catch (err) {
      throw new Error(`编译 macOS 原生语音组件失败（可改用本机 mlx-whisper 或 Gemini 音频）：${err.message}`);
    }
  }
  return null;
}

async function startNativeSpeech(locale = 'zh-CN') {
  await stopNativeSpeech();
  if (process.platform !== 'darwin') {
    throw new Error('macOS 原生语音识别仅支持在 Mac 上运行，当前系统请切换本机 Whisper 或 Gemini 音频转写');
  }
  const binPath = ensureNativeSpeechBinary();
  if (!binPath) {
    throw new Error('未找到 macOS 原生语音组件，请运行一键安装脚本或切用本机 mlx-whisper');
  }

  nativeSpeechProc = spawn(binPath, [locale || 'zh-CN'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const proc = nativeSpeechProc;
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    if (nativeSpeechProc !== proc) return;
    buf += chunk.toString('utf-8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const evt = JSON.parse(trimmed);
        mainWindow?.webContents.send('asr:event', evt);
      } catch {
        // Ignore non-JSON lines
      }
    }
  });

  proc.stderr.on('data', (chunk) => {
    if (nativeSpeechProc !== proc) return;
    const msg = chunk.toString('utf-8').trim();
    if (msg) {
      mainWindow?.webContents.send('asr:event', { type: 'status', message: msg.slice(0, 160) });
    }
  });

  proc.on('error', (error) => {
    if (nativeSpeechProc === proc) mainWindow?.webContents.send('asr:event', { type: 'error', message: error.message });
  });
  proc.on('close', (code) => {
    if (nativeSpeechProc !== proc) return;
    nativeSpeechProc = null;
    mainWindow?.webContents.send('asr:event', { type: 'stopped', code });
  });
  return { ok: true };
}

// Swift emits its final utterance on SIGTERM. Wait for stdout to drain before confirming stop.
function stopNativeSpeech() {
  const proc = nativeSpeechProc;
  if (!proc) return Promise.resolve({ ok: true });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (nativeSpeechProc === proc) {
        nativeSpeechProc = null;
        proc.kill('SIGKILL');
      }
      resolve({ ok: false });
    }, 3500);
    proc.once('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 });
    });
    proc.kill('SIGTERM');
  });
}

// ==================== Markdown -> Rich HTML (for 讯飞文档 seamless Cmd+V) ====================

function markdownToRichHtml(md) {
  const esc = (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code style="background:#f1f5f9;padding:1px 4px;border-radius:3px;">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');

  const lines = String(md || '').split(/\r?\n/);
  const html = [];
  let inUl = false;
  let inTable = false;

  const closeBlocks = () => {
    if (inUl) {
      html.push('</ul>');
      inUl = false;
    }
    if (inTable) {
      html.push('</tbody></table>');
      inTable = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      closeBlocks();
      continue;
    }

    // Markdown table
    if (line.startsWith('|') && line.endsWith('|')) {
      const cells = line
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim());
      if (cells.every((c) => /^[-:]+$/.test(c))) continue;
      if (!inTable) {
        if (inUl) {
          html.push('</ul>');
          inUl = false;
        }
        inTable = true;
        html.push('<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;width:100%;"><thead><tr>');
        html.push(cells.map((c) => `<th style="background:#f1f5f9;text-align:left;">${inline(c)}</th>`).join(''));
        html.push('</tr></thead><tbody>');
      } else {
        html.push(`<tr>${cells.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`);
      }
      continue;
    }

    if (inTable) {
      html.push('</tbody></table>');
      inTable = false;
    }

    if (/^###\s+/.test(line)) {
      closeBlocks();
      html.push(`<h3>${inline(line.replace(/^###\s+/, ''))}</h3>`);
    } else if (/^##\s+/.test(line)) {
      closeBlocks();
      html.push(`<h2>${inline(line.replace(/^##\s+/, ''))}</h2>`);
    } else if (/^#\s+/.test(line)) {
      closeBlocks();
      html.push(`<h1>${inline(line.replace(/^#\s+/, ''))}</h1>`);
    } else if (/^>\s+/.test(line)) {
      closeBlocks();
      html.push(`<blockquote style="border-left:3px solid #2563eb;padding-left:10px;color:#475569;">${inline(line.replace(/^>\s+/, ''))}</blockquote>`);
    } else if (/^[-*•]\s+/.test(line)) {
      if (!inUl) {
        html.push('<ul>');
        inUl = true;
      }
      html.push(`<li>${inline(line.replace(/^[-*•]\s+/, ''))}</li>`);
    } else {
      closeBlocks();
      html.push(`<p>${inline(line)}</p>`);
    }
  }
  closeBlocks();
  return `<!DOCTYPE html><html><body style="font-family:-apple-system,PingFang SC,sans-serif;line-height:1.65;">${html.join('\n')}</body></html>`;
}

// ==================== IPC Handlers ====================

function registerIpcHandlers() {
  // Bootstrap & capabilities
  ipcMain.handle('app:bootstrap', () => {
    const dataRoot = storage.getDataRoot();
    storage.initVault(dataRoot);
    const config = storage.loadConfig(dataRoot);
    const projects = storage.listProjects(dataRoot);
    const activeProject = projects.some((p) => p.name === config.activeProject)
      ? config.activeProject
      : projects[0]?.name || '默认项目';
    const memory = storage.readMemoryBundle(activeProject, dataRoot);
    const inbox = storage.listInboxItems(dataRoot);

    return {
      isFirstRun: storage.isFirstRun(),
      dataRoot,
      config: { ...config, activeProject },
      projects,
      memory,
      inbox,
      voiceprints: voiceprint.list(dataRoot),
      capabilities: {
        platform: process.platform,
        agyCli: llm.detectAgyCli(),
        localWhisper: llm.detectLocalWhisper(),
        voiceprint: voiceprint.hasSpeakerModel(),
        hasNativeSpeech: process.platform === 'darwin',
      },
      windowState: {
        isMini: isMiniMode,
        alwaysOnTop: mainWindow ? mainWindow.isAlwaysOnTop() : false,
      },
    };
  });

  // Window controls
  ipcMain.handle('window:setMiniMode', (_e, flag) => {
    setMiniMode(Boolean(flag));
    return { isMini: isMiniMode, alwaysOnTop: mainWindow?.isAlwaysOnTop() || false };
  });

  ipcMain.handle('window:setAlwaysOnTop', (_e, flag) => {
    if (mainWindow) {
      mainWindow.setAlwaysOnTop(Boolean(flag), flag ? 'floating' : 'normal');
    }
    return { alwaysOnTop: mainWindow?.isAlwaysOnTop() || false };
  });

  ipcMain.handle('asr:setRecordingIndicator', (_e, active) => {
    isRecordingActive = Boolean(active);
    refreshTrayMenu();
    return { ok: true };
  });

  // Data Root & Folders
  ipcMain.handle('storage:pickDataRoot', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择你的本地工作记忆库根目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: storage.getDataRoot(),
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    const newRoot = storage.setDataRoot(res.filePaths[0]);
    return { canceled: false, dataRoot: newRoot };
  });

  ipcMain.handle('storage:confirmDefaultRoot', () => {
    const root = storage.setDataRoot(storage.getDataRoot());
    return { dataRoot: root };
  });

  ipcMain.handle('storage:pickExternalMemoryDir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要挂载的外部 Antigravity 项目或记忆目录',
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    return { canceled: false, dirPath: res.filePaths[0] };
  });

  ipcMain.handle('storage:discoverExternalMemoryDirs', () => storage.discoverExternalMemoryDirs());

  ipcMain.handle('shell:openPath', (_e, targetPath) => shell.openPath(targetPath));
  ipcMain.handle('shell:showItemInFolder', (_e, targetPath) => {
    shell.showItemInFolder(targetPath);
    return { ok: true };
  });

  // Config & Projects & Memory
  ipcMain.handle('config:save', (_e, patch) => {
    const saved = storage.saveConfig(patch);
    let shortcutStatus = { ok: true, accelerator: saved.shortcut };
    if (patch.shortcut !== undefined) {
      shortcutStatus = registerGlobalToggleShortcut(saved.shortcut);
      refreshTrayMenu();
    }
    return { ok: true, config: saved, shortcutStatus };
  });

  ipcMain.handle('project:list', () => storage.listProjects());

  ipcMain.handle('project:create', (_e, { name, externalMemoryDir }) => {
    const created = storage.createProject(name, { externalMemoryDir: externalMemoryDir || '' });
    storage.saveConfig({ activeProject: created.name });
    return {
      ok: true,
      project: created,
      projects: storage.listProjects(),
      memory: storage.readMemoryBundle(created.name),
    };
  });

  ipcMain.handle('project:switch', (_e, projectName) => {
    storage.saveConfig({ activeProject: projectName });
    return {
      ok: true,
      memory: storage.readMemoryBundle(projectName),
      meetings: storage.listMeetings(projectName),
    };
  });

  ipcMain.handle('memory:read', (_e, projectName) => storage.readMemoryBundle(projectName));

  ipcMain.handle('memory:save', (_e, { projectName, data }) => ({
    ok: true,
    memory: storage.saveMemoryBundle(projectName, data),
  }));

  ipcMain.handle('memory:append', (_e, { projectName, entry }) => ({
    ok: true,
    projectMemory: storage.appendProjectMemory(projectName, entry),
  }));

  // Multi-format Document Import (PDF, Word, PPT, MD, TXT, SRT / 讯飞文档)
  ipcMain.handle('docs:pickAndParse', async (_e, { projectName, addToKnowledge, toInbox }) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: toInbox ? '导入历史讯飞转写或外部文档到收件箱' : '选择补充材料（支持 PDF / Word / PPT / 图片 / MD / TXT）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文档与图片材料', extensions: ['pdf', 'docx', 'doc', 'pptx', 'md', 'markdown', 'txt', 'srt', 'csv', 'png', 'jpg', 'jpeg', 'webp', 'heic'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true, docs: [] };

    const parsedDocs = [];
    const errors = [];
    for (const fp of res.filePaths) {
      try {
        const doc = await docParser.parseDocumentFile(fp, { nativeAsrDir: getNativeAsrDir() });
        if (toInbox) {
          const itemType = /讯飞|转写|会议|srt/i.test(doc.name) ? 'iflyrec_import' : 'inbox_doc';
          const saved = storage.saveInboxItem(doc.title, doc.text, itemType, projectName);
          doc.savedPath = saved.path;
        } else if (addToKnowledge && projectName) {
          const saved = storage.saveKnowledgeDoc(projectName, doc.title, doc.text, doc.ext);
          doc.savedPath = saved.path;
          doc.inKnowledge = true;
        }
        parsedDocs.push(doc);
      } catch (err) {
        errors.push(`${path.basename(fp)}: ${err.message}`);
      }
    }
    return {
      canceled: false,
      docs: parsedDocs,
      errors,
      inbox: toInbox ? storage.listInboxItems() : undefined,
      memory: addToKnowledge && projectName ? storage.readMemoryBundle(projectName) : undefined,
    };
  });

  ipcMain.handle('docs:savePastedKnowledge', (_e, { projectName, title, text, toInbox }) => {
    if (toInbox) {
      const saved = storage.saveInboxItem(title || '粘贴的讯飞文档', text, 'iflyrec_import', projectName);
      return { ok: true, saved, inbox: storage.listInboxItems() };
    }
    const saved = storage.saveKnowledgeDoc(projectName, title || '讯飞文档材料', text, 'iflydocs');
    return { ok: true, saved, memory: storage.readMemoryBundle(projectName) };
  });

  ipcMain.handle('docs:fetchCloudDoc', async (_e, { url }) => {
    try {
      const doc = await docParser.fetchCloudDocument(url);
      return { ok: true, doc };
    } catch (err) {
      return { ok: false, error: err.message || '抓取链接内容失败' };
    }
  });

  ipcMain.handle('docs:parsePaths', async (_e, { filePaths, projectName, addToKnowledge }) => {
    const parsedDocs = [];
    const errors = [];
    for (const fp of Array.isArray(filePaths) ? filePaths : []) {
      if (!fp || !fs.existsSync(fp)) continue;
      try {
        const doc = await docParser.parseDocumentFile(fp, { nativeAsrDir: getNativeAsrDir() });
        if (addToKnowledge && projectName) {
          const saved = storage.saveKnowledgeDoc(projectName, doc.title, doc.text, doc.ext);
          doc.savedPath = saved.path;
          doc.inKnowledge = true;
        }
        parsedDocs.push(doc);
      } catch (err) {
        errors.push(`${path.basename(fp)}: ${err.message}`);
      }
    }
    return {
      ok: true,
      docs: parsedDocs,
      errors,
      memory: addToKnowledge && projectName ? storage.readMemoryBundle(projectName) : undefined,
    };
  });

  ipcMain.handle('docs:readClipboardImage', () => {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) {
        const size = img.getSize();
        const b64 = img.toPNG().toString('base64');
        return { ok: true, base64: `data:image/png;base64,${b64}`, width: size.width, height: size.height };
      }
      // Check macOS Finder copied image file URL
      if (process.platform === 'darwin') {
        const fileUrl = clipboard.read('public.file-url');
        if (fileUrl && fileUrl.startsWith('file://')) {
          const decoded = decodeURIComponent(fileUrl.replace(/^file:\/\//, ''));
          if (fs.existsSync(decoded) && /\.(png|jpe?g|webp|heic|gif|bmp|tiff?)$/i.test(decoded)) {
            const buf = fs.readFileSync(decoded);
            const ext = path.extname(decoded).toLowerCase().replace('.', '');
            const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
            return {
              ok: true,
              filePath: decoded,
              name: path.basename(decoded),
              base64: `data:${mime};base64,${buf.toString('base64')}`,
            };
          }
        }
      }
      return { ok: false };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('docs:ocrImageBase64', async (_e, { base64, filePath, title }) => {
    let tmpDir = '';
    try {
      let targetPath = filePath && fs.existsSync(filePath) ? filePath : '';
      if (!targetPath) {
        tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mc-ocr-'));
        targetPath = path.join(tmpDir, 'paste.png');
        const cleanB64 = String(base64 || '').replace(/^data:image\/[^;]+;base64,/, '');
        fs.writeFileSync(targetPath, Buffer.from(cleanB64, 'base64'));
      }
      const text = await docParser.ocrImageFile(targetPath, getNativeAsrDir());
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const finalTitle = (title || '').trim() || `截图材料_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      return { ok: true, title: finalTitle, text, charCount: text.length };
    } catch (err) {
      return { ok: false, error: err.message || '截图文字识别失败' };
    } finally {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  ipcMain.handle('docs:captureScreenshot', async () => {
    if (process.platform !== 'darwin') {
      return { ok: false, error: '当前仅支持在 macOS 上框选截屏' };
    }
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mc-shot-'));
    const imgPath = path.join(tmpDir, 'capture.png');
    const wasVisible = mainWindow && mainWindow.isVisible();
    try {
      if (wasVisible) mainWindow.hide();
      await new Promise((r) => setTimeout(r, 220));
      await new Promise((resolve, reject) => {
        const proc = spawn('/usr/sbin/screencapture', ['-i', '-x', imgPath], { stdio: 'ignore' });
        proc.on('error', reject);
        proc.on('close', () => resolve());
      });
      if (wasVisible && mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
      if (!fs.existsSync(imgPath) || fs.statSync(imgPath).size === 0) {
        return { ok: false, canceled: true };
      }
      const dataUrl = `data:image/png;base64,${fs.readFileSync(imgPath).toString('base64')}`;
      const text = await docParser.ocrImageFile(imgPath, getNativeAsrDir());
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const finalTitle = `屏幕截图_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      return {
        ok: true,
        title: finalTitle,
        text,
        charCount: text.length,
        previewDataUrl: dataUrl,
      };
    } catch (err) {
      if (wasVisible && mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
      return { ok: false, error: err.message || '截屏或 OCR 识别失败' };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  ipcMain.handle('inbox:list', () => storage.listInboxItems());

  // Meetings persistence
  ipcMain.handle('meeting:save', (_e, { projectName, payload }) => ({
    ok: true,
    ...storage.saveMeetingRecord(projectName, payload),
  }));

  ipcMain.handle('meeting:list', (_e, projectName) => storage.listMeetings(projectName));

  ipcMain.handle('meeting:read', (_e, { projectName, filename }) => storage.readMeetingFile(projectName, filename));

  ipcMain.handle('meeting:merge', async (_e, { projectName, filenames, mergedTitle, archiveSources }) => {
    const res = storage.mergeMeetings(projectName, filenames, { mergedTitle, archiveSources });
    const hasCustomTitle = Boolean(mergedTitle && String(mergedTitle).trim());
    if (!hasCustomTitle && res.transcript && res.transcript.length >= 60) {
      try {
        const cfg = storage.loadConfig();
        const fastCfg = llm.resolveChannelConfig(cfg, 'fast');
        const txt = res.transcript;
        // Sample beginning, middle, and end so the title reflects the whole merged meeting
        const sample =
          txt.length <= 3200
            ? txt
            : [
                txt.slice(0, 1200),
                txt.slice(Math.floor(txt.length / 2) - 500, Math.floor(txt.length / 2) + 500),
                txt.slice(-1000),
              ].join('\n...\n');
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 35000);
        try {
          const rawTitle = await llm.completeText(
            fastCfg,
            '你是资深会议纪要编辑。请根据会议转写内容提炼一个简洁准确的中文会议标题（8~18字，不要日期时间、不要引号书名号、不要标点、不要任何解释，只输出标题本身）。',
            [{ role: 'user', content: `请为以下合并后的会议内容生成一个精准标题：\n\n${sample}` }],
            ctrl.signal
          );
          const aiTitle = String(rawTitle || '')
            .split(/\r?\n/)[0]
            .replace(/^["'“”《》【】#\-\s]+|["'“”《》【】。！？，,.\s]+$/g, '')
            .slice(0, 24)
            .trim();
          if (aiTitle && aiTitle.length >= 4) {
            const fullTitle = `${res.datePrefix} ${aiTitle}`;
            const renamed = storage.renameMeetingFile(projectName, res.filename, fullTitle);
            return {
              ...res,
              filename: renamed.filename,
              path: renamed.path,
              title: renamed.title,
              autoTitled: true,
            };
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Fallback silently to default merged title
      }
    }
    return { ...res, autoTitled: false };
  });

  // ASR controls
  ipcMain.handle('asr:startNative', (_e, locale) => startNativeSpeech(locale));
  ipcMain.handle('asr:stopNative', () => stopNativeSpeech());
  ipcMain.handle('asr:transcribeChunk', async (_e, payload) => {
    const dataRoot = storage.getDataRoot();
    const cfg = storage.loadConfig(dataRoot);
    const diarizationEnabled =
      payload?.diarization !== undefined ? Boolean(payload.diarization) : cfg.asr?.diarization !== false;
    const res = await llm.transcribeAudioChunk(cfg, {
      ...payload,
      diarization: diarizationEnabled,
      nativeAsrDir: getNativeAsrDir(),
    });
    const text = typeof res === 'string' ? res : res?.text || '';
    if (!text.trim()) {
      return { ok: true, text: '', speaker: null };
    }
    if (diarizationEnabled && (res?.embedding || voiceprint.hasSpeakerModel())) {
      const vp = voiceprint.identify(dataRoot, res?.embedding || null, Number(res?.audioSec || 0));
      return {
        ok: true,
        text,
        speaker: vp.speaker,
        confidence: vp.confidence,
        sessionSpeakers: vp.sessionSpeakers,
        savedSpeakers: vp.savedSpeakers,
      };
    }
    return { ok: true, text, speaker: null };
  });

  // Voiceprint & Speaker Diarization
  ipcMain.handle('voiceprint:list', () => voiceprint.list(storage.getDataRoot()));

  ipcMain.handle('voiceprint:rename', (_e, { speakerId, newName }) =>
    voiceprint.rename(storage.getDataRoot(), speakerId, newName)
  );

  ipcMain.handle('voiceprint:merge', (_e, { sourceId, targetId }) =>
    voiceprint.merge(storage.getDataRoot(), sourceId, targetId)
  );

  ipcMain.handle('voiceprint:delete', (_e, speakerId) =>
    voiceprint.remove(storage.getDataRoot(), speakerId)
  );

  ipcMain.handle('voiceprint:resetSession', () => voiceprint.resetSession(storage.getDataRoot()));

  // Clipboard helper (including rich HTML copy for 讯飞文档!)
  ipcMain.handle('clipboard:copyRichMarkdown', (_e, markdownText) => {
    clipboard.write({
      text: String(markdownText || ''),
      html: markdownToRichHtml(markdownText),
    });
    return { ok: true };
  });

  ipcMain.handle('clipboard:copyText', (_e, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  // MCP config snippet generator
  ipcMain.handle('mcp:getConfigSnippet', () => {
    const serverScript = path.join(__dirname, 'mcp', 'mcp-server.js');
    const dataRoot = storage.getDataRoot();
    const snippet = {
      mcpServers: {
        'meeting-copilot-memory': {
          command: 'node',
          args: [serverScript],
          env: {
            MEETING_COPILOT_ROOT: dataRoot,
          },
        },
      },
    };
    return {
      serverScript,
      dataRoot,
      jsonText: JSON.stringify(snippet, null, 2),
      dailyPromptTemplate:
        '请使用 meeting-copilot-memory MCP 工具执行我今天的每日工作记忆提炼：1) 先调用 list_undistilled_work 查看所有未提炼的会议、导入文档和历史讯飞转写；2) 读取重点内容并结合 read_project_memory 对比现有常青记忆（去重、更新被推翻的旧结论）；3) 调用 commit_daily_distillation 写入今日精华并更新常青记忆、自动标记已处理文件。',
    };
  });

  // ==================== AI Capabilities ====================

  ipcMain.handle('ai:listModels', async (_e, { force } = {}) => {
    const cfg = storage.loadConfig();
    return llm.listAvailableModels(cfg, Boolean(force));
  });

  ipcMain.handle('ai:testConnection', async (_e, { channel, configPatch }) => {
    const cfg = configPatch ? storage.saveConfig(configPatch) : storage.loadConfig();
    const chCfg = llm.resolveChannelConfig(cfg, channel || 'deep');
    const reply = await llm.completeText(
      chCfg,
      '你是连接测试助手，请简短回复。',
      [{ role: 'user', content: '请只回复：连接成功' }]
    );
    return { ok: true, provider: chCfg.provider, model: chCfg.model || '默认模型', reply: reply.trim().slice(0, 80) };
  });

  // 1. Semantic Topic Pulse Sentinel (Fast Channel)
  ipcMain.handle('ai:pulseCheck', async (_e, { projectName, activeNode, newTranscriptChunk, meetingGoal }) => {
    const cfg = storage.loadConfig();
    const fastCfg = llm.resolveChannelConfig(cfg, 'fast');
    const { compiledText } = storage.assembleFourLayerMemory(
      projectName,
      storage.getDataRoot(),
      2400,
      `${meetingGoal || ''}\n${newTranscriptChunk || ''}`
    );

    const systemPrompt = `你是会议议题分析助手。仅将转写明确支持的事实写入摘要，将风险与推测单独放入提醒，不猜测个人动机。你要根据最新会议转写判断大家是否还在聊当前话题，还是已经切换到下一个内容节点，并输出严格 JSON（禁止输出任何 Markdown 代码块以外的文字）。
JSON Schema:
{
  "action": "update" | "new_topic",
  "title": "6~14字精炼话题节点标题",
  "status": "smooth" | "diverging" | "stuck",
  "summary": "1句话(≤38字)概括该节点当前核心焦点或最新进展",
  "blindspot": "如有跑偏/遗漏前提/僵持风险用1句话指出(≤35字)，没有则输出空字符串",
  "goalProgress": "如提供了本场目标且最新转写与之相关，基于原话概括已明确或待确认的事项，35字以内。不要暴露私密底线、虚构进展或数字，否则返回空字符串",
  "closedSummary": "仅当 action 为 new_topic 时填写，用1句话总结上一个话题节点的最终结论或遗留分歧"
}`;

    const userMsg = `【当前项目背景摘要】\n${compiledText.slice(0, 1800)}\n\n【本场目标】\n${meetingGoal || '无'}\n\n【当前正在进行的话题节点】\n${
      activeNode ? `标题：${activeNode.title}\n之前摘要：${activeNode.summary}` : '（暂无，这是开场第一个话题，请返回 action: "new_topic"）'
    }\n\n【最新新增转写片段】\n${newTranscriptChunk}`;

    const raw = await llm.completeText(fastCfg, systemPrompt, [{ role: 'user', content: userMsg }]);
    const parsed = llm.parseStrictJson(raw);
    return { ok: true, pulse: parsed };
  });

  // 2. Rescue Step 1: Guess Current Dilemma & 3-4 Multi-select Options (Fast Channel)
  ipcMain.handle('ai:rescueSuggest', async (_e, { projectName, recentTranscript, meetingGoal, activeNodeTitle }) => {
    const cfg = storage.loadConfig();
    const fastCfg = llm.resolveChannelConfig(cfg, 'fast');
    const { compiledText } = storage.assembleFourLayerMemory(
      projectName,
      storage.getDataRoot(),
      3500,
      `${meetingGoal || ''}\n${activeNodeTitle || ''}\n${recentTranscript || ''}`
    );

    const systemPrompt = `你是我的会中实时参谋。我现在开会讨论陷入卡壳或没有方向，点击了“救场”。
请结合我的背景、项目记忆和最新讨论，在1秒内反推我们此刻最可能卡在什么问题上，并给出 4 个高度贴合当下语境、可多选的支持方向供我勾选确认。
严格只输出 JSON：
{
  "diagnosis": "1句话(≤35字)精准推测当前困境或讨论僵局",
  "options": [
    { "id": "opt1", "title": "8~16字具体支持方向标题", "desc": "≤28字说明选中后你会给我什么" },
    { "id": "opt2", "title": "...", "desc": "..." },
    { "id": "opt3", "title": "...", "desc": "..." },
    { "id": "opt4", "title": "...", "desc": "..." }
  ]
}`;

    const userMsg = `${compiledText.slice(0, 3500)}\n\n【本场目标与底线】\n${meetingGoal || '未填'}\n\n【当前话题节点】\n${activeNodeTitle || '未分段'}\n\n【最近讨论转写】\n${recentTranscript || '（暂无转写，请基于项目背景和目标给出通用破局选项）'}`;

    const raw = await llm.completeText(fastCfg, systemPrompt, [{ role: 'user', content: userMsg }]);
    const parsed = llm.parseStrictJson(raw);
    return { ok: true, suggestion: parsed };
  });

  // 3. Streaming Chat / Rescue Step 2 / Polish / Minutes / Distill (Deep Channel)
  ipcMain.handle('ai:streamStart', async (_e, { streamId, channel, projectName, systemPrompt, messages, useMemory }) => {
    const cfg = storage.loadConfig();
    const chCfg = llm.resolveChannelConfig(cfg, channel || 'deep');
    const controller = new AbortController();
    let contextFiles = [];

    let finalSystem = systemPrompt || '';
    if (useMemory && projectName) {
      const lastUserText = Array.isArray(messages)
        ? messages
            .filter((m) => m && m.role === 'user')
            .slice(-2)
            .map((m) => String(m.content || ''))
            .join('\n')
        : '';
      const { bundle, compiledText, referencedPaths } = storage.assembleFourLayerMemory(
        projectName,
        storage.getDataRoot(),
        6000,
        lastUserText
      );
      contextFiles = referencedPaths.map((file) => path.basename(file));
      finalSystem = compiledText
        ? `${systemPrompt || bundle.systemPrompt}\n\n${compiledText}`
        : `${systemPrompt || bundle.systemPrompt}`;
    }

    activeStreams.set(streamId, controller);
    // Run streaming asynchronously and push tokens over IPC
    (async () => {
      try {
        const res = await llm.streamCompletion(chCfg, finalSystem, messages, {
          signal: controller.signal,
          cwd: storage.getProjectDir(projectName || cfg.activeProject),
          onToken: (text) => {
            mainWindow?.webContents.send('ai:streamEvent', { streamId, type: 'token', text });
          },
          onReasoning: (text) => {
            mainWindow?.webContents.send('ai:streamEvent', { streamId, type: 'reasoning', text });
          },
        });
        mainWindow?.webContents.send('ai:streamEvent', {
          streamId,
          type: 'done',
          contextFiles,
          text: res.text,
          reasoning: res.reasoning,
        });
      } catch (err) {
        mainWindow?.webContents.send('ai:streamEvent', {
          streamId,
          type: err.name === 'AbortError' ? 'aborted' : 'error',
          message: err.message,
        });
      } finally {
        activeStreams.delete(streamId);
      }
    })();

    return { ok: true, provider: chCfg.provider, model: chCfg.model || '默认模型' };
  });

  ipcMain.handle('ai:streamAbort', (_e, streamId) => {
    const ctrl = activeStreams.get(streamId);
    if (ctrl) {
      ctrl.abort();
      activeStreams.delete(streamId);
    }
    return { ok: true };
  });

  // 4. Writing Intent & Outline Blueprint Generator (4-Layer Memory + Conflict Checking!)
  ipcMain.handle('ai:generateOutline', async (_e, { projectName, discussionExcerpt, sourceMaterialsText, targetFormat, extraHint }) => {
    const cfg = storage.loadConfig();
    const deepCfg = llm.resolveChannelConfig(cfg, 'deep');
    const { compiledText, referencedPaths, bundle } = storage.assembleFourLayerMemory(
      projectName,
      storage.getDataRoot(),
      6500,
      `${extraHint || ''}\n${(discussionExcerpt || '').slice(0, 1500)}`
    );

    const formatHints = {
      html: '单文件高颜值交互/汇报 HTML 网页',
      iflydocs: '讯飞文档标准排版文稿',
      md: '结构清晰、可直接保存归档的标准 Markdown (.md) 文档',
      pptx: '结构清晰的 PPT 演示文稿（6~12 页）',
    };

    const systemPrompt = `你是资深材料主笔与项目参谋。请结合我的【本机记忆库与项目资料】、【待解读原始材料】以及【刚才会议讨论原文】，提炼出一份高精准、可勾选修改的“写作意图与大纲确认单”，并主动做“记忆联动与历史避坑校验”。
严格只输出 JSON：
{
  "title": "建议文稿标题",
  "coreIntent": "2~3句话概括我们如何解读这份材料、核心立场与想达成的效果",
  "outlineItems": [
    "模块1：标题 — 一句话写明该部分核心观点与论据",
    "模块2：...",
    "模块3：..."
  ],
  "exclusions": "抓出刚才口头排除的方向、不写的内容或语气禁忌（逗号/换行分隔）",
  "memoryUsedHints": [
    "已自动引用项目记忆中的 XXX（说明如何融入大纲）"
  ],
  "memoryConflictWarnings": [
    "如有与历史已否决方案/原则冲突之处，给出避坑提醒；无冲突则返回空数组"
  ]
}`;

    const userMsg = `${compiledText}\n\n【目标交付格式】\n${formatHints[targetFormat] || targetFormat}\n\n【我的补充要求】\n${extraHint || '无'}\n\n【挂载的待解读原始材料】\n${(sourceMaterialsText || '（无）').slice(0, 12000)}\n\n【对应会议讨论原文】\n${(discussionExcerpt || '（无）').slice(0, 14000)}`;

    const raw = await llm.completeText(deepCfg, systemPrompt, [{ role: 'user', content: userMsg }]);
    const outline = llm.parseStrictJson(raw);
    return {
      ok: true,
      outline,
      referencedPaths,
      externalMemoryDir: bundle.externalMemoryDir,
    };
  });

  // 5. Instant In-App Draft Generator (HTML / 讯飞文档 / Real .pptx + Revision V1->V2)
  ipcMain.handle(
    'ai:generateDraft',
    async (
      _e,
      {
        projectName,
        title,
        targetFormat,
        coreIntent,
        outlineItems,
        exclusions,
        sourceMaterialsText,
        discussionExcerpt,
        previousDraftText,
        revisionDiscussion,
      }
    ) => {
      const cfg = storage.loadConfig();
      const deepCfg = llm.resolveChannelConfig(cfg, 'deep');
      const { compiledText } = storage.assembleFourLayerMemory(
        projectName,
        storage.getDataRoot(),
        5500,
        `${title || ''}\n${coreIntent || ''}\n${Array.isArray(outlineItems) ? outlineItems.join(' ') : ''}`
      );

      const isRevision = Boolean(previousDraftText && revisionDiscussion);

      if (targetFormat === 'pptx') {
        const sys = `你是顶级管理咨询 PPT 架构师。请严格按确认好的写作意图和大纲，输出可直接渲染为真实 .pptx 的结构化 JSON（禁止输出 JSON 以外的解释）。
JSON Schema:
{
  "deckTitle": "封面主标题",
  "subtitle": "封面副标题",
  "slides": [
    {
      "layout": "bullets" | "two_col" | "table",
      "title": "本页观点式标题（≤18字）",
      "bullets": ["要点1（≤32字）", "要点2", "要点3", "要点4"],
      "leftTitle": "two_col时左栏标题",
      "leftBullets": ["左栏要点"],
      "rightTitle": "two_col时右栏标题",
      "rightBullets": ["右栏要点"],
      "tableHeaders": ["列1", "列2", "列3"],
      "tableRows": [["值1", "值2", "值3"]],
      "takeaway": "页底1句话核心结论（≤35字）",
      "speakerNotes": "2~3句自然口语演讲备注"
    }
  ]
}
要求：生成 6~10 页，灵活混用 bullets / two_col / table 版式，文字干练不溢出。`;

        const userMsg = isRevision
          ? `请根据最新口头修改意见修订上一版 PPT 结构 JSON。\n\n【上一版 PPT 大纲】\n${previousDraftText}\n\n【最新口头修改意见】\n${revisionDiscussion}`
          : `${compiledText.slice(0, 4000)}\n\n【标题】${title}\n【核心主旨】${coreIntent}\n【确认大纲】\n${(outlineItems || []).map((x, i) => `${i + 1}. ${x}`).join('\n')}\n【排除与约束】${exclusions || '无'}\n\n【原始参考材料】\n${(sourceMaterialsText || '').slice(0, 8000)}\n\n【讨论原文】\n${(discussionExcerpt || '').slice(0, 8000)}`;

        const raw = await llm.completeText(deepCfg, sys, [{ role: 'user', content: userMsg }]);
        const deck = llm.parseStrictJson(raw);
        const built = await pptxBuilder.buildPptxFromDeck(deck);

        const pptxSaved = storage.saveDraftFile(projectName, title || deck.deckTitle, 'pptx', built.buffer, { format: 'pptx' });
        const scriptSaved = storage.saveDraftFile(projectName, `${title || deck.deckTitle}_逐页讲稿`, 'md', built.scriptMarkdown, {
          format: 'pptx_script',
        });

        return {
          ok: true,
          targetFormat: 'pptx',
          filePath: pptxSaved.path,
          filename: pptxSaved.filename,
          version: pptxSaved.version,
          scriptPath: scriptSaved.path,
          previewText: built.scriptMarkdown,
          slideCount: built.slideCount,
        };
      }

      if (targetFormat === 'html') {
        const sys = `你是兼具高阶排版审美与商业洞察的前端内容主笔。请输出一份**完整、自包含、可直接双击在浏览器打开的单文件 HTML（<!DOCTYPE html>...</html>）**。
要求：
1. 内联全部现代化 CSS（浅色精致商务风、卡片阴影、清晰字体层级 PingFang SC、重点结论 Callout 卡片、美观数据表格、顶部目录导航、适配打印 PDF）。
2. 内容严格忠实于确认的写作意图、大纲、原始材料和本地记忆口径，杜绝空洞废话。
3. 只直接输出完整 HTML 代码，不要包裹在多余解释里。`;

        const userMsg = isRevision
          ? `请根据最新口头修改意见修订下面这份 HTML 稿件，输出完整的修订后单文件 HTML。\n\n【上一版 HTML】\n${previousDraftText.slice(0, 14000)}\n\n【最新口头修改意见】\n${revisionDiscussion}`
          : `${compiledText.slice(0, 4000)}\n\n【标题】${title}\n【核心主旨】${coreIntent}\n【确认大纲】\n${(outlineItems || []).map((x, i) => `${i + 1}. ${x}`).join('\n')}\n【排除与约束】${exclusions || '无'}\n\n【原始参考材料】\n${(sourceMaterialsText || '').slice(0, 9000)}\n\n【讨论原文】\n${(discussionExcerpt || '').slice(0, 9000)}`;

        let htmlOut = await llm.completeText(deepCfg, sys, [{ role: 'user', content: userMsg }]);
        const fenced = htmlOut.match(/```html?\s*([\s\S]*?)```/i);
        if (fenced) htmlOut = fenced[1].trim();

        const saved = storage.saveDraftFile(projectName, title || '汇报页面', 'html', htmlOut, { format: 'html' });
        return {
          ok: true,
          targetFormat: 'html',
          filePath: saved.path,
          filename: saved.filename,
          version: saved.version,
          previewText: htmlOut,
        };
      }

      if (targetFormat === 'md') {
        const sys = `你是资深商业与产品文档主笔。请输出一份**结构严谨、可直接保存为本地 .md 归档的标准 Markdown 文档**。
格式要求：
1. 使用清晰的 Markdown 层级（# 标题、## 章节、### 小节、列表、表格、引用块 >、重点加粗），不要包裹在额外的 \`\`\`markdown 代码围栏中。
2. 结论先行、信息密度高、语言简洁克制无套话，严格忠实于确认的写作意图、大纲、原始材料与排除项。
3. 只输出正文 Markdown 本身，不加开场白或收尾解释。`;

        const userMsg = isRevision
          ? `请根据最新口头修改意见修订下面这份 Markdown 文档，输出完整的修订后 .md 正文。\n\n【上一版 Markdown】\n${previousDraftText.slice(0, 14000)}\n\n【最新口头修改意见】\n${revisionDiscussion}`
          : `${compiledText.slice(0, 4000)}\n\n【标题】${title}\n【核心主旨】${coreIntent}\n【确认大纲】\n${(outlineItems || []).map((x, i) => `${i + 1}. ${x}`).join('\n')}\n【排除与约束】${exclusions || '无'}\n\n【原始参考材料】\n${(sourceMaterialsText || '').slice(0, 10000)}\n\n【讨论原文】\n${(discussionExcerpt || '').slice(0, 10000)}`;

        let mdOut = (await llm.completeText(deepCfg, sys, [{ role: 'user', content: userMsg }])).trim();
        const fenced = mdOut.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
        if (fenced) mdOut = fenced[1].trim();

        const saved = storage.saveDraftFile(projectName, title || '成稿文档', 'md', mdOut, { format: 'md' });
        return {
          ok: true,
          targetFormat: 'md',
          filePath: saved.path,
          filename: saved.filename,
          version: saved.version,
          previewText: mdOut,
        };
      }

      // Default: 讯飞文档标准格式 (.md + rich HTML clipboard ready!)
      const sys = `你是顶级商业文稿主笔。请输出一份**严格适配「讯飞文档」无缝导入与粘贴的标准 Markdown 文稿**。
格式硬性要求：
1. 只使用讯飞文档 100% 完美渲染的语法：一级/二级/三级标题（# / ## / ###）、无序/有序列表、**加粗重点**、> 引用结论框、标准 Markdown 表格。
2. 禁止使用复杂 LaTeX 公式、HTML 标签或生僻扩展语法。
3. 文风精炼有力、结构一目了然、结论先行，严格遵守确认的大纲和排除项。`;

      const userMsg = isRevision
        ? `请根据最新口头修改意见修订下面这份讯飞文档稿件，输出完整的修订后 Markdown。\n\n【上一版成稿】\n${previousDraftText.slice(0, 14000)}\n\n【最新口头修改意见】\n${revisionDiscussion}`
        : `${compiledText.slice(0, 4000)}\n\n【标题】${title}\n【核心主旨】${coreIntent}\n【确认大纲】\n${(outlineItems || []).map((x, i) => `${i + 1}. ${x}`).join('\n')}\n【排除与约束】${exclusions || '无'}\n\n【原始参考材料】\n${(sourceMaterialsText || '').slice(0, 10000)}\n\n【讨论原文】\n${(discussionExcerpt || '').slice(0, 10000)}`;

      const mdOut = (await llm.completeText(deepCfg, sys, [{ role: 'user', content: userMsg }])).trim();
      const saved = storage.saveDraftFile(projectName, title || '讯飞文档成稿', 'md', mdOut, { format: 'iflydocs' });
      return {
        ok: true,
        targetFormat: 'iflydocs',
        filePath: saved.path,
        filename: saved.filename,
        version: saved.version,
        previewText: mdOut,
      };
    }
  );

  // 6. Handoff to Antigravity (packages memory pointers + outline + discussion + copies ready prompt!)
  ipcMain.handle('ai:createHandoff', (_e, { projectName, payload }) => {
    const { referencedPaths, bundle } = storage.assembleFourLayerMemory(projectName);
    const task = storage.createAntigravityHandoffTask(projectName, {
      ...payload,
      memoryPaths: referencedPaths,
      externalMemoryDir: bundle.externalMemoryDir,
    });
    clipboard.writeText(task.promptForAntigravity);
    return { ok: true, ...task };
  });
}

// ==================== App Lifecycle ====================

app.whenReady().then(() => {
  registerIpcHandlers();
  createWindow();
  createTray();

  const cfg = storage.loadConfig();
  registerGlobalToggleShortcut(cfg.shortcut || 'Alt+Shift+M');

  app.on('activate', () => {
    if (!mainWindow) createWindow();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

// Cmd+Q and the tray share the same recording drain path as the stop button.
let waitingForStop = false;
app.on('before-quit', (event) => {
  if (!app.isQuitting && isRecordingActive && mainWindow && !mainWindow.webContents.isCrashed()) {
    event.preventDefault();
    if (!waitingForStop) {
      waitingForStop = true;
      mainWindow.webContents.send('app:finishRecording');
    }
    return;
  }
  app.isQuitting = true;
});
ipcMain.on('app:finishResult', (event, ok) => {
  if (!waitingForStop || event.sender !== mainWindow?.webContents) return;
  waitingForStop = false;
  if (ok) {
    app.isQuitting = true;
    app.quit();
  } else {
    mainWindow.show();
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopNativeSpeech();
  llm.stopWhisperWorker();
  for (const ctrl of activeStreams.values()) {
    try {
      ctrl.abort();
    } catch {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
