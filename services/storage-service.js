// services/storage-service.js
// Manages custom dataRoot, 3-tier Markdown memory vault, per-project isolation,
// external Antigravity memory folder mounting, and YAML Frontmatter metadata (distilled flag).

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT_POINTER_FILE = path.join(os.homedir(), '.meeting-copilot-desktop.json');
const DEFAULT_DATA_ROOT = path.join(os.homedir(), 'Documents', 'MeetingCopilot');

const DEFAULT_PROFILE_MD = `# 我的全局身份与写作风格

- **角色 / 岗位**：（例如：XX 业务产品负责人 / 部门主管 / 咨询顾问）
- **核心关注指标**：（例如：业务增长、交付节奏、ROI 与风险可控）
- **口头与书面沟通风格**：先给结论再给论据；务实、精炼、少官话、无 AI 腔
- **常见阅读对象偏好**：对上汇报重结论、数据与取舍；对平级协作重分工、边界与时间节点
`;

const DEFAULT_SYSTEM_PROMPT_MD = `你是我的私人“会中实时参谋”。我正在开 3~5 人的线下小会，没有时间读长文，你需要帮我快速理清僵局、发现盲区，并给我能直接开口说出口的话术。

【核心规则】
1. 我会提供：全局人设 + 当前项目背景与常青记忆 + 实时语音转写（口语化、可能有错别字或断句混乱，请自动结合上下文纠偏）。
2. 严禁客套、严禁复述会议内容、严禁写长篇大论。
3. 默认把救场回复控制在 160 字以内，方便我扫一眼立刻开口。
4. 严格按以下三行结构输出：
🎯 **卡点**：（1句话点破当前核心矛盾或分歧）
💡 **建议**：（2-3个极简可执行选项，每条≤20字，标出最推荐的1条）
🗣️ **原话**：（1-2句自然、口语化、无AI味的原话，我看一眼就能直接说出来）
`;

const DEFAULT_PROJECT_CONTEXT_MD = `# 项目背景与关键人

- **项目目标**：（填写该项目的阶段核心目标与上线/交付节点）
- **关键决策人 / 参会人画像**：（例如：老板最在意 ROI 与边界；研发负责人偏保守关注排期）
- **常规汇报框架偏好**：（例如：现状结论 → 核心痛点 → 解决方案 → 排期与风险）
`;

const DEFAULT_PROJECT_MEMORY_MD = `# 常青工作记忆（由每日 MCP 提炼与会后口径沉淀维护）

> 本文件保持高密度精炼（建议 ≤ 3000 字）。旧结论被推翻时直接覆盖更新，而非无脑追加流水账。

## 已对齐的核心口径与共识
- （暂无，会后或每日 MCP 提炼后将自动沉淀在此）

## 历史避坑与已否决方向
- （记录被老板/团队明确否决过的方案或雷区，出大纲时软件会自动触发避坑提醒）
`;

const DEFAULT_CONFIG = {
  shortcut: 'Alt+Shift+M',
  fastChannel: {
    provider: 'agy_ultra',
    model: '',
    effort: 'low',
  },
  deepChannel: {
    provider: 'agy_ultra',
    model: '',
    effort: 'medium',
  },
  providers: {
    agy_ultra: {
      apiKey: '',
      baseUrl: '',
      model: '',
      effort: 'medium',
    },
    gemini: {
      apiKey: '',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
    },
    deepseek: {
      apiKey: '',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
    },
    claude: {
      apiKey: '',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-5-20250929',
    },
    local: {
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5:14b',
    },
  },
  asr: {
    engine: 'mac_native', // 'mac_native' | 'local_whisper' | 'gemini_audio'
    locale: 'zh-CN',
    chunkSeconds: 10,
    geminiModel: 'gemini-2.5-flash',
    diarization: true,
  },
  pulse: {
    enabled: true,
    minNewChars: 260,
    minIntervalSec: 25,
    stuckCharThreshold: 1200,
  },
  windowSize: 4500,
  activeProject: '默认项目',
};

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function getDataRoot() {
  if (process.env.MEETING_COPILOT_ROOT) {
    return path.resolve(process.env.MEETING_COPILOT_ROOT);
  }
  try {
    if (fs.existsSync(ROOT_POINTER_FILE)) {
      const ptr = JSON.parse(fs.readFileSync(ROOT_POINTER_FILE, 'utf-8'));
      if (ptr && ptr.dataRoot && typeof ptr.dataRoot === 'string') {
        return path.resolve(ptr.dataRoot);
      }
    }
  } catch {
    // Fallback to default
  }
  return DEFAULT_DATA_ROOT;
}

function setDataRoot(newRootPath) {
  const resolved = path.resolve(newRootPath);
  ensureDir(resolved);
  fs.writeFileSync(ROOT_POINTER_FILE, JSON.stringify({ dataRoot: resolved }, null, 2), 'utf-8');
  initVault(resolved);
  return resolved;
}

function isFirstRun() {
  return !fs.existsSync(ROOT_POINTER_FILE);
}

function initVault(root = getDataRoot()) {
  ensureDir(root);
  ensureDir(path.join(root, 'global'));
  ensureDir(path.join(root, 'daily'));
  ensureDir(path.join(root, 'inbox'));
  ensureDir(path.join(root, 'projects'));

  const profilePath = path.join(root, 'global', 'profile.md');
  if (!fs.existsSync(profilePath)) {
    fs.writeFileSync(profilePath, DEFAULT_PROFILE_MD, 'utf-8');
  }

  const promptPath = path.join(root, 'global', 'system_prompt.md');
  if (!fs.existsSync(promptPath)) {
    fs.writeFileSync(promptPath, DEFAULT_SYSTEM_PROMPT_MD, 'utf-8');
  }

  const existingProjects = listProjects(root);
  if (existingProjects.length === 0) {
    createProject('默认项目', {}, root);
  }

  return root;
}

