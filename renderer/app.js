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
let selectedTargetFormat = 'iflydocs'; // 'iflydocs' | 'md' | 'html' | 'pptx'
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

// Speaker voiceprint state
let sessionSpeakers = [];
let savedSpeakers = [];
let voiceprintStorePath = '';
let renamingSpeaker = null;

// Local models catalog (agy CLI + Ollama + presets)
let localModelsCatalog = null;

document.addEventListener('DOMContentLoaded', async () => {
  initMeetingMeta();
  bindEvents();
  bindIpcEvents();
  await bootstrapApp();
  drawIdleWave();
});

// ==================== Bootstrap & Sync ====================

function buildDefaultMeetingTitle(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())} 线下讨论会`;
}

function ensureMeetingTitle() {
  let title = $('meetingTitle').value.trim();
  if (!title) {
    title = buildDefaultMeetingTitle();
    $('meetingTitle').value = title;
  }
  if (!currentMeetingFilename) {
    currentMeetingFilename = `${title}.md`;
  }
  updateMeetingPathHint();
  return title;
}

function initMeetingMeta() {
  $('meetingTitle').value = '';
  currentMeetingFilename = '';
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
  sessionSpeakers = data.voiceprints?.sessionSpeakers || [];
  savedSpeakers = data.voiceprints?.savedSpeakers || [];
  voiceprintStorePath = data.voiceprints?.storePath || '';
  isMiniMode = Boolean(data.windowState?.isMini);
  isAlwaysOnTop = Boolean(data.windowState?.alwaysOnTop);

  if (data.isFirstRun) {
    $('firstRunPath').textContent = dataRoot;
    $('firstRunBar').classList.remove('hidden');
  }

  renderProjectsDropdown();
  syncConfigToUI();
  renderSpeakerBar();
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
  sel.add(new Option('＋ 新建项目…', ''));
}

function syncConfigToUI() {
  if (!config) return;
  $('asrEngineSelect').value = config.asr?.engine || 'mac_native';
  $('chkAutoPulse').checked = config.pulse?.enabled !== false;
  if ($('chkDiarization')) {
    $('chkDiarization').checked = config.asr?.diarization !== false;
  }

  const wOpt = $('optWhisper');
  wOpt.textContent = capabilities.localWhisper ? '本地转写' : '本地未安装';
  wOpt.title = capabilities.localWhisper ? '使用本机 Whisper 离线转写' : '需要安装 mlx-whisper';
  updateTranscriptionHint();

  const fast = config.fastChannel || {};
  const deep = config.deepChannel || {};
  const needsCli = [fast, deep].some(ch => !ch.provider || ch.provider === 'agy_ultra');
  const pill = $('activeModelPill');
  if (needsCli && !capabilities.agyCli) {
    pill.textContent = '配置 AI 通道';
    pill.title = '未检测到 agy CLI，点击配置模型';
  } else {
    const model = ch => ch.model || ch.provider || 'Ultra';
    pill.textContent = '快速回答 · 深度思考';
    pill.title = `快速回答使用 ${model(fast)}，深度思考使用 ${model(deep)}。点击更改设置`;
  }

  $('btnPinTop').setAttribute('aria-pressed', String(isAlwaysOnTop));
  $('btnPinTop').classList.toggle('active', isAlwaysOnTop);
  $('btnToggleMini').textContent = isMiniMode ? '大窗' : '小窗';
  document.body.classList.toggle('mini-mode', isMiniMode);
}

function updateMeetingPathHint() {
  const hint = $('meetingPathHint');
  hint.textContent = activeProject;
  hint.title = `projects/${activeProject}/meetings/${currentMeetingFilename || ''}`;
  $('projectSelect').title = `当前项目「${activeProject}」，点击切换或新建项目`;
}

// ==================== IPC Push Listeners ====================

function bindIpcEvents() {
  api.onFinishRecording?.(async () => {
    if (finishingRecording) return pendingStop;
    if (recordingBusy || switchingMeeting) {
      showToast('正在处理录音，请稍后再退出');
      return false;
    }
    return isRecording ? stopRecording() : !document.body.classList.contains('save-failed');
  });
  api.onWindowModeChanged(({ isMini, alwaysOnTop }) => {
    isMiniMode = Boolean(isMini);
    isAlwaysOnTop = Boolean(alwaysOnTop);
    syncConfigToUI();
  });

  api.onAsrEvent((evt) => {
    if (!evt || (!isRecording && !(finishingRecording && evt.type === 'final'))) return;
    if (evt.type === 'level') {
      drawWaveFromLevel(Number(evt.rms || 0));
      if (evt.rms > 0.012 && asrWarning.startsWith('未检测到声音')) {
        asrWarning = '';
        document.body.classList.remove('has-asr-warning');
        $('interimText').textContent = '正在监听…';
      }
    } else if (evt.type === 'status') {
      if (evt.message === 'ready') {
        $('interimText').textContent = '正在监听，停顿后自动转写';
      } else if (evt.message?.includes('全为静音')) {
        warnTranscription('未检测到声音，请检查麦克风权限与输入设备');
      } else if (evt.message) {
        $('interimText').textContent = `${evt.message}`;
      }
    } else if (evt.type === 'partial' && evt.text) {
      $('interimText').textContent = `正在说：${evt.text}`;
      $('interimText').classList.add('speaking');
    } else if (evt.type === 'final' && evt.text) {
      appendTranscriptLine(`[${formatNowTime()}] ${evt.text}`);
      $('interimText').textContent = '正在监听…';
      $('interimText').classList.remove('speaking');
    } else if (evt.type === 'error' || evt.type === 'stopped') {
      warnTranscription(evt.message || '系统语音识别意外中断，请检查麦克风后重试');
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
    if (isRecording || switchingMeeting || recordingBusy || activeStreamId || hasMeetingContent()) return showToast('请先结束并新建空白会议，再更换记忆库目录');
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
    e.target.value = activeProject;
    if (!nextProject || nextProject === activeProject) return;
    await changeMeeting(async () => {
      const res = await api.switchProject(nextProject);
      if (!res.ok) return;
      activeProject = nextProject;
      memoryBundle = res.memory;
      await resetMeeting();
      showToast(`已切换至「${activeProject}」`);
    });
  });

  $('btnNewProject').addEventListener('click', () => {
    openPromptBox({
      title: '＋ 新建项目记忆空间',
      label1: '项目名称（例如：产品V2迭代 / Q1客户方案 / 部门周例会）',
      placeholder1: '输入项目名称…',
      showTextarea: false,
      onConfirm: async (name) => {
        if (!name.trim()) return showToast('请输入项目名称');
        await changeMeeting(async () => {
          const res = await api.createProject({ name: name.trim() });
          if (!res.ok) return;
          projects = res.projects;
          activeProject = res.project.name;
          memoryBundle = res.memory;
          renderProjectsDropdown();
          await resetMeeting();
          showToast(`已创建项目「${activeProject}」`);
        });
      },
    });
  });

  // Recording & ASR engine
  $('btnRecord').addEventListener('click', toggleRecording);

  $('asrEngineSelect').addEventListener('change', async (e) => {
    const engine = e.target.value;
    await api.saveConfig({ asr: { engine } });
    if (config) config.asr.engine = engine;
    updateTranscriptionHint();
  });

  // Unified Supplement Materials Modal (Screenshot / Drop / Upload / Links / Text)
  $('btnAddMaterial').addEventListener('click', openMaterialsModal);
  $('btnMatUploadFiles').addEventListener('click', handleMaterialFileUpload);
  $('btnMatCaptureScreen').addEventListener('click', handleMaterialScreenshot);
  $('btnMatPasteClipboardImg').addEventListener('click', handlePasteFromNativeClipboard);
  $('btnMatSubmitLinkOrText').addEventListener('click', handleMaterialSubmitLinkOrText);

  $('matLinkOrText').addEventListener('input', () => {
    const val = $('matLinkOrText').value.trim();
    const cloudUrl = detectCloudDocUrlInText(val);
    const anyUrl = detectAnyUrlInText(val);
    if (cloudUrl && val.length <= cloudUrl.length + 80) {
      setMaterialStatus('info', '🔗 已识别到 i讯飞 / 飞书文档链接，点击「添加材料」将自动抓取标题与全文。');
    } else if (anyUrl && val.length <= anyUrl.length + 80) {
      setMaterialStatus('info', '🌐 已识别到网页链接，点击「添加材料」将自动抓取网页正文。');
    } else if (!val) {
      setMaterialStatus('', '');
    } else {
      setMaterialStatus('ok', `📝 文本框已有内容（共 ${val.length} 字），点击「添加材料」即可挂载。`);
    }
  });

  // Drag & Drop files/images onto the unified Material Composer and left-pane Materials Strip
  const bindDropTarget = (el, mode) => {
    if (!el) return;
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', (e) => {
      if (e.target === el || !el.contains(e.relatedTarget)) {
        el.classList.remove('drag-over');
      }
    });
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('drag-over');
      if (document.body.classList.contains('privacy-mode')) return;
      const files = Array.from(e.dataTransfer?.files || []);
      if (!files.length) return;
      await handleDroppedFiles(files, mode);
    });
  };
  bindDropTarget($('materialDropzone'), 'modal');
  bindDropTarget($('docsDropArea'), 'strip');

  // Global Cmd+V handler while Supplement Materials modal is open (works regardless of focus + supports macOS native clipboard images!)
  document.addEventListener('paste', async (e) => {
    if (document.body.classList.contains('privacy-mode') || $('modalMaterials').classList.contains('hidden')) return;
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
    if (imgItem) {
      e.preventDefault();
      const blob = imgItem.getAsFile();
      if (blob) await ingestImageIntoMaterialBox({ blob, label: '粘贴的截图' });
      return;
    }
    const plainText = e.clipboardData?.getData('text/plain') || '';
    // If clipboard has no plain text (common with macOS WeChat / system screenshots), fall back to Electron native clipboard.readImage()
    if (!plainText.trim()) {
      const nativeImg = await api.readClipboardImage();
      if (nativeImg && nativeImg.ok && nativeImg.base64) {
        e.preventDefault();
        await ingestImageIntoMaterialBox({
          dataUrl: nativeImg.base64,
          filePath: nativeImg.filePath || '',
          label: nativeImg.name || '剪贴板截图',
        });
      }
    }
  });

  // Transcript controls
  $('transcriptArea').addEventListener('input', () => {
    updateWordCount();
    maybeTriggerSemanticPulse(false);
  });

  $('meetingTitle').addEventListener('change', () => {
    const t = $('meetingTitle').value.trim();
    currentMeetingFilename = t ? `${t}.md` : '';
    updateMeetingPathHint();
  });

  $('btnMarker').addEventListener('click', () => {
    appendTranscriptLine(`\n⭐ [${formatNowTime()} 重点标记] `);
    $('transcriptArea').focus();
  });

  $('btnSaveNow').addEventListener('click', () => saveCurrentMeeting(true));
  $('btnPolish').addEventListener('click', polishTranscript);
  $('btnGenMinutes').addEventListener('click', generateMinutes);

  $('btnNewMeeting').addEventListener('click', () => changeMeeting(async () => {
    await resetMeeting();
    showToast('已新建会议');
  }, {stop: true}));

  // Goal toggle
  $('btnToggleGoal').addEventListener('click', () => {
    const hidden = $('goalBody').classList.toggle('hidden');
    $('goalChevron').textContent = hidden ? '▾' : '▴';
  });
  $('meetingGoal').addEventListener('input', () => {
    updateGoalPreview();
    const node = pulseNodes.find(item => !item.closed);
    if (node?.goalProgress) {
      node.goalProgress = '';
      renderPulseList();
    }
  });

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
    if (activeStreamId) return showToast('请先停止当前回答');
    chatHistory = [];
    renderEmptyChat();
  });

  // Voiceprint & Speaker controls
  $('chkDiarization').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    if (config) {
      config.asr = config.asr || {};
      config.asr.diarization = enabled;
    }
    await api.saveConfig({ asr: { diarization: enabled } });
    showToast(enabled ? '✅ 已开启本地声纹说话人识别' : '已关闭说话人识别');
  });
  $('btnOpenVoiceprints').addEventListener('click', openVoiceprintsModal);
  $('btnRevealVoiceprintFile').addEventListener('click', () => {
    if (voiceprintStorePath) api.showItemInFolder(voiceprintStorePath);
  });
  $('btnConfirmRenameSpeaker').addEventListener('click', confirmRenameSpeaker);
  $('renameSpeakerInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      confirmRenameSpeaker();
    }
  });

  // Modals: Memory, Inbox/MCP, History, Settings
  $('btnOpenMemory').addEventListener('click', openMemoryModal);
  $('btnSaveMemory').addEventListener('click', saveMemoryModal);
  $('btnRevealVault').addEventListener('click', () => api.openPath(memoryBundle?.paths?.projectDir || dataRoot));
  $('btnPickExternalDir').addEventListener('click', async () => {
    const res = await api.pickExternalMemoryDir();
    if (!res.canceled) {
      $('memExternalDir').value = res.dirPath;
      syncExternalMemoryPresetSelect(res.dirPath);
    }
  });
  $('memExternalPreset').addEventListener('change', (e) => {
    const v = e.target.value;
    if (v !== '__custom__') {
      $('memExternalDir').value = v;
    }
  });
  $('memExternalDir').addEventListener('input', (e) => {
    syncExternalMemoryPresetSelect(e.target.value.trim());
  });

  $('btnOpenHistory').addEventListener('click', openHistoryModal);
  $('btnSelectTodayMeetings').addEventListener('click', selectTodayMeetingsInHistory);
  $('btnClearMeetingSelection').addEventListener('click', clearMeetingSelectionInHistory);
  $('btnMergeSelectedMeetings').addEventListener('click', mergeSelectedMeetings);

  $('btnOpenSettings').addEventListener('click', openSettingsModal);
  $('activeModelPill').addEventListener('click', openSettingsModal);
  $('btnSaveSettings').addEventListener('click', saveSettingsModal);
  $('btnRefreshModels').addEventListener('click', () => loadLocalModelsIntoSettings(true));
  $('fastProvider').addEventListener('change', () => populateChannelModelSelect('fast', ''));
  $('deepProvider').addEventListener('change', () => populateChannelModelSelect('deep', ''));
  $('fastModelSelect').addEventListener('change', () => handleModelSelectChange('fast'));
  $('deepModelSelect').addEventListener('change', () => handleModelSelectChange('deep'));
  $('btnTestFast').addEventListener('click', () => testChannel('fast'));
  $('btnTestDeep').addEventListener('click', () => testChannel('deep'));
  $('btnChangeDataRoot').addEventListener('click', async () => {
    if (isRecording || switchingMeeting || recordingBusy || activeStreamId || hasMeetingContent()) return showToast('请先结束并新建空白会议，再更换记忆库目录');
    const res = await api.pickDataRoot();
    if (!res.canceled) {
      await bootstrapApp();
      $('cfgDataRoot').value = dataRoot;
      showToast(`✅ 已切换工作记忆库目录至 ${dataRoot}`);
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

  // Prompt Box confirm
  $('btnPromptBoxConfirm').addEventListener('click', async () => {
    const v1 = $('promptBoxInput1').value;
    const v2 = $('promptBoxTextarea').value;
    const btn = $('btnPromptBoxConfirm');
    if (promptBoxAction && promptBoxAction.keepOpenUntilResolved) {
      btn.disabled = true;
      const oldLabel = btn.textContent;
      btn.textContent = '⏳ 处理中…';
      try {
        const shouldClose = await promptBoxAction.fn(v1, v2);
        if (shouldClose !== false) {
          $('modalPromptBox').classList.add('hidden');
        }
      } catch (err) {
        setPromptBoxStatus('err', `❌ 操作失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = oldLabel;
      }
      return;
    }
    $('modalPromptBox').classList.add('hidden');
    if (promptBoxAction) await promptBoxAction.fn(v1, v2);
  });
}

