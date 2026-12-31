// Shared meeting lifecycle. Never carry a transcript, prompt or reply across projects.
let meetingGeneration = 0;
let persistedFilename = '';
let saveQueue = Promise.resolve();
let lastSavedState = '';
let switchingMeeting = false;
let asrWarning = '';

function captureMeeting() {
  return {
    filename: currentMeetingFilename,
    title: $('meetingTitle').value.trim(),
    goal: $('meetingGoal').value,
    referenceDocs: referenceDocs.map(({name, savedPath}) => ({name, savedPath})),
    pulseNodes, transcript: $('transcriptArea').value, qa: chatHistory, minutes: generatedMinutes,
  };
}

function hasMeetingContent() {
  return Boolean($('transcriptArea').value.trim() || $('meetingGoal').value.trim() ||
    referenceDocs.length || chatHistory.length || generatedMinutes || $('meetingTitle').value.trim());
}

function markEdited() {
  if (!document.body.classList.contains('save-failed')) $('saveStatus').textContent = '未保存';
}

function warnTranscription(message) {
  asrWarning = message;
  document.body.classList.add('has-asr-warning');
  $('interimText').textContent = message;
  document.dispatchEvent(new CustomEvent('recording-warning', {detail: 'asr'}));
  showToast(message);
}

async function changeMeeting(action, {stop = false} = {}) {
  if (switchingMeeting || recordingBusy) return false;
  if (activeStreamId) return showToast('请先停止当前回答，或等回答完成');
  if (isRecording && !stop) return showToast('请先停止录音再切换会议或项目');
  switchingMeeting = true;
  const controls = ['btnRecord', 'btnNewMeeting', 'projectSelect', 'btnSaveNow', 'asrEngineSelect'];
  const previous = controls.map(id => $(id).disabled);
  controls.forEach(id => $(id).disabled = true);
  try {
    if (isRecording && !await stopRecording()) return false;
    await saveQueue;
    if (hasMeetingContent() && JSON.stringify(captureMeeting()) !== lastSavedState && !await saveCurrentMeeting(false)) return false;
    return await action();
  } catch (err) {
    showToast('切换失败，请重试。' + err.message);
    return false;
  } finally {
    switchingMeeting = false;
    controls.forEach((id, i) => $(id).disabled = previous[i]);
    $('asrEngineSelect').disabled = isRecording;
    $('projectSelect').value = activeProject;
  }
}

async function resetMeeting(doc = null) {
  meetingGeneration++;
  referenceDocs = [];
  pulseNodes = [];
  chatHistory = [];
  lastPulseCheckedOffset = lastPulseTime = recSeconds = 0;
  lastGeneratedDraft = currentRescueSuggestion = null;
  lastOutlineMeta = { referencedPaths: [], externalMemoryDir: '' };
  pendingMaterialImages = [];
  sessionSpeakers = [];
  asrWarning = '';
  document.body.classList.remove('has-asr-warning','save-failed','has-ended');
  $('recTimer').textContent = '00:00';
  $('saveStatus').textContent = doc ? '已载入' : '仅保存文字';
  $('interimText').textContent = '正在准备转写…';
  for (const id of ['questionInput','rescueExtraInput','outlineExtraHint','outlineCoreIntent','outlineTitle','outlineExclusions','matLinkOrText']) $(id).value = '';
  for (const id of ['rescueCard','outlineConfirmSection','draftResultSection','goalBody']) $(id).classList.add('hidden');
  $('btnToggleGoal').setAttribute('aria-expanded', 'false');
  $('goalChevron').textContent = '▾';
  initMeetingMeta();
  if (doc) {
    $('meetingTitle').value = doc.title || doc.filename.replace(/\.md$/, '');
    currentMeetingFilename = doc.filename;
  }
  // Continuing a historical meeting creates a new file; its original analysis and answers stay intact.
  persistedFilename = '';
  $('transcriptArea').value = doc?.transcript ?? doc?.content ?? '';
  $('meetingGoal').value = doc?.goal || '';
  generatedMinutes = doc?.minutes || '';
  lastSavedState = doc ? JSON.stringify(captureMeeting()) : '';
  renderReferenceDocs();
  renderPulseList();
  renderEmptyChat();
  updateWordCount();
  updateGoalPreview();
  updateMeetingPathHint();
  renderSpeakerBar();
  try {
    const vp = await api.resetVoiceprintSession();
    sessionSpeakers = vp.sessionSpeakers || [];
    savedSpeakers = vp.savedSpeakers || [];
    renderSpeakerBar();
  } catch { showToast('声纹会话未能重置，请检查声纹库'); }
}

function addContextDetails(card, files, transcript, goal, docs) {
  const context = document.createElement('details');
  context.className = 'answer-context';
  const label = document.createElement('summary');
  label.textContent = '查看本次参考范围';
  context.append(label);
  const info = document.createElement('p');
  info.textContent = [
    '以下是提供给 AI 的上下文，具体结论请对照原文核实。',
    goal && '已提供本场目标与底线',
    docs && '已提供补充材料节选',
    files?.length && '记忆文件 · ' + files.join('、'),
  ].filter(Boolean).join('\n');
  context.append(info);
  if (transcript) {
    const quote = document.createElement('blockquote');
    quote.textContent = transcript;
    context.append(quote);
  }
  card.append(context);
}

document.addEventListener('DOMContentLoaded', () => {
  for (const id of ['meetingGoal','meetingTitle','transcriptArea']) $(id).addEventListener('input', markEdited);
  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.code !== 'KeyS' || event.isComposing ||
        document.querySelector('.modal-backdrop:not(.hidden)') || document.body.classList.contains('privacy-mode')) return;
    event.preventDefault();
    if (!switchingMeeting && !recordingBusy) saveCurrentMeeting(true);
  });
});
