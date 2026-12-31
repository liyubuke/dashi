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

/**
 * Compiles all 4 memory layers for outline generation / rescue / Antigravity handoff:
 * 1. Global Profile
 * 2. Project Context
 * 3. Project Evergreen Memory
 * 4. Project Knowledge docs + External Antigravity Memory Directory (.md/.txt)
 */
function assembleFourLayerMemory(projectName, root = getDataRoot(), maxExternalChars = 6000) {
  const bundle = readMemoryBundle(projectName, root);
  const referencedPaths = [
    bundle.paths.profilePath,
    bundle.paths.contextPath,
    bundle.paths.memoryPath,
  ];

  // Collect project knowledge excerpts
  const knowledgeSnippets = [];
  let kChars = 0;
  for (const kf of bundle.knowledgeFiles.slice(0, 8)) {
    if (kChars >= 5000) break;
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

  // Collect external Antigravity memory folder snippets if mounted
  const externalSnippets = [];
  let extChars = 0;
  const extDir = bundle.externalMemoryDir;
  if (extDir && fs.existsSync(extDir) && fs.statSync(extDir).isDirectory()) {
    try {
      const files = fs
        .readdirSync(extDir, { withFileTypes: true })
        .filter((f) => f.isFile() && /\.(md|txt)$/i.test(f.name) && !f.name.startsWith('.'))
        .map((f) => {
          const full = path.join(extDir, f.name);
          return { name: f.name, path: full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 6);

      for (const f of files) {
        if (extChars >= maxExternalChars) break;
        const content = fs.readFileSync(f.path, 'utf-8').trim();
        const slice = content.slice(0, 1500);
        if (slice) {
          externalSnippets.push(`### [外部 Antigravity 记忆] ${f.name}\n${slice}`);
          referencedPaths.push(f.path);
          extChars += slice.length;
        }
      }
    } catch {}
  }

  const sections = [];
  if (bundle.profile.trim()) {
    sections.push(`【第一层 · 我的全局身份与写作风格】\n${bundle.profile.trim()}`);
  }
  if (bundle.projectContext.trim()) {
    sections.push(`【第二层 · 当前项目背景与关键人 (${projectName})】\n${bundle.projectContext.trim()}`);
  }
  if (bundle.projectMemory.trim()) {
    sections.push(`【第三层 · 当前项目常青记忆与历史避坑 (${projectName})】\n${bundle.projectMemory.trim()}`);
  }
  if (knowledgeSnippets.length > 0 || externalSnippets.length > 0) {
    sections.push(
      `【第四层 · 项目知识文档与挂载的外部记忆】\n${[...knowledgeSnippets, ...externalSnippets].join('\n\n')}`
    );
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

  fs.writeFileSync(fullPath, parts.join('\n'), 'utf-8');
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

function readMeetingFile(projectName, filename, root = getDataRoot()) {
  const safe = path.basename(filename);
  const full = path.join(getProjectDir(projectName, root), 'meetings', safe);
  if (!fs.existsSync(full)) return null;
  const raw = fs.readFileSync(full, 'utf-8');
  const { meta, body } = parseFrontmatter(raw);
  return { filename: safe, path: full, meta, content: body, raw };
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
  saveKnowledgeDoc,
  saveInboxItem,
  listInboxItems,
  saveMeetingRecord,
  listMeetings,
  readMeetingFile,
  saveDraftFile,
  createAntigravityHandoffTask,
};