// ==================== Real-Time Recording (Zero Audio File Retention) ====================

let recordingBusy = false;
let finishingRecording = false;
let pendingStop = null;

async function toggleRecording() {
  if (recordingBusy || switchingMeeting) return;
  if (isRecording) return stopRecording();
  recordingBusy = true;
  $('btnRecord').disabled = true;
  $('asrEngineSelect').disabled = true;
  asrWarning = '';
  document.body.classList.remove('has-asr-warning');
  try {
    await startRecording();
  } catch (err) {
    warnTranscription(err.message);
    if (isRecording) await stopRecording();
  } finally {
    if (!finishingRecording) {
      recordingBusy = false;
      $('btnRecord').disabled = false;
      $('asrEngineSelect').disabled = isRecording;
    }
  }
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
      warnTranscription(`麦克风不可用，请检查输入设备和权限。${err.message}`);
      return;
    }
  }

  isRecording = true;
  document.body.classList.remove('has-ended');
  document.body.classList.add('is-recording');
  audioStream?.getAudioTracks().forEach(track => track.addEventListener('ended', () => {
    if (isRecording) {
      warnTranscription('麦克风已断开，请检查输入设备并重新开始录音');
      stopRecording();
    }
  }, {once: true}));
  ensureMeetingTitle();
  $('btnRecord').textContent = '■ 停止录音';
  $('btnRecord').classList.add('recording');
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
      $('interimText').textContent = '正在启动系统转写…';
      await api.startNativeSpeech(config?.asr?.locale || 'zh-CN');
    } catch (err) {
      warnTranscription(err.message);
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
  if (finishingRecording) return false;
  finishingRecording = recordingBusy = true;
  isRecording = false;
  document.body.classList.remove('is-recording');
  document.body.classList.add('is-finishing');
  $('btnRecord').disabled = true;
  $('asrEngineSelect').disabled = true;
  try {
    pendingStop = finishRecording();
    return await pendingStop;
  } finally {
    pendingStop = null;
    api.setRecordingIndicator(false);
    finishingRecording = recordingBusy = false;
    $('btnRecord').disabled = switchingMeeting;
    $('asrEngineSelect').disabled = switchingMeeting;
    $('btnRecord').textContent = '● 开始录音';
    $('interimText').textContent = asrWarning || '录音已停止';
    $('interimText').classList.remove('speaking');
    document.body.classList.remove('is-finishing');
    document.body.classList.add('has-ended');
  }
}

