#!/usr/bin/env node
// mcp/mcp-server.js
// Zero-dependency stdio JSON-RPC 2.0 MCP Server for Meeting Copilot's 3-tier Markdown Memory Vault.
// Plugs directly into Google Antigravity (mcp_config.json) or Claude Desktop.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const storage = require('../services/storage-service');

const SERVER_INFO = {
  name: 'meeting-copilot-memory',
  version: '1.0.0',
};

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'list_undistilled_work',
    description:
      '列出工作记忆库中尚未提炼 (distilled: false) 的会议记录、导入文档、写作初稿和收件箱中的历史讯飞转写文件，支持按日期或项目筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: '可选，按日期过滤，格式 YYYY-MM-DD（如 2026-12-30）',
        },
        project: {
          type: 'string',
          description: '可选，按项目名称过滤',
        },
        include_distilled: {
          type: 'boolean',
          description: '是否也包含已提炼的文件，默认 false',
        },
      },
    },
  },
  {
    name: 'read_work_item',
    description: '读取记忆库中单个会议记录、知识文档、初稿或历史讯飞转写文件的完整内容与元数据。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: '由 list_undistilled_work 或 search_memory 返回的文件绝对路径或相对根目录路径',
        },
        max_chars: {
          type: 'number',
          description: '可选，最大返回字符数，默认 20000',
        },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'read_project_memory',
    description:
      '读取指定项目的三层记忆上下文（全局 profile.md + 项目 context.md + 项目常青 memory.md + 最近每日提炼摘要），用于对比去重和更新常青记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: '项目名称（留空则列出所有项目并读取全局人设）',
        },
      },
    },
  },
  {
    name: 'commit_daily_distillation',
    description:
      '提交每日工作记忆提炼结果：1) 写入 daily/YYYY-MM-DD.md 每日精华；2) 合并更新指定项目的常青记忆 memory.md；3) 自动把已处理的源文件的 distilled 标记更新为 true，防止重复提炼。',
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: '提炼日期 YYYY-MM-DD，默认今天',
        },
        daily_summary_md: {
          type: 'string',
          description: '写入 daily/YYYY-MM-DD.md 的当日工作精华 Markdown',
        },
        project: {
          type: 'string',
          description: '可选，需要同步更新常青记忆的项目名',
        },
        updated_evergreen_memory_md: {
          type: 'string',
          description: '可选，去重合并后的该项目完整常青记忆 Markdown（覆盖写回 projects/<project>/memory.md，保持精炼）',
        },
        append_memory_entry: {
          type: 'string',
          description: '可选，如果不想全文替换，可仅追加一段新结论到 projects/<project>/memory.md',
        },
        processed_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '本次已提炼完成的源文件路径列表，工具会自动将它们的 frontmatter distilled 改为 true',
        },
      },
    },
  },
  {
    name: 'search_memory',
    description: '跨全部项目记忆、每日提炼、知识库文档、历史会议与讯飞转写收件箱进行关键词检索。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词（空格分隔多个词）',
        },
        project: {
          type: 'string',
          description: '可选，仅在指定项目内检索',
        },
        limit: {
          type: 'number',
          description: '最大返回条数，默认 10',
        },
      },
      required: ['query'],
    },
  },
];

function getVaultRoot() {
  const root = storage.getDataRoot();
  storage.initVault(root);
  return root;
}

