import type {ListenStatus} from './chat-viewport.js';
import {tr} from './locale.js';
import {basename, dirname} from 'node:path';

import {tools as attachmentTools, type Attachment} from './attachments.js';
import type {Chat, Dialog} from './chat.js';
import type {Choice, SlashItem} from './panels.js';
import type {PeerInfo} from './peer-bus.js';
import type {Point} from './pointer.js';
import {oneLine, userText} from './text.js';
import type {ChatRow, Layout} from './views.js';

export type MenuKind =
  | 'draft'
  | 'taskLog' | 'tasks' | 'keys' | 'history' | 'tools' | 'updates' | 'diff' | 'queue' | 'related' | 'message' | 'retry' | 'models' | 'levels'
  | 'branches' | 'sessions' | 'dashboard' | 'fork' | 'rewind' | 'tree' | 'outline' | 'peers' | 'peerMessage' | 'handoff' | 'collab'
  | 'help' | 'archive' | 'actions' | 'rename'
  | 'language' | 'peerPolicy' | 'peerName' | 'context' | 'settings' | 'inspect' | 'worktree' | 'worktreeAdd' | 'plan'
  | 'files' | 'commands' | 'code' | 'attachments' | 'changelog' | 'subagent' | 'supervisor';

export type Menu = {
  id: number;
  tab?: number;
  job?: number;
  patch?: {path: string; lines: string[]; first: number; page: (delta:number)=>void};
  step?: (delta:number)=>void;
  folder?: string;
  kind: MenuKind;
  options?: Choice[];
  description?: string;
  turnReview?: boolean;
  back?: () => void;
};

export const MENU_NAMES: Record<MenuKind, string> = {
  draft: tr('输入框', 'Input'),
  taskLog: tr('后台日志','Job output'), tasks: tr('后台任务','Background jobs'), keys: tr('快捷键','Function keys'), history: tr('输入历史','Prompt history'), tools: tr('工具记录','Tool log'), updates: tr('本次更新','What’s new'),
  changelog: tr('更新日志', 'Release notes'),
  diff: tr('工作区 Diff', 'Workspace diff'), queue: tr('等待发送', 'Queue'), related: tr('关联会话', 'Related sessions'), message: tr('消息操作', 'Message actions'), retry: tr('重新发送提问', 'Retry prompt'), attachments: tr('管理附件', 'Attachments'),
  actions: tr('更多操作', 'More actions'), archive: tr('已归档', 'Archived'), rename: tr('重命名会话', 'Rename session'), context: 'Context',
  language: tr('界面语言', 'Interface language'),
  peerPolicy: tr('本机窗口协作', 'Local peer collaboration'), peerName: tr('本窗口名称', 'Window name'),
  settings: tr('设置', 'Settings'), inspect: tr('环境诊断', 'Diagnostics'), worktree: 'Git Worktrees', worktreeAdd: tr('新建 Worktree', 'New worktree'), plan: tr('审阅计划', 'Review plan'),
  files: tr('引用项目路径', 'Reference path'), commands: tr('命令面板', 'Commands'), code: tr('代码', 'Code'), subagent: tr('子代理', 'Agents'), supervisor: tr('子代理决策', 'Agent decision'),
  models: tr('选择模型', 'Choose model'), levels: tr('推理级别', 'Reasoning'), branches: tr('切换分支', 'Switch branch'), sessions: tr('会话中心', 'Session hub'), dashboard: tr('会话中心', 'Session hub'),
  fork: tr('分叉会话', 'Fork session'), rewind: tr('Rewind 检查点', 'Rewind'), tree: tr('会话分支树', 'Session tree'), outline: tr('对话大纲', 'Outline'),
  peers: tr('在线 Pi Chat 伙伴', 'Online peers'), peerMessage: tr('向伙伴发送任务', 'Send task'), handoff: tr('任务交接 Handoff', 'Handoff'), collab: tr('多 Agent 协作中心', 'Collaboration'), help: tr('快捷键与用量', 'Shortcuts and usage'),
};

