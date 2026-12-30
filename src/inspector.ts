import {tr} from './locale.js';
import {constants} from 'node:fs';
import {open, readdir, stat} from 'node:fs/promises';
import {join} from 'node:path';

import type {SlashCommand} from './chat.js';
import {readBounded} from './attachments.js';
import {agentDir} from './settings.js';
import {cleanText, oneLine} from './text.js';
import type {Item, ToolItem} from './transcript.js';

export type ContextSegment = {
  id: 'user' | 'assistant' | 'thinking' | 'tool';
  label: string;
  chars: number;
  tokens: number;
  percent: number;
  tone: 'brand' | 'text' | 'codeKeyword' | 'warning';
};

export function contextBreakdown(items: readonly Item[], totalTokens?: number): ContextSegment[] {
  const buckets: Record<ContextSegment['id'], number> = {user: 0, assistant: 0, thinking: 0, tool: 0};
  for (const item of items) {
    if (item.kind === 'user') buckets.user += item.text.length;
    else if (item.kind === 'assistant') buckets.assistant += item.text.length;
    else if (item.kind === 'thinking') buckets.thinking += item.text.length;
    else if (item.kind === 'tool') {
      const argLen = item.args ? JSON.stringify(item.args).length : 0;
      buckets.tool += item.output.length + argLen;
    }
  }
  const totalChars = buckets.user + buckets.assistant + buckets.thinking + buckets.tool;
  if (totalChars <= 0) return [];
  const tokenPool = totalTokens && totalTokens > 0 ? totalTokens : Math.max(1, Math.round(totalChars / 3.5));
  const specs: Array<{id: ContextSegment['id']; label: string; tone: ContextSegment['tone']}> = [
    {id: 'user', label: tr('提问', 'Prompt'), tone: 'brand'},
    {id: 'assistant', label: tr('回复', 'Reply'), tone: 'text'},
    {id: 'thinking', label: tr('思考', 'Thinking'), tone: 'codeKeyword'},
    {id: 'tool', label: tr('工具', 'Tools'), tone: 'warning'},
  ];
  return specs
    .filter((s) => buckets[s.id] > 0)
    .map((s) => {
      const share = buckets[s.id] / totalChars;
      return {
        ...s,
        chars: buckets[s.id],
        tokens: Math.round(tokenPool * share),
        percent: Math.round(share * 100),
      };
    });
}

export type RewindCheckpoint = {
  turnIndex: number;
  text: string;
  timestamp?: number;
  toolCount: number;
  changedFiles: number;
};

export function rewindCheckpoints(items: readonly Item[]): RewindCheckpoint[] {
  const checkpoints: RewindCheckpoint[] = [];
  let current:
    | {turnIndex: number; text: string; timestamp?: number; toolCount: number; files: Set<string>}
    | undefined;
  let turnIndex = -1;
  for (const item of items) {
    if (item.kind === 'user') {
      if (current) {
        checkpoints.push({
          turnIndex: current.turnIndex,
          text: current.text,
          timestamp: current.timestamp,
          toolCount: current.toolCount,
          changedFiles: current.files.size,
        });
      }
      if (item.localOnly) {
        current = undefined;
        continue;
      }
      turnIndex++;
      current = {turnIndex, text: item.text, timestamp: item.timestamp, toolCount: 0, files: new Set()};
    } else if (current && item.kind === 'tool' && !(item as ToolItem).parentId) {
      current.toolCount++;
      if (
        (item.name === 'edit' || item.name === 'write') &&
        item.status === 'done' &&
        item.args &&
        typeof item.args === 'object'
      ) {
        const args = item.args as {path?: unknown; file_path?: unknown};
        const p =
          typeof args.path === 'string'
            ? args.path
            : typeof args.file_path === 'string'
              ? args.file_path
              : '';
        if (p) current.files.add(p);
      }
    }
  }
  if (current) {
    checkpoints.push({
      turnIndex: current.turnIndex,
      text: current.text,
      timestamp: current.timestamp,
      toolCount: current.toolCount,
      changedFiles: current.files.size,
    });
  }
  return checkpoints;
}

export type EnvironmentEntry = {
  label: string;
  detail?: string;
  info: string;
  document?: string;
};
export type EnvironmentSection = {
  label: string;
  detail: string;
  entries: EnvironmentEntry[];
  note?: string;
};

async function localText(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error('Invalid file');
    const bytes = await readBounded(file, limit);
    if (bytes.length > limit) throw new Error('File too large');
    return bytes.toString('utf8');
  } finally {
    await file.close();
  }
}

