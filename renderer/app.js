// renderer/app.js - Renderer controller for 「会中军师」 Mac Desktop App

const api = window.copilotAPI;
const $ = (id) => document.getElementById(id);

// Core state
let dataRoot = '';
let config = null;
let projects = [];
let activeProject = '默认项目';
let memoryBundle = null;
let capabilities = {};
let isMiniMode = false;
let isAlwaysOnTop = false;

// Current meeting state
let currentMeetingFilename = '';
let referenceDocs = []; // [{ name, title, ext, text, savedPath, inKnowledge }]
let pulseNodes = []; // [{ id, title, status, summary, blindspot, closed, startOffset, endOffset, stuckAlert }]
let lastPulseCheckedOffset = 0;
let lastPulseTime = 0;
let pulseInFlight = false;
let chatHistory = []; // [{ question, rawQuestion, answer }]
let generatedMinutes = '';

// Active rescue / outline / draft state
let currentRescueSuggestion = null;
let selectedTargetFormat = 'iflydocs'; // 'iflydocs' | 'html' | 'pptx'
let lastOutlineMeta = { referencedPaths: [], externalMemoryDir: '' };
let lastGeneratedDraft = null; // { targetFormat, filePath, filename, version, previewText, transcriptOffsetAtGen, scriptPath }

// Recording state (Zero raw audio retention!)
let isRecording = false;
let recSeconds = 0;
let recTimerHandle = null;
let autoSaveHandle = null;
let audioStream = null;
let audioContext = null;
let analyserNode = null;
let waveAnimId = null;
let mediaRecorder = null;
let chunkLoopActive = false;
let chunkTimer = null;

// Streaming state
let activeStreamId = null;
let streamCallbacks = null;
let promptBoxAction = null;

document.addEventListener('DOMContentLoaded', async () => {
  initMeetingMeta();
  bindEvents();
  bindIpcEvents();
  await bootstrapApp();
  drawIdleWave();
});

// ==================== Bootstrap & Sync ====================