export const SEARCH_LABELS: Partial<Record<MenuKind, string>> = {
  taskLog: tr('搜索日志…','Search output…'), tasks: tr('搜索命令与日志','Search commands or logs'), settings: tr('搜索设置…','Search settings…'), tools: tr('搜索工具或参数…','Search tools or arguments…'), history: tr('搜索本次输入…','Search recent prompts…'),
  diff: tr('搜索改动文件…', 'Find changes…'),
  archive: tr('搜索已归档会话…', 'Find archived sessions…'),
  files: tr('搜索项目文件，可附加行号（再按 @ 输入字符）…', 'Find files or specify lines (@ for literal @)…'),
  commands: tr('搜索命令与设置…', 'Search commands and settings…'),
  models: tr('搜索模型或提供商…', 'Find model or provider…'),
  branches: tr('搜索本地分支…', 'Find branch…'),
  sessions: tr('搜索标题或聊天内容…', 'Search titles and messages…'),
  dashboard: tr('搜索工作区会话…', 'Search workspace…'),
  fork: tr('搜索分叉点消息…', 'Find fork point…'),
  rewind: tr('搜索回退检查点…', 'Find checkpoint…'),
  tree: tr('搜索分支节点…', 'Find branch node…'),
  outline: tr('搜索提问、回复或改动文件…', 'Find questions, answers or paths…'),
  peers: tr('搜索在线伙伴名称、目录或分支…', 'Find peers by name, directory or branch…'),
  collab: tr('搜索直连 CLI、Peer 伙伴或编排示例…', 'Find CLI, peers or examples…'),
};

let cachedHelpChoices: Choice[] | undefined;

