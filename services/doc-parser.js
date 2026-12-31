// services/doc-parser.js
// Multi-format document & iFlyrec transcript parser:
// Supports .pdf, .docx (Word / 讯飞文档导出), .pptx (PowerPoint), .md, .txt, .srt, .csv

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

let JSZip = null;
let pdfParse = null;

try {
  JSZip = require('jszip');
} catch {
  // Optional until npm install runs
}

try {
  pdfParse = require('pdf-parse');
} catch {
  // Optional until npm install runs
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

async function parseDocx(buffer) {
  if (!JSZip) {
    throw new Error('缺少 jszip 依赖，请先运行 npm install');
  }
  const zip = await JSZip.loadAsync(buffer);
  const xmlFile = zip.file('word/document.xml');
  if (!xmlFile) {
    throw new Error('无法读取 Word 文档正文 (word/document.xml 不存在)');
  }
  const xml = await xmlFile.async('string');

  // Extract paragraph blocks preserving headings, line breaks, and table cell separators
  const paragraphs = xml.split(/<\/w:p>/i);
  const lines = [];
  for (const p of paragraphs) {
    const isHeading = /w:pStyle[^>]+w:val="(?:Heading|标题|1|2|3)/i.test(p);
    const textChunks = [];
    const regex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/gi;
    let m;
    while ((m = regex.exec(p)) !== null) {
      if (m[0].startsWith('<w:tab')) textChunks.push('  ');
      else if (m[0].startsWith('<w:br')) textChunks.push('\n');
      else textChunks.push(decodeXmlEntities(m[1]));
    }
    const line = textChunks.join('').trim();
    if (!line) continue;
    lines.push(isHeading ? `## ${line}` : line);
  }

  return lines.join('\n\n');
}

async function parsePptx(buffer) {
  if (!JSZip) {
    throw new Error('缺少 jszip 依赖，请先运行 npm install');
  }
  const zip = await JSZip.loadAsync(buffer);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/slide(\d+)/i)?.[1] || '0', 10);
      return na - nb;
    });

  if (slideFiles.length === 0) {
    throw new Error('未在 PPTX 中找到幻灯片内容');
  }

  const sections = [];
  for (let i = 0; i < slideFiles.length; i++) {
    const xml = await zip.file(slideFiles[i]).async('string');
    const paras = xml.split(/<\/a:p>/i);
    const slideLines = [];
    for (const p of paras) {
      const texts = [];
      const regex = /<a:t>([\s\S]*?)<\/a:t>/gi;
      let m;
      while ((m = regex.exec(p)) !== null) {
        texts.push(decodeXmlEntities(m[1]));
      }
      const line = texts.join('').trim();
      if (line) slideLines.push(line);
    }
    if (slideLines.length > 0) {
      sections.push(`## Slide ${i + 1}: ${slideLines[0]}\n${slideLines.slice(1).map((l) => `- ${l}`).join('\n')}`);
    }
  }

  return sections.join('\n\n');
}

async function parsePdf(buffer, filePath) {
  if (pdfParse) {
    try {
      const data = await pdfParse(buffer);
      if (data && data.text && data.text.trim()) {
        return data.text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .join('\n');
      }
    } catch {
      // Fallback below
    }
  }

  // Fallback on macOS / Linux if pdftotext is available
  if (filePath && fs.existsSync(filePath)) {
    try {
      const out = execFileSync('pdftotext', [filePath, '-'], { encoding: 'utf-8', timeout: 15000 });
      if (out && out.trim()) return out.trim();
    } catch {
      // Ignore
    }
  }

  throw new Error('PDF 解析失败（如为扫描图片型 PDF，建议先 OCR 或直接复制文字粘贴）');
}

function parseSrtOrTranscript(rawText) {
  // Clean up SRT sequence numbers and millisecond ranges while preserving readable minute timestamps
  const blocks = String(rawText || '').trim().split(/\r?\n\r?\n+/);
  const out = [];
  for (const blk of blocks) {
    const lines = blk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2 && /^\d+$/.test(lines[0]) && /-->/.test(lines[1])) {
      const ts = lines[1].slice(0, 8);
      const body = lines.slice(2).join(' ');
      if (body) out.push(`[${ts}] ${body}`);
    } else {
      out.push(lines.join('\n'));
    }
  }
  return out.join('\n');
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'heic', 'gif', 'bmp', 'tiff', 'tif']);