function sanitizeName(raw, fallback = '未命名') {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return cleaned || fallback;
}

function formatDate(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${formatDate(d)}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

// ==================== YAML Frontmatter Utilities ====================

function buildFrontmatter(meta) {
  const lines = ['---'];
  for (const [key, val] of Object.entries(meta)) {
    if (val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      const items = val.map((v) => String(v).replace(/[\[\],\n]/g, ' ').trim()).filter(Boolean);
      lines.push(`${key}: [${items.join(', ')}]`);
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      lines.push(`${key}: ${val}`);
    } else {
      lines.push(`${key}: ${String(val).replace(/\r?\n/g, ' ').trim()}`);
    }
  }
  lines.push('---', '');
  return lines.join('\n');
}

function parseFrontmatter(content) {
  const text = String(content || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: text };
  }
  const meta = {};
  const rawLines = match[1].split(/\r?\n/);
  for (const line of rawLines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (val === 'true') val = true;
    else if (val === 'false') val = false;
    else if (/^\[(.*)\]$/.test(val)) {
      val = val
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    meta[key] = val;
  }
  return { meta, body: match[2] };
}

function markFileDistilled(filePath, distilled = true) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf-8');
  const { meta, body } = parseFrontmatter(raw);
  meta.distilled = Boolean(distilled);
  meta.distilled_at = formatDate();
  const updated = buildFrontmatter(meta) + body;
  fs.writeFileSync(filePath, updated, 'utf-8');
  return true;
}

// ==================== Config ====================

function loadConfig(root = getDataRoot()) {
  initVault(root);
  const cfgPath = path.join(root, 'config.json');
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  if (fs.existsSync(cfgPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      if (saved.shortcut) cfg.shortcut = saved.shortcut;
      if (saved.windowSize !== undefined) cfg.windowSize = Number(saved.windowSize);
      if (saved.activeProject) cfg.activeProject = saved.activeProject;
      if (saved.fastChannel) Object.assign(cfg.fastChannel, saved.fastChannel);
      if (saved.deepChannel) Object.assign(cfg.deepChannel, saved.deepChannel);
      if (saved.asr) Object.assign(cfg.asr, saved.asr);
      if (saved.pulse) Object.assign(cfg.pulse, saved.pulse);
      if (saved.providers) {
        for (const [k, v] of Object.entries(saved.providers)) {
          if (cfg.providers[k] && v && typeof v === 'object') {
            Object.assign(cfg.providers[k], v);
          }
        }
      }
    } catch {
      // Ignore corrupt config
    }
  }
  return cfg;
}

function saveConfig(patch, root = getDataRoot()) {
  const cfg = loadConfig(root);
  if (patch.shortcut !== undefined) cfg.shortcut = String(patch.shortcut);
  if (patch.windowSize !== undefined) cfg.windowSize = Number(patch.windowSize);
  if (patch.activeProject !== undefined) cfg.activeProject = String(patch.activeProject);
  if (patch.fastChannel) Object.assign(cfg.fastChannel, patch.fastChannel);
  if (patch.deepChannel) Object.assign(cfg.deepChannel, patch.deepChannel);
  if (patch.asr) Object.assign(cfg.asr, patch.asr);
  if (patch.pulse) Object.assign(cfg.pulse, patch.pulse);
  if (patch.providers) {
    for (const [k, v] of Object.entries(patch.providers)) {
      if (cfg.providers[k] && v && typeof v === 'object') {
        Object.assign(cfg.providers[k], v);
      }
    }
  }
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg, null, 2), 'utf-8');
  return cfg;
}

// ==================== Projects & Memory ====================

function getProjectDir(projectName, root = getDataRoot()) {
  return path.join(root, 'projects', sanitizeName(projectName, '默认项目'));
}

