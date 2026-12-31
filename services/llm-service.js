// services/llm-service.js
// Dual-channel (Fast / Deep) LLM service supporting Antigravity Ultra (agy CLI),
// Gemini API, DeepSeek API, Claude API, Local Ollama, and zero-retention audio transcription.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');

function findExecutable(names, extraPaths = []) {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const defaultMacDirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.antigravity', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    ...extraPaths,
  ];
  const allDirs = [...new Set([...pathDirs, ...defaultMacDirs])];

  for (const name of names) {
    for (const dir of allDirs) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          fs.accessSync(full, fs.constants.X_OK);
          return full;
        }
      } catch {
        // Continue searching
      }
    }
  }
  return null;
}

function detectAgyCli() {
  return findExecutable(['agy']);
}

let cachedAgyModels = null;
let cachedAgyModelsAt = 0;

function fetchAgyModels(force = false) {
  return new Promise((resolve) => {
    if (!force && cachedAgyModels && Date.now() - cachedAgyModelsAt < 60000) {
      return resolve({ ok: true, models: cachedAgyModels, source: 'cache' });
    }
    const agyBin = detectAgyCli();
    if (!agyBin) {
      return resolve({ ok: false, models: [], error: '未检测到本机 agy CLI' });
    }
    execFile(agyBin, ['models'], { env: process.env, timeout: 12000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        return resolve({ ok: false, models: cachedAgyModels || [], error: err.message });
      }
      const models = [];
      const lines = String(stdout || '').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || /^Fetching\b/i.test(trimmed)) continue;
        const parts = trimmed.split(/\t+/);
        if (parts.length >= 2) {
          const id = parts[0].trim();
          const label = parts.slice(1).join(' ').trim();
          if (id && !/\s/.test(id)) models.push({ id, label });
        } else {
          const m = trimmed.match(/^([a-zA-Z0-9._:-]+)\s{2,}(.+)$/);
          if (m) models.push({ id: m[1].trim(), label: m[2].trim() });
        }
      }
      if (models.length > 0) {
        cachedAgyModels = models;
        cachedAgyModelsAt = Date.now();
      }
      resolve({ ok: true, models, source: 'agy' });
    });
  });
}

async function fetchOllamaModels(baseUrl) {
  const cleanBase = String(baseUrl || 'http://localhost:11434/v1')
    .replace(/\/v1\/?$/, '')
    .replace(/\/+$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const resp = await fetch(`${cleanBase}/api/tags`, { signal: ctrl.signal });
    if (!resp.ok) return { ok: false, models: [] };
    const data = await resp.json();
    const list = Array.isArray(data?.models) ? data.models : [];
    return {
      ok: true,
      models: list.map((m) => ({
        id: m.name || m.model,
        label: m.details?.parameter_size ? `${m.name} (${m.details.parameter_size})` : m.name,
      })),
    };
  } catch {
    return { ok: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

async function listAvailableModels(config = {}, force = false) {
  const [agyRes, ollamaRes] = await Promise.all([
    fetchAgyModels(force),
    fetchOllamaModels(config?.providers?.local?.baseUrl),
  ]);

  return {
    agy_ultra: agyRes.models || [],
    agyError: agyRes.ok ? '' : agyRes.error || '',
    local: ollamaRes.models || [],
    localOnline: Boolean(ollamaRes.ok),
    gemini: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash（快）' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro（深）' },
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
    ],
    claude: [
      { id: 'claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5' },
      { id: 'claude-opus-4-1-20250805', label: 'Claude Opus 4.1' },
      { id: 'claude-3-5-haiku-20241022', label: 'Claude 3.5 Haiku' },
    ],
    deepseek: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat (V3)' },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner (R1)' },
    ],
  };
}

function detectPythonWithMlxWhisper() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.meeting-copilot-venv', 'bin', 'python3'),
    path.join(home, 'projects', 'meeting-copilot-desktop', '.venv', 'bin', 'python3'),
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    findExecutable(['python3']),
  ].filter(Boolean);

  for (const py of [...new Set(candidates)]) {
    try {
      if (!fs.existsSync(py)) continue;
      execFileSync(py, ['-c', 'import mlx_whisper'], { timeout: 8000, stdio: 'pipe' });
      return py;
    } catch {
      // Try next python
    }
  }
  return null;
}