export function helpChoices(): Choice[] {
  cachedHelpChoices ??= [
    {group: tr('编辑与发送', 'Compose'), label: tr('发送 / 运行中引导', 'Send / steer'), detail: 'Enter'},
    {group: tr('编辑与发送', 'Compose'), label: tr('换行 / 运行中排队跟进', 'New line / queue'), detail: 'Shift+Enter / Alt+Enter'},
    {group: tr('编辑与发送', 'Compose'), label: tr('双击清空草稿 / 空草稿打开 Rewind', 'Clear draft / rewind when empty'), detail: 'Esc Esc'},
    {group: tr('编辑与发送', 'Compose'), label: tr('删除至行首 / 删除前词 / 行首行尾', 'Delete to start / word / home / end'), detail: 'Ctrl+U · Ctrl+W · Ctrl+A/E'},
    {group: tr('编辑与发送', 'Compose'), label: tr('外置 $EDITOR 编辑长草稿', 'Edit draft in $EDITOR'), detail: 'Ctrl+X / /edit'},
    {group: tr('编辑与发送', 'Compose'), label: tr('直接执行 Shell（!! 忽略上下文）', 'Shell (!! excludes from context)'), detail: '!cmd / !!cmd'},
    {group: tr('编辑与发送', 'Compose'), label: attachmentTools.disk ? tr('添加或管理附件', 'Manage attachments') : tr('引用项目路径 / 管理已有附件', 'Reference path / manage attachments'), detail: 'Ctrl+G'},
    ...(attachmentTools.clipboard ? [{group: tr('编辑与发送', 'Compose'), label: tr('粘贴图片', 'Paste image'), detail: 'Ctrl+V'}] : []),
    {group: tr('导航与查找', 'Navigate'), label: tr('命令面板 / 行内 @ 伙伴与文件模糊补全', 'Commands / inline completion'), detail: 'Ctrl+K / @peer · @file'},
    {group: tr('导航与查找', 'Navigate'), label: tr('查找会话内容 / 对话大纲 / 跳转提问', 'Search / outline / jump'), detail: 'Ctrl+F · /outline · Ctrl+↑↓'},
    {group: tr('导航与查找', 'Navigate'), label: tr('拖选复制 / 原生选择模式', 'Copy selection / native selection'), detail: tr('鼠标拖动 / Ctrl+Y', 'Drag / Ctrl+Y')},
    {group: tr('导航与查找', 'Navigate'), label: tr('滚动 / 跟随最新', 'Scroll / latest'), detail: 'PgUp · PgDn / Ctrl+End'},
    {group: tr('子代理与工具', 'Agents and tools'), label: tr('打开 / 聚焦子代理运行面板', 'Toggle / focus agent panel'), detail: tr('Ctrl+A（空草稿）/ /agents', 'Ctrl+A (empty) / /agents')},
    {group: tr('子代理与工具', 'Agents and tools'), label: tr('直连 Claude / Codex CLI · 查看伙伴 · 交接', 'Claude / Codex / peers / handoff'), detail: '/claude · /codex · /peers · /peer-to-peer'},
    {group: tr('子代理与工具', 'Agents and tools'), label: tr('面板快捷操作（引导 / 复制 / 打开）', 'Steer / copy / open'), detail: 's / c / o / Enter'},
    {group: tr('子代理与工具', 'Agents and tools'), label: tr('展开 / 折叠全部工具与思考', 'Toggle tools and reasoning'), detail: 'Ctrl+O'},
    {group: tr('子代理与工具', 'Agents and tools'), label: tr('模型选单 / 快切轮换 / 推理级别', 'Model picker / cycle / reasoning'), detail: 'Ctrl+L · Ctrl+P · Shift+Tab · Ctrl+T'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('多会话总览 / 分支树 / 检查点回退', 'Dashboard / tree / rewind'), detail: '/dashboard · /tree · /rewind'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('本轮变更中查看差异 / 打开文件', 'Inspect change / open file'), detail: 'Enter / O'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('克隆会话 / 重载配置 / 双栏 Diff', 'Clone / reload / diff'), detail: '/clone · /reload · /diff'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('Plan 规划模式 / 主题色板 / 任务清单', 'Plan / theme / tasks'), detail: '/plan · /theme · /todos'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('设置面板 / 环境诊断 / Worktree', 'Settings / diagnostics / worktree'), detail: 'F2 · /settings · /inspect · /worktree'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('展开侧栏 / 新建 / 搜索会话', 'Sidebar / new / resume'), detail: 'Ctrl+B / Ctrl+N / Ctrl+R'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('压缩上下文 / Rex 分屏', 'Compact / Rex split'), detail: '/compact / /split'},
    {group: tr('会话与 Git', 'Sessions and Git'), label: tr('停止生成 / 安全退出', 'Stop / quit'), detail: 'Esc · Ctrl+C / Ctrl+Q'},
  ];
  return cachedHelpChoices;
}

export const SOURCE_BADGES: Record<string, string> = {
  skill: tr('技能', 'Skill'),
  prompt: tr('模板', 'Template'),
  extension: tr('扩展', 'Extension'),
};

export const MAX_HISTORY = 200;
export const MAX_CACHED_SESSIONS = 30;
export const MAX_ATTACHMENT_SESSIONS = 8;

export {BUILTIN_COMMANDS, BUSY_SAFE_COMMANDS, builtinSlashItems, splitCommand, isBuiltinOrBash} from './commands.js';

export const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));

export function normalizeOffset(next: number | undefined, bottom: number): number | undefined {
  if (next === undefined || next >= bottom) return undefined;
  return Math.max(0, next);
}