function initMeetingMeta() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const title = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())} 线下讨论会`;
  $('meetingTitle').value = title;
  currentMeetingFilename = `${title}.md`;
  updateMeetingPathHint();
}

async function bootstrapApp() {
  const data = await api.bootstrap();
  dataRoot = data.dataRoot;
  config = data.config;
  projects = data.projects || [];
  activeProject = config.activeProject || projects[0]?.name || '默认项目';
  memoryBundle = data.memory;
  capabilities = data.capabilities || {};
  isMiniMode = Boolean(data.windowState?.isMini);
  isAlwaysOnTop = Boolean(data.windowState?.alwaysOnTop);

  if (data.isFirstRun) {
    $('firstRunPath').textContent = dataRoot;
    $('firstRunBar').classList.remove('hidden');
  }

  renderProjectsDropdown();
  syncConfigToUI();
  updateMeetingPathHint();
}

function renderProjectsDropdown() {
  const sel = $('projectSelect');
  sel.innerHTML = '';
  projects.forEach((p) => {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.name;
    if (p.name === activeProject) opt.selected = true;
    sel.appendChild(opt);
  });
}

function syncConfigToUI() {
  if (!config) return;
  $('asrEngineSelect').value = config.asr?.engine || 'mac_native';
  $('chkAutoPulse').checked = config.pulse?.enabled !== false;

  const wOpt = $('optWhisper');
  wOpt.textContent = capabilities.localWhisper
    ? `M5 本机 Whisper (${capabilities.localWhisper.split('/').pop()})`
    : 'M5 本机 Whisper（需安装 mlx-whisper）';

  const fastP = config.fastChannel?.provider || 'agy_ultra';
  const deepP = config.deepChannel?.provider || 'agy_ultra';
  const labelOf = (p) =>
    ({ agy_ultra: 'Ultra', gemini: 'Gemini', deepseek: 'DeepSeek', claude: 'Claude', local: 'Ollama' }[p] || p);
  const agyReady = Boolean(capabilities.agyCli);

  const pill = $('activeModelPill');
  if ((fastP === 'agy_ultra' || deepP === 'agy_ultra') && !agyReady) {
    pill.textContent = '未检测到 agy CLI · 点击配置';
    pill.classList.add('warn');
  } else {
    pill.textContent = `快:${labelOf(fastP)} · 深:${labelOf(deepP)}`;
    pill.classList.remove('warn');
  }

  $('btnPinTop').classList.toggle('active', isAlwaysOnTop);
  const miniText = $('miniToggleText');
  const miniIconUse = $('miniToggleIcon')?.querySelector('use');
  if (miniText) miniText.textContent = isMiniMode ? '大窗' : '小窗';
  if (miniIconUse) miniIconUse.setAttribute('href', isMiniMode ? '#sf-expand' : '#sf-pip');
  document.body.classList.toggle('mini-mode', isMiniMode);
}

function updateMeetingPathHint() {
  $('meetingPathHint').textContent = `projects/${activeProject}/meetings/${currentMeetingFilename}`;
}

// ==================== IPC Push Listeners ====================

function bindIpcEvents() {
  api.onWindowModeChanged(({ isMini, alwaysOnTop }) => {
    isMiniMode = Boolean(isMini);
    isAlwaysOnTop = Boolean(alwaysOnTop);
    syncConfigToUI();
  });

  api.onAsrEvent((evt) => {
    if (!evt || !isRecording) return;
    if (evt.type === 'level') {
      drawWaveFromLevel(Number(evt.rms || 0));
    } else if (evt.type === 'status') {
      if (evt.message === 'ready') {
        $('interimText').textContent = '🎙️ macOS 原生语音识别已就绪，请开始说话（停顿 2 秒自动成句上屏）…';
      } else if (evt.message) {
        $('interimText').textContent = `🎙️ ${evt.message}`;
      }
    } else if (evt.type === 'partial' && evt.text) {
      $('interimText').textContent = `正在说：${evt.text}`;
      $('interimText').classList.add('speaking');
    } else if (evt.type === 'final' && evt.text) {
      appendTranscriptLine(`[${formatNowTime()}] ${evt.text}`);
      $('interimText').textContent = '🎙️ 正在持续监听…';
      $('interimText').classList.remove('speaking');
    } else if (evt.type === 'error') {
      showToast(evt.message || '语音识别出错');
      stopRecording();
    }
  });

  api.onStreamEvent((evt) => {
    if (!evt || evt.streamId !== activeStreamId || !streamCallbacks) return;
    if (evt.type === 'token') streamCallbacks.onToken?.(evt.text);
    else if (evt.type === 'reasoning') streamCallbacks.onReasoning?.(evt.text);
    else if (evt.type === 'done') streamCallbacks.onDone?.(evt);
    else if (evt.type === 'aborted') streamCallbacks.onAbort?.();
    else if (evt.type === 'error') streamCallbacks.onError?.(evt.message || '模型返回错误');
  });
}

// ==================== DOM Event Bindings ====================

function bindEvents() {
  // First-run memory folder setup
  $('btnPickRootNow').addEventListener('click', async () => {
    const res = await api.pickDataRoot();
    if (!res.canceled) {
      $('firstRunBar').classList.add('hidden');
      await bootstrapApp();
      showToast(`✅ 记忆库已切换至 ${res.dataRoot}`);
    }
  });
  $('btnAcceptDefaultRoot').addEventListener('click', async () => {
    await api.confirmDefaultRoot();
    $('firstRunBar').classList.add('hidden');
    showToast('✅ 已启用默认记忆库目录');
  });

  // Window mode & Pin
  $('btnToggleMini').addEventListener('click', async () => {
    const res = await api.setMiniMode(!isMiniMode);
    isMiniMode = res.isMini;
    isAlwaysOnTop = res.alwaysOnTop;
    syncConfigToUI();
  });

  $('btnPinTop').addEventListener('click', async () => {
    const res = await api.setAlwaysOnTop(!isAlwaysOnTop);
    isAlwaysOnTop = res.alwaysOnTop;
    syncConfigToUI();
    showToast(isAlwaysOnTop ? '📌 已开启窗口置顶' : '已取消窗口置顶');
  });

  // Project switch & create
  $('projectSelect').addEventListener('change', async (e) => {
    const nextProject = e.target.value;
    if ($('transcriptArea').value.trim()) {
      await saveCurrentMeeting(false);
    }
    const res = await api.switchProject(nextProject);
    if (res.ok) {
      activeProject = nextProject;
      memoryBundle = res.memory;
      updateMeetingPathHint();
      showToast(`已切换至项目「${activeProject}」（独立记忆已加载）`);
    }
  });

  $('btnNewProject').addEventListener('click', () => {
    openPromptBox({
      title: '＋ 新建项目记忆空间',
      label1: '项目名称（例如：产品V2迭代 / Q1客户方案 / 部门周例会）',
      placeholder1: '输入项目名称…',
      showTextarea: false,
      onConfirm: async (name) => {
        if (!name.trim()) return showToast('请输入项目名称');
        const res = await api.createProject({ name: name.trim() });
        if (res.ok) {
          projects = res.projects;
          activeProject = res.project.name;
          memoryBundle = res.memory;
          renderProjectsDropdown();
          updateMeetingPathHint();
          showToast(`✅ 已创建并切换到项目「${activeProject}」`);
        }
      },
    });
  });

  // Recording & ASR engine
  $('btnRecord').addEventListener('click', toggleRecording);

  $('asrEngineSelect').addEventListener('change', async (e) => {
    const engine = e.target.value;
    await api.saveConfig({ asr: { engine } });
    if (config) config.asr.engine = engine;
    if (isRecording) {
      await stopRecording();
      await startRecording();
    }
  });

  // Reference Docs import (PDF / Word / PPT / 讯飞文档)
  $('btnImportDocs').addEventListener('click', async () => {
    const addToKnowledge = $('chkAddToKnowledge').checked;
    const res = await api.pickAndParseDocs({
      projectName: activeProject,
      addToKnowledge,
      toInbox: false,
    });
    if (res.canceled) return;
    if (res.docs?.length) {
      referenceDocs.push(...res.docs);
      renderReferenceDocs();
      if (res.memory) memoryBundle = res.memory;
      showToast(`✅ 已导入 ${res.docs.length} 份材料${addToKnowledge ? '（并已纳入本项目记忆库）' : ''}`);
    }
    if (res.errors?.length) {
      showToast(`部分文件解析失败：${res.errors[0]}`);
    }
  });

  $('btnPasteIflydocs').addEventListener('click', () => {
    openPromptBox({
      title: '📋 粘贴讯飞文档 / 外部文本材料',
      label1: '材料标题',
      placeholder1: '例：老板发来的Q1方向解读底稿',
      showTextarea: true,
      label2: '粘贴讯飞文档正文',
      onConfirm: async (title, text) => {
        if (!text.trim()) return showToast('请粘贴正文内容');
        const addToKnowledge = $('chkAddToKnowledge').checked;
        let savedPath = '';
        if (addToKnowledge) {
          const r = await api.savePastedKnowledge({
            projectName: activeProject,
            title: title.trim() || '讯飞文档底稿',
            text: text.trim(),
            toInbox: false,
          });
          savedPath = r.saved?.path || '';
          if (r.memory) memoryBundle = r.memory;
        }
        referenceDocs.push({
          name: `${title.trim() || '讯飞文档底稿'}.md`,
          title: title.trim() || '讯飞文档底稿',
          ext: 'iflydocs',
          text: text.trim(),
          savedPath,
          inKnowledge: addToKnowledge,
        });
        renderReferenceDocs();
        showToast(`✅ 已挂载材料${addToKnowledge ? '并纳入项目记忆' : ''}`);
      },
    });
  });

  // Transcript controls
  $('transcriptArea').addEventListener('input', () => {
    updateWordCount();
    maybeTriggerSemanticPulse(false);
  });

  $('meetingTitle').addEventListener('change', () => {
    const t = $('meetingTitle').value.trim() || '线下讨论会';
    currentMeetingFilename = `${t}.md`;
    updateMeetingPathHint();
  });

  $('btnMarker').addEventListener('click', () => {
    appendTranscriptLine(`\n⭐ [${formatNowTime()} 重点标记] `);
    $('transcriptArea').focus();
  });

  $('btnSaveNow').addEventListener('click', () => saveCurrentMeeting(true));
  $('btnPolish').addEventListener('click', polishTranscript);
  $('btnGenMinutes').addEventListener('click', generateMinutes);
  $('btnDistillNow').addEventListener('click', distillCurrentMeeting);

  $('btnNewMeeting').addEventListener('click', async () => {
    if ($('transcriptArea').value.trim()) await saveCurrentMeeting(false);
    if (isRecording) await stopRecording();
    $('transcriptArea').value = '';
    $('meetingGoal').value = '';
    referenceDocs = [];
    pulseNodes = [];
    lastPulseCheckedOffset = 0;
    chatHistory = [];
    generatedMinutes = '';
    lastGeneratedDraft = null;
    initMeetingMeta();
    renderReferenceDocs();
    renderPulseList();
    renderEmptyChat();
    updateWordCount();
    updateGoalPreview();
    showToast('已新建空白会议，上一场已自动归档');
  });

  // Goal toggle (uses CSS spring chevron rotation via aria-expanded)
  $('btnToggleGoal').addEventListener('click', () => {
    const hidden = $('goalBody').classList.toggle('hidden');
    $('btnToggleGoal').setAttribute('aria-expanded', String(!hidden));
  });
  $('meetingGoal').addEventListener('input', updateGoalPreview);

  // Semantic Pulse Controls
  $('chkAutoPulse').addEventListener('change', async (e) => {
    if (config) config.pulse.enabled = e.target.checked;
    await api.saveConfig({ pulse: { enabled: e.target.checked } });
  });
  $('btnForcePulse').addEventListener('click', () => maybeTriggerSemanticPulse(true));

  // HERO 1: Two-step Multi-select Rescue
  $('btnRescue').addEventListener('click', startRescueStep1);
  $('btnCloseRescueCard').addEventListener('click', () => $('rescueCard').classList.add('hidden'));
  $('btnConfirmRescue').addEventListener('click', confirmRescueStep2);

  // HERO 2: Outline & Deliverable Studio
  $('btnOpenOutlineStudio').addEventListener('click', openOutlineStudio);
  document.querySelectorAll('.fmt-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedTargetFormat = btn.dataset.format;
      document.querySelectorAll('.fmt-pill').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });
  $('btnGenerateOutline').addEventListener('click', runOutlineGeneration);
  $('btnAddOutlineItem').addEventListener('click', () => appendOutlineItemRow('新写作方向：请编辑内容…', true));
  $('btnInstantDraft').addEventListener('click', () => runInstantDraft(false));
  $('btnHandoffAntigravity').addEventListener('click', runAntigravityHandoff);

  // Free Chat Composer
  $('btnSend').addEventListener('click', sendFreeQuestion);
  $('questionInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendFreeQuestion();
    }
  });
  $('btnStop').addEventListener('click', () => {
    if (activeStreamId) api.streamAbort(activeStreamId);
  });
  $('btnClearChat').addEventListener('click', () => {
    chatHistory = [];
    renderEmptyChat();
  });

  // Modals: Memory, Inbox/MCP, History, Settings
  $('btnOpenMemory').addEventListener('click', openMemoryModal);
  $('btnSaveMemory').addEventListener('click', saveMemoryModal);
  $('btnRevealVault').addEventListener('click', () => api.openPath(memoryBundle?.paths?.projectDir || dataRoot));
  $('btnPickExternalDir').addEventListener('click', async () => {
    const res = await api.pickExternalMemoryDir();
    if (!res.canceled) $('memExternalDir').value = res.dirPath;
  });

  $('btnOpenInbox').addEventListener('click', openInboxModal);
  $('btnImportToInbox').addEventListener('click', async () => {
    const res = await api.pickAndParseDocs({ projectName: activeProject, addToKnowledge: false, toInbox: true });
    if (!res.canceled && res.docs?.length) {
      renderInboxList(res.inbox || []);
      showToast(`已导入 ${res.docs.length} 份历史文件到收件箱`);
    }
  });
  $('btnOpenInboxFolder').addEventListener('click', () => api.openPath(`${dataRoot}/inbox`));
  $('btnCopyMcpJson').addEventListener('click', async () => {
    const snippet = await api.getMcpConfigSnippet();
    await api.copyText(snippet.jsonText);
    showToast('已复制 MCP 配置 JSON，可直接粘贴到 Antigravity mcp_config.json');
  });
  $('btnCopyDailyPrompt').addEventListener('click', async () => {
    const snippet = await api.getMcpConfigSnippet();
    await api.copyText(snippet.dailyPromptTemplate);
    showToast('已复制每日 MCP 提炼指令模板');
  });

  $('btnOpenHistory').addEventListener('click', openHistoryModal);

  $('btnOpenSettings').addEventListener('click', openSettingsModal);
  $('activeModelPill').addEventListener('click', openSettingsModal);
  $('btnSaveSettings').addEventListener('click', saveSettingsModal);
  $('btnTestFast').addEventListener('click', () => testChannel('fast'));
  $('btnTestDeep').addEventListener('click', () => testChannel('deep'));
  $('btnChangeDataRoot').addEventListener('click', async () => {
    const res = await api.pickDataRoot();
    if (!res.canceled) {
      await bootstrapApp();
      $('cfgDataRoot').value = dataRoot;
      showToast(`已切换工作记忆库目录至 ${dataRoot}`);
    }
  });

  // Generic modal close
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });

  // Native macOS keyboard navigation & shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const openModal = document.querySelector('.modal-backdrop:not(.hidden)');
      if (openModal) {
        openModal.classList.add('hidden');
        return;
      }
      const rescue = $('rescueCard');
      if (rescue && !rescue.classList.contains('hidden')) {
        rescue.classList.add('hidden');
      }
    } else if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      e.preventDefault();
      openSettingsModal();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrentMeeting(true);
    } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
      e.preventDefault();
      $('btnToggleMini').click();
    }
  });

  // Redraw idle waveform cleanly when macOS switches Light/Dark appearance
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (!isRecording) drawIdleWave();
  });

  // Prompt Box confirm
  $('btnPromptBoxConfirm').addEventListener('click', async () => {
    const v1 = $('promptBoxInput1').value;
    const v2 = $('promptBoxTextarea').value;
    $('modalPromptBox').classList.add('hidden');
    if (promptBoxAction) await promptBoxAction(v1, v2);
  });
}

// ==================== Real-Time Recording (Zero Audio File Retention) ====================

async function toggleRecording() {
  if (isRecording) await stopRecording();
  else await startRecording();
}

function setRecordButtonState(recording) {
  const btn = $('btnRecord');
  const lbl = btn?.querySelector('.rec-label');
  if (lbl) lbl.textContent = recording ? '停止录音' : '开始录音';
  else if (btn) btn.textContent = recording ? '停止录音' : '开始录音';
  btn?.classList.toggle('recording', recording);
  $('recCapsule')?.classList.toggle('is-recording', recording);
}

async function startRecording() {
  const engine = $('asrEngineSelect').value;

  // In mac_native mode, mac_speech.swift owns the mic exclusively (avoids dual-capture contention)
  if (engine !== 'mac_native') {
    try {
      audioStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      showToast(`麦克风权限获取失败：${err.message}`);
      return;
    }
  }

  isRecording = true;
  setRecordButtonState(true);
  $('liveDot').classList.add('active');
  api.setRecordingIndicator(true);
  if (audioStream) {
    startWaveVisualizer(audioStream);
  }

  recTimerHandle = setInterval(() => {
    recSeconds++;
    const m = String(Math.floor(recSeconds / 60)).padStart(2, '0');
    const s = String(recSeconds % 60).padStart(2, '0');
    $('recTimer').textContent = `${m}:${s}`;
  }, 1000);

  autoSaveHandle = setInterval(() => {
    if ($('transcriptArea').value.trim()) saveCurrentMeeting(false);
  }, 18000);

  if (engine === 'mac_native') {
    try {
      await api.startNativeSpeech(config?.asr?.locale || 'zh-CN');
      $('interimText').textContent = '正在启动 macOS 原生实时语音识别…';
    } catch (err) {
      showToast(err.message);
      await stopRecording();
    }
  } else {
    startChunkedAsr(engine);
  }
}

let vadProcessor = null;
let vadMuteGain = null;
let vadFlushFn = null;

async function stopRecording() {
  isRecording = false;
  chunkLoopActive = false;
  setRecordButtonState(false);
  $('liveDot').classList.remove('active');
  $('interimText').textContent = '录音已停止（零原始音频留存，文字稿已自动保存）。';
  $('interimText').classList.remove('speaking');
  api.setRecordingIndicator(false);

  if (recTimerHandle) { clearInterval(recTimerHandle); recTimerHandle = null; }
  if (autoSaveHandle) { clearInterval(autoSaveHandle); autoSaveHandle = null; }
  if (chunkTimer) { clearTimeout(chunkTimer); chunkTimer = null; }

  if (vadFlushFn) {
    try { vadFlushFn(); } catch {}
    vadFlushFn = null;
  }
  if (vadProcessor) {
    try { vadProcessor.disconnect(); } catch {}
    vadProcessor = null;
  }
  if (vadMuteGain) {
    try { vadMuteGain.disconnect(); } catch {}
    vadMuteGain = null;
  }

  await api.stopNativeSpeech().catch(() => {});

  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try { mediaRecorder.stop(); } catch {}
  }
  mediaRecorder = null;

  if (waveAnimId) { cancelAnimationFrame(waveAnimId); waveAnimId = null; }
  if (audioContext) { try { await audioContext.close(); } catch {} audioContext = null; }
  if (audioStream) { audioStream.getTracks().forEach((t) => t.stop()); audioStream = null; }
  drawIdleWave();

  if ($('transcriptArea').value.trim()) {
    await saveCurrentMeeting(false);
  }
}

function encodeWav16kBase64(floatChunks, inputSampleRate) {
  let totalLen = 0;
  for (const c of floatChunks) totalLen += c.length;
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of floatChunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  const targetRate = 16000;
  const ratio = inputSampleRate / targetRate;
  const outLen = Math.max(1, Math.floor(merged.length / ratio));
  const pcm16 = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = Math.min(merged.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, merged[srcIdx]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  const byteLen = pcm16.length * 2;
  const buffer = new ArrayBuffer(44 + byteLen);
  const view = new DataView(buffer);
  const writeStr = (pos, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + byteLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, byteLen, true);

  let p = 44;
  for (let i = 0; i < pcm16.length; i++, p += 2) {
    view.setInt16(p, pcm16[i], true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function startChunkedAsr(engine) {
  chunkLoopActive = true;
  if (!audioContext || !audioStream) return;

  const engineLabel = engine === 'local_whisper' ? 'M5 本机 Whisper' : 'Gemini 音频';
  $('interimText').textContent = `🎙️ ${engineLabel}智能断句转写已就绪，请开始说话（停顿 1.2 秒自动上屏）…`;

  const sampleRate = audioContext.sampleRate || 48000;
  const src = audioContext.createMediaStreamSource(audioStream);
  vadProcessor = audioContext.createScriptProcessor(4096, 1, 1);
  vadMuteGain = audioContext.createGain();
  vadMuteGain.gain.value = 0;

  src.connect(vadProcessor);
  vadProcessor.connect(vadMuteGain);
  vadMuteGain.connect(audioContext.destination);

  let preRoll = []; // Keep ~0.4s before speech onset so first syllable is never clipped
  let speechChunks = [];
  let hasSpeech = false;
  let speechStartAt = 0;
  let lastSpeechAt = 0;
  let peakEverSeen = 0;
  let queue = Promise.resolve();

  const flushSpeech = () => {
    if (!hasSpeech || speechChunks.length === 0) return;
    const captured = speechChunks;
    speechChunks = [];
    hasSpeech = false;

    const wavBase64 = encodeWav16kBase64(captured, sampleRate);
    queue = queue.then(async () => {
      $('interimText').textContent = `✨ ${engineLabel}正在极速转写刚才这一句…`;
      $('interimText').classList.add('speaking');
      try {
        const res = await api.transcribeChunk({
          audioBase64: wavBase64,
          mimeType: 'audio/wav',
          contextHint: $('transcriptArea').value.slice(-300),
          engine,
        });
        if (res.ok && res.text && res.text.trim()) {
          appendTranscriptLine(`[${formatNowTime()}] ${res.text.trim()}`);
        }
      } catch (err) {
        $('interimText').textContent = `⚠️ 转写提示：${err.message}`;
        showToast(err.message);
      } finally {
        if (isRecording && !hasSpeech) {
          $('interimText').textContent = `🎙️ ${engineLabel}监听中（说话停顿 1.2 秒自动出字）…`;
          $('interimText').classList.remove('speaking');
        }
      }
    });
  };

  vadFlushFn = flushSpeech;

  vadProcessor.onaudioprocess = (ev) => {
    if (!chunkLoopActive) return;
    const input = new Float32Array(ev.inputBuffer.getChannelData(0));
    let sum = 0;
    for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
    const rms = Math.sqrt(sum / input.length);
    if (rms > peakEverSeen) peakEverSeen = rms;

    const now = Date.now();
    const SPEECH_THRESHOLD = 0.012;

    if (rms >= SPEECH_THRESHOLD) {
      if (!hasSpeech) {
        hasSpeech = true;
        speechStartAt = now;
        speechChunks = [...preRoll, input];
        preRoll = [];
        $('interimText').textContent = `🎙️ 正在收音说话中…`;
        $('interimText').classList.add('speaking');
      } else {
        speechChunks.push(input);
      }
      lastSpeechAt = now;
    } else if (hasSpeech) {
      speechChunks.push(input);
      if (now - lastSpeechAt >= 1200 && now - speechStartAt >= 700) {
        flushSpeech();
      }
    } else {
      preRoll.push(input);
      if (preRoll.length > 5) preRoll.shift();
    }

    // Force-flush long continuous speech every 8.5s so text streams steadily
    if (hasSpeech && now - speechStartAt >= 8500) {
      flushSpeech();
    }
  };

  // Warn if Chromium mic also receives pure silence after 5s
  chunkTimer = setTimeout(() => {
    if (isRecording && peakEverSeen < 0.0005) {
      $('interimText').textContent = '⚠️ 麦克风没有收到声音，请检查 macOS「系统设置 → 隐私与安全性 → 麦克风」权限与输入设备。';
    }
  }, 5000);
}

function appendTranscriptLine(line) {
  const area = $('transcriptArea');
  const nearBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 70;
  area.value = area.value ? `${area.value}\n${line}` : line;
  if (nearBottom) area.scrollTop = area.scrollHeight;
  updateWordCount();
  maybeTriggerSemanticPulse(false);
}

function updateWordCount() {
  $('wordCountBadge').textContent = `${$('transcriptArea').value.length} 字`;
}

// ==================== Topic-Based Semantic Pulse Sentinel ====================

async function maybeTriggerSemanticPulse(force) {
  if (pulseInFlight) return;
  if (!force && !$('chkAutoPulse').checked) return;

  const fullText = $('transcriptArea').value;
  const minChars = Number(config?.pulse?.minNewChars || 260);
  const minMs = Number(config?.pulse?.minIntervalSec || 25) * 1000;
  const newChars = fullText.length - lastPulseCheckedOffset;

  if (!force && (newChars < minChars || Date.now() - lastPulseTime < minMs)) return;
  if (fullText.trim().length < 30) {
    if (force) showToast('讨论内容还太少，先说几句或粘贴一段转写再刷新节点');
    return;
  }

  pulseInFlight = true;
  const chunkStart = Math.max(0, lastPulseCheckedOffset);
  const newChunk = fullText.slice(chunkStart).trim() || fullText.slice(-1000).trim();
  const activeNode = pulseNodes.find((n) => !n.closed) || null;

  try {
    const res = await api.pulseCheck({
      projectName: activeProject,
      activeNode,
      newTranscriptChunk: newChunk.slice(-2600),
      meetingGoal: $('meetingGoal').value.trim(),
    });

    if (res.ok && res.pulse) {
      const p = res.pulse;
      const nowOffset = fullText.length;

      if (p.action === 'new_topic' || !activeNode) {
        if (activeNode) {
          activeNode.closed = true;
          activeNode.endOffset = chunkStart;
          if (p.closedSummary) activeNode.summary = p.closedSummary;
        }
        pulseNodes.push({
          id: `node_${Date.now()}`,
          title: p.title || `内容节点 ${pulseNodes.length + 1}`,
          status: p.status || 'smooth',
          summary: p.summary || '',
          blindspot: p.blindspot || '',
          closed: false,
          startOffset: chunkStart,
          endOffset: nowOffset,
          stuckAlert: false,
        });
      } else {
        activeNode.title = p.title || activeNode.title;
        activeNode.status = p.status || activeNode.status;
        activeNode.summary = p.summary || activeNode.summary;
        activeNode.blindspot = p.blindspot || '';
        activeNode.endOffset = nowOffset;
        const threshold = Number(config?.pulse?.stuckCharThreshold || 1200);
        activeNode.stuckAlert = nowOffset - activeNode.startOffset >= threshold && activeNode.status !== 'smooth';
      }

      lastPulseCheckedOffset = nowOffset;
      lastPulseTime = Date.now();
      renderPulseList();
    }
  } catch (err) {
    if (force) showToast(`脉搏分析失败：${err.message}`);
  } finally {
    pulseInFlight = false;
  }
}

function renderPulseList() {
  const list = $('pulseList');
  $('pulseCountBadge').textContent = `${pulseNodes.length} 节点`;
  if (pulseNodes.length === 0) {
    list.innerHTML = `<div class="pulse-empty">开始讨论后，后台哨兵会按<strong>内容节点（话题切换）</strong>自动更新或新开脉搏卡片，不打断思路。</div>`;
    return;
  }

  list.innerHTML = '';
  // Render newest active node on top for effortless glancing in both full & mini modes
  [...pulseNodes].reverse().forEach((node, revIdx) => {
    const num = pulseNodes.length - revIdx;
    const statusMap = {
      smooth: { text: '推进中', cls: 'smooth' },
      diverging: { text: '讨论发散', cls: 'diverging' },
      stuck: { text: '陷入僵持', cls: 'stuck' },
    };
    const st = statusMap[node.status] || statusMap.smooth;

    const card = document.createElement('div');
    card.className = `pulse-card status-${st.cls}${node.closed ? ' closed' : ''}`;
    card.innerHTML = `
      <div class="pulse-card-top">
        <span class="pulse-card-title">${node.closed ? '已完成 · ' : ''}节点 ${num} · ${escapeHtml(node.title)}</span>
        <span class="pulse-tag ${st.cls}">${node.closed ? '已归档' : st.text}</span>
      </div>
      <div class="pulse-summary">${escapeHtml(node.summary)}</div>
      ${node.blindspot ? `<div class="pulse-blindspot">盲区提醒：${escapeHtml(node.blindspot)}</div>` : ''}
      ${node.stuckAlert ? `<div class="pulse-stuck-tip">该节点持续僵持，建议点击下方「会中救场」破局</div>` : ''}
    `;
    card.addEventListener('click', () => {
      if (isMiniMode) return;
      const area = $('transcriptArea');
      area.focus();
      area.setSelectionRange(node.startOffset, Math.min(node.endOffset, area.value.length));
    });
    list.appendChild(card);
  });
}

// ==================== HERO 1: Two-Step Multi-Select Rescue ====================

async function startRescueStep1() {
  const card = $('rescueCard');
  card.classList.remove('hidden');
  $('rescueDiagnosis').textContent = '正在结合本地记忆与最近讨论推测当前困境…';
  $('rescueOptions').innerHTML = '';
  $('rescueExtraInput').value = '';
  $('btnConfirmRescue').disabled = true;

  const activeNode = pulseNodes.find((n) => !n.closed);
  const recent = $('transcriptArea').value.slice(-Number(config?.windowSize || 4500));

  try {
    const res = await api.rescueSuggest({
      projectName: activeProject,
      recentTranscript: recent,
      meetingGoal: $('meetingGoal').value.trim(),
      activeNodeTitle: activeNode?.title || '',
    });

    if (res.ok && res.suggestion) {
      currentRescueSuggestion = res.suggestion;
      $('rescueDiagnosis').textContent = `推测困境：${res.suggestion.diagnosis || '讨论需要梳理方向'}`;
      const wrap = $('rescueOptions');
      wrap.innerHTML = '';
      (res.suggestion.options || []).forEach((opt, i) => {
        const label = document.createElement('label');
        label.className = 'rescue-opt';
        label.innerHTML = `
          <input type="checkbox" value="${escapeHtml(opt.title)} — ${escapeHtml(opt.desc)}" ${i === 0 ? 'checked' : ''} />
          <div>
            <div class="rescue-opt-title">${escapeHtml(opt.title)}</div>
            <div class="rescue-opt-desc">${escapeHtml(opt.desc)}</div>
          </div>
        `;
        wrap.appendChild(label);
      });
      $('btnConfirmRescue').disabled = false;
    }
  } catch (err) {
    $('rescueDiagnosis').textContent = `❌ 推测失败：${err.message}`;
  }
}

async function confirmRescueStep2() {
  const checked = Array.from(document.querySelectorAll('#rescueOptions input:checked')).map((el) => el.value);
  const extra = $('rescueExtraInput').value.trim();
  if (checked.length === 0 && !extra) {
    return showToast('请至少勾选 1 个支持方向，或在输入框补充一句话');
  }

  $('rescueCard').classList.add('hidden');
  const displayLabel = `🆘 救场（已选 ${checked.length} 项）${extra ? ` · ${extra}` : ''}`;
  const fullPrompt = [
    `【当前推测困境】${currentRescueSuggestion?.diagnosis || ''}`,
    checked.length ? `【我勾选需要的支持方向】\n${checked.map((c, i) => `${i + 1}. ${c}`).join('\n')}` : '',
    extra ? `【我的额外补充】${extra}` : '',
    '请严格按 160 字内极简格式给出：🎯卡点 / 💡建议(2-3条) / 🗣️可直接说出口的自然原话。',
  ]
    .filter(Boolean)
    .join('\n\n');

  await runStreamingChat(fullPrompt, displayLabel, true);
}

// ==================== HERO 2: 4-Layer Memory Outline & Deliverable Studio ====================

function openOutlineStudio() {
  const topicBox = $('outlineTopicCheckboxes');
  topicBox.innerHTML = '';

  if (pulseNodes.length === 0) {
    topicBox.innerHTML = `<span class="doc-empty">当前暂无细分话题节点，将自动基于「本场全部转写 + 挂载的 ${referenceDocs.length} 份原始材料」提炼写作意图。</span>`;
  } else {
    pulseNodes.forEach((n, idx) => {
      const lbl = document.createElement('label');
      lbl.className = 'topic-chip-chk';
      lbl.innerHTML = `<input type="checkbox" value="${idx}" checked /> <span>节点 ${idx + 1}：${escapeHtml(n.title)}</span>`;
      topicBox.appendChild(lbl);
    });
  }

  $('modalOutline').classList.remove('hidden');
}

function getSelectedDiscussionForOutline() {
  const full = $('transcriptArea').value;
  if (pulseNodes.length === 0) {
    return { excerpt: full, selectedTopics: [] };
  }
  const checkedIdxs = Array.from(document.querySelectorAll('#outlineTopicCheckboxes input:checked')).map((el) => Number(el.value));
  if (checkedIdxs.length === 0 || checkedIdxs.length === pulseNodes.length) {
    return { excerpt: full, selectedTopics: pulseNodes.map((n) => n.title) };
  }
  const parts = checkedIdxs.map((idx) => {
    const n = pulseNodes[idx];
    const seg = full.slice(n.startOffset, n.endOffset || full.length).trim();
    return `### [节点 ${idx + 1}：${n.title}]\n${seg}`;
  });
  return {
    excerpt: parts.join('\n\n'),
    selectedTopics: checkedIdxs.map((i) => pulseNodes[i].title),
  };
}