function detectLocalWhisper() {
  const py = detectPythonWithMlxWhisper();
  if (py) return py;
  return findExecutable(['mlx_whisper', 'whisper-cli', 'whisper']);
}

function resolveChannelConfig(config, channelName = 'deep') {
  const ch = channelName === 'fast' ? config.fastChannel : config.deepChannel;
  const provider = (ch && ch.provider) || 'agy_ultra';
  const baseProviderCfg = (config.providers && config.providers[provider]) || {};
  return {
    provider,
    apiKey: baseProviderCfg.apiKey || '',
    baseUrl: baseProviderCfg.baseUrl || '',
    model: (ch && ch.model) || baseProviderCfg.model || '',
    effort:
      ch && ch.effort !== undefined
        ? ch.effort
        : baseProviderCfg.effort !== undefined
          ? baseProviderCfg.effort
          : channelName === 'fast'
            ? 'low'
            : 'medium',
  };
}

/**
 * Unified streaming LLM call.
 * @returns {Promise<{ text: string, reasoning: string }>}
 */
async function streamCompletion(channelCfg, systemPrompt, messages, callbacks = {}) {
  const { provider } = channelCfg;
  if (provider === 'agy_ultra') {
    return streamAgyUltra(channelCfg, systemPrompt, messages, callbacks);
  }
  if (provider === 'gemini') {
    return streamGemini(channelCfg, systemPrompt, messages, callbacks);
  }
  if (provider === 'claude') {
    return streamClaude(channelCfg, systemPrompt, messages, callbacks);
  }
  return streamOpenAICompat(channelCfg, systemPrompt, messages, callbacks);
}

/**
 * Convenience non-streaming wrapper that collects full text.
 */
async function completeText(channelCfg, systemPrompt, messages, signal) {
  const res = await streamCompletion(channelCfg, systemPrompt, messages, { signal });
  return res.text;
}

