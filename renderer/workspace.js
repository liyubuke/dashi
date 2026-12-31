// The engine's technical details stay accessible from its tooltip.
function updateTranscriptionHint() {
  const engine = document.getElementById('asrEngineSelect');
  const isLocal = engine.value === 'local_whisper';
  engine.title = engine.selectedOptions[0]?.title || ({
    mac_native: '使用 macOS 系统语音识别',
    gemini_audio: '音频分段发送至 Gemini 进行转写',
  })[engine.value] || '选择转写方式';
  const speaker = document.getElementById('chkDiarization');
  speaker.disabled = !isLocal;
  speaker.nextElementSibling.textContent = isLocal ? '识别说话人' : '声纹需本地转写';
  speaker.closest('label').title = isLocal && capabilities.voiceprint === false
    ? '未检测到声纹模型，请检查本机 CAM++ 模型'
    : '仅本地 Whisper 转写支持区分说话人，保存声纹向量，不保存录音';
}

document.addEventListener('DOMContentLoaded', () => {
  const selector = document.getElementById('projectSelect');
  // The final menu item opens the existing creation dialog without switching projects.
  selector.addEventListener('change', event => {
    if (selector.value !== '') return;
    event.stopImmediatePropagation();
    selector.value = activeProject;
    document.getElementById('btnNewProject').click();
  }, { capture: true });
  document.getElementById('asrEngineSelect').addEventListener('change', updateTranscriptionHint);

  // Dropped files and material imports must share the same project-memory preference.
  const shelf = document.getElementById('chkAddToKnowledge');
  const dialogLabel = shelf.closest('label').cloneNode(true);
  const dialog = dialogLabel.querySelector('input');
  dialog.id = 'chkMaterialMemory';
  dialog.checked = shelf.checked;
  dialogLabel.title = '此设置只影响之后添加的材料，上传或拖入的文件会立即导入';
  shelf.addEventListener('change', () => { dialog.checked = shelf.checked; });
  dialog.addEventListener('change', () => { shelf.checked = dialog.checked; });
  document.querySelector('#modalMaterials .modal-foot').prepend(dialogLabel);
});