function listProjects(root = getDataRoot()) {
  const projectsDir = path.join(root, 'projects');
  if (!fs.existsSync(projectsDir)) return [];
  return fs
    .readdirSync(projectsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => {
      const pDir = path.join(projectsDir, d.name);
      const metaPath = path.join(pDir, 'project.json');
      let meta = { externalMemoryDir: '' };
      try {
        if (fs.existsSync(metaPath)) meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      } catch {}
      return { name: d.name, path: pDir, ...meta };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

function createProject(projectName, options = {}, root = getDataRoot()) {
  const name = sanitizeName(projectName, '新项目');
  const pDir = getProjectDir(name, root);
  ensureDir(pDir);
  ensureDir(path.join(pDir, 'knowledge'));
  ensureDir(path.join(pDir, 'meetings'));
  ensureDir(path.join(pDir, 'drafts'));
  ensureDir(path.join(pDir, 'tasks'));

  const ctxPath = path.join(pDir, 'context.md');
  if (!fs.existsSync(ctxPath)) {
    fs.writeFileSync(ctxPath, options.context || DEFAULT_PROJECT_CONTEXT_MD, 'utf-8');
  }
  const memPath = path.join(pDir, 'memory.md');
  if (!fs.existsSync(memPath)) {
    fs.writeFileSync(memPath, options.memory || DEFAULT_PROJECT_MEMORY_MD, 'utf-8');
  }
  const metaPath = path.join(pDir, 'project.json');
  if (!fs.existsSync(metaPath)) {
    fs.writeFileSync(
      metaPath,
      JSON.stringify(
        {
          name,
          externalMemoryDir: options.externalMemoryDir || '',
          createdAt: new Date().toISOString(),
        },
        null,
        2
      ),
      'utf-8'
    );
  }
  return { name, path: pDir };
}

function updateProjectMeta(projectName, patch, root = getDataRoot()) {
  const pDir = getProjectDir(projectName, root);
  ensureDir(pDir);
  const metaPath = path.join(pDir, 'project.json');
  let meta = { name: projectName, externalMemoryDir: '' };
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    } catch {}
  }
  Object.assign(meta, patch);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
  return meta;
}

function readMemoryBundle(projectName, root = getDataRoot()) {
  initVault(root);
  const pDir = getProjectDir(projectName, root);
  if (!fs.existsSync(pDir)) {
    createProject(projectName, {}, root);
  }

  const profilePath = path.join(root, 'global', 'profile.md');
  const systemPromptPath = path.join(root, 'global', 'system_prompt.md');
  const contextPath = path.join(pDir, 'context.md');
  const memoryPath = path.join(pDir, 'memory.md');
  const metaPath = path.join(pDir, 'project.json');

  let projectMeta = { externalMemoryDir: '' };
  if (fs.existsSync(metaPath)) {
    try {
      projectMeta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    } catch {}
  }

  // List knowledge files in project
  const knowledgeDir = path.join(pDir, 'knowledge');
  const knowledgeFiles = fs.existsSync(knowledgeDir)
    ? fs
        .readdirSync(knowledgeDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => {
          const full = path.join(knowledgeDir, f);
          const stat = fs.statSync(full);
          return { filename: f, path: full, size: stat.size, updatedAt: stat.mtimeMs };
        })
        .sort((a, b) => b.updatedAt - a.updatedAt)
    : [];

  return {
    dataRoot: root,
    projectName,
    profile: fs.existsSync(profilePath) ? fs.readFileSync(profilePath, 'utf-8') : DEFAULT_PROFILE_MD,
    systemPrompt: fs.existsSync(systemPromptPath) ? fs.readFileSync(systemPromptPath, 'utf-8') : DEFAULT_SYSTEM_PROMPT_MD,
    projectContext: fs.existsSync(contextPath) ? fs.readFileSync(contextPath, 'utf-8') : DEFAULT_PROJECT_CONTEXT_MD,
    projectMemory: fs.existsSync(memoryPath) ? fs.readFileSync(memoryPath, 'utf-8') : DEFAULT_PROJECT_MEMORY_MD,
    externalMemoryDir: projectMeta.externalMemoryDir || '',
    knowledgeFiles,
    paths: {
      profilePath,
      systemPromptPath,
      contextPath,
      memoryPath,
      projectDir: pDir,
    },
  };
}

function saveMemoryBundle(projectName, data, root = getDataRoot()) {
  initVault(root);
  const pDir = getProjectDir(projectName, root);
  if (!fs.existsSync(pDir)) createProject(projectName, {}, root);

  if (data.profile !== undefined) {
    fs.writeFileSync(path.join(root, 'global', 'profile.md'), String(data.profile), 'utf-8');
  }
  if (data.systemPrompt !== undefined) {
    fs.writeFileSync(path.join(root, 'global', 'system_prompt.md'), String(data.systemPrompt), 'utf-8');
  }
  if (data.projectContext !== undefined) {
    fs.writeFileSync(path.join(pDir, 'context.md'), String(data.projectContext), 'utf-8');
  }
  if (data.projectMemory !== undefined) {
    fs.writeFileSync(path.join(pDir, 'memory.md'), String(data.projectMemory), 'utf-8');
  }
  if (data.externalMemoryDir !== undefined) {
    updateProjectMeta(projectName, { externalMemoryDir: String(data.externalMemoryDir).trim() }, root);
  }
  return readMemoryBundle(projectName, root);
}

function appendProjectMemory(projectName, entryText, root = getDataRoot()) {
  const pDir = getProjectDir(projectName, root);
  if (!fs.existsSync(pDir)) createProject(projectName, {}, root);
  const memPath = path.join(pDir, 'memory.md');
  const current = fs.existsSync(memPath) ? fs.readFileSync(memPath, 'utf-8').trimEnd() : '';
  const updated = current ? `${current}\n\n${entryText.trim()}\n` : `${entryText.trim()}\n`;
  fs.writeFileSync(memPath, updated, 'utf-8');
  return updated;
}

function isUnmodifiedDefaultTemplate(content, defaultTemplate) {
  const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim();
  const a = norm(content);
  return !a || a === norm(defaultTemplate);
}

function extractQueryTokens(queryText) {
  const text = String(queryText || '').slice(0, 2000);
  if (!text.trim()) return [];
  const tokens = new Set();
  // English / alphanumeric terms (e.g. Futrix, Pokee, Makuake, ROI, P1)
  const enMatches = text.match(/[A-Za-z][A-Za-z0-9_-]{1,20}/g) || [];
  for (const w of enMatches) {
    const low = w.toLowerCase();
    if (low.length >= 2) tokens.add(low);
  }
  // Chinese 2-4 char chunks from clauses
  const zhRuns = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of zhRuns.slice(0, 40)) {
    if (run.length <= 4) {
      tokens.add(run);
    } else {
      for (let i = 0; i <= run.length - 2 && tokens.size < 60; i += 2) {
        tokens.add(run.slice(i, i + 2));
        if (i + 3 <= run.length) tokens.add(run.slice(i, i + 3));
      }
    }
  }
  return Array.from(tokens).slice(0, 50);
}

/**
 * Compiles memory context for pulse / rescue / chat / outline / handoff:
 * Priority 1: Mounted External Antigravity Memory Directory (smartly ranked by core index + recency + query relevance)
 * Priority 2: Project knowledge docs (knowledge/)
 * Priority 3: Custom local profile/context/memory (skipped if untouched default placeholders)
 */
