import {basename, dirname} from 'node:path';

import type {Attachment} from './attachments.js';
import type {Chat, Dialog} from './chat.js';
import type {Choice, SlashItem} from './panels.js';
import type {PeerInfo} from './peer-bus.js';
import type {Point} from './pointer.js';
import {oneLine, userText} from './text.js';
import type {Item} from './transcript.js';
import type {ChatRow, Layout} from './views.js';

export type MenuKind =
  | 'diff' | 'queue' | 'related' | 'message' | 'retry' | 'models' | 'levels'
  | 'branches' | 'sessions' | 'dashboard' | 'fork' | 'rewind' | 'tree' | 'outline' | 'peers' | 'peerMessage' | 'handoff' | 'collab'
  | 'help' | 'archive' | 'actions' | 'rename'
  | 'context' | 'settings' | 'inspect' | 'worktree' | 'worktreeAdd' | 'plan'
  | 'files' | 'commands' | 'code' | 'attachments' | 'changelog' | 'subagent' | 'supervisor';

export type Menu = {
  id: number;
  folder?: string;
  kind: MenuKind;
  options?: Choice[];
  description?: string;
  back?: () => void;
};

export const MENU_NAMES: Record<MenuKind, string> = {
  changelog: 'Changelog',
  diff: 'Git changes', queue: '等待发送', related: '关联会话', message: '消息操作', retry: '重新发送提问', attachments: '管理附件',
  actions: '更多操作', archive: '已归档', rename: '重命名会话', context: 'Context',
  settings: 'Settings', inspect: '环境诊断', worktree: 'Git Worktrees', worktreeAdd: '新建 Worktree', plan: 'Plan Review',
  files: '引用项目路径', commands: '命令面板', code: '代码', subagent: 'Subagent', supervisor: '子代理决策',
  models: 'Models', levels: 'Thinking', branches: '切换分支', sessions: '会话历史', dashboard: 'Dashboard',
  fork: '分叉会话', rewind: 'Rewind 检查点', tree: '会话分支树', outline: '对话大纲',
  peers: '在线 Pi Chat 伙伴', peerMessage: '向伙伴发送任务', handoff: '任务交接 Handoff', collab: '多 Agent 协作中心', help: '快捷键与用量',
};

export const SEARCH_LABELS: Partial<Record<MenuKind, string>> = {
  diff: '搜索改动文件…',
  archive: '搜索已归档会话…',
  files: '搜索项目文件，可附加行号（再按 @ 输入字符）…',
  commands: '搜索命令与设置…',
  models: '搜索模型或提供商…',
  branches: '搜索本地分支…',
  sessions: '搜索标题或聊天内容…',
  dashboard: '搜索工作区会话…',
  fork: '搜索分叉点消息…',
  rewind: '搜索回退检查点…',
  tree: '搜索分支节点…',
  outline: '搜索提问、回复或改动文件…',
  peers: '搜索在线伙伴名称、目录或分支…',
  collab: '搜索直连 CLI、Peer 伙伴或编排示例…',
};