async function finishRecording() {
  chunkLoopActive = false;
  $('btnRecord').textContent = '收尾中';
  $('btnRecord').classList.remove('recording');
  $('liveDot').classList.remove('active');
  $('interimText').textContent = '录音已停止，正在处理最后一段转写…';
  $('interimText').classList.remove('speaking');

  if (recTimerHandle) { clearInterval(recTimerHandle); recTimerHandle = null; }
  if (autoSaveHandle) { clearInterval(autoSaveHandle); autoSaveHandle = null; }
  if (chunkTimer) { clearTimeout(chunkTimer); chunkTimer = null; }

  let drained;
  if (vadFlushFn) {
    try { drained = vadFlushFn(); } catch (err) { warnTranscription(err.message); }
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

  if (!drained) {
    const result = await api.stopNativeSpeech().catch(() => ({ok: false}));
    if (result?.ok === false) warnTranscription('系统转写未正常结束，请核对最后一句');
  }

  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try { mediaRecorder.stop(); } catch {}
  }
  mediaRecorder = null;

  if (waveAnimId) { cancelAnimationFrame(waveAnimId); waveAnimId = null; }
  if (audioContext) { try { await audioContext.close(); } catch {} audioContext = null; }
  if (audioStream) { audioStream.getTracks().forEach((t) => t.stop()); audioStream = null; }
  drawIdleWave();

  // Release the mic immediately, then wait for all queued Whisper/Gemini results.
  await drained;
  if ($('transcriptArea').value.trim()) return saveCurrentMeeting(false);
  return true;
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
  $('interimText').textContent = `${engineLabel} 已就绪，请开始说话`;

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
      $('interimText').textContent = `正在转写…`;
      $('interimText').classList.add('speaking');
      try {
        const res = await api.transcribeChunk({
          audioBase64: wavBase64,
          mimeType: 'audio/wav',
          contextHint: $('transcriptArea').value.slice(-300),
          engine,
          diarization: engine === 'local_whisper' && $('chkDiarization').checked,
        });
        if (Array.isArray(res.sessionSpeakers)) sessionSpeakers = res.sessionSpeakers;
        if (Array.isArray(res.savedSpeakers)) savedSpeakers = res.savedSpeakers;
        if (res.sessionSpeakers || res.savedSpeakers) renderSpeakerBar();
        if (res.ok && res.text && res.text.trim()) {
          const speakerPrefix = res.speaker?.name ? `${res.speaker.name}：` : '';
          appendTranscriptLine(`[${formatNowTime()}] ${speakerPrefix}${res.text.trim()}`);
        }
      } catch (err) {
        warnTranscription(`部分语音转写失败，请核对记录。${err.message}`);
      } finally {
        if (isRecording && !hasSpeech && !asrWarning) {
          $('interimText').textContent = `正在监听…`;
          $('interimText').classList.remove('speaking');
        }
      }
    });
  };

  vadFlushFn = () => { flushSpeech(); return queue; };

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
      if (asrWarning.startsWith('未检测到声音')) {
        asrWarning = '';
        document.body.classList.remove('has-asr-warning');
      }
      if (!hasSpeech) {
        hasSpeech = true;
        speechStartAt = now;
        speechChunks = [...preRoll, input];
        preRoll = [];
        $('interimText').textContent = `正在收音…`;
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
      warnTranscription('未检测到声音，请检查麦克风权限与输入设备');
    }
  }, 5000);
}

function appendTranscriptLine(line) {
  const area = $('transcriptArea');
  const nearBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 70;
  area.value = area.value ? `${area.value}\n${line}` : line;
  if (nearBottom) area.scrollTop = area.scrollHeight;
  markEdited();
  updateWordCount();
  maybeTriggerSemanticPulse(false);
}

function updateWordCount() {
  document.body.classList.toggle('has-transcript', Boolean($('transcriptArea').value.trim()));
  invalidateEditedTopics();
  $('wordCountBadge').textContent = `${$('transcriptArea').value.length} 字`;
}

// ==================== Topic-Based Semantic Pulse Sentinel ====================

async function maybeTriggerSemanticPulse(force) {
  if (switchingMeeting || pulseInFlight) return;
  if (!force && !$('chkAutoPulse').checked) return;

  invalidateEditedTopics();
  const fullText = $('transcriptArea').value;
  const minChars = Number(config?.pulse?.minNewChars || 260);
  const minMs = Number(config?.pulse?.minIntervalSec || 25) * 1000;
  const newChars = fullText.length - lastPulseCheckedOffset;

  if (!force && (newChars < minChars || Date.now() - lastPulseTime < minMs)) return;
  if (fullText.trim().length < 30) {
    if (force) showToast('讨论内容还太少，先说几句或粘贴一段转写再刷新议题');
    return;
  }

  const activeNode = pulseNodes.find((n) => !n.closed) || null;
  const review = !fullText.slice(lastPulseCheckedOffset).trim();
  if (review && !activeNode) {
    if (force) showToast('还没有新的转写内容');
    return;
  }
  pulseInFlight = true;
  const forceBtn = $('btnForcePulse');
  if (forceBtn) {
    forceBtn.disabled = true;
    forceBtn.textContent = '分析中…';
  }
  if (pulseNodes.length === 0) {
    $('pulseList').innerHTML = `<div class="pulse-empty">正在整理最近的讨论…</div>`;
  }
  const generation = meetingGeneration;
  const projectName = activeProject;
  const meetingGoal = $('meetingGoal').value.trim();
  // A manual refresh without new speech must update the current topic in place.
  const chunkStart = Math.max(review ? activeNode.startOffset : lastPulseCheckedOffset, fullText.length - 2600);
  const newChunk = fullText.slice(chunkStart).trim();
  const isCurrent = () => generation === meetingGeneration && activeProject === projectName &&
    $('transcriptArea').value.startsWith(fullText) && meetingGoal === $('meetingGoal').value.trim();

  try {
    const res = await api.pulseCheck({ projectName, activeNode, newTranscriptChunk: newChunk, meetingGoal });
    if (!isCurrent()) {
      if (generation === meetingGeneration) renderPulseList();
      return;
    }
    if (!res?.ok || !res.pulse) throw new Error('未收到分析结果');
    const p = res.pulse;
    const nowOffset = fullText.length;

    if (!activeNode || (!review && (p.action === 'new_topic' || chunkStart > activeNode.endOffset))) {
      if (activeNode) {
        activeNode.closed = true;
        if (p.closedSummary) activeNode.summary = p.closedSummary;
      }
      pulseNodes.push({
        id: `node_${Date.now()}`,
        title: p.title || `议题 ${pulseNodes.length + 1}`,
        status: p.status || 'smooth',
        summary: p.summary || '',
        blindspot: p.blindspot || '',
        closed: false,
        startOffset: chunkStart,
        partial: chunkStart > lastPulseCheckedOffset,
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

    const node = pulseNodes.at(-1);
    topicSources.set(node, fullText.slice(node.startOffset, node.endOffset));
    node.goalProgress = meetingGoal && typeof p.goalProgress === 'string' ? p.goalProgress.trim() : '';
    lastPulseCheckedOffset = nowOffset;
    lastPulseTime = Date.now();
    markEdited();
    renderPulseList();
  } catch (err) {
    if (!isCurrent()) {
      if (generation === meetingGeneration) renderPulseList();
      return;
    }
    lastPulseTime = Date.now();
    if (pulseNodes.length === 0) {
      $('pulseList').innerHTML = `<div class="pulse-empty">暂未生成议题，请刷新重试。${escapeHtml(err.message)}</div>`;
    }
    if (force) showToast(`议题分析失败：${err.message}`);
  } finally {
    pulseInFlight = false;
    if (forceBtn) {
      forceBtn.disabled = false;
      forceBtn.textContent = '刷新';
    }
  }
}

function renderPulseList() {
  const list = $('pulseList');
  $('pulseCountBadge').textContent = `${pulseNodes.length} 个议题`;
  if (!pulseNodes.length) {
    list.innerHTML = '<div class="pulse-empty">有转写后，AI 可整理议题、分歧和待确认事项。</div>';
    return;
  }

  list.replaceChildren();
  const statusMap = { smooth: '推进中', diverging: '讨论发散', stuck: '存在分歧' };
  [...pulseNodes].reverse().forEach((node, revIdx) => {
    const num = pulseNodes.length - revIdx;
    const status = Object.hasOwn(statusMap, node.status) ? node.status : 'smooth';
    const card = document.createElement('article');
    card.className = `pulse-card status-${status}${node.closed ? ' closed' : ''}`;
    card.innerHTML = `
      <div class="pulse-card-top">
        <span class="pulse-card-title">${num} · ${escapeHtml(node.title)}</span>
        <span class="pulse-tag ${status}">${node.closed ? '已结束' : statusMap[status]}</span>
        <button class="topic-source btn-link-xs" title="选中这次分析对应的转写片段">查看原文</button>
      </div>
      <div class="pulse-summary">${node.partial ? 'AI 片段摘要' : 'AI 摘要'} · ${escapeHtml(node.summary || '等待更多讨论')}</div>
      ${node.blindspot ? `<div class="pulse-blindspot">AI 推测 · ${escapeHtml(node.blindspot)}</div>` : ''}
      ${!node.closed && node.goalProgress ? `<div class="goal-progress">目标提醒 · ${escapeHtml(node.goalProgress)}</div>` : ''}
      ${!node.closed && node.stuckAlert ? '<div class="pulse-stuck-tip">可尝试「多选救场」梳理分歧。</div>' : ''}
    `;
    card.addEventListener('click', () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && card.contains(selection.anchorNode)) return;
      revealTopicSource(node);
    });
    list.appendChild(card);
  });
}

// ==================== HERO 1: Two-Step Multi-Select Rescue ====================

async function startRescueStep1() {
  const generation = meetingGeneration;
  const card = $('rescueCard');
  card.classList.remove('hidden');
  $('rescueDiagnosis').textContent = '正在分析最近的讨论…';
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

    if (generation !== meetingGeneration) return;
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
    if (generation !== meetingGeneration) return;
    $('rescueDiagnosis').textContent = `分析失败：${err.message}`;
  }
}