function findOcrBinary(nativeAsrDir) {
  const candidates = [
    nativeAsrDir ? path.join(nativeAsrDir, 'mac_ocr') : '',
    path.join(__dirname, '..', 'native-asr', 'mac_ocr'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function ocrImageFile(imagePath, nativeAsrDir) {
  if (process.platform !== 'darwin') {
    throw new Error('当前仅支持在 macOS 上离线 OCR 识别图片');
  }
  const ocrBin = findOcrBinary(nativeAsrDir);
  if (!ocrBin) {
    throw new Error('未找到内置 macOS OCR 组件（native-asr/mac_ocr）');
  }
  const { stdout } = await runCommandAsync(ocrBin, [imagePath], { ...process.env }, 60000);
  const text = String(stdout || '').trim();
  if (!text) {
    throw new Error('图片中未识别出可读文字');
  }
  return text;
}

async function parseDocumentFile(filePath, options = {}) {
  const ext = path.extname(filePath).toLowerCase().replace('.', '');
  const baseName = path.basename(filePath, path.extname(filePath));

  let text = '';
  if (IMAGE_EXTS.has(ext)) {
    text = await ocrImageFile(filePath, options.nativeAsrDir);
    return {
      name: path.basename(filePath),
      title: baseName,
      ext: 'image',
      text: text.trim(),
      charCount: text.trim().length,
    };
  }

  const buffer = fs.readFileSync(filePath);

  if (ext === 'docx') {
    text = await parseDocx(buffer);
  } else if (ext === 'pptx') {
    text = await parsePptx(buffer);
  } else if (ext === 'pdf') {
    text = await parsePdf(buffer, filePath);
  } else if (ext === 'srt') {
    text = parseSrtOrTranscript(buffer.toString('utf-8'));
  } else if (ext === 'doc' && process.platform === 'darwin') {
    // macOS built-in textutil handles legacy .doc seamlessly
    text = execFileSync('textutil', ['-convert', 'txt', '-stdout', filePath], {
      encoding: 'utf-8',
      timeout: 15000,
    }).trim();
  } else {
    text = buffer.toString('utf-8').trim();
  }

  return {
    name: path.basename(filePath),
    title: baseName,
    ext: ext || 'txt',
    text: text.trim(),
    charCount: text.trim().length,
  };
}

const CLOUD_DOC_URL_RE = /https?:\/\/[^\s"'<>]*?(?:xfchat\.iflytek\.com|feishu\.cn|larksuite\.com)\/(?:docx|wiki|docs|sheets|base)\/[^\s"'<>]+/i;
const GENERIC_URL_RE = /https?:\/\/[^\s"'<>]+/i;

function extractCloudDocUrl(rawInput) {
  const m = String(rawInput || '').match(CLOUD_DOC_URL_RE);
  return m ? m[0].replace(/[),.;，。；）]+$/, '') : null;
}

function extractAnyUrl(rawInput) {
  const m = String(rawInput || '').match(GENERIC_URL_RE);
  return m ? m[0].replace(/[),.;，。；）]+$/, '') : null;
}

function findIxfCliScript() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'config', 'skills', 'ixf', 'scripts', 'ixf.cjs'),
    path.join(home, '.gemini', 'config', 'plugins', 'claude-memory', 'skills', 'ixf', 'scripts', 'ixf.cjs'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function findReadPyScript() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'config', 'plugins', 'claude-memory', 'skills', '读文档', 'scripts', 'read.py'),
    path.join(home, '.claude', 'skills', '读文档', 'scripts', 'read.py'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function resolveNodeBinary() {
  const home = os.homedir();
  const candidates = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    path.join(home, '.workbuddy', 'binaries', 'node', 'versions', '20.18.0', 'bin', 'node'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return { bin: p, env: { ...process.env } };
  }
  // Electron binary itself supports ELECTRON_RUN_AS_NODE=1
  return { bin: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
}

function runCommandAsync(bin, args, env, timeout = 45000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || '').trim();
        return reject(new Error(detail.slice(0, 400)));
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function fetchWebPage(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,text/plain,application/xhtml+xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const contentType = String(resp.headers.get('content-type') || '');
    const raw = await resp.text();
    if (!/html/i.test(contentType)) {
      const text = raw.trim();
      if (!text) throw new Error('网页返回内容为空');
      return { url, title: new URL(url).hostname, text, charCount: text.length, warnings: [], source: 'web-fetch' };
    }
    const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = decodeXmlEntities((titleMatch ? titleMatch[1] : new URL(url).hostname).replace(/\s+/g, ' ').trim()) || '网页材料';
    const cleaned = raw
      .replace(/<script[\s\S]*?<\/script>/gi, '\n')
      .replace(/<style[\s\S]*?<\/style>/gi, '\n')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '\n')
      .replace(/<(?:header|footer|nav|aside)[\s\S]*?<\/(?:header|footer|nav|aside)>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|br)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    const text = decodeXmlEntities(cleaned)
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => l.length > 0)
      .join('\n');
    if (!text) throw new Error('未能从该网页提取到正文（可能依赖登录后渲染）');
    return { url, title, text, charCount: text.length, warnings: [], source: 'web-fetch' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCloudDocument(rawUrl) {
  const cloudUrl = extractCloudDocUrl(rawUrl);
  const anyUrl = cloudUrl || extractAnyUrl(rawUrl);
  if (!anyUrl) {
    throw new Error('未识别到有效的文档或网页链接');
  }

  // Non-cloud generic web URL
  if (!cloudUrl) {
    return fetchWebPage(anyUrl);
  }

  const url = cloudUrl;
  const isXfchat = /xfchat\.iflytek\.com/i.test(url);
  const isDocOrWiki = /\/(?:docx|wiki|docs)\//i.test(url);
  const ixfScript = findIxfCliScript();
  let primaryErr = null;

  // 1. Prefer official ixf CLI for i讯飞 docx/wiki/docs (fast, direct API, no browser automation needed)
  if (isXfchat && isDocOrWiki && ixfScript) {
    try {
      const { bin, env } = resolveNodeBinary();
      const { stdout } = await runCommandAsync(bin, [ixfScript, 'docs', 'read', url, '--output', 'normalized'], env, 45000);
      const parsed = JSON.parse(stdout);
      if (!parsed.success) {
        throw new Error(parsed.error?.message || parsed.message || 'i讯飞接口返回失败');
      }
      const res = parsed.result || {};
      const title =
        (res.title || res.resources?.[0]?.title || '').trim() ||
        'i讯飞文档';
      const markdown = String(res.markdown || '').trim();
      if (!markdown) {
        throw new Error('文档正文为空（可能仅含图片/表格或当前账号无查看权限）');
      }
      return {
        url,
        title,
        text: markdown,
        charCount: markdown.length,
        warnings: Array.isArray(res.warnings) ? res.warnings : [],
        source: 'ixf-cli',
      };
    } catch (err) {
      primaryErr = err;
    }
  }

  // 2. Fallback to local read.py (handles sheets / feishu / edge-logged-in docs)
  const readPy = findReadPyScript();
  if (readPy) {
    try {
      const { stdout } = await runCommandAsync('/usr/bin/python3', [readPy, url], { ...process.env }, 60000);
      const text = stdout.trim();
      if (text) {
        const titleMatch = text.match(/^#\s+(.+)$/m);
        const title = titleMatch ? titleMatch[1].trim() : '云文档材料';
        return {
          url,
          title,
          text,
          charCount: text.length,
          warnings: [],
          source: 'read.py',
        };
      }
    } catch (err) {
      if (!primaryErr) primaryErr = err;
    }
  }

  throw new Error(
    primaryErr
      ? `抓取 i讯飞文档失败：${primaryErr.message}`
      : '未找到本机 i讯飞读取组件（ixf.cjs），请检查 ~/.gemini/config/skills/ixf/ 配置'
  );
}

module.exports = {
  parseDocumentFile,
  ocrImageFile,
  parseDocx,
  parsePptx,
  parseSrtOrTranscript,
  extractCloudDocUrl,
  extractAnyUrl,
  fetchCloudDocument,
};