export const HELP_CHOICES: Choice[] = [
  {group: '编辑与发送', label: '发送 / 运行中引导', detail: 'Enter'},
  {group: '编辑与发送', label: '换行 / 运行中排队跟进', detail: 'Shift+Enter / Alt+Enter'},
  {group: '编辑与发送', label: '双击清空草稿 / 空草稿打开 Rewind', detail: 'Esc Esc'},
  {group: '编辑与发送', label: '删除至行首 / 删除前词 / 行首行尾', detail: 'Ctrl+U · Ctrl+W · Ctrl+A/E'},
  {group: '编辑与发送', label: '外置 $EDITOR 编辑长草稿', detail: 'Ctrl+X / /edit'},
  {group: '编辑与发送', label: '直接执行 Shell（!! 忽略上下文）', detail: '!cmd / !!cmd'},
  {group: '编辑与发送', label: '添加或管理附件 / 粘贴图片', detail: 'Ctrl+G / Ctrl+V'},
  {group: '导航与查找', label: '命令面板 / 行内 @ 伙伴与文件模糊补全', detail: 'Ctrl+K / @peer · @file'},
  {group: '导航与查找', label: '查找会话内容 / 对话大纲 / 跳转提问', detail: 'Ctrl+F · /outline · Ctrl+↑↓'},
  {group: '导航与查找', label: '拖选复制 / 原生选择模式', detail: '鼠标拖动 / Ctrl+Y'},
  {group: '导航与查找', label: '滚动 / 跟随最新', detail: 'PgUp · PgDn / Ctrl+End'},
  {group: '子代理与工具', label: '打开 / 聚焦子代理运行面板', detail: 'Ctrl+A（空草稿）/ /agents'},
  {group: '子代理与工具', label: '直连 Claude / Codex CLI · 查看伙伴 · 交接', detail: '/claude · /codex · /peers · /peer-to-peer'},
  {group: '子代理与工具', label: '面板快捷操作（引导 / 复制 / 打开）', detail: 's / c / o / Enter'},
  {group: '子代理与工具', label: '展开 / 折叠全部工具与思考', detail: 'Ctrl+O'},
  {group: '子代理与工具', label: '模型选单 / 快切轮换 / 推理级别', detail: 'Ctrl+L · Ctrl+P · Shift+Tab · Ctrl+T'},
  {group: '会话与 Git', label: '多会话总览 / 分支树 / 检查点回退', detail: '/dashboard · /tree · /rewind'},
  {group: '会话与 Git', label: '克隆会话 / 重载配置 / 双栏 Diff', detail: '/clone · /reload · /diff'},
  {group: '会话与 Git', label: 'Plan 规划模式 / 主题色板 / 任务清单', detail: '/plan · /theme · /todos'},
  {group: '会话与 Git', label: '设置面板 / 环境诊断 / Worktree', detail: 'F2 · /settings · /inspect · /worktree'},
  {group: '会话与 Git', label: '展开侧栏 / 新建 / 搜索会话', detail: 'Ctrl+B / Ctrl+N / Ctrl+R'},
  {group: '会话与 Git', label: 'Compact context / Rex 分屏', detail: '/compact / /split'},
  {group: '会话与 Git', label: '停止生成 / 安全退出', detail: 'Esc · Ctrl+C / Ctrl+Q'},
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
    {command: '/new', description: '新建空白会话 (/clear)'},
    {command: '/clear', description: '清空并新建空白会话 (/new 别名)'},
    {command: '/clone', description: '完整克隆当前会话开平行分支'},
    {command: '/reload', description: '重载 Pi 扩展、Skills 与规则配置'},
    {command: '/archive', description: '查看并恢复已归档会话'},
    {command: '/context', description: 'Context window 与占比拆解'},
    {command: '/dashboard', description: '多会话总览与预览面板'},
    {command: '/resume', description: '切换或搜索历史会话'},
    {command: '/rewind', description: '回退到历史检查点 (Esc Esc)'},
    {command: '/model', description: '切换模型 (/model 关键词直切)'},
    {command: '/thinking', description: '调整推理思考强度'},
    {command: '/branch', description: '切换本地 Git 分支'},
    {command: '/worktree', description: '查看或新建隔离 Git Worktree'},
    {command: '/compact', description: 'Compact context'},
    {command: '/fork', description: '从历史消息分叉新会话'},
    {command: '/tree', description: '查看并切换会话分支树'},
    {command: '/outline', description: '查看当前会话提问目录并快速跳转'},
    {command: '/plan', description: '只读 Plan 规划模式 (/plan 需求 · /plan review)'},
    {command: '/theme', description: '切换界面主题色板 (default/grok/tokyo/paper)'},
    {command: '/todos', description: '展开或收起当前任务进度清单'},
    {command: '/settings', description: '开关运行设置与通知偏好'},
    {command: '/inspect', description: '查看扩展、Skills、子代理与规则诊断'},
    {command: '/name', description: '重命名当前会话 (/name 标题)'},
    {command: '/diff', description: '双栏审阅工作区 Git 变更'},
    {command: '/files', description: '按目录浏览并引用项目文件或目录'},
    {command: '/status', description: '查看 Git 工作区状态'},
    {command: '/copy', description: '复制最近一条 AI 回复'},
    {command: '/export', description: '导出当前会话为 HTML'},
    {command: '/expand', description: '展开或折叠全部工具与思考'},
    {command: '/edit', description: '在 $EDITOR 中编辑当前草稿 (Ctrl+X)'},
    {command: '/agents', description: '打开或收起子代理运行面板'},
    {command: '/claude', description: '直连 Claude Code CLI 秒启（支持 --model/--worktree/--resume）'},
    {command: '/codex', description: '直连 OpenAI Codex CLI 秒启（支持 --model/--sandbox/--worktree/--resume）'},
    {command: '/peers', description: '查看并编排其他在线 Pi Chat 窗口'},
    {command: '/peer', description: '设置当前窗口的 Peer 角色名 (/peer 名称)'},
    {command: '/peer-to-peer', description: '窗口间打包交接上下文 (/peer-to-peer [@伙伴] 目标)'},
    {command: '/notify', description: '开关长任务完成与确认提醒'},
    ...(hasWorkspace ? [{command: '/split', description: '在 Rex 中打开右侧分屏终端', badge: 'Rex'}] : []),
    {command: '/help', description: '查看快捷键与会话用量'},
    {command: '/changelog', description: '查看 Pi Chat 更新记录'},
    {command: '/quit', description: '退出 Pi Chat (Ctrl+Q)'},
    {command: '/exit', description: '退出 Pi Chat (/quit 别名)'},
  ];
}