async function confirmRescueStep2() {
  const checked = Array.from(document.querySelectorAll('#rescueOptions input:checked')).map((el) => el.value);
  const extra = $('rescueExtraInput').value.trim();
  if (checked.length === 0 && !extra) {
    return showToast('请至少勾选 1 个支持方向，或在输入框补充一句话');
  }

  $('rescueCard').classList.add('hidden');
  const displayLabel = `回应建议（已选 ${checked.length} 项）${extra ? ` · ${extra}` : ''}`;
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
  btn.disabled = true;
  btn.textContent = isRevision ? '🔄 正在按刚才新讨论修订成稿…' : '⚡ 正在生成初稿，请稍候…';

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
    btn.textContent = '⚡ 现场立刻出初稿（30 秒速出）';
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
      showToast(`✅ 已生成 v${res.version} 成稿：${res.filename}`);
    }
  } catch (err) {
    showToast(`生成成稿失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '⚡ 现场立刻出初稿（30 秒速出）';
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
    addBtn('在浏览器预览 HTML', 'btn-primary', () => api.openPath(draft.filePath));
  } else if (draft.targetFormat === 'md') {
    addBtn('复制 Markdown 源码', 'btn-primary', async () => {
      await api.copyText(draft.previewText);
      showToast('✅ 已复制 Markdown (.md) 源码');
    });
    addBtn('打开 .md 文件', 'btn-secondary', () => api.openPath(draft.filePath));
  } else if (draft.targetFormat === 'iflydocs') {
    addBtn('复制为讯飞文档富文本 (Cmd+V直贴)', 'btn-primary', async () => {
      await api.copyRichMarkdown(draft.previewText);
      showToast('✅ 已复制富文本！打开讯飞文档直接 Cmd+V 即可保留完整标题与表格');
    });
  } else if (draft.targetFormat === 'pptx') {
    addBtn('打开 .pptx (Keynote / PPT)', 'btn-primary', () => api.openPath(draft.filePath));
    addBtn('复制逐页讲稿', 'btn-secondary', async () => {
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
  if (activeStreamId || switchingMeeting) return;
  const q = $('questionInput').value.trim();
  if (!q) return startRescueStep1();
  $('questionInput').value = '';
  await runStreamingChat(q, q, true);
}

async function runStreamingChat(fullQuestion, displayLabel, useMemory, channel = 'deep', minutes = false) {
  if (activeStreamId || switchingMeeting) return showToast('请等待当前操作完成');

  appendChatCard('user', displayLabel);
  const assistantCard = appendChatCard('assistant', '思考中…');
  const recent = minutes ? $('transcriptArea').value : $('transcriptArea').value.slice(-Number(config?.windowSize || 4500));
  const goal = minutes ? '' : $('meetingGoal').value.trim();
  const docsHint = !minutes && referenceDocs.length ? `\n【本场挂载底稿摘要】\n${getCombinedReferenceMaterials().slice(0, 3500)}` : '';

  const userContent = `${goal ? `【本场目标】${goal}\n` : ''}${docsHint}\n【最新实时转写片段】\n${recent || '（暂无转写）'}\n\n【我的需求】\n${fullQuestion}`;

  const messages = [
    ...(minutes ? [] : chatHistory.slice(-4)).flatMap((turn) => [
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
      addContextDetails(assistantCard, evt.contextFiles, recent, goal, docsHint);
      if (minutes && (evt.text || accText || '').trim()) generatedMinutes = finalAns;
      else chatHistory.push({ question: displayLabel, rawQuestion: fullQuestion, answer: finalAns });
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

  try {
    await api.streamStart({
      streamId, channel, projectName: activeProject, useMemory, messages,
      systemPrompt: minutes ? '你负责整理完整会议纪要。只依据本次转写归纳事实，不能用历史材料替代本场决定。会议目标、底线和私人提示不得出现在对外纪要中。' : undefined,
    });
  } catch (err) {
    if (activeStreamId === streamId) streamCallbacks.onError(err.message);
  }
}

function finishStream() {
  activeStreamId = null;
  streamCallbacks = null;
  setStreamingUI(false);
}

async function polishTranscript() {
  if (switchingMeeting || finishingRecording) return;
  const raw = $('transcriptArea').value.trim();
  if (!raw) return showToast('暂无转写内容可校对');
  if (activeStreamId) return;

  const original = $('transcriptArea').value;
  showToast('正在校对转写稿…');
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
        const current = $('transcriptArea').value;
        if (!current.startsWith(original)) {
          finishStream();
          return showToast('校对期间原文已编辑，已保留你的修改，请重新校对');
        }
        $('transcriptArea').value = prefix + finalTxt + current.slice(original.length);
        updateWordCount();
        if (await saveCurrentMeeting(false)) showToast('转写稿已校对并保存');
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
  }).catch(err => { if (activeStreamId === streamId) streamCallbacks.onError(err.message); });
}

async function generateMinutes() {
  const raw = $('transcriptArea').value.trim();
  if (finishingRecording) return showToast('最后一段转写完成后再生成纪要');
  if (!raw) return showToast('暂无转写内容可生成纪要');
  await runStreamingChat(
    '整理为可对外发送的会议纪要，分为已确认结论、分歧与风险、待办清单（事项、负责人、截止时间）。未明确的负责人或期限写待确认，不虚构。重要结论有时间戳时保留时间戳。',
    '生成会后纪要', false, 'deep', true
  );
}

// Serialize automatic and manual saves so a first save claims exactly one filename.
function saveCurrentMeeting(showNotice) {
  const generation = meetingGeneration;
  saveQueue = saveQueue.then(async () => {
    if (generation !== meetingGeneration) return false;
    if (!showNotice && lastSavedState === JSON.stringify(captureMeeting())) return true;
    if (!hasMeetingContent()) {
      if (showNotice) showToast('暂无会议内容可保存');
      return true;
    }
    ensureMeetingTitle();
    const payload = captureMeeting();
    const before = JSON.stringify(payload);
    $('saveStatus').textContent = '保存中…';
    const res = await api.saveMeeting(activeProject, {...payload, createNew: persistedFilename !== payload.filename});
    if (!res?.ok) throw new Error('未写入会议文件');
    if (generation !== meetingGeneration) return false;
    const changed = JSON.stringify(captureMeeting()) !== before;
    persistedFilename = res.filename;
    if (currentMeetingFilename === payload.filename) currentMeetingFilename = res.filename;
    lastSavedState = changed ? '' : JSON.stringify(captureMeeting());
    document.body.classList.remove('save-failed');
    $('saveStatus').textContent = changed ? '有新修改' : `已保存 ${formatNowTime()}`;
    if (changed && switchingMeeting) showToast('保存时内容有更新，请重新切换');
    updateMeetingPathHint();
    if (showNotice) showToast(`已保存到「${activeProject}」 · ${res.filename}`);
    return !changed;
  }).catch(err => {
    document.body.classList.add('save-failed');
    $('saveStatus').textContent = '保存失败，请重试';
    document.dispatchEvent(new CustomEvent('recording-warning', {detail: 'save'}));
    showToast('保存失败，已保留当前内容。' + err.message);
    return false;
  });
  return saveQueue;
}

let discoveredExternalMemoryDirs = [];

function syncExternalMemoryPresetSelect(currentPath) {
  const sel = $('memExternalPreset');
  const statusEl = $('memExternalStatus');
  const val = String(currentPath || '').trim();
  const matched = discoveredExternalMemoryDirs.find((d) => d.path === val);

  if (sel) {
    if (!val) {
      sel.value = '';
    } else if (matched) {
      sel.value = val;
    } else {
      sel.value = '__custom__';
    }
  }

  if (statusEl) {
    if (!val) {
      statusEl.classList.add('hidden');
      statusEl.textContent = '';
    } else if (matched) {
      const countText = matched.mdCount > 0 ? `已关联 ${matched.mdCount} 篇 .md 记忆文件` : '已关联外部规则目录';
      statusEl.textContent = `${matched.label} · ${countText}`;
      statusEl.classList.remove('hidden');
    } else {
      statusEl.textContent = `已选择自定义目录：${val}`;
      statusEl.classList.remove('hidden');
    }
  }
}

async function populateExternalMemoryPresets(currentPath) {
  const sel = $('memExternalPreset');
  if (!sel) return;
  sel.innerHTML = '<option value="">正在扫描本机 Antigravity 记忆库…</option>';
  try {
    discoveredExternalMemoryDirs = (await api.discoverExternalMemoryDirs()) || [];
  } catch {
    discoveredExternalMemoryDirs = [];
  }
  sel.innerHTML = '';
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = discoveredExternalMemoryDirs.length
    ? `不挂载外部目录（已自动发现 ${discoveredExternalMemoryDirs.length} 个本机记忆库）`
    : '不挂载外部目录（未自动探测到，请点右侧选择）';
  sel.appendChild(noneOpt);

  discoveredExternalMemoryDirs.forEach((item) => {
    const opt = document.createElement('option');
    opt.value = item.path;
    const countTag = item.mdCount > 0 ? `${item.mdCount} 篇 .md` : '含规则文件';
    opt.textContent = `${item.label}（${countTag}）`;
    sel.appendChild(opt);
  });

  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = '使用下方自定义路径…';
  sel.appendChild(customOpt);

  syncExternalMemoryPresetSelect(currentPath);
}

async function openMemoryModal() {
  memoryBundle = await api.readMemory(activeProject);
  $('memProjectName').textContent = activeProject;
  $('memExternalDir').value = memoryBundle.externalMemoryDir || '';
  populateExternalMemoryPresets(memoryBundle.externalMemoryDir || '');

  const kWrap = $('knowledgeFilesList');
  if (!memoryBundle.knowledgeFiles?.length) {
    kWrap.innerHTML = '<span class="doc-empty">暂无导入的知识文档（在主界面点击「补充材料」并勾选“纳入项目记忆”后会自动出现）</span>';
  } else {
    kWrap.innerHTML = '';
    memoryBundle.knowledgeFiles.forEach((f) => {
      const row = document.createElement('div');
      row.className = 'file-row clickable';
      row.innerHTML = `<span class="knowledge-file-label"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>${escapeHtml(f.filename)}</span><span>${(f.size / 1024).toFixed(1)} KB</span>`;
      row.addEventListener('click', () => api.showItemInFolder(f.path));
      kWrap.appendChild(row);
    });
  }

  $('modalMemory').classList.remove('hidden');
}

async function saveMemoryModal() {
  const extDir = $('memExternalDir').value.trim();
  const res = await api.saveMemory(activeProject, {
    externalMemoryDir: extDir,
  });
  if (res.ok) {
    memoryBundle = res.memory;
    $('modalMemory').classList.add('hidden');
    showToast(extDir ? '已保存并联动所选记忆库' : '已保存记忆库设置（未挂载外部目录）');
  }
}

let historyMeetingsCache = [];

function updateMergeSelectionUI() {
  const checked = Array.from(document.querySelectorAll('#historyList input.history-chk:checked')).map((el) => el.value);
  const btn = $('btnMergeSelectedMeetings');
  btn.disabled = checked.length < 2;
  btn.textContent = checked.length >= 2 ? `合并选中的 ${checked.length} 场` : '合并为一场';
}

function selectTodayMeetingsInHistory() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const todayPrefix = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  document.querySelectorAll('#historyList input.history-chk').forEach((chk) => {
    const size = Number(chk.dataset.size || 0);
    // Select today's non-trivial meetings (>= 400 bytes)
    chk.checked = chk.value.startsWith(todayPrefix) && size >= 400;
  });
  updateMergeSelectionUI();
}

function clearMeetingSelectionInHistory() {
  document.querySelectorAll('#historyList input.history-chk').forEach((chk) => {
    chk.checked = false;
  });
  updateMergeSelectionUI();
}

async function mergeSelectedMeetings() {
  const checked = Array.from(document.querySelectorAll('#historyList input.history-chk:checked')).map((el) => el.value);
  if (checked.length < 2) {
    showToast('请至少勾选 2 场会议再合并');
    return;
  }
  const mergedTitle = $('mergeTitleInput').value.trim();
  const archiveSources = $('chkArchiveMergedSources').checked;
  const btn = $('btnMergeSelectedMeetings');
  btn.disabled = true;
  btn.textContent = mergedTitle ? '合并中…' : '合并并生成标题…';

  try {
    await changeMeeting(async () => {
      const res = await api.mergeMeetings({
        projectName: activeProject,
        filenames: checked,
        mergedTitle,
        archiveSources,
      });
      if (res.ok) {
        await resetMeeting(res);
        $('mergeTitleInput').value = '';
        $('modalHistory').classList.add('hidden');
        showToast(
          `✅ 已合并 ${res.sourceCount} 场会议${res.autoTitled ? '并自动命名' : ''}为「${res.title}」（共 ${res.charCount} 字）`
        );
      }
    });
  } catch (err) {
    showToast(`合并失败：${err.message}`);
  } finally {
    updateMergeSelectionUI();
  }
}

async function openHistoryModal() {
  $('modalHistory').classList.remove('hidden');
  $('mergeTitleInput').value = '';
  const wrap = $('historyList');
  wrap.textContent = '加载中…';
  const list = await api.listMeetings(activeProject);
  historyMeetingsCache = list || [];
  if (!list.length) {
    wrap.innerHTML = '<span class="doc-empty">当前项目暂无历史会议记录。</span>';
    updateMergeSelectionUI();
    return;
  }
  wrap.innerHTML = '';
  list.forEach((m) => {
    const row = document.createElement('div');
    row.className = 'file-row clickable';
    row.innerHTML = `
      <div class="file-row-left">
        <input type="checkbox" class="history-chk" value="${escapeHtml(m.filename)}" data-size="${m.size || 0}" title="勾选参与合并" />
        <span class="file-row-name" title="点击直接载入该场会议">${escapeHtml(m.filename)}</span>
      </div>
      <span class="meta-count">${(m.size / 1024).toFixed(1)} KB</span>
    `;
    const chk = row.querySelector('input.history-chk');
    chk.addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', updateMergeSelectionUI);

    row.addEventListener('click', () => changeMeeting(async () => {
      const doc = await api.readMeeting(activeProject, m.filename);
      if (!doc) return showToast('这份会议记录已移动或删除');
      await resetMeeting(doc);
      $('modalHistory').classList.add('hidden');
      showToast('已载入历史记录，续录或编辑后另存为新文件');
    }));
    wrap.appendChild(row);
  });
  updateMergeSelectionUI();
}

function populateChannelModelSelect(channel, desiredModel) {
  const provider = $(`${channel}Provider`).value;
  const sel = $(`${channel}ModelSelect`);
  const customInput = $(`${channel}Model`);
  const effortWrap = $(`${channel}EffortWrap`);

  if (effortWrap) {
    effortWrap.classList.toggle('hidden', provider !== 'agy_ultra');
  }

  const catalog = localModelsCatalog || {};
  const list = Array.isArray(catalog[provider]) ? catalog[provider] : [];
  sel.innerHTML = '';

  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  if (provider === 'agy_ultra') {
    defaultOpt.textContent = '自动默认（跟随本机 agy CLI 默认模型）';
  } else if (provider === 'local') {
    defaultOpt.textContent = list.length ? '跟随下方本机 Ollama 默认模型' : '未检测到运行中的 Ollama（可选自定义）';
  } else {
    defaultOpt.textContent = '默认推荐模型';
  }
  sel.appendChild(defaultOpt);

  list.forEach((item) => {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.label && item.label !== item.id ? `${item.label}  [${item.id}]` : item.id;
    sel.appendChild(opt);
  });

  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = '手动输入其他模型 ID…';
  sel.appendChild(customOpt);

  const target = (desiredModel || '').trim();
  if (!target) {
    sel.value = '';
    customInput.value = '';
    customInput.classList.add('hidden');
  } else if (list.some((item) => item.id === target)) {
    sel.value = target;
    customInput.value = target;
    customInput.classList.add('hidden');
  } else {
    sel.value = '__custom__';
    customInput.value = target;
    customInput.classList.remove('hidden');
  }
}

function handleModelSelectChange(channel) {
  const sel = $(`${channel}ModelSelect`);
  const customInput = $(`${channel}Model`);
  const effortSel = $(`${channel}Effort`);

  if (sel.value === '__custom__') {
    customInput.classList.remove('hidden');
    customInput.focus();
  } else {
    customInput.value = sel.value;
    customInput.classList.add('hidden');
    if ($(`${channel}Provider`).value === 'agy_ultra' && /-(low|medium|high|xhigh)$/i.test(sel.value)) {
      effortSel.value = '';
    }
  }
}

async function loadLocalModelsIntoSettings(force = false) {
  const statusEl = $('localModelsStatus');
  const btn = $('btnRefreshModels');
  if (statusEl) statusEl.textContent = '正在探测本机 agy CLI 与 Ollama 可用模型…';
  if (btn) btn.disabled = true;

  const curFastModel = getChannelModelValue('fast');
  const curDeepModel = getChannelModelValue('deep');

  try {
    localModelsCatalog = await api.listModels({ force });
    const agyCount = localModelsCatalog?.agy_ultra?.length || 0;
    const ollamaCount = localModelsCatalog?.local?.length || 0;
    if (statusEl) {
      const parts = [];
      if (agyCount > 0) parts.push(`已读取本机 agy CLI 模型 ${agyCount} 个`);
      else parts.push(localModelsCatalog?.agyError ? `agy 未就绪（${localModelsCatalog.agyError}）` : '未检测到 agy 模型');
      if (ollamaCount > 0) parts.push(`本机 Ollama 模型 ${ollamaCount} 个`);
      statusEl.textContent = parts.join(' · ');
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `读取本机模型失败：${err.message}`;
  } finally {
    if (btn) btn.disabled = false;
    populateChannelModelSelect('fast', curFastModel);
    populateChannelModelSelect('deep', curDeepModel);
  }
}

function getChannelModelValue(channel) {
  const sel = $(`${channel}ModelSelect`);
  const customInput = $(`${channel}Model`);
  if (!sel) return (customInput?.value || '').trim();
  if (sel.value === '__custom__') return (customInput?.value || '').trim();
  return (sel.value || '').trim();
}

function openSettingsModal() {
  if (!config) return;
  $('fastProvider').value = config.fastChannel?.provider || 'agy_ultra';
  $('fastModel').value = config.fastChannel?.model || '';
  $('fastEffort').value = config.fastChannel?.effort !== undefined ? config.fastChannel.effort : 'low';

  $('deepProvider').value = config.deepChannel?.provider || 'agy_ultra';
  $('deepModel').value = config.deepChannel?.model || '';
  $('deepEffort').value = config.deepChannel?.effort !== undefined ? config.deepChannel.effort : 'medium';

  $('keyGemini').value = config.providers?.gemini?.apiKey || '';
  $('keyClaude').value = config.providers?.claude?.apiKey || '';
  $('keyDeepSeek').value = config.providers?.deepseek?.apiKey || '';
  $('urlLocal').value = config.providers?.local?.baseUrl || 'http://localhost:11434/v1';
  $('modelLocal').value = config.providers?.local?.model || 'qwen2.5:14b';

  $('cfgDataRoot').value = dataRoot;
  $('cfgShortcut').value = config.shortcut || 'Alt+Shift+M';
  $('cfgPulseChars').value = config.pulse?.minNewChars || 260;
  $('settingsTestBox').classList.add('hidden');

  populateChannelModelSelect('fast', config.fastChannel?.model || '');
  populateChannelModelSelect('deep', config.deepChannel?.model || '');
  $('modalSettings').classList.remove('hidden');
  loadLocalModelsIntoSettings(false);
}

function collectSettingsPatch() {
  return {
    shortcut: $('cfgShortcut').value.trim() || 'Alt+Shift+M',
    fastChannel: {
      provider: $('fastProvider').value,
      model: getChannelModelValue('fast'),
      effort: $('fastEffort').value,
    },
    deepChannel: {
      provider: $('deepProvider').value,
      model: getChannelModelValue('deep'),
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
  wrap.innerHTML = '';
  referenceDocs.forEach((doc, idx) => {
    const chip = document.createElement('span');
    chip.className = 'doc-chip';
    chip.innerHTML = '<button class="doc-chip-label"></button><button class="remove-doc">×</button>';
    const preview = chip.querySelector('.doc-chip-label');
    preview.textContent = doc.name;
    preview.title = `预览「${doc.name}」 · ${doc.text?.length || 0} 字`;
    preview.addEventListener('click', () => openDocPreviewModal(doc));
    const remove = chip.querySelector('.remove-doc');
    remove.title = `从本场会议移除「${doc.name}」`;
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', () => {
      referenceDocs.splice(idx, 1);
      renderReferenceDocs();
    });
    wrap.appendChild(chip);
  });
}

let pendingMaterialImages = []; // [{ id, dataUrl, label, status, text }]

function renderMaterialImagePreviews() {
  const wrap = $('matImagePreviews');
  if (!wrap) return;
  if (!pendingMaterialImages.length) {
    wrap.classList.add('hidden');
    wrap.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  wrap.innerHTML = '';
  pendingMaterialImages.forEach((item, idx) => {
    const card = document.createElement('div');
    card.className = 'mat-thumb-card';
    card.innerHTML = `
      <img src="${item.dataUrl}" alt="截图预览" />
      <div class="mat-thumb-meta">
        <span class="mat-thumb-name">${escapeHtml(item.label)}</span>
        <span class="mat-thumb-status">${escapeHtml(item.status)}</span>
      </div>
      <button type="button" class="mat-thumb-remove" title="移除缩略图">✕</button>
    `;
    card.querySelector('.mat-thumb-remove').addEventListener('click', () => {
      pendingMaterialImages.splice(idx, 1);
      renderMaterialImagePreviews();
    });
    wrap.appendChild(card);
  });
}

function openMaterialsModal() {
  $('matTitleInput').value = '';
  $('matLinkOrText').value = '';
  pendingMaterialImages = [];
  renderMaterialImagePreviews();
  setMaterialStatus('', '');
  $('modalMaterials').classList.remove('hidden');
  setTimeout(() => $('matLinkOrText').focus(), 40);
}

function appendTextToMaterialBox(text, headerLabel) {
  const area = $('matLinkOrText');
  const cur = area.value.trim();
  const block = headerLabel ? `【${headerLabel}】\n${text.trim()}` : text.trim();
  area.value = cur ? `${cur}\n\n${block}` : block;
  area.scrollTop = area.scrollHeight;
}

async function ingestImageIntoMaterialBox({ blob, dataUrl, filePath, label }) {
  let previewUrl = dataUrl || '';
  let b64Payload = dataUrl || '';
  if (!previewUrl && blob) {
    const rawB64 = await blobToBase64(blob);
    const mime = blob.type || 'image/png';
    previewUrl = `data:${mime};base64,${rawB64}`;
    b64Payload = previewUrl;
  }
  const item = {
    id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    dataUrl: previewUrl,
    label: label || '截图',
    status: '正在 OCR 识字…',
    text: '',
  };
  pendingMaterialImages.push(item);
  renderMaterialImagePreviews();
  setMaterialStatus('info', `⏳ 已放入「${item.label}」，正在离线 OCR 识别图中文字并填入下方文本框…`);

  try {
    const res = await api.ocrImageBase64Doc({
      base64: b64Payload,
      filePath: filePath || '',
      title: $('matTitleInput').value.trim() || item.label,
    });
    if (!res.ok || !res.text) {
      item.status = '未识别出文字';
      renderMaterialImagePreviews();
      setMaterialStatus('err', `⚠️ ${res.error || '图片中未识别出可读文字'}`);
      return;
    }
    item.status = `已识字 ${res.text.length} 字`;
    item.text = res.text;
    renderMaterialImagePreviews();
    if (!$('matTitleInput').value.trim() && res.title) {
      $('matTitleInput').value = res.title;
    }
    appendTextToMaterialBox(res.text, pendingMaterialImages.length > 1 ? item.label : '');
    setMaterialStatus('ok', `✅ 已识别截图文字（共 ${res.text.length} 字）并填入文本框，可直接编辑或点击「添加材料」。`);
  } catch (err) {
    item.status = '识别失败';
    renderMaterialImagePreviews();
    setMaterialStatus('err', `❌ 截图 OCR 失败：${err.message}`);
  }
}

async function handlePasteFromNativeClipboard() {
  setMaterialStatus('info', '⏳ 正在读取系统剪贴板图片…');
  const nativeImg = await api.readClipboardImage();
  if (!nativeImg || !nativeImg.ok || !nativeImg.base64) {
    setMaterialStatus('err', '⚠️ 当前剪贴板中没有检测到图片（请先截图或复制图片后再试）。');
    return;
  }
  await ingestImageIntoMaterialBox({
    dataUrl: nativeImg.base64,
    filePath: nativeImg.filePath || '',
    label: nativeImg.name || '剪贴板截图',
  });
}

function setMaterialStatus(kind, msg) {
  const el = $('matStatusBox');
  if (!el) return;
  if (!msg) {
    el.className = 'mat-status hidden';
    el.textContent = '';
    return;
  }
  el.className = `mat-status ${kind || 'info'}`;
  el.textContent = String(msg).replace(/^[✅❌⚠️⏳🔗🌐📝📸]+\s*/, '');
}

function detectCloudDocUrlInText(text) {
  const m = String(text || '').match(
    /https?:\/\/[^\s"'<>]*?(?:xfchat\.iflytek\.com|feishu\.cn|larksuite\.com)\/(?:docx|wiki|docs|sheets|base)\/[^\s"'<>]+/i
  );
  return m ? m[0].replace(/[),.;，。；）]+$/, '') : null;
}

function detectAnyUrlInText(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
  return m ? m[0].replace(/[),.;，。；）]+$/, '') : null;
}

async function handleMaterialFileUpload() {
  const addToKnowledge = $('chkAddToKnowledge').checked;
  setMaterialStatus('info', '⏳ 正在选择并解析本地文件…');
  try {
    const res = await api.pickAndParseDocs({
      projectName: activeProject,
      addToKnowledge,
      toInbox: false,
    });
    if (res.canceled) {
      setMaterialStatus('', '');
      return;
    }
    if (res.docs?.length) {
      referenceDocs.push(...res.docs);
      renderReferenceDocs();
      if (res.memory) memoryBundle = res.memory;
      const totalChars = res.docs.reduce((s, d) => s + (d.text?.length || 0), 0);
      setMaterialStatus('ok', `✅ 已导入 ${res.docs.length} 份材料（共 ${totalChars} 字），可继续补充或关闭弹窗。`);
      showToast(`✅ 已补充 ${res.docs.length} 份材料（共 ${totalChars} 字）`);
    }
    if (res.errors?.length) {
      setMaterialStatus('err', `⚠️ 部分文件解析失败：${res.errors.join('；')}`);
    }
  } catch (err) {
    setMaterialStatus('err', `❌ 导入失败：${err.message}`);
  }
}

async function handleDroppedFiles(files, mode) {
  const inModal = mode === 'modal' || mode === 'textarea';
  const addToKnowledge = $('chkAddToKnowledge').checked;

  // If images are dropped inside the Materials modal (especially onto the textarea), show thumbnails & fill OCR text into the box!
  if (inModal) {
    const imgFiles = files.filter((f) => (f.type && f.type.startsWith('image/')) || /\.(png|jpe?g|webp|heic|gif|bmp|tiff?)$/i.test(f.name || ''));
    const otherFiles = files.filter((f) => !imgFiles.includes(f));
    for (const imgFile of imgFiles) {
      const fp = api.getPathForFile(imgFile);
      await ingestImageIntoMaterialBox({ blob: imgFile, filePath: fp, label: imgFile.name || '拖入的截图' });
    }
    if (!otherFiles.length) return;
    files = otherFiles;
  }

  const paths = files.map((f) => api.getPathForFile(f)).filter(Boolean);
  if (!paths.length) {
    const msg = '未能获取拖入文件路径，请点击「选择本地文件」上传。';
    if (inModal) setMaterialStatus('err', `❌ ${msg}`);
    else showToast(msg);
    return;
  }
  if (inModal) setMaterialStatus('info', `⏳ 正在解析拖入的 ${paths.length} 个文件…`);
  else showToast(`⏳ 正在解析拖入的 ${paths.length} 个文件…`);

  try {
    const res = await api.parseDocPaths({
      filePaths: paths,
      projectName: activeProject,
      addToKnowledge,
    });
    if (res.docs?.length) {
      referenceDocs.push(...res.docs);
      renderReferenceDocs();
      if (res.memory) memoryBundle = res.memory;
      const totalChars = res.docs.reduce((s, d) => s + (d.text?.length || 0), 0);
      const okMsg = `✅ 已解析拖入的 ${res.docs.length} 份材料（共 ${totalChars} 字）`;
      if (inModal) setMaterialStatus('ok', okMsg);
      showToast(okMsg);
    }
    if (res.errors?.length) {
      const errMsg = `部分文件解析失败：${res.errors.join('；')}`;
      if (inModal) setMaterialStatus('err', `⚠️ ${errMsg}`);
      else showToast(errMsg);
    }
  } catch (err) {
    if (inModal) setMaterialStatus('err', `❌ 解析失败：${err.message}`);
    else showToast(`解析失败：${err.message}`);
  }
}

async function handleMaterialScreenshot() {
  const btn = $('btnMatCaptureScreen');
  btn.disabled = true;
  setMaterialStatus('info', '📸 请在屏幕上拖选截图区域（按 Esc 可取消），截完后自动识字并填入文本框…');
  try {
    const res = await api.captureScreenshotDoc();
    if (res.canceled) {
      setMaterialStatus('', '');
      return;
    }
    if (!res.ok || !res.text) {
      setMaterialStatus('err', `❌ 截图识别失败：${res.error || '未识别到文字'}`);
      return;
    }
    pendingMaterialImages.push({
      id: `shot_${Date.now()}`,
      dataUrl: res.previewDataUrl || '',
      label: res.title || '屏幕截图',
      status: `已识字 ${res.text.length} 字`,
      text: res.text,
    });
    renderMaterialImagePreviews();
    if (!$('matTitleInput').value.trim() && res.title) {
      $('matTitleInput').value = res.title;
    }
    appendTextToMaterialBox(res.text, pendingMaterialImages.length > 1 ? res.title : '');
    setMaterialStatus('ok', `✅ 截图已识别（共 ${res.text.length} 字）并填入下方文本框，可编辑后点「添加材料」。`);
  } catch (err) {
    setMaterialStatus('err', `❌ 截图识别失败：${err.message}`);
  } finally {
    btn.disabled = false;
  }
}

async function handleMaterialSubmitLinkOrText() {
  const rawText = $('matLinkOrText').value.trim();
  if (!rawText) {
    setMaterialStatus('err', '❌ 请粘贴链接或正文，或在上方拖入文件 / 截屏');
    return;
  }
  const btn = $('btnMatSubmitLinkOrText');
  const oldLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = '⏳ 处理中…';

  try {
    let finalTitle = $('matTitleInput').value.trim();
    let finalText = rawText;
    let sourceUrl = '';
    let warnings = [];

    const cloudUrl = detectCloudDocUrlInText(rawText);
    const anyUrl = cloudUrl || detectAnyUrlInText(rawText);
    if (anyUrl && rawText.length <= anyUrl.length + 80) {
      setMaterialStatus('info', cloudUrl ? '⏳ 正在抓取 i讯飞 / 飞书文档全文…' : '⏳ 正在抓取网页正文…');
      const fetched = await api.fetchCloudDoc({ url: anyUrl });
      if (!fetched.ok || !fetched.doc?.text) {
        setMaterialStatus('err', `❌ 链接识别失败：${fetched.error || '未知错误'}`);
        return;
      }
      finalTitle = finalTitle || fetched.doc.title || '链接材料';
      finalText = fetched.doc.text;
      sourceUrl = fetched.doc.url || anyUrl;
      warnings = fetched.doc.warnings || [];
    }

    finalTitle = finalTitle || '补充文字材料';
    const addToKnowledge = $('chkAddToKnowledge').checked;
    let savedPath = '';
    if (addToKnowledge) {
      const r = await api.savePastedKnowledge({
        projectName: activeProject,
        title: finalTitle,
        text: finalText,
        toInbox: false,
      });
      savedPath = r.saved?.path || '';
      if (r.memory) memoryBundle = r.memory;
    }

    referenceDocs.push({
      name: `${finalTitle}.md`,
      title: finalTitle,
      ext: sourceUrl ? 'link' : 'text',
      text: finalText,
      sourceUrl,
      warnings,
      savedPath,
      inKnowledge: addToKnowledge,
    });
    renderReferenceDocs();
    $('modalMaterials').classList.add('hidden');
    const warnTip = warnings.length ? `（含 ${warnings.length} 处嵌入表引用）` : '';
    showToast(`✅ 已补充《${finalTitle}》（共 ${finalText.length} 字）${warnTip}`);
  } catch (err) {
    setMaterialStatus('err', `❌ 处理失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = oldLabel;
  }
}

