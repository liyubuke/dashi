// Keep source text local to the renderer. It is never added to a topic's IPC payload.
const topicSources = new WeakMap();

function invalidateEditedTopics() {
  if (!pulseNodes.length) return;
  const text = $('transcriptArea').value;
  let previousEnd = 0;
  const valid = pulseNodes.filter((node) => {
    const source = topicSources.get(node);
    if (!source) return false;
    // Re-anchor only unambiguous matches. Never jump to a guessed passage.
    const start = text.startsWith(source, node.startOffset) ? node.startOffset : text.indexOf(source);
    if (start < previousEnd || (start !== node.startOffset && text.lastIndexOf(source) !== start)) return false;
    node.startOffset = start;
    node.endOffset = start + source.length;
    previousEnd = node.endOffset;
    return true;
  });
  if (valid.length !== pulseNodes.length) {
    pulseNodes = valid;
    renderPulseList();
  }
  lastPulseCheckedOffset = previousEnd;
}

function revealTopicSource(node) {
  if (document.body.classList.contains('privacy-mode')) return;
  if (isMiniMode) return showToast('请切换到大窗查看转写原文');
  const area = $('transcriptArea');
  const { startOffset: start, endOffset: end } = node;
  if (!pulseNodes.includes(node) || end <= start || end > area.value.length ||
      area.value.slice(start, end) !== topicSources.get(node)) {
    invalidateEditedTopics();
    return showToast('转写内容已变更，请刷新会议脉络');
  }

  // Mirror text layout to scroll to the beginning of a wrapped, multi-line selection.
  const mirror = document.createElement('div');
  const style = getComputedStyle(area);
  Object.assign(mirror.style, {
    position: 'fixed', visibility: 'hidden', width: area.clientWidth + 'px',
    padding: style.padding, font: style.font, lineHeight: style.lineHeight,
    whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap,
    wordBreak: style.wordBreak, letterSpacing: style.letterSpacing,
  });
  mirror.textContent = area.value.slice(0, start);
  const cursor = document.createElement('span');
  cursor.textContent = '\u200b';
  mirror.appendChild(cursor);
  document.body.appendChild(mirror);
  const y = cursor.offsetTop;
  mirror.remove();
  area.focus({ preventScroll: true });
  area.setSelectionRange(start, end, 'backward');
  area.scrollTop = Math.max(0, y - 28);
}

async function requestQuickReply() {
  if (switchingMeeting || document.body.classList.contains('privacy-mode') || document.querySelector('.modal-backdrop:not(.hidden)')) return;
  if (activeStreamId) return showToast('请先停止当前回答，或等回答完成');
  if (!$('transcriptArea').value.trim()) return showToast('请先录音或粘贴一段讨论内容');
  $('rescueCard').classList.add('hidden');
  await runStreamingChat(
    '针对最近一个问题或分歧，给我一句可以直接说出口的简短回应。只写建议说法，遵守本场底线，不透露内部信息，不代我做承诺。没有明确事实时先澄清，不编造数据、动机或共识。',
    '帮我回应', true, 'fast'
  );
}

document.addEventListener('DOMContentLoaded', () => {
  renderEmptyChat();
  renderPulseList();
  $('btnToggleGoal').addEventListener('click', () => {
    const expanded = !$('goalBody').classList.contains('hidden');
    $('btnToggleGoal').setAttribute('aria-expanded', String(expanded));
    if (expanded) $('meetingGoal').focus();
  });
  $('btnQuickReply').addEventListener('click', requestQuickReply);
  document.addEventListener('keydown', (event) => {
    if (!event.metaKey || !event.shiftKey || event.altKey || event.ctrlKey ||
        (event.code !== 'KeyJ' && event.key.toLowerCase() !== 'j') || event.isComposing || event.repeat) return;
    event.preventDefault();
    requestQuickReply();
  });
});