export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  '/new', '/clear', '/clone', '/reload', '/archive', '/context', '/dashboard', '/resume', '/rewind', '/model',
  '/thinking', '/branch', '/worktree', '/changelog', '/compact', '/fork', '/tree', '/outline', '/plan', '/theme',
  '/todos', '/settings', '/inspect', '/name', '/diff', '/files', '/status', '/copy', '/export', '/expand', '/edit',
  '/agents', '/claude', '/codex', '/peers', '/peer', '/peer-to-peer', '/notify', '/split', '/help', '/quit', '/exit',
]);

// Read-only UI commands that are safe to run while Pi is busy streaming/working.
export const BUSY_SAFE_COMMANDS: ReadonlySet<string> = new Set([
  '/help', '/copy', '/expand', '/edit', '/agents', '/peers', '/peer', '/notify', '/tree', '/outline', '/theme',
  '/todos', '/settings', '/inspect', '/dashboard', '/worktree', '/diff', '/files', '/status', '/context', '/archive',
  '/resume', '/split', '/changelog', '/quit', '/exit',
]);

export function splitCommand(text: string) {
  const command = text.match(/^\S+/)?.[0] ?? '';
  return {cmd: command.toLowerCase(), arg: text.slice(command.length).trimStart()};
}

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
  const chatBottom = layout.chatY + layout.chatRows;
  const clampedY = clamp(eventY, layout.chatY, Math.max(layout.chatY, chatBottom - 1));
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

export type TreeNodeLike = {
  entry: {
    id: string;
    type: string;
    timestamp?: string;
    message?: {role?: string; content?: unknown};
  };
  children: TreeNodeLike[];
  label?: string;
};

export type FlatTreeRow = {
  entryId: string;
  label: string;
  detail: string;
  active: boolean;
  isLeaf: boolean;
  canFork: boolean;
};