function getCombinedReferenceMaterials() {
  return referenceDocs.map((d) => `### [原始材料] ${d.name}\n${d.text}`).join('\n\n');
}

async function runOutlineGeneration() {
  const btn = $('btnGenerateOutline');
  btn.disabled = true;
  btn.textContent = '🧠 正在结合四层记忆提炼…';

  const { excerpt } = getSelectedDiscussionForOutline();
  const materials = getCombinedReferenceMaterials();
  const extraHint = $('outlineExtraHint').value.trim();

  try {
    const res = await api.generateOutline({
      projectName: activeProject,
      discussionExcerpt: excerpt,
      sourceMaterialsText: materials,
      targetFormat: selectedTargetFormat,
      extraHint,
    });

    if (res.ok && res.outline) {
      const o = res.outline;
      lastOutlineMeta = {
        referencedPaths: res.referencedPaths || [],
        externalMemoryDir: res.externalMemoryDir || '',
      };

      // Render memory linkage & conflict warnings
      const alerts = $('memoryAlertsBox');
      alerts.innerHTML = '';
      (o.memoryUsedHints || []).forEach((h) => {
        const div = document.createElement('div');
        div.className = 'mem-hint-box';
        div.textContent = `💡 记忆联动已注入：${h}`;
        alerts.appendChild(div);
      });
      (o.memoryConflictWarnings || []).forEach((w) => {
        const div = document.createElement('div');
        div.className = 'mem-warn-box';
        div.textContent = `⚠️ 历史避坑提醒：${w}`;
        alerts.appendChild(div);
      });

      $('outlineTitle').value = o.title || $('meetingTitle').value.trim();
      $('outlineCoreIntent').value = o.coreIntent || '';
      $('outlineExclusions').value = o.exclusions || '';

      const itemsList = $('outlineItemsList');
      itemsList.innerHTML = '';
      (o.outlineItems || []).forEach((item) => appendOutlineItemRow(item, true));

      $('outlineConfirmSection').classList.remove('hidden');
      showToast('✅ 写作意图与大纲确认单已生成，可勾选修改后出稿或移交 Antigravity');
    }
  } catch (err) {
    showToast(`提炼大纲失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '🧠 结合四层记忆生成意图单';
  }
}

function appendOutlineItemRow(text, checked) {
  const row = document.createElement('div');
  row.className = 'outline-item-row';
  row.innerHTML = `
    <input type="checkbox" ${checked ? 'checked' : ''} />
    <input type="text" class="input-ctrl" value="${escapeHtml(text)}" />
    <button type="button" class="btn-close-xs" title="删除">✕</button>
  `;
  row.querySelector('button').addEventListener('click', () => row.remove());
  $('outlineItemsList').appendChild(row);
}

function collectConfirmedOutline() {
  const outlineItems = Array.from(document.querySelectorAll('#outlineItemsList .outline-item-row'))
    .filter((row) => row.querySelector('input[type="checkbox"]').checked)
    .map((row) => row.querySelector('input[type="text"]').value.trim())
    .filter(Boolean);

  const memoryHints = Array.from(document.querySelectorAll('#memoryAlertsBox > div')).map((d) => d.textContent);

  return {
    title: $('outlineTitle').value.trim() || '会议成稿',
    coreIntent: $('outlineCoreIntent').value.trim(),
    outlineItems,
    exclusions: $('outlineExclusions').value.trim(),
    memoryHints,
  };
}

async function runInstantDraft(isRevision) {
  const btn = $('btnInstantDraft');
  const setBtnLabel = (txt) => {
    const sp = btn.querySelector('span');
    if (sp) sp.textContent = txt;
    else btn.textContent = txt;
  };
  btn.disabled = true;
  setBtnLabel(isRevision ? '正在按新讨论修订成稿…' : '正在生成初稿，请稍候…');

  const confirmed = collectConfirmedOutline();
  const { excerpt } = getSelectedDiscussionForOutline();
  const materials = getCombinedReferenceMaterials();
  const fullTranscript = $('transcriptArea').value;

  const revisionDiscussion =
    isRevision && lastGeneratedDraft
      ? fullTranscript.slice(lastGeneratedDraft.transcriptOffsetAtGen).trim() || $('outlineExtraHint').value.trim()
      : '';

  if (isRevision && !revisionDiscussion) {
    btn.disabled = false;
    setBtnLabel('现场立刻出初稿（30 秒速出）');
    return showToast('生成初稿后还没有新的口头讨论，请先聊几句修改意见或在顶部补充框输入');
  }

  try {
    const res = await api.generateDraft({
      projectName: activeProject,
      targetFormat: selectedTargetFormat,
      ...confirmed,
      sourceMaterialsText: materials,
      discussionExcerpt: excerpt,
      previousDraftText: isRevision ? lastGeneratedDraft.previewText : '',
      revisionDiscussion,
    });

    if (res.ok) {
      lastGeneratedDraft = {
        ...res,
        transcriptOffsetAtGen: fullTranscript.length,
        confirmedSnapshot: confirmed,
      };
      renderDraftResult(lastGeneratedDraft);
      showToast(`已生成 v${res.version} 成稿：${res.filename}`);
    }
  } catch (err) {
    showToast(`生成成稿失败：${err.message}`);
  } finally {
    btn.disabled = false;
    setBtnLabel('现场立刻出初稿（30 秒速出）');
  }
}

function renderDraftResult(draft) {
  $('draftResultSection').classList.remove('hidden');
  $('draftResultBanner').textContent = `✅ 已保存 v${draft.version} 成稿：${draft.filePath}${draft.slideCount ? `（共 ${draft.slideCount} 页 PPT）` : ''}`;

  const bar = $('draftActionsBar');
  bar.innerHTML = '';

  const addBtn = (label, cls, fn) => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', fn);
    bar.appendChild(b);
  };

  if (draft.targetFormat === 'html') {
    addBtn('🌐 在浏览器预览 HTML', 'btn-primary', () => api.openPath(draft.filePath));
  } else if (draft.targetFormat === 'iflydocs') {
    addBtn('📋 复制为讯飞文档富文本 (Cmd+V直贴)', 'btn-primary', async () => {
      await api.copyRichMarkdown(draft.previewText);
      showToast('✅ 已复制富文本！打开讯飞文档直接 Cmd+V 即可保留完整标题与表格');
    });
  } else if (draft.targetFormat === 'pptx') {
    addBtn('📊 打开 .pptx (Keynote / PPT)', 'btn-primary', () => api.openPath(draft.filePath));
    addBtn('📋 复制逐页讲稿', 'btn-secondary', async () => {
      await api.copyText(draft.previewText);
      showToast('✅ 已复制 PPT 逐页讲稿');
    });
  }

  addBtn('📂 Finder 显示文件', 'btn-secondary', () => api.showItemInFolder(draft.filePath));
  addBtn('🔄 按刚才新讨论修订成稿 (V+1)', 'btn-secondary', () => runInstantDraft(true));
  addBtn('📌 将定稿口径沉淀入项目记忆', 'btn-secondary', async () => {
    const c = draft.confirmedSnapshot || collectConfirmedOutline();
    const entry = `### ${new Date().toISOString().slice(0, 10)} 定稿口径：${c.title}\n- **核心主旨**：${c.coreIntent}\n- **确认结构**：${c.outlineItems.join('；')}\n- **约束/避坑**：${c.exclusions || '无'}`;
    await api.appendMemory(activeProject, entry);
    showToast('✅ 本次定稿口径与结构已回流沉淀到项目记忆 memory.md');
  });

  $('draftPreviewBox').textContent = (draft.previewText || '').slice(0, 8000);
}

