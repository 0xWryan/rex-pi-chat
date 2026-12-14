import type {Attachment} from './attachments.js';
import type {Chat, Dialog} from './chat.js';
import type {Choice, SlashItem} from './panels.js';
import type {Point} from './pointer.js';
import {oneLine} from './text.js';
import type {Item} from './transcript.js';
import type {ChatRow, Layout} from './views.js';

export type MenuKind =
  | 'diff' | 'queue' | 'related' | 'message' | 'retry' | 'models' | 'levels'
  | 'branches' | 'sessions' | 'fork' | 'help' | 'archive' | 'actions' | 'rename'
  | 'context' | 'files' | 'commands' | 'code' | 'attachments' | 'changelog';

export type Menu = {
  id: number;
  folder?: string;
  kind: MenuKind;
  options?: Choice[];
  description?: string;
};

export const MENU_NAMES: Record<MenuKind, string> = {
  changelog: 'Changelog',
  diff: 'Git changes', queue: '等待发送', related: '关联会话', message: '消息操作', retry: '重新发送提问', attachments: '管理附件',
  actions: '更多操作', archive: '已归档', rename: '重命名会话', context: 'Context',
  files: '引用项目路径', commands: '命令', code: '代码',
  models: 'Models', levels: 'Thinking', branches: '切换分支', sessions: '会话历史', fork: '分叉会话', help: '快捷键与用量',
};

export const SEARCH_LABELS: Partial<Record<MenuKind, string>> = {
  archive: '搜索已归档会话…',
  files: '搜索项目文件，可附加行号（再按 @ 输入字符）…',
  commands: '搜索命令…',
  models: '搜索模型或提供商…',
  branches: '搜索本地分支…',
  sessions: '搜索标题或聊天内容…',
  fork: '搜索分叉点消息…',
};

export const HELP_CHOICES: Choice[] = [
  {label: '跳到上一条 / 下一条提问', detail: 'Ctrl+↑ / Ctrl+↓'},
  {label: '查找会话内容', detail: 'Ctrl+F · ↑ ↓ 跳转'},
  {label: '添加或管理附件 / 粘贴图片', detail: 'Ctrl+G / Ctrl+V'},
  {label: '拖选复制 / 原生选择模式', detail: '鼠标拖动 / Ctrl+Y'},
  {label: '命令面板 / 引用文件', detail: 'Ctrl+K / @'},
  {label: '发送 / 运行中引导', detail: 'Enter'},
  {label: '换行 / 运行中排队跟进', detail: 'Shift+Enter / Alt+Enter'},
  {label: '直接执行 Shell（!! 忽略上下文）', detail: '!cmd / !!cmd'},
  {label: '展开 / 折叠全部工具与思考', detail: 'Ctrl+O'},
  {label: '切换推理级别（循环 / 菜单）', detail: 'Shift+Tab / Ctrl+T'},
  {label: '切换模型 / 分支', detail: 'Ctrl+P · Ctrl+L / /branch'},
  {label: '展开 / 收起左侧会话栏', detail: 'Ctrl+B'},
  {label: '新建 / 搜索会话 / 分叉', detail: 'Ctrl+N / Ctrl+R / /fork'},
  {label: 'Compact context / Rex 分屏', detail: '/compact / /split'},
  {label: '停止生成 / 退出', detail: 'Esc · Ctrl+C / Ctrl+Q'},
  {label: '滚动 / 跟随最新', detail: 'PgUp · PgDn / Ctrl+End'},
];

export const SOURCE_BADGES: Record<string, string> = {
  skill: '技能',
  prompt: '模板',
  extension: '扩展',
};

export const MAX_HISTORY = 200;
export const MAX_CACHED_SESSIONS = 30;
export const MAX_ATTACHMENT_SESSIONS = 8;

export function builtinSlashItems(hasWorkspace: boolean): SlashItem[] {
  return [
    {command: '/new', description: '新建空白会话'},
    {command: '/archive', description: '查看并恢复已归档会话'},
    {command: '/context', description: 'Context window'},
    {command: '/resume', description: '切换或搜索历史会话'},
    {command: '/model', description: '切换模型与提供商'},
    {command: '/thinking', description: '调整推理思考强度'},
    {command: '/branch', description: '切换本地 Git 分支'},
    {command: '/compact', description: 'Compact context'},
    {command: '/fork', description: '从历史消息分叉新会话'},
    {command: '/name', description: '重命名当前会话 (/name 标题)'},
    {command: '/diff', description: '审阅工作区变更'},
    {command: '/status', description: '查看 Git 工作区状态'},
    {command: '/copy', description: '复制最近一条 AI 回复'},
    {command: '/export', description: '导出当前会话为 HTML'},
    {command: '/expand', description: '展开或折叠全部工具与思考'},
    ...(hasWorkspace ? [{command: '/split', description: '在 Rex 中打开右侧分屏终端', badge: 'Rex'}] : []),
    {command: '/help', description: '查看快捷键与会话用量'},
    {command: '/changelog', description: '查看 Pi Chat 更新记录'},
  ];
}

export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  '/new', '/archive', '/context', '/resume', '/model', '/thinking', '/branch', '/changelog',
  '/compact', '/fork', '/name', '/diff', '/status', '/copy', '/export', '/expand', '/split', '/help',
]);