function setPromptBoxStatus(kind, msg) {
  const el = $('promptBoxStatus');
  if (!el) return;
  if (!msg) {
    el.className = 'test-box hidden mt-8';
    el.textContent = '';
    return;
  }
  el.className = `test-box ${kind || 'info'} mt-8`;
  el.textContent = msg;
}

function openDocPreviewModal(doc) {
  $('docPreviewTitle').textContent = `📄 ${doc.title || doc.name}`;
  const metaParts = [`共 ${doc.text.length} 字`];
  if (doc.inKnowledge) metaParts.push('已纳入本项目记忆');
  if (doc.sourceUrl) metaParts.push(`来源：${doc.sourceUrl}`);
  if (doc.warnings?.length) metaParts.push(`提示：含 ${doc.warnings.length} 处嵌入表格引用`);
  $('docPreviewMeta').textContent = metaParts.join(' · ');
  $('docPreviewBody').textContent = doc.text.slice(0, 30000) + (doc.text.length > 30000 ? '\n\n…（后续内容已截断预览，AI 均完整读取）' : '');
  $('modalDocPreview').classList.remove('hidden');
}

function renderEmptyChat() {
  $('chatFeed').replaceChildren($('emptyChatTemplate').content.cloneNode(true));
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
    left.textContent = `AI 生成 · ${activeProject}`;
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
  const feed = $('chatFeed');
  const follow = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 64;
  let html = '';
  if (reasoning) {
    html += `<details class="reasoning-box"><summary>思考过程 (${reasoning.length}字)</summary><div style="white-space:pre-wrap;margin-top:4px;">${escapeHtml(reasoning)}</div></details>`;
  }
  html += renderMarkdown(text);
  bubble.innerHTML = html;
  if (follow) feed.scrollTop = feed.scrollHeight;
}