async function runAntigravityHandoff() {
  const confirmed = collectConfirmedOutline();
  const { excerpt, selectedTopics } = getSelectedDiscussionForOutline();
  const materials = getCombinedReferenceMaterials();

  const res = await api.createHandoff({
    projectName: activeProject,
    payload: {
      ...confirmed,
      targetFormat: selectedTargetFormat,
      selectedTopics,
      sourceMaterialsText: materials,
      discussionExcerpt: excerpt,
    },
  });

  if (res.ok) {
    $('draftResultSection').classList.remove('hidden');
    $('draftResultBanner').textContent = `🚀 已生成 Antigravity 精做交接包并自动复制执行指令：${res.path}`;

    const bar = $('draftActionsBar');
    bar.innerHTML = '';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn-primary';
    copyBtn.textContent = '📋 再次复制 Antigravity 指令';
    copyBtn.addEventListener('click', async () => {
      await api.copyText(res.promptForAntigravity);
      showToast('✅ 已复制到剪贴板！切到 Antigravity 选 Claude 或 Gemini Neon 直接 Cmd+V');
    });

    const revealBtn = document.createElement('button');
    revealBtn.className = 'btn-secondary';
    revealBtn.textContent = '📂 在 Finder 显示任务单';
    revealBtn.addEventListener('click', () => api.showItemInFolder(res.path));

    bar.appendChild(copyBtn);
    bar.appendChild(revealBtn);
    $('draftPreviewBox').textContent = `【已复制到剪贴板的 Antigravity 指令】\n\n${res.promptForAntigravity}`;
    showToast('🚀 已打包交接单并复制指令！切到 Antigravity 直接 Cmd+V 即可精做终稿');
  }
}