// Read-only UI commands that are safe to run while Pi is busy streaming/working.
export const BUSY_SAFE_COMMANDS: ReadonlySet<string> = new Set([
  '/help', '/copy', '/expand', '/diff', '/status', '/context', '/archive', '/resume', '/split', '/changelog',
]);

export function isBuiltinOrBash(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return false;
  if (trimmed.startsWith('!')) return true;
  if (!trimmed.startsWith('/')) return false;
  const cmd = trimmed.split(/\s+/, 1)[0]!.toLowerCase();
  return BUILTIN_COMMANDS.has(cmd);
}

export const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));

export function normalizeOffset(next: number | undefined, bottom: number): number | undefined {
  if (next === undefined || next >= bottom) return undefined;
  return Math.max(0, next);
}

// Keep the same message visible even when the viewport starts on a blank separator.
export function reflowOffset(before: ChatRow[], after: ChatRow[], top: number, bottom: number): number {
  let start = top;
  while (start < before.length && before[start]?.anchor === undefined) start++;
  const anchor = before[start]?.anchor;
  if (anchor === undefined) return clamp(top, 0, bottom);
  const next = after.findIndex(row => row.anchor === anchor);
  if (next < 0) return clamp(top, 0, bottom);
  if (start > top) return clamp(next - (start - top), 0, bottom);
  while (start > 0 && before[start - 1]?.anchor === anchor) start--;
  const length = (rows: ChatRow[], i: number) => {
    let end = i + 1;
    while (rows[end]?.anchor === anchor) end++;
    return end - i;
  };
  const size = length(after, next);
  const relative = Math.round((top - start) * size / length(before, start));
  return clamp(next + Math.min(size - 1, relative), 0, bottom);
}

export function clampDragPoint(eventX: number, eventY: number, layout: Layout, top: number): Point {
  const clampedY = clamp(eventY, layout.chatY, Math.max(layout.chatY, layout.statusY - 1));
  return {x: eventX - layout.laneLeft - 2, y: top + clampedY - layout.chatY};
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function setBoundedMap<K, V>(old: Map<K, V>, key: K, value: V, limit: number): Map<K, V> {
  const next = new Map(old);
  setBounded(next, key, value, limit);
  return next;
}

export function pushBoundedHistory(history: string[], text: string, limit = MAX_HISTORY): void {
  if (history.at(-1) === text) return;
  history.push(text);
  if (history.length > limit) history.splice(0, history.length - limit);
}

export function mergeAttachments(
  existing: readonly Attachment[],
  incoming: readonly Attachment[],
  mode: 'replace' | 'prepend' | 'append',
  limitBytes: number,
): {files: Attachment[]; overflow: boolean} {
  const ordered = mode === 'replace'
    ? [...incoming]
    : mode === 'prepend'
      ? [...incoming, ...existing]
      : [...existing, ...incoming];
  const files: Attachment[] = [];
  let total = 0;
  let overflow = false;
  for (const file of ordered) {
    if (total + file.size > limitBytes) {
      overflow = true;
      continue;
    }
    files.push(file);
    total += file.size;
  }
  return {files, overflow};
}

function isStepItem(item?: Item): boolean {
  return item?.kind === 'thinking' || (item?.kind === 'tool' && !/^(local-bash-|shell-)/.test(item.id));
}

// Preserve expanded state when a live streaming thinking block finalizes to a persisted thinking ID.
export function migrateStreamExpansion(
  expanded: ReadonlySet<string>,
  prevItems: readonly Item[],
  nextItems: readonly Item[],
): Set<string> | undefined {
  const hasStreamThinking = expanded.has('stream-thinking');
  const hasStreamGroup = expanded.has('steps:stream-thinking');
  if (!hasStreamThinking && !hasStreamGroup) return undefined;
  const hadStream = prevItems.some(item => item.id === 'stream-thinking');
  const stillStreaming = nextItems.some(item => item.id === 'stream-thinking');
  if (!hadStream || stillStreaming) return undefined;

  const prevIds = new Set(prevItems.map(item => item.id));
  let finalizedIndex = -1;
  for (let i = nextItems.length - 1; i >= 0; i--) {
    const item = nextItems[i]!;
    if (item.kind === 'thinking' && !prevIds.has(item.id)) {
      finalizedIndex = i;
      break;
    }
  }
  if (finalizedIndex < 0) return undefined;

  const finalized = nextItems[finalizedIndex]!;
  let groupStart = finalizedIndex;
  while (groupStart > 0 && isStepItem(nextItems[groupStart - 1])) groupStart--;
  const groupId = 'steps:' + nextItems[groupStart]!.id;

  const next = new Set(expanded);
  next.delete('stream-thinking');
  next.delete('steps:stream-thinking');
  if (hasStreamGroup) next.add(groupId);
  if (hasStreamThinking) next.add(finalized.id);
  return next;
}

export function extensionChoices(chat: Chat, dialog: Dialog): Choice[] {
  if (dialog.method === 'select') {
    return dialog.options.map(value => ({label: oneLine(value), action: () => chat.reply({value})}));
  }
  if (dialog.method === 'confirm') {
    return [
      {label: '否', action: () => chat.reply({confirmed: false})},
      {label: '是', action: () => chat.reply({confirmed: true})},
    ];
  }
  return [];
}