function setStreamingUI(active) {
  $('btnClearChat').disabled = active;
  $('btnSend').classList.toggle('hidden', active);
  $('btnStop').classList.toggle('hidden', !active);
}

function updateGoalPreview() {
  const v = $('meetingGoal').value.trim();
  $('goalPreview').textContent = v || '填写后，军师会帮你跟进';
  const current = pulseNodes.find((node) => !node.closed);
  if (current?.goalProgress) {
    current.goalProgress = '';
    renderPulseList();
  }
}

function openPromptBox({ title, label1, placeholder1, showTextarea, label2, keepOpenUntilResolved, onConfirm }) {
  $('promptBoxTitle').textContent = title;
  $('promptBoxLabel1').textContent = label1;
  $('promptBoxInput1').value = '';
  $('promptBoxInput1').placeholder = placeholder1 || '';
  $('promptBoxAreaWrap').classList.toggle('hidden', !showTextarea);
  setPromptBoxStatus('', '');
  if (showTextarea) {
    $('promptBoxLabel2').textContent = label2 || '正文';
    $('promptBoxTextarea').value = '';
  }
  promptBoxAction = { fn: onConfirm, keepOpenUntilResolved: Boolean(keepOpenUntilResolved) };
  $('modalPromptBox').classList.remove('hidden');
  setTimeout(() => $(showTextarea ? 'promptBoxTextarea' : 'promptBoxInput1').focus(), 40);
}