// ==================== Free Chat, Polish, Minutes & Distill ====================

async function sendFreeQuestion() {
  const q = $('questionInput').value.trim();
  if (!q) return startRescueStep1();
  $('questionInput').value = '';
  await runStreamingChat(q, q, true);
}

async function runStreamingChat(fullQuestion, displayLabel, useMemory) {
  if (activeStreamId) return;

  appendChatCard('user', displayLabel);
  const assistantCard = appendChatCard('assistant', '思考中…');
  const recent = $('transcriptArea').value.slice(-Number(config?.windowSize || 4500));
  const goal = $('meetingGoal').value.trim();
  const docsHint = referenceDocs.length ? `\n【本场挂载底稿摘要】\n${getCombinedReferenceMaterials().slice(0, 3500)}` : '';

  const userContent = `${goal ? `【本场目标】${goal}\n` : ''}${docsHint}\n【最新实时转写片段】\n${recent || '（暂无转写）'}\n\n【我的需求】\n${fullQuestion}`;

  const messages = [
    ...chatHistory.slice(-4).flatMap((turn) => [
      { role: 'user', content: `[之前问题] ${turn.rawQuestion}` },
      { role: 'assistant', content: turn.answer },
    ]),
    { role: 'user', content: userContent },
  ];

  const streamId = `s_${Date.now()}`;
  activeStreamId = streamId;
  setStreamingUI(true);

  let accText = '';
  let accReasoning = '';

  streamCallbacks = {
    onReasoning: (r) => {
      accReasoning += r;
      updateAssistantCard(assistantCard, accText || '深度思考中…', accReasoning);
    },
    onToken: (t) => {
      accText += t;
      updateAssistantCard(assistantCard, accText, accReasoning);
    },
    onDone: (evt) => {
      const finalAns = (evt.text || accText || '').trim() || '（模型未返回内容）';
      updateAssistantCard(assistantCard, finalAns, evt.reasoning || accReasoning);
      chatHistory.push({ question: displayLabel, rawQuestion: fullQuestion, answer: finalAns });
      saveCurrentMeeting(false);
      finishStream();
    },
    onAbort: () => {
      updateAssistantCard(assistantCard, accText ? `${accText}\n\n*(已停止)*` : '*(已取消)*', accReasoning);
      finishStream();
    },
    onError: (msg) => {
      assistantCard.classList.add('msg-error');
      updateAssistantCard(assistantCard, `❌ 请求失败：${msg}`);
      finishStream();
    },
  };

  await api.streamStart({
    streamId,
    channel: 'deep',
    projectName: activeProject,
    useMemory,
    messages,
  });
}