export function flattenSessionTree(roots: readonly TreeNodeLike[], leafId: string | null | undefined): FlatTreeRow[] {
  const activeIds = new Set<string>();
  const markActive = (node: TreeNodeLike): boolean => {
    let hit = Boolean(leafId && node.entry.id === leafId);
    for (const child of node.children) {
      if (markActive(child)) hit = true;
    }
    if (hit) activeIds.add(node.entry.id);
    return hit;
  };
  for (const root of roots) markActive(root);

  // Compress non-user entries by walking through them and surfacing user turns & branch points.
  type DisplayNode = {
    entryId: string;
    text: string;
    timestamp?: string;
    active: boolean;
    isLeaf: boolean;
    canFork: boolean;
    children: DisplayNode[];
  };

  const collectDisplay = (node: TreeNodeLike): DisplayNode[] => {
    const childDisplays = node.children.flatMap(collectDisplay);
    const isUser = node.entry.type === 'message' && node.entry.message?.role === 'user';
    const isLeaf = Boolean(leafId && node.entry.id === leafId);
    if (!isUser) {
      if (isLeaf && childDisplays.length === 0 && node.label?.trim()) {
        return [{
          entryId: node.entry.id,
          text: oneLine(node.label),
          timestamp: node.entry.timestamp,
          active: true,
          isLeaf: true,
          canFork: false,
          children: [],
        }];
      }
      return childDisplays;
    }
    const raw = userText(node.entry.message?.content as Parameters<typeof userText>[0]);
    const text = oneLine(node.label || raw) || '(空消息)';
    return [{
      entryId: node.entry.id,
      text,
      timestamp: node.entry.timestamp,
      active: activeIds.has(node.entry.id),
      isLeaf: isLeaf || (activeIds.has(node.entry.id) && childDisplays.every(c => !c.active)),
      canFork: true,
      children: childDisplays,
    }];
  };

  const displayRoots = roots.flatMap(collectDisplay);
  const rows: FlatTreeRow[] = [];

  const render = (node: DisplayNode, prefix: string, isLast: boolean, isRoot: boolean) => {
    const branch = isRoot ? '' : (isLast ? '└─ ' : '├─ ');
    const dot = node.active ? '● ' : '○ ';
    const parsedTime = node.timestamp ? new Date(node.timestamp) : undefined;
    const time = parsedTime && Number.isFinite(parsedTime.getTime()) ? parsedTime.toTimeString().slice(0, 5) : '';
    const detail = [time, node.isLeaf ? '当前' : node.active ? '主路径' : '分支'].filter(Boolean).join(' · ');
    rows.push({
      entryId: node.entryId,
      label: prefix + branch + dot + node.text,
      detail,
      active: node.isLeaf,
      isLeaf: node.isLeaf,
      canFork: node.canFork,
    });
    const nextPrefix = isRoot ? '' : prefix + (isLast ? '   ' : '│  ');
    for (let i = 0; i < node.children.length; i++) {
      render(node.children[i]!, nextPrefix, i === node.children.length - 1, false);
    }
  };

  for (let i = 0; i < displayRoots.length; i++) {
    render(displayRoots[i]!, '', i === displayRoots.length - 1, true);
  }
  return rows;
}

export type MentionCandidate = {
  kind: 'peer' | 'worker' | 'file';
  value: string;
  item: SlashItem;
};

const BUILTIN_WORKER_MENTIONS: ReadonlyArray<{id: string; name: string; description: string; keywords: readonly string[]}> = [
  {id: 'worker:claude', name: 'claude', description: 'Claude Code CLI · 主模型编排委派', keywords: ['claude', 'anthropic', 'cli']},
  {id: 'worker:codex', name: 'codex', description: 'OpenAI Codex CLI · 主模型编排委派', keywords: ['codex', 'openai', 'cli']},
];

// Detect commands like `/peer-to-peer @...` where `@` should only complete online Pi Chat peers.
export function isPeerOnlyMentionContext(text: string, mentionStart: number): boolean {
  const before = text.slice(0, mentionStart).trim();
  return /^\/peer-to-peer$/i.test(before);
}

export function filterPeersForMention(peers: readonly PeerInfo[], query: string): PeerInfo[] {
  const clean = query.trim().toLowerCase();
  if (!clean) return [...peers];
  const scored: Array<{peer: PeerInfo; rank: number}> = [];
  for (const peer of peers) {
    const name = peer.name.toLowerCase();
    const id = peer.id.toLowerCase();
    const branch = (peer.branch ?? '').toLowerCase();
    const dir = basename(peer.cwd).toLowerCase();
    let rank = -1;
    if (name === clean || id === clean) rank = 0;
    else if (name.startsWith(clean) || id.startsWith(clean)) rank = 1;
    else if (name.includes(clean) || id.includes(clean)) rank = 2;
    else if (branch.includes(clean) || dir.includes(clean)) rank = 3;
    if (rank >= 0) scored.push({peer, rank});
  }
  scored.sort((a, b) => a.rank - b.rank || b.peer.updatedAt - a.peer.updatedAt);
  return scored.map(entry => entry.peer);
}