export async function environmentDetail(entry: EnvironmentEntry) {
  if (!entry.document) return entry.info;
  try {
    const text = cleanText(await localText(entry.document, 128 * 1024)).trim();
    return [entry.info, text || tr('空文件', 'Empty file')].join('\n\n');
  } catch {
    return (
      entry.info +
      '\n\n' +
      tr(
        '无法预览，请检查文件权限、链接或大小（上限 128 KiB）。',
        'Cannot preview. Check permissions, links or size (128 KiB limit).',
      )
    );
  }
}

const scopeLabel = (scope?: string) =>
  scope === 'project' ? tr('项目', 'Project') : scope === 'user' ? tr('用户', 'User') : tr('会话', 'Session');

async function agentsAt(root: string, scope: string): Promise<EnvironmentEntry[]> {
  const dir = join(root, 'agents');
  const files = await readdir(dir, {withFileTypes: true});
  return files
    .filter((f) => f.isFile() && !f.name.startsWith('.') && f.name.endsWith('.md'))
    .map((f) => {
      const path = join(dir, f.name);
      return {
        label: oneLine(f.name.slice(0, -3)),
        detail: scopeLabel(scope),
        info: oneLine(path),
        document: path,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

async function ruleAt(cwd: string, label: string): Promise<EnvironmentEntry[]> {
  const path = join(cwd, label);
  return (await stat(path)).isFile() ? [{label, info: oneLine(path), document: path}] : [];
}

async function mcpAt(root: string, scope: string) {
  const path = join(root, 'mcp.json');
  const config = JSON.parse((await localText(path, 1024 * 1024)).replace(/^\uFEFF/, ''));
  const record = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (!record(config)) throw new Error('Invalid MCP config');
  const servers = config.mcpServers === undefined ? {} : config.mcpServers;
  if (!record(servers)) throw new Error('Invalid MCP servers');
  // Retain names and flags only. Environment variables, URLs and arguments may contain credentials.
  return Object.entries(servers).map(([name, value]) => {
    if (!record(value) || (value.enabled !== undefined && typeof value.enabled !== 'boolean')) {
      throw new Error('Invalid MCP server');
    }
    const override = !('command' in value || 'url' in value || 'type' in value);
    const invalidOverride =
      override && Object.keys(value).some((key) => !['enabled', 'exposure', 'toolExposure'].includes(key));
    return {name, scope, override, invalidOverride, enabled: value.enabled};
  });
}

export async function collectEnvironmentChoices(
  cwd: string,
  commands: readonly SlashCommand[] | undefined,
): Promise<EnvironmentSection[]> {
  const user = agentDir();
  const project = join(cwd, '.pi');
  const issues = new Set<string>();
  const optional = async <T>(key: string, request: Promise<T[]>): Promise<T[]> => {
    try {
      return await request;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') issues.add(key);
      return [];
    }
  };
  const [globalMcp, projectMcp, globalAgents, localAgents, rules] = await Promise.all([
    optional('mcp', mcpAt(user, 'user')),
    optional('mcp', mcpAt(project, 'project')),
    optional('agents', agentsAt(user, 'user')),
    optional('agents', agentsAt(project, 'project')),
    Promise.all(
      ['AGENTS.md', 'CLAUDE.md', '.pi/AGENTS.md'].map((rel) => optional('rules', ruleAt(cwd, rel))),
    ),
  ]);
  const configs = new Map<string, {scope: string; enabled: boolean}>();
  for (const server of [...globalMcp, ...projectMcp]) {
    // Only a partial project override inherits the user's enabled flag.
    const previous = server.override ? configs.get(server.name) : undefined;
    if (server.override && (!previous || server.invalidOverride)) {
      issues.add('mcp');
      continue;
    }
    configs.set(server.name, {
      scope: previous ? tr('用户 + 项目', 'User + project') : scopeLabel(server.scope),
      enabled: server.enabled ?? previous?.enabled ?? true,
    });
  }
  const servers = Array.from(configs, ([name, {scope, enabled}]) => ({
    label: oneLine(name),
    detail: enabled ? scope : tr('已禁用', 'Disabled'),
    info: [
      scope,
      enabled ? '' : tr('配置已禁用', 'Disabled in config'),
      tr('连接状态未知', 'Connection status unknown'),
    ]
      .filter(Boolean)
      .join('\n'),
  }));
  const commandRows = (source: 'skill' | 'extension') =>
    (commands ?? [])
      .filter((c) => c.source === source)
      .map((c) => ({
        label: oneLine(source === 'skill' ? c.name.replace(/^skill:/, '') : '/' + c.name),
        detail: scopeLabel(c.sourceInfo?.scope),
        info: [oneLine(c.description || ''), '/' + oneLine(c.name), oneLine(c.sourceInfo?.path ?? '')]
          .filter(Boolean)
          .join('\n\n'),
      }));
  const skills = commandRows('skill');
  const extensions = commandRows('extension');
  const agents = [...localAgents, ...globalAgents];
  const files = rules.flat();
  const count = (key: string, n: number) => (issues.has(key) ? tr('读取异常', 'Read error') : String(n));
  const unknown = tr('未知', 'Unknown');
  const note = commands ? undefined : tr('Pi 命令列表暂不可用。', 'Pi command list unavailable.');
  return [
    {
      label: 'MCP',
      detail: issues.has('mcp')
        ? tr('配置异常', 'Config error')
        : tr(servers.length + ' 个配置', servers.length + ' configured'),
      entries: servers,
      note: issues.has('mcp')
        ? tr('部分 mcp.json 无法读取或格式错误。', 'Some mcp.json files are unreadable or invalid.')
        : commands?.some((c) => c.name === 'mcp' && c.source === 'extension')
          ? tr('仅列出配置，用 /mcp 查看连接状态。', 'Configured servers. Use /mcp for live status.')
          : tr('仅列出 mcp.json 配置，连接状态未知。', 'Only mcp.json entries. Connection status unknown.'),
    },
    {label: 'Skills', detail: commands ? String(skills.length) : unknown, entries: skills, note},
    {
      label: 'Extensions',
      detail: commands ? tr(extensions.length + ' 条命令', extensions.length + ' commands') : unknown,
      entries: extensions,
      note,
    },
    {label: 'Agents', detail: count('agents', agents.length), entries: agents},
    {label: 'Rules', detail: count('rules', files.length), entries: files},
  ];
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type TodoEntry = {text: string; status: TodoStatus; line?: number};
export type TodoSummary = {
  items: TodoEntry[];
  done: number;
  total: number;
  active?: TodoEntry;
  planLabel?: string;
};

function normalizeTodoStatus(raw: unknown): TodoStatus {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'completed' || value === 'done' || value === 'finished') return 'completed';
  if (value === 'in_progress' || value === 'in-progress' || value === 'running' || value === 'active')
    return 'in_progress';
  if (value === 'cancelled' || value === 'canceled' || value === 'skipped') return 'cancelled';
  return 'pending';
}

function parseTodoToolArgs(args: unknown): TodoEntry[] | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const obj = args as Record<string, unknown>;
  const list = Array.isArray(obj.todos)
    ? obj.todos
    : Array.isArray(obj.items)
      ? obj.items
      : Array.isArray(obj.steps)
        ? obj.steps
        : Array.isArray(obj.plan)
          ? obj.plan
          : undefined;
  if (!list?.length) return undefined;
  const parsed: TodoEntry[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const label =
      typeof rec.content === 'string'
        ? rec.content
        : typeof rec.title === 'string'
          ? rec.title
          : typeof rec.text === 'string'
            ? rec.text
            : typeof rec.step === 'string'
              ? rec.step
              : '';
    const clean = oneLine(label);
    if (!clean) continue;
    parsed.push({
      text: clean,
      status: normalizeTodoStatus(rec.status ?? (rec.done === true ? 'completed' : undefined)),
    });
  }
  return parsed.length ? parsed : undefined;
}

const CHECKLIST_QUICK_RE = /^\s*[-*]\s+\[[ xX\-~]\]/m;

export function parseMarkdownChecklist(
  text: string,
  minimum = 2,
  topLevelOnly = false,
): TodoEntry[] | undefined {
  if (!text.includes('[') || !CHECKLIST_QUICK_RE.test(text)) return undefined;
  const matched: Array<{indent: number; entry: TodoEntry}> = [];
  let fence = '';
  const rawLines = text.split('\n');
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const line = rawLines[lineIdx]!;
    const boundary = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (boundary?.[1]?.startsWith(fence) && !boundary[2]?.trim()) fence = '';
      continue;
    }
    if (boundary) {
      fence = boundary[1]!;
      continue;
    }
    const match = /^(\s*)[-*]\s+\[([ xX\-~])\]\s+(.+)$/.exec(line);
    if (!match) continue;
    const indent = match[1]!.replace(/\t/g, '  ').length;
    const mark = match[2]!;
    const label = oneLine(match[3]!);
    if (!label) continue;
    const status: TodoStatus =
      mark === 'x' || mark === 'X' ? 'completed' : mark === '-' || mark === '~' ? 'in_progress' : 'pending';
    matched.push({indent, entry: {text: label, status, line: lineIdx}});
  }
  const minIndent =
    topLevelOnly && matched.length ? Math.min(...matched.map((item) => item.indent)) : undefined;
  const entries = (
    minIndent === undefined ? matched : matched.filter((item) => item.indent === minIndent)
  ).map((item) => item.entry);
  return entries.length >= minimum ? entries : undefined;
}

export function extractTurnTodos(items: readonly Item[]): TodoSummary | undefined {
  let turnStart = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.kind === 'user') {
      turnStart = i;
      break;
    }
  }
  let entries: TodoEntry[] | undefined;
  for (let i = turnStart; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === 'tool' && /todo|plan|task_list|checklist/i.test(item.name)) {
      const fromTool = parseTodoToolArgs(item.args);
      if (fromTool) entries = fromTool;
    }
  }
  if (!entries) {
    for (let i = items.length - 1; i >= turnStart; i--) {
      const item = items[i]!;
      if (item.kind === 'assistant' && item.text) {
        const fromMd = parseMarkdownChecklist(item.text);
        if (fromMd) {
          entries = fromMd;
          break;
        }
      }
    }
  }
  if (!entries?.length) return undefined;
  const done = entries.filter((e) => e.status === 'completed').length;
  const active =
    entries.find((e) => e.status === 'in_progress') ?? entries.find((e) => e.status === 'pending');
  return {items: entries, done, total: entries.length, active};
}