function startWaveVisualizer(stream) {
  const canvas = $('waveCanvas');
  const ctx = canvas.getContext('2d');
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
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const bars = 10;
    const gap = 2.5;
    const w = (canvas.width - gap * (bars - 1)) / bars;
    ctx.fillStyle = '#2563eb';
    for (let i = 0; i < bars; i++) {
      const h = Math.max(3, ((data[i + 2] || 0) / 255) * (canvas.height - 4));
      ctx.fillRect(i * (w + gap), (canvas.height - h) / 2, w, h);
    }
  };
  draw();
}

function drawIdleWave() {
  const canvas = $('waveCanvas');
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const bars = 10;
  const gap = 2.5;
  const w = (canvas.width - gap * (bars - 1)) / bars;
  ctx.fillStyle = '#cbd5e1';
  for (let i = 0; i < bars; i++) ctx.fillRect(i * (w + gap), (canvas.height - 4) / 2, w, 4);
}

const waveHistory = new Array(10).fill(0.08);
function drawWaveFromLevel(rms) {
  const canvas = $('waveCanvas');
  const ctx = canvas.getContext('2d');
  waveHistory.shift();
  waveHistory.push(Math.max(0.08, Math.min(1, rms)));
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const bars = waveHistory.length;
  const gap = 2.5;
  const w = (canvas.width - gap * (bars - 1)) / bars;
  ctx.fillStyle = '#2563eb';
  for (let i = 0; i < bars; i++) {
    const h = Math.max(3, waveHistory[i] * (canvas.height - 4));
    ctx.fillRect(i * (w + gap), (canvas.height - h) / 2, w, h);
  }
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

// ==================== Speaker Voiceprint UI & Renaming ====================

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceSpeakerInTranscript(oldName, newName) {
  if (!oldName || !newName || oldName === newName) return 0;
  const area = $('transcriptArea');
  const lines = area.value.split('\n');
  const pat = new RegExp(`^(\\[\\d{2}:\\d{2}:\\d{2}\\]\\s*)${escapeRegExp(oldName)}([：:])`);
  let count = 0;
  const nextLines = lines.map((line) => {
    if (pat.test(line)) {
      count++;
      return line.replace(pat, `$1${newName}$2`);
    }
    return line;
  });
  if (count > 0) {
    area.value = nextLines.join('\n');
    updateWordCount();
    saveCurrentMeeting(false).catch(() => {});
  }
  return count;
}

function renderSpeakerBar() {
  const wrap = $('speakerChips');
  if (!wrap) return;
  $('btnOpenVoiceprints').title = `已保存 ${savedSpeakers.length} 位同事的声纹，点击管理`;
  wrap.replaceChildren();
  if (!sessionSpeakers?.length) return;
  sessionSpeakers.forEach((spk) => {
    const btn = document.createElement('button');
    btn.className = `speaker-chip${spk.saved ? ' saved' : ''}`;
    btn.title = spk.saved
      ? `${spk.name}（已记住声纹，本场发言 ${spk.utterances || 0} 次）· 点击改名`
      : `${spk.name}（临时编号，本场发言 ${spk.utterances || 0} 次）· 点击改名并永久记住声纹`;
    btn.innerHTML = `
      <span class="speaker-dot" style="background:${escapeHtml(spk.color || '#2563eb')}"></span>
      <span>${escapeHtml(spk.name)}</span>
      <span class="speaker-meta">${spk.saved ? '★' : '✎'}${spk.utterances ? ` ${spk.utterances}` : ''}</span>
    `;
    btn.addEventListener('click', () => openRenameSpeakerModal(spk));
    wrap.appendChild(btn);
  });
}

function openRenameSpeakerModal(spk) {
  renamingSpeaker = spk;
  $('renameSpeakerHint').textContent = spk.saved
    ? `修改「${spk.name}」的姓名（同步更新永久声纹库）。如果输入已有同事姓名，将自动合并声纹。`
    : `为「${spk.name}」命名后，系统会永久记住该声纹，以后开会一开口就能自动认出。`;
  $('renameSpeakerInput').value = spk.saved ? spk.name : '';
  $('renameSpeakerInput').placeholder = `输入「${spk.name}」的真实姓名`;
  $('chkReplaceTranscriptSpeaker').checked = true;

  const quickWrap = $('renameQuickPickWrap');
  const quickList = $('renameQuickPicks');
  const candidates = (savedSpeakers || []).filter((s) => s.id !== spk.id);
  if (candidates.length > 0) {
    quickWrap.classList.remove('hidden');
    quickList.innerHTML = '';
    candidates.forEach((cand) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'speaker-chip saved';
      chip.innerHTML = `<span class="speaker-dot" style="background:${escapeHtml(cand.color || '#2563eb')}"></span><span>${escapeHtml(cand.name)}</span>`;
      chip.addEventListener('click', () => {
        $('renameSpeakerInput').value = cand.name;
        confirmRenameSpeaker();
      });
      quickList.appendChild(chip);
    });
  } else {
    quickWrap.classList.add('hidden');
    quickList.innerHTML = '';
  }

  $('modalRenameSpeaker').classList.remove('hidden');
  setTimeout(() => {
    $('renameSpeakerInput').focus();
    $('renameSpeakerInput').select();
  }, 40);
}