function finishStream() {
  activeStreamId = null;
  streamCallbacks = null;
  setStreamingUI(false);
}

async function polishTranscript() {
  const raw = $('transcriptArea').value.trim();
  if (!raw) return showToast('暂无转写内容可精校');
  if (activeStreamId) return;

  showToast('✨ 正在用 Ultra 深思考通道精校转写稿…');
  const streamId = `p_${Date.now()}`;
  activeStreamId = streamId;
  setStreamingUI(true);
  let polished = '';

  streamCallbacks = {
    onToken: (t) => { polished += t; },
    onDone: async (evt) => {
      const finalTxt = (evt.text || polished || '').trim();
      if (finalTxt) {
        const prefix = raw.length > 15000 ? raw.slice(0, raw.length - 15000) + '\n\n' : '';
        $('transcriptArea').value = prefix + finalTxt;
        updateWordCount();
        await saveCurrentMeeting(false);
        showToast('✅ 转写稿已精校完成并自动保存');
      }
      finishStream();
    },
    onAbort: () => finishStream(),
    onError: (msg) => { showToast(`精校失败：${msg}`); finishStream(); },
  };

  await api.streamStart({
    streamId,
    channel: 'deep',
    projectName: activeProject,
    useMemory: false,
    systemPrompt: '你是精准的中文会议速记精校专家。请结合业务背景修正同音错别字、补全标点、去口癖、按话题分段、保留时间戳与全部事实，只输出精校后的纯文本。',
    messages: [{ role: 'user', content: `【项目背景术语参考】\n${(memoryBundle?.projectContext || '').slice(0, 800)}\n\n【待精校转写】\n${raw.slice(-15000)}` }],
  });
}

async function generateMinutes() {
  const raw = $('transcriptArea').value.trim();
  if (!raw) return showToast('暂无转写内容可生成纪要');
  await runStreamingChat(
    '请把本场会议整理为精炼可发送的 Markdown 会后纪要：①核心共识与结论 ②遗留分歧与风险 ③Action Items 表格（事项 | 负责人 | 截止时间）。',
    '📝 生成会后纪要与 Action Items',
    true
  );
}