export function streamOutputChars(items: readonly Item[]): number {
  let turnStart = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.kind === 'user') {
      turnStart = i + 1;
      break;
    }
  }
  let chars = 0;
  for (let i = turnStart; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === 'assistant' || item.kind === 'thinking') chars += item.text.length;
  }
  return chars;
}

export function latestTurnAssistantText(items: readonly Item[]): string | undefined {
  let lastUser = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.kind === 'user') {
      lastUser = i;
      break;
    }
  }
  for (let i = items.length - 1; i > lastUser; i--) {
    const item = items[i]!;
    if (item.kind === 'assistant' && item.text.trim()) return item.text;
  }
  return undefined;
}

export function buildPlanPrompt(task: string): string {
  return [
    tr('[Plan Mode — 只读规划阶段]', '[Plan mode — read only]'),
    tr(
      '请先调研相关代码，不要修改任何文件、不要执行有副作用的写命令。',
      'Inspect the relevant code without making any changes or running commands with side effects.',
    ),
    tr(
      '输出 Markdown 计划，写明目标、涉及文件和验证方式。优先拆成 3–8 个有独立验收条件的阶段，每步用一行 `- [ ] 操作及验收条件`，按依赖排序，不嵌套，最后一步做整体验证。等待我批准后再执行。',
      'Write a Markdown plan with goals, files and validation. Prefer 3–8 phases with independent acceptance criteria, using one flat `- [ ] action and acceptance criteria` per step in dependency order. Finish with overall validation. Wait for approval.',
    ),
    '',
    tr('需求：', 'Task: '),
    task.trim(),
  ].join('\n');
}

