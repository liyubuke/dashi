// services/doc-parser.js
// Multi-format document & iFlyrec transcript parser:
// Supports .pdf, .docx (Word / 讯飞文档导出), .pptx (PowerPoint), .md, .txt, .srt, .csv

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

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

async function parseDocumentFile(filePath) {
  const ext = path.extname(filePath).toLowerCase().replace('.', '');
  const baseName = path.basename(filePath, path.extname(filePath));
  const buffer = fs.readFileSync(filePath);

  let text = '';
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

module.exports = {
  parseDocumentFile,
  parseDocx,
  parsePptx,
  parseSrtOrTranscript,
};
