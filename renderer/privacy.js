// Presentation mode only changes what is visible in this window. Keep live
// capture, analysis, save operations and unsent drafts intact across toggles.
(() => {
  const button = document.getElementById('btnPrivacy');
  const body = document.body;
  const notice = document.createElement('section');
  notice.className = 'privacy-notice';
  notice.setAttribute('role', 'status');
  notice.innerHTML = `
    <strong>演示模式</strong>
    <span>军师与资料已隐藏，录音和分析设置不变。</span>
    <label class="checkbox-mini">
      <input type="checkbox" id="showSharedTranscript" />
      仅显示转写全文（含姓名和笔记）
    </label>
    <span>按 ⌘⇧P 恢复显示</span>
    <div class="privacy-warning" role="alert"></div>
  `;
  document.querySelector('.workspace').before(notice);
  const warning = notice.querySelector('.privacy-warning');
  const share = notice.querySelector('#showSharedTranscript');
  // Never reveal the transcript just because the user expands a floating window.
  new MutationObserver(() => {
    if (body.classList.contains('mini-mode')) share.checked = false;
  }).observe(body, { attributes: true, attributeFilter: ['class'] });

  button.setAttribute('aria-pressed', 'false');
  button.setAttribute('aria-keyshortcuts', 'Meta+Shift+P Control+Shift+P');
  const hideLabel = '演示模式，隐藏军师、资料与转写（⌘⇧P）';
  const restoreLabel = '恢复显示军师、目标与弹窗（⌘⇧P）';
  button.title = hideLabel;
  button.setAttribute('aria-label', hideLabel);

  function togglePrivacy() {
    const enabled = body.classList.toggle('privacy-mode');
    share.checked = false;
    button.setAttribute('aria-pressed', String(enabled));
    button.title = enabled ? restoreLabel : hideLabel;
    button.setAttribute('aria-label', button.title);
    document.querySelectorAll(':popover-open').forEach(menu => menu.hidePopover());
    const modal = document.querySelector('.modal-backdrop:not(.hidden) .btn-close');
    (enabled ? button : modal || button).focus({ preventScroll: true });
    warning.textContent = '';
    if (enabled && body.classList.contains('save-failed')) showWarning('save');
    else if (enabled && body.classList.contains('has-asr-warning')) showWarning('asr');
  }

  button.addEventListener('click', togglePrivacy);
  window.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey ||
        (event.code !== 'KeyP' && event.key.toLowerCase() !== 'p')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) togglePrivacy();
  }, true);

  // Never echo an exception here. Raw errors and toasts may include private paths.
  function showWarning(type) {
    warning.textContent = type === 'save'
      ? '保存失败，请在结束共享后检查。'
      : '转写异常，请在结束共享后检查。';
  }
  document.addEventListener('recording-warning', event => {
    if (body.classList.contains('privacy-mode')) showWarning(event.detail);
  });

  // Reuse the same timestamp insertion and autosave path as the transcript pane.
  const marker = document.createElement('button');
  marker.type = 'button';
  marker.className = 'btn-link-xs mini-marker';
  marker.textContent = '标记重点';
  marker.addEventListener('click', () => {
    const target = document.getElementById('btnMarker');
    if (target.disabled) return;
    target.click();
    showToast('已在转写稿中标记重点');
  });
  document.getElementById('btnClearChat').before(marker);
})();
