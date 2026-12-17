import {existsSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';

import type {SlashCommand, Snapshot} from './chat.js';
import type {Choice} from './panels.js';
import {agentDir} from './settings.js';
import {modelName, oneLine, shortTokens, thinkingName} from './text.js';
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
    {id: 'user', label: '提问', tone: 'brand'},
    {id: 'assistant', label: '回复', tone: 'text'},
    {id: 'thinking', label: '思考', tone: 'codeKeyword'},
    {id: 'tool', label: '工具', tone: 'warning'},
  ];
  return specs
    .filter(s => buckets[s.id] > 0)
    .map(s => {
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
  let current: {turnIndex: number; text: string; timestamp?: number; toolCount: number; files: Set<string>} | undefined;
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
      if ((item.name === 'edit' || item.name === 'write') && item.status === 'done' && item.args && typeof item.args === 'object') {
        const args = item.args as {path?: unknown; file_path?: unknown};
        const p = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : '';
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

async function listDirNames(dir: string, suffix?: string): Promise<string[]> {
  try {
    const entries = await readdir(dir);
    return entries
      .filter(name => !name.startsWith('.') && (!suffix || name.endsWith(suffix)))
      .map(name => suffix ? name.slice(0, -suffix.length) : name)
      .sort();
  } catch {
    return [];
  }
}

export async function collectEnvironmentChoices(
  cwd: string,
  snapshot: Snapshot,
  commands: readonly SlashCommand[],
): Promise<Choice[]> {
  const agentRoot = agentDir();
  const [userAgents, projectAgents, extensions] = await Promise.all([
    listDirNames(join(agentRoot, 'agents'), '.md'),
    listDirNames(join(cwd, '.pi', 'agents'), '.md'),
    listDirNames(join(agentRoot, 'extensions')),
  ]);

  const ruleFiles = ['AGENTS.md', 'CLAUDE.md', '.pi/AGENTS.md']
    .filter(rel => existsSync(join(cwd, rel)));

  const state = snapshot.state;
  const choices: Choice[] = [
    {group: '会话状态', label: 'Session ID', detail: state?.sessionId || '(未连接)'},
    {group: '会话状态', label: '模型与推理', detail: `${modelName(state?.model)} · ${thinkingName(state?.thinkingLevel)}`},
    {group: '会话状态', label: '消息 / 队列', detail: `${state?.messageCount ?? 0} 条 · steering=${state?.steeringMode ?? 'all'} · followUp=${state?.followUpMode ?? 'all'}`},
    {group: '会话状态', label: '自动压缩', detail: state?.autoCompactionEnabled ? '开启' : '关闭'},
  ];

  if (snapshot.stats) {
    const tokens = shortTokens(snapshot.stats.tokens.total);
    const cost = '$' + Number(snapshot.stats.cost.toPrecision(4));
    choices.push({group: '会话状态', label: '会话用量', detail: `${tokens} tok · ${cost}`});
  }

  const extCmds = commands.filter(c => c.source === 'extension').map(c => '/' + c.name);
  const skillCmds = commands.filter(c => c.source === 'skill').map(c => '/' + c.name);
  const promptCmds = commands.filter(c => c.source === 'prompt').map(c => '/' + c.name);

  choices.push(
    {group: '扩展与能力', label: '已发现扩展文件', detail: extensions.length ? extensions.slice(0, 6).join(', ') + (extensions.length > 6 ? ` +${extensions.length - 6}` : '') : '无'},
    {group: '扩展与能力', label: '扩展命令', detail: extCmds.length ? `${extCmds.length} 个 (${extCmds.slice(0, 4).join(', ')})` : '0 个'},
    {group: '扩展与能力', label: 'Skills', detail: skillCmds.length ? `${skillCmds.length} 个 (${skillCmds.slice(0, 4).join(', ')})` : '0 个'},
    {group: '扩展与能力', label: 'Prompt 模板', detail: promptCmds.length ? `${promptCmds.length} 个` : '0 个'},
  );

  const allAgents = [
    ...userAgents.map(a => `${a} (user)`),
    ...projectAgents.map(a => `${a} (project)`),
  ];
  choices.push({
    group: '子代理与规则',
    label: 'Agent 定义',
    detail: allAgents.length ? allAgents.slice(0, 6).join(', ') + (allAgents.length > 6 ? ` +${allAgents.length - 6}` : '') : '未配置 (~/.pi/agent/agents)',
  });
  choices.push({
    group: '子代理与规则',
    label: '项目规则文件',
    detail: ruleFiles.length ? ruleFiles.join(', ') : '无 (未发现 AGENTS.md)',
  });
  choices.push({
    group: '子代理与规则',
    label: '工作目录',
    detail: oneLine(cwd),
  });
  return choices;
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type TodoEntry = {text: string; status: TodoStatus};
export type TodoSummary = {items: TodoEntry[]; done: number; total: number; active?: TodoEntry};

function normalizeTodoStatus(raw: unknown): TodoStatus {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'completed' || value === 'done' || value === 'finished') return 'completed';
  if (value === 'in_progress' || value === 'in-progress' || value === 'running' || value === 'active') return 'in_progress';
  if (value === 'cancelled' || value === 'canceled' || value === 'skipped') return 'cancelled';
  return 'pending';
}

function parseTodoToolArgs(args: unknown): TodoEntry[] | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const obj = args as Record<string, unknown>;
  const list = Array.isArray(obj.todos) ? obj.todos
    : Array.isArray(obj.items) ? obj.items
    : Array.isArray(obj.steps) ? obj.steps
    : Array.isArray(obj.plan) ? obj.plan
    : undefined;
  if (!list?.length) return undefined;
  const parsed: TodoEntry[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const label = typeof rec.content === 'string' ? rec.content
      : typeof rec.title === 'string' ? rec.title
      : typeof rec.text === 'string' ? rec.text
      : typeof rec.step === 'string' ? rec.step
      : '';
    const clean = oneLine(label);
    if (!clean) continue;
    parsed.push({text: clean, status: normalizeTodoStatus(rec.status ?? (rec.done === true ? 'completed' : undefined))});
  }
  return parsed.length ? parsed : undefined;
}

const CHECKLIST_QUICK_RE = /^\s*[-*]\s+\[[ xX\-~]\]/m;

function parseMarkdownChecklist(text: string): TodoEntry[] | undefined {
  if (!text.includes('[') || !CHECKLIST_QUICK_RE.test(text)) return undefined;
  const entries: TodoEntry[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^\s*[-*]\s+\[([ xX\-~])\]\s+(.+)$/.exec(line);
    if (!match) continue;
    const mark = match[1]!;
    const label = oneLine(match[2]!);
    if (!label) continue;
    const status: TodoStatus = mark === 'x' || mark === 'X' ? 'completed'
      : mark === '-' || mark === '~' ? 'in_progress'
      : 'pending';
    entries.push({text: label, status});
  }
  return entries.length >= 2 ? entries : undefined;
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
  const done = entries.filter(e => e.status === 'completed').length;
  const active = entries.find(e => e.status === 'in_progress') ?? entries.find(e => e.status === 'pending');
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
    '[Plan Mode — 只读规划阶段]',
    '请先调研相关代码，不要修改任何文件、不要执行有副作用的写命令。',
    '输出一份清晰的 Markdown 实施计划（包含目标、涉及文件、分步清单 `- [ ] ...` 与验证方式），等待我审阅批准后再执行。',
    '',
    '需求：',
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
  let current: {
    turnIndex: number;
    anchor: number;
    text: string;
    timestamp?: number;
    toolCount: number;
    files: Set<string>;
    replyPreview: string;
    hasError: boolean;
  } | undefined;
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
        if ((item.name === 'edit' || item.name === 'write') && item.status === 'done' && item.args && typeof item.args === 'object') {
          const args = item.args as {path?: unknown; file_path?: unknown};
          const p = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : '';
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