export function buildMentionCandidates(
  peers: readonly PeerInfo[],
  filePaths: readonly string[],
  query: string,
  peerOnly: boolean,
): MentionCandidate[] {
  const matchedPeers = filterPeersForMention(peers, query);
  const nameCounts = new Map<string, number>();
  for (const peer of peers) {
    const key = peer.name.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const peerCandidates: MentionCandidate[] = matchedPeers.map(peer => {
    const duplicate = (nameCounts.get(peer.name.toLowerCase()) ?? 0) > 1;
    const hasSpace = /\s/.test(peer.name);
    const insertToken = duplicate || hasSpace ? peer.id : peer.name;
    const badge = peer.phase === 'working'
      ? '伙伴·运行中'
      : peer.phase === 'stopping'
        ? '伙伴·停止中'
        : '伙伴·空闲';
    const meta = [
      duplicate ? peer.id : '',
      peer.branch,
      peer.model,
      basename(peer.cwd),
    ].filter(Boolean).join(' · ');
    return {
      kind: 'peer',
      value: insertToken,
      item: {
        id: `peer:${peer.id}`,
        command: duplicate ? `@${peer.name} (${peer.id})` : `@${peer.name}`,
        description: meta || peer.id,
        badge,
      },
    };
  });

  if (peerOnly) return peerCandidates;

  const cleanQuery = query.trim().toLowerCase();
  const workerCandidates: MentionCandidate[] = BUILTIN_WORKER_MENTIONS
    .filter(w => !cleanQuery || w.name.includes(cleanQuery) || w.keywords.some(k => k.includes(cleanQuery)))
    .map(w => ({
      kind: 'worker',
      value: w.name,
      item: {
        id: w.id,
        command: '@' + w.name,
        description: w.description,
        badge: 'CLI',
      },
    }));

  const fileCandidates: MentionCandidate[] = filePaths.map(rawPath => {
    const suffix = rawPath.match(/:\d+(?:-\d+)?$/)?.[0] ?? '';
    const cleanPath = suffix ? rawPath.slice(0, rawPath.length - suffix.length) : rawPath;
    const dir = dirname(cleanPath);
    return {
      kind: 'file',
      value: rawPath,
      item: {
        id: rawPath,
        command: '@' + basename(cleanPath) + suffix,
        description: dir === '.' ? './' : dir,
        badge: '文件',
      },
    };
  });

  return [...peerCandidates, ...workerCandidates, ...fileCandidates];
}

export function buildCollabChoices(params: {
  selfName: string;
  peerListening: boolean;
  onlinePeers: readonly PeerInfo[];
  hasWorkspace: boolean;
  hasSubagentRuns: boolean;
  actions: {
    prefill: (text: string) => void;
    openPeers: () => void;
    openHandoff: () => void;
    openAgents: () => void;
    openSplit?: () => void;
  };
}): Choice[] {
  const {selfName, peerListening, onlinePeers, hasWorkspace, hasSubagentRuns, actions} = params;
  const peerSummary = onlinePeers.length
    ? onlinePeers.slice(0, 5).map(p =>
      `• @${p.name} · ${p.phase === 'working' ? '运行中' : '空闲'}${p.branch ? ` · ${p.branch}` : ''}${p.model ? ` · ${p.model}` : ''}`,
    )
    : ['• 暂无其他在线窗口，另开终端运行 pi-chat --name coder 即可自动发现'];

  const choices: Choice[] = [
    {
      group: '直连 CLI（秒启 · 0 主模型费）',
      label: '派活给 Codex CLI',
      detail: '/codex',
      search: 'codex openai cli direct 直连 秒启',
      preview: [
        '直连 OpenAI Codex CLI（跳过主模型）',
        '',
        '• 回车立即启动进程，0 主模型 Token 消耗',
        '• 进度与工具流实时显示在 Subagent 面板，按 Esc 秒停',
        '• 跑完后自动将结果摘要静默同步给 Pi 上下文',
        '',
        '目录与模型',
        '• 默认在当前项目目录运行（可加 --worktree 隔离）',
        '• 默认沿用 ~/.codex/config.toml（可加 --model / --sandbox）',
        '',
        '示例',
        '  /codex 给 src/peer-bus.ts 补边界单测',
        '  /codex --worktree fix --sandbox read-only 排查报错',
        '',
        '回车：在输入框预填 /codex ',
      ],
      action: () => actions.prefill('/codex '),
    },
    {
      group: '直连 CLI（秒启 · 0 主模型费）',
      label: '派活给 Claude Code CLI',
      detail: '/claude',
      search: 'claude anthropic cli direct 直连 秒启',
      preview: [
        '直连 Claude Code CLI（跳过主模型）',
        '',
        '• 回车立即启动进程，0 主模型 Token 消耗',
        '• 进度、思考、工具与 Trace 实时进 Subagent 面板',
        '• 跑完后自动将结果摘要静默同步给 Pi 上下文',
        '',
        '目录与模型',
        '• 默认在当前项目目录运行（可加 --worktree 隔离）',
        '• 默认沿用 ~/.claude/settings.json（可加 --model / --resume）',
        '',
        '示例',
        '  /claude review 当前 git diff 里的潜在问题',
        '  /claude --model opus --worktree refactor 重构模块',
        '',
        '回车：在输入框预填 /claude ',
      ],
      action: () => actions.prefill('/claude '),
    },
    {
      group: '双窗口 Peer 互通',
      label: '在线 Pi Chat 伙伴',
      detail: onlinePeers.length ? `${onlinePeers.length} 在线` : '/peers',
      search: 'peers peer socket 伙伴 窗口 互通',
      preview: [
        `本窗口身份：@${selfName}（${peerListening ? 'Peer 总线在线' : '未监听'}）`,
        '',
        '在线伙伴',
        ...peerSummary,
        '',
        '支持操作',
        '• 通过本地 Unix Socket 互发任务（可等待结果返回）',
        '• 运行中实时引导（Steer）与查看最近回复',
        '',
        '回车：打开在线伙伴总览面板',
      ],
      action: actions.openPeers,
    },
    {
      group: '双窗口 Peer 互通',
      label: '上下文任务交接',
      detail: '/peer-to-peer',
      search: 'peer-to-peer handoff 交接 上下文',
      preview: [
        '打包交接当前会话上下文给伙伴窗口',
        '',
        '• 自动汇总已修改文件、Todo 进度、最近提问与最新结论',
        '• 指定目标后会直接触发对方开始执行；仅填 @伙伴 则预填草稿',
        '• 也可在本窗口新建干净会话并预填交接包',
        '',
        '示例',
        '  /peer-to-peer @coder 补齐集成测试并验证',
        '  /peer-to-peer @coder',
        '',
        '回车：打开交接目标选择',
      ],
      action: actions.openHandoff,
    },
    {
      group: '双窗口 Peer 互通',
      label: '修改本窗口角色名',
      detail: '@' + selfName,
      search: 'peer rename 角色名 改名',
      preview: [
        `当前角色名：@${selfName}`,
        '',
        '• 使用 /peer <名称> 即可实时改名，无需重启或 /reload',
        '• 也可在启动时指定：pi-chat --name architect',
        '',
        '回车：在输入框预填 /peer ',
      ],
      action: () => actions.prefill('/peer '),
    },
  ];

  if (hasWorkspace && actions.openSplit) {
    choices.push({
      group: '双窗口 Peer 互通',
      label: '右分屏打开新伙伴窗口',
      detail: '/split',
      search: 'split rex 分屏 新窗口',
      preview: [
        '在 Rex 右侧新建分屏终端',
        '',
        '• 在新分屏执行 pi-chat --name coder',
        '• 启动后自动接入本机 Peer 总线，立刻可被 @ 和 /peers 发现',
        '',
        '回车：立即打开 Rex 右分屏',
      ],
      action: actions.openSplit,
    });
  }

  choices.push(
    {
      group: '主模型编排与面板',
      label: '主模型混合并行编排（@补全）',
      detail: '@claude · @codex · @peer',
      search: 'mention orchestrate 并行 编排 @claude @codex @peer',
      preview: [
        '什么时候用直连 vs 主模型编排？',
        '',
        '• /claude、/codex 直连：目标明确、0 延迟、省主模型 Token',
        '• 普通对话 + @claude / @codex / @伙伴：Pi 携带完整上下文',
        '  自动拆任务、多路并行调度、失败重试与结果汇总验收',
        '',
        '快捷提示',
        '• 在输入框打 @ 会置顶列出在线伙伴与 @claude / @codex',
        '',
        '回车：填入一段并行编排示例草稿',
      ],
      action: () => actions.prefill('请按当前上下文并行处理：让 @codex 实现改动，同时让 @claude 检查边界问题。'),
    },
    {
      group: '主模型编排与面板',
      label: '子代理运行面板',
      detail: hasSubagentRuns ? '查看进度' : 'Ctrl+A',
      search: 'subagent agents panel 面板 进度 trace',
      preview: [
        '实时观测 Claude / Codex / Peer / Subagent 执行过程',
        '',
        '• 触发编排或直连 CLI 时自动展开',
        '• 快捷键：Enter 看详情与 Trace · s 实时引导 · c 复制 · Esc 停止',
        '',
        '回车：打开子代理运行面板',
      ],
      action: actions.openAgents,
    },
  );

  return choices;
}