function assembleFourLayerMemory(projectName, root = getDataRoot(), maxExternalChars = 6000, queryText = '') {
  const bundle = readMemoryBundle(projectName, root);
  const referencedPaths = [];

  // 1. Collect external Antigravity memory folder snippets if mounted (highest priority)
  const externalSnippets = [];
  let extChars = 0;
  const extDir = bundle.externalMemoryDir;
  if (extDir && fs.existsSync(extDir) && fs.statSync(extDir).isDirectory()) {
    try {
      const tokens = extractQueryTokens(queryText);
      const rawFiles = fs
        .readdirSync(extDir, { withFileTypes: true })
        .filter((f) => f.isFile() && /\.(md|txt)$/i.test(f.name) && !f.name.startsWith('.'))
        .map((f) => {
          const full = path.join(extDir, f.name);
          const stat = fs.statSync(full);
          const lowName = f.name.toLowerCase();
          let score = 0;
          let kind = 'normal';
          if (lowName === 'user_role.md') {
            score = 1000;
            kind = 'core';
          } else if (/^(claude|agents)\.md$/i.test(f.name)) {
            score = 960;
            kind = 'core';
          } else if (lowName === 'memory.md') {
            score = 920;
            kind = 'index';
          } else if (/^(memfacts|recfacts)-(people-org|decisions-timeline|products|open-issues|[a-z0-9_-]+-views|misrecognition)/i.test(f.name)) {
            score = 260;
            kind = 'facts';
          } else if (/^(memfacts|recfacts|docfacts)-/i.test(f.name)) {
            score = 180;
            kind = 'facts';
          } else if (/^project_.*org|^feedback_user_/i.test(f.name)) {
            score = 160;
          }

          // Relevance boost by filename match when queryText is present
          if (tokens.length > 0 && kind !== 'core' && kind !== 'index') {
            for (const tk of tokens) {
              if (lowName.includes(tk)) score += 120;
            }
          }

          return { name: f.name, path: full, score, kind, mtime: stat.mtimeMs };
        });

      // For query-aware matching, also inspect the header/preview of top 25 recent non-core files
      if (tokens.length > 0) {
        const recentPool = [...rawFiles]
          .filter((f) => f.kind !== 'core' && f.kind !== 'index')
          .sort((a, b) => b.score - a.score || b.mtime - a.mtime)
          .slice(0, 28);
        for (const f of recentPool) {
          try {
            const head = fs.readFileSync(f.path, 'utf-8').slice(0, 700).toLowerCase();
            let hits = 0;
            for (const tk of tokens) {
              if (head.includes(tk)) hits += 1;
            }
            if (hits > 0) f.score += Math.min(hits * 45, 360);
          } catch {}
        }
      }

      const ranked = rawFiles
        .sort((a, b) => b.score - a.score || b.mtime - a.mtime)
        .slice(0, 10);

      for (const f of ranked) {
        if (extChars >= maxExternalChars) break;
        const content = fs.readFileSync(f.path, 'utf-8').trim();
        if (!content) continue;
        const remaining = maxExternalChars - extChars;
        const perFileCap = f.kind === 'index' ? 2400 : f.kind === 'core' ? 1600 : 1000;
        const slice = content.slice(0, Math.min(perFileCap, remaining));
        if (slice) {
          externalSnippets.push(`### [外部记忆] ${f.name}\n${slice}`);
          referencedPaths.push(f.path);
          extChars += slice.length;
        }
      }
    } catch {}
  }

  // 2. Collect project knowledge excerpts
  const knowledgeSnippets = [];
  let kChars = 0;
  for (const kf of bundle.knowledgeFiles.slice(0, 8)) {
    if (kChars >= 4500) break;
    try {
      const { body } = parseFrontmatter(fs.readFileSync(kf.path, 'utf-8'));
      const slice = body.trim().slice(0, 1400);
      if (slice) {
        knowledgeSnippets.push(`### [项目知识库] ${kf.filename}\n${slice}`);
        referencedPaths.push(kf.path);
        kChars += slice.length;
      }
    } catch {}
  }

  const sections = [];
  if (externalSnippets.length > 0) {
    sections.push(`【已挂载本机记忆库 (${path.basename(extDir)})】\n${externalSnippets.join('\n\n')}`);
  }
  if (knowledgeSnippets.length > 0) {
    sections.push(`【本项目知识文档 (${projectName})】\n${knowledgeSnippets.join('\n\n')}`);
  }

  // 3. Only append legacy local profile/context/memory if user actually customized them (skip untouched defaults)
  if (!isUnmodifiedDefaultTemplate(bundle.profile, DEFAULT_PROFILE_MD)) {
    sections.push(`【本地全局人设】\n${bundle.profile.trim()}`);
    referencedPaths.push(bundle.paths.profilePath);
  }
  if (!isUnmodifiedDefaultTemplate(bundle.projectContext, DEFAULT_PROJECT_CONTEXT_MD)) {
    sections.push(`【本地项目背景 (${projectName})】\n${bundle.projectContext.trim()}`);
    referencedPaths.push(bundle.paths.contextPath);
  }
  if (!isUnmodifiedDefaultTemplate(bundle.projectMemory, DEFAULT_PROJECT_MEMORY_MD)) {
    sections.push(`【本地项目记忆 (${projectName})】\n${bundle.projectMemory.trim()}`);
    referencedPaths.push(bundle.paths.memoryPath);
  }

  return {
    bundle,
    compiledText: sections.join('\n\n'),
    referencedPaths,
  };
}

// ==================== Knowledge, Inbox, Meetings, Drafts, Tasks ====================

function saveKnowledgeDoc(projectName, title, markdownBody, sourceExt = '', root = getDataRoot()) {
  const pDir = getProjectDir(projectName, root);
  if (!fs.existsSync(pDir)) createProject(projectName, {}, root);
  const kDir = path.join(pDir, 'knowledge');
  ensureDir(kDir);

  const safeTitle = sanitizeName(title, '参考资料');
  const filename = `${formatDate()}_${safeTitle}.md`;
  const fullPath = path.join(kDir, filename);

  const content =
    buildFrontmatter({
      date: formatDate(),
      project: projectName,
      type: 'knowledge',
      source_format: sourceExt || 'text',
      title: safeTitle,
      distilled: false,
    }) +
    `# ${safeTitle}\n\n${markdownBody.trim()}\n`;

  fs.writeFileSync(fullPath, content, 'utf-8');
  return { filename, path: fullPath, charCount: markdownBody.length };
}