export type OutlineEntry = {
  turnIndex: number;
  anchor: number;
  text: string;
  timestamp?: number;
  toolCount: number;
  changedFiles: string[];
  replyPreview: string;
  hasError: boolean;
};

export function conversationOutline(items: readonly Item[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let current:
    | {
        turnIndex: number;
        anchor: number;
        text: string;
        timestamp?: number;
        toolCount: number;
        files: Set<string>;
        replyPreview: string;
        hasError: boolean;
      }
    | undefined;
  const flush = () => {
    if (!current) return;
    entries.push({
      turnIndex: current.turnIndex,
      anchor: current.anchor,
      text: current.text,
      timestamp: current.timestamp,
      toolCount: current.toolCount,
      changedFiles: [...current.files],
      replyPreview: current.replyPreview,
      hasError: current.hasError,
    });
  };
  let turnIndex = -1;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === 'user') {
      flush();
      turnIndex++;
      current = {
        turnIndex,
        anchor: i,
        text: item.text,
        timestamp: item.timestamp,
        toolCount: 0,
        files: new Set(),
        replyPreview: '',
        hasError: false,
      };
    } else if (current) {
      if (item.kind === 'tool' && !(item as ToolItem).parentId) {
        current.toolCount++;
        if (
          (item.name === 'edit' || item.name === 'write') &&
          item.status === 'done' &&
          item.args &&
          typeof item.args === 'object'
        ) {
          const args = item.args as {path?: unknown; file_path?: unknown};
          const p =
            typeof args.path === 'string'
              ? args.path
              : typeof args.file_path === 'string'
                ? args.file_path
                : '';
          if (p) current.files.add(p);
        }
      } else if (item.kind === 'assistant' && item.text.trim()) {
        current.replyPreview = item.text;
      } else if (item.kind === 'error') {
        current.hasError = true;
      }
    }
  }
  flush();
  return entries;
}