async function distillCurrentMeeting() {
  const raw = $('transcriptArea').value.trim();
  if (!raw && chatHistory.length === 0) return showToast('暂无会议内容可沉淀');
  if (activeStreamId) return;

  const card = appendChatCard('assistant', '✨ 正在提炼本场高价值结论写入项目常青记忆…');
  const streamId = `d_${Date.now()}`;
  activeStreamId = streamId;
  setStreamingUI(true);
  let acc = '';

  streamCallbacks = {
    onToken: (t) => { acc += t; updateAssistantCard(card, acc); },
    onDone: async (evt) => {
      const text = (evt.text || acc || '').trim();
      if (text) {
        await api.appendMemory(activeProject, text);
        updateAssistantCard(card, `✅ 已沉淀写入 \`projects/${activeProject}/memory.md\`：\n\n${text}`);
        showToast('✅ 已沉淀到项目常青记忆');
      }
      finishStream();
    },
    onAbort: () => finishStream(),
    onError: (msg) => { card.classList.add('msg-error'); updateAssistantCard(card, `❌ 沉淀失败：${msg}`); finishStream(); },
  };

  await api.streamStart({
    streamId,
    channel: 'deep',
    projectName: activeProject,
    useMemory: false,
    systemPrompt: '你是个人知识管理专家，只提炼跨会议可复用的核心结论、关键口径和被否决的雷区，输出 3~5 条极简 Markdown 列表。',
    messages: [{ role: 'user', content: `标题：${$('meetingTitle').value}\n转写：\n${raw.slice(-14000)}` }],
  });
}

// ==================== Persistence & Modals ====================

async function saveCurrentMeeting(showNotice) {
  const res = await api.saveMeeting(activeProject, {
    filename: currentMeetingFilename,
    title: $('meetingTitle').value.trim() || '线下讨论会',
    goal: $('meetingGoal').value,
    referenceDocs,
    pulseNodes,
    transcript: $('transcriptArea').value,
    qa: chatHistory,
    minutes: generatedMinutes,
  });
  if (res.ok) {
    currentMeetingFilename = res.filename;
    $('saveStatus').textContent = `已存 ${formatNowTime()}`;
    updateMeetingPathHint();
    if (showNotice) showToast(`✅ 已保存到 projects/${activeProject}/meetings/${res.filename}`);
  }
}

async function openMemoryModal() {
  memoryBundle = await api.readMemory(activeProject);
  $('memProjectName').textContent = activeProject;
  $('memExternalDir').value = memoryBundle.externalMemoryDir || '';
  $('memProjectContext').value = memoryBundle.projectContext || '';
  $('memProjectMemory').value = memoryBundle.projectMemory || '';
  $('memGlobalProfile').value = memoryBundle.profile || '';
  $('memSystemPrompt').value = memoryBundle.systemPrompt || '';

  const kWrap = $('knowledgeFilesList');
  if (!memoryBundle.knowledgeFiles?.length) {
    kWrap.innerHTML = '<span class="doc-empty">暂无导入的知识文档（在主界面导入 PDF/Word/PPT 并勾选“纳入项目记忆”后会自动出现）</span>';
  } else {
    kWrap.innerHTML = '';
    memoryBundle.knowledgeFiles.forEach((f) => {
      const row = document.createElement('div');
      row.className = 'file-row clickable';
      row.innerHTML = `<span>📄 ${escapeHtml(f.filename)}</span><span>${(f.size / 1024).toFixed(1)} KB</span>`;
      row.addEventListener('click', () => api.showItemInFolder(f.path));
      kWrap.appendChild(row);
    });
  }

  $('modalMemory').classList.remove('hidden');
}

async function saveMemoryModal() {
  const res = await api.saveMemory(activeProject, {
    externalMemoryDir: $('memExternalDir').value.trim(),
    projectContext: $('memProjectContext').value,
    projectMemory: $('memProjectMemory').value,
    profile: $('memGlobalProfile').value,
    systemPrompt: $('memSystemPrompt').value,
  });
  if (res.ok) {
    memoryBundle = res.memory;
    $('modalMemory').classList.add('hidden');
    showToast('✅ 全部记忆已写入本地 Markdown 文件');
  }
}

async function openInboxModal() {
  const [items, mcp] = await Promise.all([api.listInbox(), api.getMcpConfigSnippet()]);
  renderInboxList(items || []);
  $('mcpSnippetBox').textContent = mcp.jsonText;
  $('modalInbox').classList.remove('hidden');
}

function renderInboxList(items) {
  const wrap = $('inboxList');
  if (!items.length) {
    wrap.innerHTML = '<span class="doc-empty">收件箱为空。可以把以前积累的讯飞听见转写文件批量导入这里，等待每日 MCP 提炼。</span>';
    return;
  }
  wrap.innerHTML = '';
  items.forEach((it) => {
    const row = document.createElement('div');
    row.className = 'file-row';
    row.innerHTML = `
      <span>📄 ${escapeHtml(it.filename)}</span>
      <span class="${it.distilled ? 'pill-done' : 'pill-pending'}">${it.distilled ? '✓ 已提炼' : '待每日提炼'}</span>
    `;
    wrap.appendChild(row);
  });
}

async function openHistoryModal() {
  $('modalHistory').classList.remove('hidden');
  const wrap = $('historyList');
  wrap.textContent = '加载中…';
  const list = await api.listMeetings(activeProject);
  if (!list.length) {
    wrap.innerHTML = '<span class="doc-empty">当前项目暂无历史会议记录。</span>';
    return;
  }
  wrap.innerHTML = '';
  list.forEach((m) => {
    const row = document.createElement('div');
    row.className = 'file-row clickable';
    row.innerHTML = `
      <span>📝 ${escapeHtml(m.filename)}</span>
      <span class="${m.distilled ? 'pill-done' : 'pill-pending'}">${m.distilled ? '已提炼' : '未提炼'} · ${(m.size / 1024).toFixed(1)} KB</span>
    `;
    row.addEventListener('click', async () => {
      const doc = await api.readMeeting(activeProject, m.filename);
      if (doc) {
        currentMeetingFilename = doc.filename;
        $('meetingTitle').value = doc.filename.replace(/\.md$/, '');
        $('transcriptArea').value = doc.content;
        updateWordCount();
        updateMeetingPathHint();
        $('modalHistory').classList.add('hidden');
        showToast(`已载入 ${doc.filename}`);
      }
    });
    wrap.appendChild(row);
  });
}

function openSettingsModal() {
  if (!config) return;
  $('fastProvider').value = config.fastChannel?.provider || 'agy_ultra';
  $('fastModel').value = config.fastChannel?.model || '';
  $('fastEffort').value = config.fastChannel?.effort || 'low';

  $('deepProvider').value = config.deepChannel?.provider || 'agy_ultra';
  $('deepModel').value = config.deepChannel?.model || '';
  $('deepEffort').value = config.deepChannel?.effort || 'medium';

  $('keyGemini').value = config.providers?.gemini?.apiKey || '';
  $('keyClaude').value = config.providers?.claude?.apiKey || '';
  $('keyDeepSeek').value = config.providers?.deepseek?.apiKey || '';
  $('urlLocal').value = config.providers?.local?.baseUrl || 'http://localhost:11434/v1';
  $('modelLocal').value = config.providers?.local?.model || 'qwen2.5:14b';

  $('cfgDataRoot').value = dataRoot;
  $('cfgShortcut').value = config.shortcut || 'Alt+Shift+M';
  $('cfgPulseChars').value = config.pulse?.minNewChars || 260;
  $('settingsTestBox').classList.add('hidden');
  $('modalSettings').classList.remove('hidden');
}

function collectSettingsPatch() {
  return {
    shortcut: $('cfgShortcut').value.trim() || 'Alt+Shift+M',
    fastChannel: {
      provider: $('fastProvider').value,
      model: $('fastModel').value.trim(),
      effort: $('fastEffort').value,
    },
    deepChannel: {
      provider: $('deepProvider').value,
      model: $('deepModel').value.trim(),
      effort: $('deepEffort').value,
    },
    providers: {
      gemini: { apiKey: $('keyGemini').value.trim() },
      claude: { apiKey: $('keyClaude').value.trim() },
      deepseek: { apiKey: $('keyDeepSeek').value.trim() },
      local: {
        baseUrl: $('urlLocal').value.trim() || 'http://localhost:11434/v1',
        model: $('modelLocal').value.trim() || 'qwen2.5:14b',
      },
    },
    pulse: {
      minNewChars: Math.max(120, Number($('cfgPulseChars').value) || 260),
    },
  };
}