function saveInboxItem(title, markdownBody, itemType = 'iflyrec_import', projectHint = '', root = getDataRoot()) {
  initVault(root);
  const inboxDir = path.join(root, 'inbox');
  ensureDir(inboxDir);

  const safeTitle = sanitizeName(title, '外部转写记录');
  const filename = `${formatTimestamp()}_${safeTitle}.md`;
  const fullPath = path.join(inboxDir, filename);

  const content =
    buildFrontmatter({
      date: formatDate(),
      project: projectHint || '待归类',
      type: itemType,
      title: safeTitle,
      distilled: false,
    }) +
    `# ${safeTitle}\n\n${markdownBody.trim()}\n`;

  fs.writeFileSync(fullPath, content, 'utf-8');
  return { filename, path: fullPath, charCount: markdownBody.length };
}

function listInboxItems(root = getDataRoot()) {
  initVault(root);
  const inboxDir = path.join(root, 'inbox');
  if (!fs.existsSync(inboxDir)) return [];
  return fs
    .readdirSync(inboxDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const full = path.join(inboxDir, f);
      const stat = fs.statSync(full);
      const { meta } = parseFrontmatter(fs.readFileSync(full, 'utf-8'));
      return {
        filename: f,
        path: full,
        size: stat.size,
        updatedAt: stat.mtimeMs,
        distilled: Boolean(meta.distilled),
        type: meta.type || 'iflyrec_import',
        date: meta.date || '',
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function saveMeetingRecord(projectName, payload, root = getDataRoot()) {
  const pDir = getProjectDir(projectName, root);
  if (!fs.existsSync(pDir)) createProject(projectName, {}, root);
  const mDir = path.join(pDir, 'meetings');
  ensureDir(mDir);

  const title = sanitizeName(payload.title || `${formatTimestamp()}_线下会议`, '线下会议');
  let filename = payload.filename ? sanitizeName(payload.filename, `${title}.md`) : `${title}.md`;
  if (!filename.endsWith('.md')) filename += '.md';
  // Only a meeting already saved by this session may replace its own file.
  if (payload.createNew) {
    const stem = filename.slice(0, -3);
    let suffix = 2;
    while (fs.existsSync(path.join(mDir, filename))) filename = `${stem} (${suffix++}).md`;
  }
  const fullPath = path.join(mDir, filename);

  const pulseNodes = Array.isArray(payload.pulseNodes) ? payload.pulseNodes : [];
  const topics = pulseNodes.map((n) => n.title).filter(Boolean);

  // Preserve existing distilled flag if file already existed and wasn't modified significantly, otherwise false
  const fm = buildFrontmatter({
    date: formatDate(),
    project: projectName,
    type: 'meeting',
    title,
    topics,
    distilled: false,
  });

  const parts = [fm, `# ${title}`, `- **所属项目**：${projectName}`, `- **更新时间**：${new Date().toLocaleString('zh-CN')}`, ''];

  if (payload.goal && payload.goal.trim()) {
    parts.push('## 本场目标与底线', payload.goal.trim(), '');
  }

  if (Array.isArray(payload.referenceDocs) && payload.referenceDocs.length > 0) {
    parts.push('## 本场挂载的原始材料');
    for (const doc of payload.referenceDocs) {
      parts.push(`- ${doc.name}${doc.savedPath ? ` (\`${doc.savedPath}\`)` : ''}`);
    }
    parts.push('');
  }

  if (pulseNodes.length > 0) {
    parts.push('## 讨论内容节点脉搏');
    pulseNodes.forEach((node, idx) => {
      const badge = node.status === 'stuck' ? '🔴僵持' : node.status === 'diverging' ? '🟡发散' : '🟢推进';
      parts.push(`### 节点 ${idx + 1}：${node.title} (${badge})`);
      if (node.summary) parts.push(`- **焦点摘要**：${node.summary}`);
      if (node.goalProgress) parts.push(`- **目标进展（AI 分析）**：${node.goalProgress}`);
      if (node.blindspot) parts.push(`- **盲区提醒**：${node.blindspot}`);
      parts.push('');
    });
  }

  if (payload.minutes && payload.minutes.trim()) {
    parts.push('## 会后纪要与 Action Items', payload.minutes.trim(), '');
  }

  parts.push('## 实时转写原文', (payload.transcript || '').trim() || '（暂无转写）', '');

  const qa = Array.isArray(payload.qa) ? payload.qa : [];
  if (qa.length > 0) {
    parts.push('## 会中救场与问答记录');
    qa.forEach((item, idx) => {
      parts.push(`### Q${idx + 1}：${item.question}`, item.answer, '');
    });
  }

  const temp = `${fullPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, parts.join('\n'), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(temp, fullPath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { filename, path: fullPath };
}

function listMeetings(projectName, root = getDataRoot()) {
  const mDir = path.join(getProjectDir(projectName, root), 'meetings');
  if (!fs.existsSync(mDir)) return [];
  return fs
    .readdirSync(mDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const full = path.join(mDir, f);
      const stat = fs.statSync(full);
      const { meta } = parseFrontmatter(fs.readFileSync(full, 'utf-8'));
      return {
        filename: f,
        path: full,
        size: stat.size,
        updatedAt: stat.mtimeMs,
        date: meta.date || '',
        distilled: Boolean(meta.distilled),
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function extractSection(body, heading) {
  const lines = String(body || '').split(/\r?\n/);
  const target = `## ${heading}`;
  let collecting = false;
  const buf = [];
  for (const line of lines) {
    if (line.trim() === target) {
      collecting = true;
      continue;
    }
    // Markdown within a generated summary can contain its own section headings.
    if (collecting && /^## (本场目标与底线|本场挂载的原始材料|讨论内容节点脉搏|会后纪要与 Action Items|实时转写原文|会中救场与问答记录)$/.test(line.trim())) {
      break;
    }
    if (collecting) {
      buf.push(line);
    }
  }
  return buf.join('\n').trim();
}

function extractMeetingParts(body) {
  const rawBody = String(body || '').trim();
  const transcript = extractSection(rawBody, '实时转写原文');
  const goal = extractSection(rawBody, '本场目标与底线');
  const minutes = extractSection(rawBody, '会后纪要与 Action Items');
  const qa = extractSection(rawBody, '会中救场与问答记录');
  return {
    transcript: transcript && transcript !== '（暂无转写）' ? transcript : (transcript ? '' : rawBody),
    goal,
    minutes,
    qa,
  };
}

function readMeetingFile(projectName, filename, root = getDataRoot()) {
  const safe = path.basename(filename);
  const full = path.join(getProjectDir(projectName, root), 'meetings', safe);
  if (!fs.existsSync(full)) return null;
  const raw = fs.readFileSync(full, 'utf-8');
  const { meta, body } = parseFrontmatter(raw);
  const parsed = extractMeetingParts(body);
  return {
    filename: safe,
    path: full,
    meta,
    content: body,
    transcript: parsed.transcript,
    goal: parsed.goal,
    minutes: parsed.minutes,
    raw,
  };
}

function mergeMeetings(projectName, filenames, options = {}, root = getDataRoot()) {
  const mDir = path.join(getProjectDir(projectName, root), 'meetings');
  if (!fs.existsSync(mDir)) throw new Error('会议目录不存在');

  const uniqueFiles = [...new Set((filenames || []).map((f) => path.basename(String(f || ''))).filter(Boolean))];
  if (uniqueFiles.length < 2) {
    throw new Error('请至少选择 2 场会议进行合并');
  }

  // Load and sort chronologically (supports both "YYYY-MM-DD HH-MM" and legacy "YYYY-MM-DD_HHMM")
  const records = uniqueFiles
    .map((f) => {
      const full = path.join(mDir, f);
      if (!fs.existsSync(full)) return null;
      const stat = fs.statSync(full);
      const raw = fs.readFileSync(full, 'utf-8');
      const { meta, body } = parseFrontmatter(raw);
      const parts = extractMeetingParts(body);
      const tsMatch = f.match(/^(\d{4}-\d{2}-\d{2})[_ ](\d{2})-?(\d{2})/);
      const timeTag = tsMatch ? `${tsMatch[2]}:${tsMatch[3]}` : new Date(stat.mtimeMs).toTimeString().slice(0, 5);
      const sortKey = tsMatch ? `${tsMatch[1]}_${tsMatch[2]}${tsMatch[3]}` : String(stat.mtimeMs).padStart(16, '0');
      return { filename: f, full, stat, meta, body, parts, timeTag, sortKey };
    })
    .filter(Boolean)
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  if (records.length < 2) {
    throw new Error('有效会议文件不足 2 个');
  }

  const transcriptBlocks = [];
  const goals = [];
  const minutesList = [];
  const qaList = [];

  records.forEach((rec, idx) => {
    const t = (rec.parts.transcript || '').trim();
    if (t) {
      if (idx === 0) {
        transcriptBlocks.push(t);
      } else {
        transcriptBlocks.push(`\n--- [续录片段 ${idx + 1} · ${rec.timeTag}] ---\n${t}`);
      }
    }
    if (rec.parts.goal && !goals.includes(rec.parts.goal)) goals.push(rec.parts.goal);
    if (rec.parts.minutes) minutesList.push(rec.parts.minutes);
    if (rec.parts.qa) qaList.push(rec.parts.qa);
  });

  const mergedTranscript = transcriptBlocks.join('\n').trim();
  const mergedGoal = goals.join('\n').trim();
  const mergedMinutes = minutesList.join('\n\n').trim();

  // Determine true meeting start prefix: "YYYY-MM-DD HH-MM" from earliest substantive segment
  const firstSubstantive = records.find((r) => (r.parts.transcript || '').trim().length >= 40) || records[0];
  const fnDateMatch = firstSubstantive.filename.match(/^(\d{4}-\d{2}-\d{2})(?:[_ ](\d{2})-?(\d{2}))?/);
  const meetingDate = firstSubstantive.meta?.date || (fnDateMatch ? fnDateMatch[1] : formatDate());
  const firstLineTs = (firstSubstantive.parts.transcript || '').match(/\[(\d{2}):(\d{2})(?::\d{2})?\]/);
  let startHHMM = '';
  if (firstLineTs) {
    startHHMM = `${firstLineTs[1]}-${firstLineTs[2]}`;
  } else if (fnDateMatch && fnDateMatch[2] && fnDateMatch[3]) {
    startHHMM = `${fnDateMatch[2]}-${fnDateMatch[3]}`;
  } else {
    const d = new Date(firstSubstantive.stat.mtimeMs);
    startHHMM = `${String(d.getHours()).padStart(2, '0')}-${String(d.getMinutes()).padStart(2, '0')}`;
  }
  const datePrefix = `${meetingDate} ${startHHMM}`;
  const defaultTitle = `${datePrefix} 线下讨论会`;
  let requestedTitle = String(options.mergedTitle || '').trim();
  if (requestedTitle && !/^\d{4}-\d{2}-\d{2}/.test(requestedTitle)) {
    requestedTitle = `${datePrefix} ${requestedTitle}`;
  }
  const title = sanitizeName(requestedTitle || defaultTitle, defaultTitle);
  let targetFilename = `${title}.md`;
  let targetPath = path.join(mDir, targetFilename);
  // Avoid clobbering an unrelated existing file unless it's one of the source files
  if (fs.existsSync(targetPath) && !uniqueFiles.includes(targetFilename)) {
    targetFilename = `${title}_${formatTimestamp().slice(-4)}.md`;
    targetPath = path.join(mDir, targetFilename);
  }

  const fm = buildFrontmatter({
    date: records[0].meta?.date || formatDate(),
    project: projectName,
    type: 'meeting',
    title,
    merged_from: records.map((r) => r.filename),
    distilled: false,
  });

  const outParts = [
    fm,
    `# ${title}`,
    `- **所属项目**：${projectName}`,
    `- **合并来源**：${records.map((r) => r.filename).join(' + ')}`,
    `- **更新时间**：${new Date().toLocaleString('zh-CN')}`,
    '',
  ];
  if (mergedGoal) outParts.push('## 本场目标与底线', mergedGoal, '');
  if (mergedMinutes) outParts.push('## 会后纪要与 Action Items', mergedMinutes, '');
  outParts.push('## 实时转写原文', mergedTranscript || '（暂无转写）', '');
  if (qaList.length > 0) outParts.push('## 会中救场与问答记录', qaList.join('\n\n'), '');

  // Archive source fragments first if requested (so targetFilename can reuse an original name safely)
  const archived = [];
  if (options.archiveSources !== false) {
    const archiveDir = path.join(mDir, '_merged_sources');
    ensureDir(archiveDir);
    for (const rec of records) {
      if (fs.existsSync(rec.full)) {
        const dest = path.join(archiveDir, rec.filename);
        fs.renameSync(rec.full, dest);
        archived.push(dest);
      }
    }
  }

  fs.writeFileSync(targetPath, outParts.join('\n'), 'utf-8');

  return {
    ok: true,
    filename: targetFilename,
    path: targetPath,
    title,
    datePrefix,
    transcript: mergedTranscript,
    goal: mergedGoal,
    minutes: mergedMinutes,
    sourceCount: records.length,
    sourceFiles: records.map((r) => r.filename),
    archived,
    charCount: mergedTranscript.length,
  };
}

function renameMeetingFile(projectName, oldFilename, newTitle, root = getDataRoot()) {
  const mDir = path.join(getProjectDir(projectName, root), 'meetings');
  const safeOld = path.basename(String(oldFilename || ''));
  const oldPath = path.join(mDir, safeOld);
  if (!fs.existsSync(oldPath)) throw new Error('待重命名的会议文件不存在');

  const cleanTitle = sanitizeName(newTitle, safeOld.replace(/\.md$/i, ''));
  let newFilename = `${cleanTitle}.md`;
  let newPath = path.join(mDir, newFilename);
  if (newPath !== oldPath && fs.existsSync(newPath)) {
    newFilename = `${cleanTitle}_${formatTimestamp().slice(-4)}.md`;
    newPath = path.join(mDir, newFilename);
  }

  let raw = fs.readFileSync(oldPath, 'utf-8');
  // Update YAML frontmatter title and H1 heading
  raw = raw.replace(/^title:\s*.*$/m, `title: ${JSON.stringify(cleanTitle)}`);
  raw = raw.replace(/^#\s+.*$/m, `# ${cleanTitle}`);

  if (newPath !== oldPath) {
    fs.writeFileSync(newPath, raw, 'utf-8');
    fs.unlinkSync(oldPath);
  } else {
    fs.writeFileSync(oldPath, raw, 'utf-8');
  }
  return { filename: newFilename, path: newPath, title: cleanTitle };
}

function saveDraftFile(projectName, baseName, ext, contentOrBuffer, meta = {}, root = getDataRoot()) {
  const pDir = getProjectDir(projectName, root);
  if (!fs.existsSync(pDir)) createProject(projectName, {}, root);
  const dDir = path.join(pDir, 'drafts');
  ensureDir(dDir);

  const safeBase = sanitizeName(baseName, '成稿');
  let version = 1;
  let filename = `${formatDate()}_${safeBase}_v${version}.${ext}`;
  while (fs.existsSync(path.join(dDir, filename))) {
    version++;
    filename = `${formatDate()}_${safeBase}_v${version}.${ext}`;
  }

  const fullPath = path.join(dDir, filename);
  if (Buffer.isBuffer(contentOrBuffer)) {
    fs.writeFileSync(fullPath, contentOrBuffer);
  } else if (ext === 'md') {
    const fm = buildFrontmatter({
      date: formatDate(),
      project: projectName,
      type: 'draft',
      format: meta.format || 'iflydocs',
      version,
      distilled: false,
    });
    fs.writeFileSync(fullPath, fm + String(contentOrBuffer), 'utf-8');
  } else {
    fs.writeFileSync(fullPath, String(contentOrBuffer), 'utf-8');
  }

  return { filename, path: fullPath, version };
}

function createAntigravityHandoffTask(projectName, payload, root = getDataRoot()) {
  const pDir = getProjectDir(projectName, root);
  if (!fs.existsSync(pDir)) createProject(projectName, {}, root);
  const tDir = path.join(pDir, 'tasks');
  ensureDir(tDir);

  const formatMap = {
    html: '精致单文件交互/展示网页（.html）',
    iflydocs: '讯飞文档标准排版成稿（.md / 富文本可直接粘贴）',
    md: '标准 Markdown 文档（.md，结构清晰可直接归档与复用）',
    pptx: '汇报级专业演示文稿（.pptx + 逐页演讲备注）',
  };

  const title = sanitizeName(payload.title || '材料生成任务', '材料生成任务');
  const filename = `${formatTimestamp()}_${title}_handoff.md`;
  const fullPath = path.join(tDir, filename);

  const memoryPaths = Array.isArray(payload.memoryPaths) ? payload.memoryPaths : [];
  const selectedTopics = Array.isArray(payload.selectedTopics) ? payload.selectedTopics : [];
  const outlineItems = Array.isArray(payload.outlineItems) ? payload.outlineItems : [];
  const memoryHints = Array.isArray(payload.memoryHints) ? payload.memoryHints : [];

  const md = [
    buildFrontmatter({
      date: formatDate(),
      project: projectName,
      type: 'handoff_task',
      target_format: payload.targetFormat || 'iflydocs',
      distilled: true,
    }),
    `# Antigravity 终稿精做任务单：${title}`,
    '',
    `- **所属项目**：${projectName}`,
    `- **目标交付格式**：${formatMap[payload.targetFormat] || payload.targetFormat}`,
    `- **建议输出目录**：\`${path.join(pDir, 'drafts')}\``,
    '',
    '## 1. 请先完整读取以下本地记忆与参考文件',
    ...memoryPaths.map((p) => `- \`${p}\``),
    ...(payload.externalMemoryDir ? [`- 外部 Antigravity 共享记忆目录：\`${payload.externalMemoryDir}\``] : []),
    '',
    '## 2. 已确认的写作意图与核心主旨',
    payload.coreIntent || '（见下方大纲）',
    '',
    '## 3. 已确认的结构大纲与写作方向',
    ...outlineItems.map((item, i) => `${i + 1}. ${item}`),
    '',
    '## 4. 排除雷区与约束要求',
    payload.exclusions || '（无特殊排除项）',
    '',
    ...(memoryHints.length
      ? ['## 5. 记忆联动与历史避坑提醒', ...memoryHints.map((h) => `- ${h}`), '']
      : []),
    '## 6. 本场挂载的原始参考材料',
    payload.sourceMaterialsText ? payload.sourceMaterialsText.slice(0, 14000) : '（无额外原始底稿）',
    '',
    `## 7. 对应讨论原文${selectedTopics.length ? `（已筛选节点：${selectedTopics.join(' / ')}）` : ''}`,
    (payload.discussionExcerpt || '').slice(0, 18000) || '（暂无转写原文）',
    '',
  ].join('\n');

  fs.writeFileSync(fullPath, md, 'utf-8');

  const promptForAntigravity = `请读取任务单文件 \`${fullPath}\` 以及其中列出的全部本地记忆文件，严格按照我已确认的写作意图、结构大纲和避坑约束，为我精做一份高质量的【${formatMap[payload.targetFormat] || payload.targetFormat}】，并输出保存到 \`${path.join(pDir, 'drafts')}\` 目录中。`;

  return { filename, path: fullPath, promptForAntigravity, draftsDir: path.join(pDir, 'drafts') };
}

function countMdFiles(dirPath) {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((f) => f.isFile() && /\.(md|txt)$/i.test(f.name) && !f.name.startsWith('.')).length;
  } catch {
    return 0;
  }
}

function discoverExternalMemoryDirs() {
  const home = os.homedir();
  const seen = new Set();
  const found = [];

  const addCandidate = (dirPath, label, group, priority = 50) => {
    const abs = path.resolve(dirPath);
    if (seen.has(abs)) return;
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return;
      const mdCount = countMdFiles(abs);
      const hasIndex =
        fs.existsSync(path.join(abs, 'MEMORY.md')) ||
        fs.existsSync(path.join(abs, 'CLAUDE.md')) ||
        fs.existsSync(path.join(abs, 'AGENTS.md'));
      if (mdCount === 0 && !hasIndex) return;
      seen.add(abs);
      found.push({ path: abs, label, group, mdCount, hasIndex, priority });
    } catch {
      // Ignore unreadable directories
    }
  };

  // 1. Antigravity & Claude canonical memory vaults
  addCandidate(
    path.join(home, '.gemini', 'config', 'plugins', 'claude-memory', 'skills', `${path.basename(home)}-memory`, 'references'),
    'Antigravity 长期记忆库',
    'Antigravity 记忆库',
    100
  );
  addCandidate(
    path.join(home, '.claude', 'projects', home.split(path.sep).join('-'), 'memory'),
    '每日自动日更记忆源目录 (Claude / Antigravity 共用)',
    'Antigravity 记忆库',
    95
  );
  addCandidate(
    path.join(home, 'Documents', '讯飞', 'claude', 'Antigravity库'),
    'Antigravity 历史对话库',
    'Antigravity 记忆库',
    90
  );

  // 2. Scan any other ~/.claude/projects/*/memory
  const claudeProjectsDir = path.join(home, '.claude', 'projects');
  if (fs.existsSync(claudeProjectsDir)) {
    try {
      for (const entry of fs.readdirSync(claudeProjectsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const memDir = path.join(claudeProjectsDir, entry.name, 'memory');
        addCandidate(memDir, `项目记忆库 (${entry.name})`, '其他项目记忆', 70);
      }
    } catch {}
  }

  // 3. Scan ~/Documents/讯飞/claude/* business workspaces containing CLAUDE.md
  const workRoot = path.join(home, 'Documents', '讯飞', 'claude');
  if (fs.existsSync(workRoot)) {
    try {
      for (const entry of fs.readdirSync(workRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const sub = path.join(workRoot, entry.name);
        if (fs.existsSync(path.join(sub, 'CLAUDE.md')) || fs.existsSync(path.join(sub, 'MEMORY.md'))) {
          addCandidate(sub, `业务工作区：${entry.name}`, '业务工作区', 80);
        }
      }
    } catch {}
  }

  return found.sort((a, b) => b.priority - a.priority || b.mdCount - a.mdCount);
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_DATA_ROOT,
  getDataRoot,
  setDataRoot,
  isFirstRun,
  initVault,
  sanitizeName,
  formatDate,
  formatTimestamp,
  buildFrontmatter,
  parseFrontmatter,
  markFileDistilled,
  loadConfig,
  saveConfig,
  getProjectDir,
  listProjects,
  createProject,
  updateProjectMeta,
  readMemoryBundle,
  saveMemoryBundle,
  appendProjectMemory,
  assembleFourLayerMemory,
  discoverExternalMemoryDirs,
  saveKnowledgeDoc,
  saveInboxItem,
  listInboxItems,
  saveMeetingRecord,
  listMeetings,
  readMeetingFile,
  mergeMeetings,
  renameMeetingFile,
  saveDraftFile,
  createAntigravityHandoffTask,
};