async function confirmRenameSpeaker() {
  if (!renamingSpeaker) return;
  const newName = $('renameSpeakerInput').value.trim();
  if (!newName) {
    showToast('请输入说话人姓名');
    return;
  }
  const replaceTranscript = $('chkReplaceTranscriptSpeaker').checked;
  const spkId = renamingSpeaker.id;

  try {
    const res = await api.renameSpeaker({ speakerId: spkId, newName });
    sessionSpeakers = res.sessionSpeakers || [];
    savedSpeakers = res.savedSpeakers || [];
    renderSpeakerBar();
    if (!$('modalVoiceprints').classList.contains('hidden')) {
      renderVoiceprintsModalBody();
    }
    $('modalRenameSpeaker').classList.add('hidden');
    renamingSpeaker = null;

    let replacedCount = 0;
    if (replaceTranscript && res.oldName && res.oldName !== res.newName) {
      replacedCount = replaceSpeakerInTranscript(res.oldName, res.newName);
    }
    const suffix = replacedCount > 0 ? `，已同步替换本场 ${replacedCount} 条转写` : '';
    const mergeTip = res.merged ? '（已自动合并到同名声纹）' : '（已永久记住声纹）';
    showToast(`✅ 已改名为「${res.newName}」${mergeTip}${suffix}`);
  } catch (err) {
    showToast(`改名失败：${err.message}`);
  }
}

async function openVoiceprintsModal() {
  try {
    const res = await api.listVoiceprints();
    sessionSpeakers = res.sessionSpeakers || [];
    savedSpeakers = res.savedSpeakers || [];
    voiceprintStorePath = res.storePath || voiceprintStorePath;
    renderSpeakerBar();
    renderVoiceprintsModalBody();
    $('modalVoiceprints').classList.remove('hidden');
  } catch (err) {
    showToast(`读取声纹库失败：${err.message}`);
  }
}

function renderVoiceprintsModalBody() {
  $('voiceprintStorePath').textContent = voiceprintStorePath || `${dataRoot}/global/voiceprints.json`;

  const sessEl = $('vpSessionList');
  if (!sessionSpeakers || sessionSpeakers.length === 0) {
    sessEl.innerHTML = '<div class="doc-empty">本场会议尚未识别到说话人（请使用「M5 本机 Whisper」录音）</div>';
  } else {
    sessEl.innerHTML = '';
    sessionSpeakers.forEach((spk) => {
      const row = document.createElement('div');
      row.className = 'vp-row';
      row.innerHTML = `
        <div class="vp-row-info">
          <span class="speaker-dot" style="background:${escapeHtml(spk.color || '#2563eb')}"></span>
          <div>
            <div class="vp-row-name">${escapeHtml(spk.name)} ${spk.saved ? '<span class="pill-done">已记住</span>' : '<span class="pill-pending">临时</span>'}</div>
            <div class="vp-row-sub">本场发言 ${spk.utterances || 0} 次 · 声纹样本 ${spk.sampleCount || 1} 条</div>
          </div>
        </div>
        <div class="vp-row-actions">
          <button class="btn-xs btn-vp-rename">${spk.saved ? '改名' : '命名并记住'}</button>
        </div>
      `;
      row.querySelector('.btn-vp-rename').addEventListener('click', () => openRenameSpeakerModal(spk));
      sessEl.appendChild(row);
    });
  }

  const savedEl = $('vpSavedList');
  if (!savedSpeakers || savedSpeakers.length === 0) {
    savedEl.innerHTML = '<div class="doc-empty">暂无已记住的声纹。录音后点击转写框上方的「说话人1」标签改名，即会自动记住声纹。</div>';
  } else {
    savedEl.innerHTML = '';
    savedSpeakers.forEach((spk) => {
      const seen = spk.lastSeenAt ? spk.lastSeenAt.slice(0, 16).replace('T', ' ') : '—';
      const row = document.createElement('div');
      row.className = 'vp-row';
      row.innerHTML = `
        <div class="vp-row-info">
          <span class="speaker-dot" style="background:${escapeHtml(spk.color || '#2563eb')}"></span>
          <div>
            <div class="vp-row-name">${escapeHtml(spk.name)}</div>
            <div class="vp-row-sub">累计样本 ${spk.sampleCount || 1} 条 · 最近出现 ${escapeHtml(seen)}</div>
          </div>
        </div>
        <div class="vp-row-actions">
          <button class="btn-xs btn-vp-rename">改名 / 合并</button>
          <button class="btn-xs btn-vp-del">删除</button>
        </div>
      `;
      row.querySelector('.btn-vp-rename').addEventListener('click', () => openRenameSpeakerModal(spk));
      row.querySelector('.btn-vp-del').addEventListener('click', async () => {
        try {
          const r = await api.deleteSpeaker(spk.id);
          sessionSpeakers = r.sessionSpeakers || [];
          savedSpeakers = r.savedSpeakers || [];
          renderSpeakerBar();
          renderVoiceprintsModalBody();
          showToast(`已从声纹库删除「${spk.name}」`);
        } catch (err) {
          showToast(`删除失败：${err.message}`);
        }
      });
      savedEl.appendChild(row);
    });
  }
}