function streamAgyUltra(cfg, systemPrompt, messages, { onToken, signal, cwd }) {
  return new Promise((resolve, reject) => {
    const agyBin = detectAgyCli();
    if (!agyBin) {
      return reject(
        new Error('未在 Mac 上找到 agy 命令。请确认已安装 Antigravity CLI，并在终端运行一次 `agy` 登录你的 Google AI Ultra 账号。')
      );
    }

    const parts = [];
    if (systemPrompt && systemPrompt.trim()) {
      parts.push(`【系统指令与本地记忆背景】\n${systemPrompt.trim()}`);
    }
    if (messages.length > 1) {
      const hist = messages
        .slice(0, -1)
        .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`)
        .join('\n\n');
      parts.push(`【之前对话】\n${hist}`);
    }
    if (messages.length > 0) {
      parts.push(String(messages[messages.length - 1].content || ''));
    }
    const fullPrompt = parts.join('\n\n---\n\n');

    const args = ['-p', fullPrompt, '--output-format', 'stream-json', '--disable-slash-commands'];
    if (cfg.model && cfg.model.trim()) {
      args.push('--model', cfg.model.trim());
    }
    if (cfg.effort && cfg.effort.trim()) {
      args.push('--effort', cfg.effort.trim());
    }

    const proc = spawn(agyBin, args, {
      cwd: cwd || os.homedir(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (signal) {
      if (signal.aborted) {
        proc.kill('SIGTERM');
        return reject(Object.assign(new Error('已停止'), { name: 'AbortError' }));
      }
      signal.addEventListener(
        'abort',
        () => {
          try {
            proc.kill('SIGTERM');
          } catch {}
        },
        { once: true }
      );
    }

    let buf = '';
    let accText = '';
    let fallbackFinal = '';
    let stderrBuf = '';
    let errorFromJson = '';

    function extractDelta(obj) {
      if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
        if (obj.step_update.step_type === 'agent_response' && typeof obj.step_update.text_delta === 'string') {
          return obj.step_update.text_delta;
        }
        return '';
      }
      for (const k of ['text_delta', 'delta', 'chunk']) {
        if (typeof obj[k] === 'string' && obj[k]) return obj[k];
      }
      for (const nested of ['step_update', 'data', 'step', 'agent_response', 'message']) {
        if (obj[nested] && typeof obj[nested] === 'object') {
          const r = extractDelta(obj[nested]);
          if (r) return r;
        }
      }
      return '';
    }

    function extractFinal(obj) {
      if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
        if (typeof obj.result.response === 'string' && obj.result.response.trim()) {
          return obj.result.response;
        }
      }
      for (const k of ['response', 'result', 'text', 'content', 'output']) {
        if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k];
      }
      for (const nested of ['result', 'step_update', 'data', 'step', 'agent_response', 'message']) {
        if (obj[nested] && typeof obj[nested] === 'object') {
          const r = extractFinal(obj[nested]);
          if (r) return r;
        }
      }
      return '';
    }

    function processLine(line) {
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        accText += line + '\n';
        onToken?.(line + '\n');
        return;
      }
      if (obj && typeof obj === 'object') {
        if (
          obj.status === 'error' ||
          obj.error ||
          (obj.result && (String(obj.result.status || '').toLowerCase() === 'error' || obj.result.error))
        ) {
          const ev = obj.error || obj.result?.error || obj.result?.message;
          errorFromJson = typeof ev === 'object' ? ev.message || JSON.stringify(ev) : String(ev || 'agy 执行失败');
          return;
        }
        const delta = extractDelta(obj);
        if (delta) {
          accText += delta;
          onToken?.(delta);
          return;
        }
        const cand = extractFinal(obj);
        if (cand) fallbackFinal = cand;
      }
    }

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) processLine(line);
    });

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf-8');
    });

    proc.on('error', (err) => reject(err));

    proc.on('close', (code) => {
      if (buf.trim()) processLine(buf);
      if (signal && signal.aborted) {
        return reject(Object.assign(new Error('已停止'), { name: 'AbortError' }));
      }
      if (!accText && fallbackFinal) {
        accText = fallbackFinal;
        onToken?.(fallbackFinal);
      }
      if (errorFromJson && !accText) {
        return reject(new Error(`Antigravity Ultra CLI 错误：${errorFromJson}`));
      }
      if (code !== 0 && !accText) {
        return reject(
          new Error(`agy CLI 退出码 ${code}：${stderrBuf.trim().slice(0, 260) || '请先在终端运行 agy 登录 Google AI Ultra 账号'}`)
        );
      }
      resolve({ text: accText, reasoning: '' });
    });
  });
}

async function consumeSSE(resp, onData) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      onData(payload);
    }
  }
}

async function streamGemini(cfg, systemPrompt, messages, { onToken, signal }) {
  const apiKey = (cfg.apiKey || '').trim();
  if (!apiKey) throw new Error('请先在设置中填写 Gemini API Key');
  const base = (cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const model = (cfg.model || 'gemini-2.5-flash').trim();
  const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content || '') }],
      })),
      generationConfig: { temperature: 0.45, maxOutputTokens: 4096 },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Gemini API 失败 (${resp.status}): ${errText.slice(0, 240)}`);
  }

  let acc = '';
  await consumeSSE(resp, (dataStr) => {
    try {
      const json = JSON.parse(dataStr);
      const parts = json?.candidates?.[0]?.content?.parts || [];
      for (const p of parts) {
        if (p.text) {
          acc += p.text;
          onToken?.(p.text);
        }
      }
    } catch {}
  });
  return { text: acc, reasoning: '' };
}

async function streamClaude(cfg, systemPrompt, messages, { onToken, signal }) {
  const apiKey = (cfg.apiKey || '').trim();
  if (!apiKey) throw new Error('请先在设置中填写 Claude API Key');
  const base = (cfg.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
  const url = base.endsWith('/v1/messages') ? base : `${base}/v1/messages`;

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    signal,
    body: JSON.stringify({
      model: (cfg.model || 'claude-sonnet-4-5-20250929').trim(),
      max_tokens: 4096,
      temperature: 0.45,
      system: systemPrompt,
      stream: true,
      messages: messages.map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || ''),
      })),
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Claude API 失败 (${resp.status}): ${errText.slice(0, 240)}`);
  }

  let acc = '';
  await consumeSSE(resp, (dataStr) => {
    try {
      const json = JSON.parse(dataStr);
      if (json?.type === 'content_block_delta' && json.delta?.type === 'text_delta' && json.delta.text) {
        acc += json.delta.text;
        onToken?.(json.delta.text);
      }
    } catch {}
  });
  return { text: acc, reasoning: '' };
}

async function streamOpenAICompat(cfg, systemPrompt, messages, { onToken, onReasoning, signal }) {
  const apiKey = (cfg.apiKey || '').trim();
  if (cfg.provider === 'deepseek' && !apiKey) {
    throw new Error('请先在设置中填写 DeepSeek API Key');
  }
  const defaultBase = cfg.provider === 'deepseek' ? 'https://api.deepseek.com' : 'http://localhost:11434/v1';
  const base = (cfg.baseUrl || defaultBase).replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const resp = await fetch(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: (cfg.model || (cfg.provider === 'deepseek' ? 'deepseek-chat' : 'qwen2.5:14b')).trim(),
      stream: true,
      temperature: 0.45,
      messages: [
        { role: 'system', content: systemPrompt },
        ...messages.map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.content || ''),
        })),
      ],
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`模型 API 失败 (${resp.status}): ${errText.slice(0, 240)}`);
  }

  let acc = '';
  let reasoning = '';
  await consumeSSE(resp, (dataStr) => {
    try {
      const json = JSON.parse(dataStr);
      const delta = json?.choices?.[0]?.delta;
      if (!delta) return;
      if (delta.reasoning_content) {
        reasoning += delta.reasoning_content;
        onReasoning?.(delta.reasoning_content);
      }
      if (delta.content) {
        acc += delta.content;
        onToken?.(delta.content);
      }
    } catch {}
  });
  return { text: acc, reasoning };
}

// Persistent warm M5 mlx-whisper worker (avoids reloading Whisper model on every sentence)
let whisperWorkerProc = null;
let whisperWorkerReady = false;
let whisperReqCounter = 0;
const whisperPending = new Map();

function stopWhisperWorker() {
  if (whisperWorkerProc) {
    try {
      whisperWorkerProc.kill('SIGTERM');
    } catch {}
    whisperWorkerProc = null;
    whisperWorkerReady = false;
  }
  for (const [, p] of whisperPending) {
    p.reject(new Error('Whisper 转写服务已停止'));
  }
  whisperPending.clear();
}

function ensureWarmWhisperWorker(pythonBin, workerScript) {
  if (whisperWorkerProc && whisperWorkerReady) {
    return Promise.resolve(whisperWorkerProc);
  }
  stopWhisperWorker();

  return new Promise((resolve, reject) => {
    const proc = spawn(pythonBin, [workerScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    whisperWorkerProc = proc;

    let buf = '';
    let settled = false;
    const bootTimeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('启动本机 mlx-whisper 引擎超时'));
      }
    }, 30000);

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        let msg;
        try {
          msg = JSON.parse(t);
        } catch {
          continue;
        }
        if (msg.type === 'ready' && !settled) {
          settled = true;
          whisperWorkerReady = true;
          clearTimeout(bootTimeout);
          resolve(proc);
          continue;
        }
        if (msg.type === 'fatal' && !settled) {
          settled = true;
          clearTimeout(bootTimeout);
          reject(new Error(msg.error || 'mlx-whisper 启动失败'));
          continue;
        }
        if (msg.id && whisperPending.has(msg.id)) {
          const handler = whisperPending.get(msg.id);
          whisperPending.delete(msg.id);
          if (msg.ok) {
            handler.resolve({
              text: msg.text || '',
              embedding: Array.isArray(msg.embedding) ? msg.embedding : null,
              audioSec: Number(msg.audio_sec || 0),
            });
          } else {
            handler.reject(new Error(msg.error || 'mlx-whisper 转写失败'));
          }
        }
      }
    });

    proc.on('close', () => {
      whisperWorkerProc = null;
      whisperWorkerReady = false;
      if (!settled) {
        settled = true;
        clearTimeout(bootTimeout);
        reject(new Error('mlx-whisper 进程意外退出'));
      }
      for (const [, p] of whisperPending) {
        p.reject(new Error('mlx-whisper 进程已关闭'));
      }
      whisperPending.clear();
    });
  });
}

async function runWarmMlxWhisper(pythonBin, workerScript, audioPath, prompt, extractVoiceprint = true) {
  const proc = await ensureWarmWhisperWorker(pythonBin, workerScript);
  const id = String(++whisperReqCounter);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (whisperPending.has(id)) {
        whisperPending.delete(id);
        reject(new Error('mlx-whisper 单句转写超时（首次运行正在下载模型，请稍候约 1 分钟）'));
      }
    }, 120000);
    whisperPending.set(id, {
      resolve: (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    proc.stdin.write(
      JSON.stringify({
        id,
        audio_path: audioPath,
        prompt: prompt || '',
        extract_voiceprint: Boolean(extractVoiceprint),
      }) + '\n'
    );
  });
}

/**
 * Zero-retention audio chunk transcription (deletes temp audio immediately after transcribing).
 */
async function transcribeAudioChunk(config, { audioBase64, mimeType, contextHint, engine, nativeAsrDir, diarization }) {
  const activeEngine = engine || config.asr?.engine || 'gemini_audio';
  if (!audioBase64) return { text: '', embedding: null, audioSec: 0 };

  if (activeEngine === 'local_whisper') {
    const pyBin = detectPythonWithMlxWhisper();
    const workerScript = nativeAsrDir ? path.join(nativeAsrDir, 'mlx_whisper_worker.py') : '';
    const cliCmd = pyBin ? null : detectLocalWhisper();

    if (!pyBin && !cliCmd) {
      throw new Error('未检测到 mlx-whisper，请在终端安装（~/.meeting-copilot-venv）或让本地 agy 一键帮你安装。');
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-asr-'));
    const ext = (mimeType || '').includes('wav') ? '.wav' : '.webm';
    const audioPath = path.join(tmpDir, `slice${ext}`);
    try {
      fs.writeFileSync(audioPath, Buffer.from(audioBase64, 'base64'));
      if (pyBin && workerScript && fs.existsSync(workerScript)) {
        const wantVp = diarization !== undefined ? Boolean(diarization) : config.asr?.diarization !== false;
        return await runWarmMlxWhisper(pyBin, workerScript, audioPath, contextHint || '', wantVp);
      }
      const args = cliCmd.endsWith('mlx_whisper')
        ? [audioPath, '--language', 'zh', '--output-format', 'txt', '--output-dir', tmpDir]
        : [audioPath, '--language', 'Chinese', '--output-format', 'txt', '--output-dir', tmpDir];
      execFileSync(cliCmd, args, { timeout: 90000, stdio: 'pipe' });
      const txtPath = path.join(tmpDir, 'slice.txt');
      const txt = fs.existsSync(txtPath) ? fs.readFileSync(txtPath, 'utf-8').trim() : '';
      return { text: txt, embedding: null, audioSec: 0 };
    } finally {
      // Strictly discard audio immediately — never retain raw audio files
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Gemini multimodal audio transcription
  const gCfg = config.providers?.gemini || {};
  const apiKey = (gCfg.apiKey || '').trim();
  if (!apiKey) {
    throw new Error('Gemini 音频高精度转写需要填写 Gemini API Key（或在顶部切换 M5 本机 Whisper）');
  }
  const base = (gCfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const model = config.asr?.geminiModel || gCfg.model || 'gemini-2.5-flash';
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  let prompt =
    '请把这段会议录音准确转写为带标点的中文（保留英文专有名词）。\n1. 只输出转写文本本身，不加解释或时间戳。\n2. 若无人声请输出空字符串。';
  if (contextHint) {
    prompt += `\n\n最近上下文参考（仅用于术语纠偏，勿重复输出）：\n${String(contextHint).slice(-350)}`;
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType: String(mimeType || 'audio/wav').split(';')[0], data: audioBase64 } },
          ],
        },
      ],
      generationConfig: { temperature: 0.1, maxOutputTokens: 600 },
    }),
  });

  if (!resp.ok) {
    const t = await resp.text().catch(() => '');
    throw new Error(`Gemini 音频转写失败 (${resp.status}): ${t.slice(0, 200)}`);
  }
  const data = await resp.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return {
    text: parts.map((p) => p.text || '').join('').trim(),
    embedding: null,
    audioSec: 0,
  };
}

function parseStrictJson(rawText) {
  const str = String(rawText || '').trim();
  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : str;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  }
  return JSON.parse(candidate);
}

module.exports = {
  detectAgyCli,
  detectLocalWhisper,
  stopWhisperWorker,
  listAvailableModels,
  resolveChannelConfig,
  streamCompletion,
  completeText,
  transcribeAudioChunk,
  parseStrictJson,
};