function resolveSafeVaultPath(inputPath, root) {
  const candidate = path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(root, inputPath);
  const rel = path.relative(root, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界，只允许访问记忆库根目录 (${root}) 内的文件`);
  }
  return candidate;
}

function walkMarkdownFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function handleToolCall(name, args = {}) {
  const root = getVaultRoot();

  if (name === 'list_undistilled_work') {
    const includeDistilled = Boolean(args.include_distilled);
    const filterDate = (args.date || '').trim();
    const filterProject = (args.project || '').trim();

    const scanDirs = [path.join(root, 'inbox')];
    const projects = storage.listProjects(root);
    for (const p of projects) {
      if (filterProject && p.name !== filterProject) continue;
      scanDirs.push(
        path.join(p.path, 'meetings'),
        path.join(p.path, 'knowledge'),
        path.join(p.path, 'drafts')
      );
    }

    const items = [];
    for (const dir of scanDirs) {
      for (const full of walkMarkdownFiles(dir)) {
        const raw = fs.readFileSync(full, 'utf-8');
        const { meta, body } = storage.parseFrontmatter(raw);
        const isDistilled = Boolean(meta.distilled);
        if (!includeDistilled && isDistilled) continue;
        if (filterDate && meta.date && meta.date !== filterDate) continue;
        if (filterProject && meta.project && meta.project !== filterProject && !full.includes(path.sep + filterProject + path.sep)) {
          continue;
        }
        const stat = fs.statSync(full);
        items.push({
          file_path: full,
          relative_path: path.relative(root, full),
          date: meta.date || storage.formatDate(new Date(stat.mtimeMs)),
          project: meta.project || '待归类',
          type: meta.type || 'document',
          title: meta.title || path.basename(full, '.md'),
          topics: meta.topics || [],
          distilled: isDistilled,
          char_count: body.trim().length,
        });
      }
    }

    items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    return {
      data_root: root,
      count: items.length,
      items,
    };
  }

  if (name === 'read_work_item') {
    const full = resolveSafeVaultPath(args.file_path, root);
    if (!fs.existsSync(full)) {
      throw new Error(`文件不存在：${args.file_path}`);
    }
    const raw = fs.readFileSync(full, 'utf-8');
    const { meta, body } = storage.parseFrontmatter(raw);
    const maxChars = Number(args.max_chars || 20000);
    return {
      file_path: full,
      meta,
      content: body.slice(0, maxChars),
      truncated: body.length > maxChars,
      total_chars: body.length,
    };
  }

  if (name === 'read_project_memory') {
    const projects = storage.listProjects(root).map((p) => p.name);
    const dailyDir = path.join(root, 'daily');
    const recentDaily = fs.existsSync(dailyDir)
      ? fs
          .readdirSync(dailyDir)
          .filter((f) => f.endsWith('.md'))
          .sort()
          .reverse()
          .slice(0, 5)
          .map((f) => ({
            filename: f,
            content: fs.readFileSync(path.join(dailyDir, f), 'utf-8').slice(0, 2500),
          }))
      : [];

    if (!args.project) {
      const profile = fs.readFileSync(path.join(root, 'global', 'profile.md'), 'utf-8');
      return {
        data_root: root,
        projects,
        global_profile: profile,
        recent_daily_digests: recentDaily,
      };
    }

    const bundle = storage.readMemoryBundle(args.project, root);
    return {
      data_root: root,
      project: bundle.projectName,
      global_profile: bundle.profile,
      project_context: bundle.projectContext,
      evergreen_memory: bundle.projectMemory,
      external_memory_dir: bundle.externalMemoryDir,
      knowledge_files: bundle.knowledgeFiles.map((k) => k.filename),
      recent_daily_digests: recentDaily,
    };
  }

  if (name === 'commit_daily_distillation') {
    const dateStr = (args.date || storage.formatDate()).trim();
    const result = {
      date: dateStr,
      daily_file: null,
      updated_project_memory: null,
      marked_distilled: [],
    };

    if (args.daily_summary_md && String(args.daily_summary_md).trim()) {
      const dailyPath = path.join(root, 'daily', `${dateStr}.md`);
      const existing = fs.existsSync(dailyPath) ? storage.parseFrontmatter(fs.readFileSync(dailyPath, 'utf-8')).body.trim() : '';
      const newBody = existing
        ? `${existing}\n\n---\n\n${String(args.daily_summary_md).trim()}\n`
        : `${String(args.daily_summary_md).trim()}\n`;
      const fm = storage.buildFrontmatter({
        date: dateStr,
        type: 'daily_digest',
        project: args.project || '全局',
        distilled: true,
      });
      fs.writeFileSync(dailyPath, fm + newBody, 'utf-8');
      result.daily_file = dailyPath;
    }

    if (args.project) {
      if (args.updated_evergreen_memory_md && String(args.updated_evergreen_memory_md).trim()) {
        storage.saveMemoryBundle(args.project, { projectMemory: String(args.updated_evergreen_memory_md) }, root);
        result.updated_project_memory = path.join(storage.getProjectDir(args.project, root), 'memory.md');
      } else if (args.append_memory_entry && String(args.append_memory_entry).trim()) {
        storage.appendProjectMemory(args.project, String(args.append_memory_entry), root);
        result.updated_project_memory = path.join(storage.getProjectDir(args.project, root), 'memory.md');
      }
    }

    if (Array.isArray(args.processed_paths)) {
      for (const p of args.processed_paths) {
        try {
          const full = resolveSafeVaultPath(p, root);
          if (storage.markFileDistilled(full, true)) {
            result.marked_distilled.push(full);
          }
        } catch {
          // Skip invalid paths
        }
      }
    }

    return result;
  }

  if (name === 'search_memory') {
    const terms = String(args.query || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (terms.length === 0) return { count: 0, matches: [] };
    const limit = Math.min(30, Number(args.limit || 10));

    const searchDirs = args.project
      ? [storage.getProjectDir(args.project, root)]
      : [path.join(root, 'global'), path.join(root, 'daily'), path.join(root, 'inbox'), path.join(root, 'projects')];

    const matches = [];
    for (const dir of searchDirs) {
      for (const full of walkMarkdownFiles(dir)) {
        const raw = fs.readFileSync(full, 'utf-8');
        const lower = raw.toLowerCase();
        let score = 0;
        let firstIdx = -1;
        for (const t of terms) {
          const idx = lower.indexOf(t);
          if (idx >= 0) {
            score++;
            if (firstIdx < 0 || idx < firstIdx) firstIdx = idx;
          }
        }
        if (score === 0) continue;
        const start = Math.max(0, firstIdx - 100);
        const snippet = raw.slice(start, start + 360).replace(/\r?\n/g, ' ');
        matches.push({
          file_path: full,
          relative_path: path.relative(root, full),
          score,
          snippet,
        });
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return {
      query: args.query,
      count: Math.min(matches.length, limit),
      matches: matches.slice(0, limit),
    };
  }

  throw new Error(`未知工具：${name}`);
}

function writeJsonRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications without id do not require a response
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      writeJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const out = handleToolCall(toolName, toolArgs);
      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
        },
      });
      return;
    }

    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: `执行失败：${err.message}` }],
      },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('Content-Length:')) return;
  try {
    const parsed = JSON.parse(trimmed);
    handleMessage(parsed);
  } catch {
    // Ignore malformed lines
  }
});