async function saveSettingsModal() {
  const res = await api.saveConfig(collectSettingsPatch());
  if (res.ok) {
    config = res.config;
    syncConfigToUI();
    $('modalSettings').classList.add('hidden');
    showToast(
      res.shortcutStatus?.ok
        ? `✅ 设置已保存（全局快捷键：${config.shortcut}）`
        : `✅ 设置已保存（注意：快捷键 ${config.shortcut} 注册失败，可能被其他软件占用）`
    );
  }
}

async function testChannel(channel) {
  const box = $('settingsTestBox');
  box.className = 'test-box';
  box.textContent = `正在测试${channel === 'fast' ? '快思考' : '深思考'}通道…`;
  box.classList.remove('hidden');
  try {
    const res = await api.testConnection({ channel, configPatch: collectSettingsPatch() });
    box.className = 'test-box ok';
    box.textContent = `✅ ${channel === 'fast' ? '快通道' : '深通道'}连接成功 (${res.provider} / ${res.model})：${res.reply}`;
  } catch (err) {
    box.className = 'test-box err';
    box.textContent = `❌ 连接失败：${err.message}`;
  }
}

// ==================== UI Helpers ====================

function renderReferenceDocs() {
  const wrap = $('docChips');
  if (referenceDocs.length === 0) {
    wrap.innerHTML = `<span class="doc-empty">可导入 PDF / Word (.docx) / PPT (.pptx) / 讯飞文档作为底稿，供救场与出大纲联动解读</span>`;
    return;
  }
  wrap.innerHTML = '';
  referenceDocs.forEach((doc, idx) => {
    const chip = document.createElement('span');
    chip.className = 'doc-chip';
    const tag = doc.inKnowledge ? '已入库' : '临时';
    chip.innerHTML = `<span>${escapeHtml(doc.name)} · ${doc.text.length}字 (${tag})</span><button aria-label="移除材料" title="移除">✕</button>`;
    chip.querySelector('button').addEventListener('click', () => {
      referenceDocs.splice(idx, 1);
      renderReferenceDocs();
    });
    wrap.appendChild(chip);
  });
}

function renderEmptyChat() {
  $('chatFeed').innerHTML = `
    <div class="empty-chat" id="emptyChat">
      <div class="empty-chat-emblem" aria-hidden="true">
        <svg class="sf-icon"><use href="#sf-brand"/></svg>
      </div>
      <div class="empty-chat-title">会中军师已待命</div>
      <p>讨论陷入僵局时点击 <strong>会中救场</strong>，多选方向即可获得可直接说出口的破局原话；</p>
      <p>对齐写作方向后点击 <strong>提炼意图 / 出材料</strong>，联动四层记忆生成大纲或移交 Antigravity。</p>
    </div>`;
}

function appendChatCard(role, content) {
  const empty = $('emptyChat');
  if (empty) empty.remove();
  const feed = $('chatFeed');
  const card = document.createElement('div');
  card.className = `msg msg-${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  if (role === 'user') bubble.textContent = content;
  else bubble.innerHTML = renderMarkdown(content);
  card.appendChild(bubble);

  if (role === 'assistant') {
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const left = document.createElement('span');
    left.textContent = `记忆空间 · ${activeProject}`;
    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn-link-xs';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      await api.copyText(card.dataset.raw || bubble.innerText);
      showToast('已复制回答');
    });
    meta.appendChild(left);
    meta.appendChild(copyBtn);
    card.appendChild(meta);
  }

  feed.appendChild(card);
  feed.scrollTop = feed.scrollHeight;
  return card;
}

function updateAssistantCard(card, text, reasoning = '') {
  card.dataset.raw = text;
  const bubble = card.querySelector('.bubble');
  let html = '';
  if (reasoning) {
    html += `<details class="reasoning-box"><summary>思考过程 (${reasoning.length} 字)</summary><div style="white-space:pre-wrap;margin-top:4px;">${escapeHtml(reasoning)}</div></details>`;
  }
  html += renderMarkdown(text);
  bubble.innerHTML = html;
  $('chatFeed').scrollTop = $('chatFeed').scrollHeight;
}

function setStreamingUI(active) {
  $('btnSend').classList.toggle('hidden', active);
  $('btnStop').classList.toggle('hidden', !active);
}

function updateGoalPreview() {
  const v = $('meetingGoal').value.trim();
  $('goalPreview').textContent = v ? v.slice(0, 34) : '点击展开填写（会中 AI 自动携带）';
}

function openPromptBox({ title, label1, placeholder1, showTextarea, label2, onConfirm }) {
  $('promptBoxTitle').textContent = title;
  $('promptBoxLabel1').textContent = label1;
  $('promptBoxInput1').value = '';
  $('promptBoxInput1').placeholder = placeholder1 || '';
  $('promptBoxAreaWrap').classList.toggle('hidden', !showTextarea);
  if (showTextarea) {
    $('promptBoxLabel2').textContent = label2 || '正文';
    $('promptBoxTextarea').value = '';
  }
  promptBoxAction = onConfirm;
  $('modalPromptBox').classList.remove('hidden');
  setTimeout(() => $('promptBoxInput1').focus(), 40);
}

function getWaveContext() {
  const canvas = $('waveCanvas');
  const dpr = window.devicePixelRatio || 1;
  const cssW = 56;
  const cssH = 20;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssW, h: cssH };
}

function drawCapsuleBars(levels, active) {
  const { ctx, w, h } = getWaveContext();
  ctx.clearRect(0, 0, w, h);
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  ctx.fillStyle = active
    ? (dark ? '#ff453a' : '#ff3b30')
    : (dark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(60, 60, 67, 0.24)');

  const count = levels.length;
  const barW = 2.6;
  const gap = (w - barW * count) / Math.max(1, count - 1);
  for (let i = 0; i < count; i++) {
    const barH = Math.max(3, Math.min(h - 2, levels[i] * (h - 2)));
    const x = i * (barW + gap);
    const y = (h - barH) / 2;
    const r = barW / 2;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, barW, barH, r);
    } else {
      ctx.rect(x, y, barW, barH);
    }
    ctx.fill();
  }
}

function startWaveVisualizer(stream) {
  const AC = window.AudioContext || window.webkitAudioContext;
  audioContext = new AC();
  const src = audioContext.createMediaStreamSource(stream);
  analyserNode = audioContext.createAnalyser();
  analyserNode.fftSize = 64;
  src.connect(analyserNode);
  const data = new Uint8Array(analyserNode.frequencyBinCount);
  const draw = () => {
    if (!isRecording) return;
    waveAnimId = requestAnimationFrame(draw);
    analyserNode.getByteFrequencyData(data);
    const levels = [];
    for (let i = 0; i < 10; i++) {
      levels.push(Math.max(0.16, (data[i + 2] || 0) / 255));
    }
    drawCapsuleBars(levels, true);
  };
  draw();
}

function drawIdleWave() {
  const idleProfile = [0.22, 0.34, 0.26, 0.44, 0.30, 0.46, 0.28, 0.38, 0.24, 0.22];
  drawCapsuleBars(idleProfile, false);
}

const waveHistory = new Array(10).fill(0.14);
function drawWaveFromLevel(rms) {
  waveHistory.shift();
  waveHistory.push(Math.max(0.14, Math.min(1, rms * 1.35)));
  drawCapsuleBars(waveHistory, true);
}

function formatNowTime() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const s = String(reader.result || '');
      resolve(s.includes(',') ? s.split(',')[1] : s);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderMarkdown(md) {
  const safe = escapeHtml(md);
  const lines = safe.split('\n');
  let html = '';
  let inUl = false;
  const inline = (t) =>
    t
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (inUl) { html += '</ul>'; inUl = false; }
      continue;
    }
    if (/^[-*•]\s+/.test(line)) {
      if (!inUl) { html += '<ul>'; inUl = true; }
      html += `<li>${inline(line.replace(/^[-*•]\s+/, ''))}</li>`;
    } else if (/^#{1,3}\s+/.test(line)) {
      if (inUl) { html += '</ul>'; inUl = false; }
      html += `<p><strong>${inline(line.replace(/^#{1,3}\s+/, ''))}</strong></p>`;
    } else {
      if (inUl) { html += '</ul>'; inUl = false; }
      html += `<p>${inline(line)}</p>`;
    }
  }
  if (inUl) html += '</ul>';
  return html;
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}