export function resolveOutlinePreviewOffset(content: readonly ChatRow[], anchor: number | undefined, bottom: number): number | undefined {
  if (anchor === undefined) return undefined;
  const rowIdx = content.findIndex(row => row.anchor === anchor);
  if (rowIdx < 0) return undefined;
  return normalizeOffset(clamp(rowIdx, 0, bottom), bottom);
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

export function extensionChoices(chat: Chat, dialog: Dialog): Choice[] {
  if (dialog.method === 'select') {
    return dialog.options.map(value => ({label: oneLine(value), action: () => chat.reply({value})}));
  }
  if (dialog.method === 'confirm') {
    return [
      {label: tr('否', 'No'), action: () => chat.reply({confirmed: false})},
      {label: tr('是', 'Yes'), action: () => chat.reply({confirmed: true})},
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
    const text = oneLine(node.label || raw) || tr('(空消息)', '(empty)');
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
    const detail = [time, node.isLeaf ? tr('当前', 'Current') : node.active ? tr('主路径', 'Main') : tr('分支', 'Branch')].filter(Boolean).join(' · ');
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
  {id: 'worker:claude', name: 'claude', description: tr('Claude Code CLI · 主模型编排委派', 'Delegate to Claude Code'), keywords: ['claude', 'anthropic', 'cli']},
  {id: 'worker:codex', name: 'codex', description: tr('OpenAI Codex CLI · 主模型编排委派', 'Delegate to Codex'), keywords: ['codex', 'openai', 'cli']},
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
      ? tr('伙伴·运行中', 'Peer · busy')
      : peer.phase === 'stopping'
        ? tr('伙伴·停止中', 'Peer · stopping')
        : tr('伙伴·空闲', 'Peer · idle');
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
        badge: tr('文件', 'File'),
      },
    };
  });

  return [...peerCandidates, ...workerCandidates, ...fileCandidates];
}

export function buildCollabChoices(params: {
  selfName: string;
  listenStatus: ListenStatus;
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
  const {selfName, listenStatus, onlinePeers, hasWorkspace, hasSubagentRuns, actions} = params;
  const listening = listenStatus === 'online' || listenStatus === 'auto';
  const listenerLabel = listenStatus === 'failed' ? tr('监听启动失败', 'Listener failed')
    : listenStatus === 'disabled' ? tr('已关闭监听', 'Listener disabled')
    : listenStatus === 'auto' ? tr('自动接收', 'Auto accept') : tr('逐次确认', 'Approval required');
  const peerSummary = onlinePeers.length
    ? onlinePeers.slice(0, 5).map(p =>
      `• @${p.name} · ${p.phase === 'working' ? tr('运行中', 'Running') : tr('空闲', 'Idle')}${p.branch ? ` · ${p.branch}` : ''}${p.model ? ` · ${p.model}` : ''}`,
    )
    : [tr('• 暂无其他在线窗口，另开终端运行 pi-chat --name coder 即可自动发现', '• Start another window with pi-chat --name coder')];

  const choices: Choice[] = [
    {
      group: tr('直连 CLI（0 主模型费）', 'Direct CLI'),
      label: tr('派活给 Codex CLI', 'Run Codex'),
      detail: '/codex',
      search: 'codex openai cli direct 直连',
      preview: [
        tr('直连 OpenAI Codex CLI（跳过主模型）', 'Run Codex directly'),
        '',
        tr('• 回车立即启动进程，0 主模型 Token 消耗', '• Enter starts the CLI without a main model request'),
        tr('• 进度与工具流实时显示在 Subagent 面板，按 Esc 秒停', '• Follow tools in Agents or press Esc to stop'),
        tr('• 跑完后自动将结果摘要静默同步给 Pi 上下文', '• Pi receives a summary on completion'),
        '',
        tr('目录与模型', 'Directory and model'),
        tr('• 默认在当前项目目录运行（可加 --worktree 隔离）', '• Current directory by default, --worktree for isolation'),
        tr('• 默认沿用 ~/.codex/config.toml（可加 --model / --sandbox）', '• Uses ~/.codex/config.toml, --model or --sandbox'),
        '',
        tr('示例', 'Examples'),
        tr('  /codex 给 src/peer-bus.ts 补边界单测', '  /codex Add tests for src/peer-bus.ts'),
        tr('  /codex --worktree fix --sandbox read-only 排查报错', '  /codex --worktree fix --sandbox read-only Debug failure'),
        '',
        tr('回车：在输入框预填 /codex ', 'Enter to insert /codex '),
      ],
      action: () => actions.prefill('/codex '),
    },
    {
      group: tr('直连 CLI（0 主模型费）', 'Direct CLI'),
      label: tr('派活给 Claude Code CLI', 'Run Claude Code'),
      detail: '/claude',
      search: 'claude anthropic cli direct 直连',
      preview: [
        tr('直连 Claude Code CLI（跳过主模型）', 'Run Claude Code directly'),
        '',
        tr('• 回车立即启动进程，0 主模型 Token 消耗', '• Enter starts the CLI without a main model request'),
        tr('• 进度、思考、工具与 Trace 实时进 Subagent 面板', '• Track tools and reasoning in Agents'),
        tr('• 跑完后自动将结果摘要静默同步给 Pi 上下文', '• Pi receives a summary on completion'),
        '',
        tr('目录与模型', 'Directory and model'),
        tr('• 默认在当前项目目录运行（可加 --worktree 隔离）', '• Current directory by default, --worktree for isolation'),
        tr('• 默认沿用 ~/.claude/settings.json（可加 --model / --resume）', '• Uses ~/.claude/settings.json, --model or --resume'),
        '',
        tr('示例', 'Examples'),
        tr('  /claude review 当前 git diff 里的潜在问题', '  /claude Review the current diff'),
        tr('  /claude --model opus --worktree refactor 重构模块', '  /claude --model opus --worktree refactor Refactor module'),
        '',
        tr('回车：在输入框预填 /claude ', 'Enter to insert /claude '),
      ],
      action: () => actions.prefill('/claude '),
    },
    {
      group: tr('双窗口 Peer 互通', 'Peer windows'),
      label: tr('在线 Pi Chat 伙伴', 'Online peers'),
      detail: onlinePeers.length ? tr(`${onlinePeers.length} 在线`, `${onlinePeers.length} online`) : '/peers',
      search: 'peers peer socket 伙伴 窗口 互通',
      preview: [
        tr('本窗口身份', 'This window') + ` @${selfName} · ${listenerLabel}`,
        '',
        tr('在线伙伴', 'Online peers'),
        ...peerSummary,
        '',
        tr('支持操作', 'Actions'),
        tr('• 通过本地 Unix Socket 互发任务（可等待结果返回）', '• Send tasks over a local socket and optionally wait'),
        tr('• 运行中实时引导（Steer）与查看最近回复', '• Steer active tasks or inspect recent replies'),
        '',
        tr('回车：打开在线伙伴总览面板', 'Enter to open peers'),
      ],
      action: actions.openPeers,
    },
    {
      group: tr('双窗口 Peer 互通', 'Peer windows'),
      label: tr('上下文任务交接', 'Hand off context'),
      detail: '/peer-to-peer',
      search: 'peer-to-peer handoff 交接 上下文',
      preview: [
        tr('打包交接当前会话上下文给伙伴窗口', 'Send a session summary to another window'),
        '',
        tr('• 自动汇总已修改文件、Todo 进度、最近提问与最新结论', '• Includes edits, tasks, questions and latest reply'),
        tr('• 指定目标则请求执行，仅填 @伙伴 则请求预填草稿', '• Add a goal to request execution, omit it for a draft'),
        tr('• 也可在本窗口新建干净会话并预填交接包', '• You can also prefill a new local session'),
        '',
        tr('示例', 'Examples'),
        tr('  /peer-to-peer @coder 补齐集成测试并验证', '  /peer-to-peer @coder Add integration tests'),
        '  /peer-to-peer @coder',
        '',
        tr('回车：打开交接目标选择', 'Enter to choose a target'),
      ],
      action: actions.openHandoff,
    },
  ];
  if (listening) {
    choices.push({
      group: tr('双窗口 Peer 互通', 'Peer windows'),
      label: tr('修改本窗口角色名', 'Rename window'),
      detail: '@' + selfName,
      search: 'peer rename 角色名 改名',
      preview: [
        tr(`当前角色名：@${selfName}`, `Current name: @${selfName}`),
        '',
        tr('• 使用 /peer <名称> 即可实时改名，无需重启或 /reload', '• Use /peer <name> without restarting'),
        tr('• 也可在启动时指定：pi-chat --name architect', '• Or launch pi-chat --name architect'),
        '',
        tr('回车：在输入框预填 /peer ', 'Enter to insert /peer '),
      ],
      action: () => actions.prefill('/peer '),
    });
  }

  if (hasWorkspace && actions.openSplit) {
    choices.push({
      group: tr('双窗口 Peer 互通', 'Peer windows'),
      label: tr('右分屏打开新伙伴窗口', 'Split and open peer'),
      detail: '/split',
      search: 'split rex 分屏 新窗口',
      preview: [
        tr('在 Rex 右侧新建分屏终端', 'Open a Rex split on the right'),
        '',
        tr('• 在新分屏执行 pi-chat --name coder', '• Run pi-chat --name coder in the new pane'),
        tr('• 启用监听后可被 @ 和 /peers 发现', '• Enable listening to appear in @ and /peers'),
        '',
        tr('回车：立即打开 Rex 右分屏', 'Enter to split'),
      ],
      action: actions.openSplit,
    });
  }

  choices.push(
    {
      group: tr('主模型编排与面板', 'Agent orchestration'),
      label: tr('主模型混合并行编排（@补全）', 'Delegate with @'),
      detail: '@claude · @codex · @peer',
      search: 'mention orchestrate 并行 编排 @claude @codex @peer',
      preview: [
        tr('什么时候用直连 vs 主模型编排？', 'Which mode should I use?'),
        '',
        tr('• /claude、/codex 直连：目标明确、0 延迟、省主模型 Token', '• Direct CLI tasks skip the main model'),
        tr('• 普通对话 + @claude / @codex / @伙伴：Pi 携带完整上下文', '• Use @claude / @codex / @peer in chat to let Pi delegate'),
        tr('  自动拆任务、多路并行调度、失败重试与结果汇总验收', '  Pi coordinates parallel tasks and collects results'),
        '',
        tr('快捷提示', 'Tips'),
        tr('• 在输入框打 @ 会置顶列出在线伙伴与 @claude / @codex', '• Type @ to see available peers and CLIs'),
        '',
        tr('回车：填入一段并行编排示例草稿', 'Enter to insert an example'),
      ],
      action: () => actions.prefill(tr('请按当前上下文并行处理：让 @codex 实现改动，同时让 @claude 检查边界问题。', 'Please ask @codex to implement this and @claude to review edge cases in parallel.')),
    },
    {
      group: tr('主模型编排与面板', 'Agent orchestration'),
      label: tr('子代理运行面板', 'Agent panel'),
      detail: hasSubagentRuns ? tr('查看进度', 'View progress') : 'Ctrl+A',
      search: 'subagent agents panel 面板 进度 trace',
      preview: [
        tr('实时观测 Claude / Codex / Peer / Subagent 执行过程', 'Monitor Claude, Codex and peer tasks'),
        '',
        tr('• 触发编排或直连 CLI 时自动展开', '• Opens when agents start'),
        tr('• 快捷键：Enter 看详情与 Trace · s 实时引导 · c 复制 · Esc 停止', '• Enter Details · s Steer · c Copy · Esc Stop'),
        '',
        tr('回车：打开子代理运行面板', 'Enter to open agents'),
      ],
      action: actions.openAgents,
    },
  );

  return choices;
}
