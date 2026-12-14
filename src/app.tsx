import {Box, Text, useApp, useCursor, useInput, usePaste, useWindowSize, type Key} from 'ink';
import {basename, dirname} from 'node:path';
import {useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';

import {macAttachments, maxBytes, previewImage, recoverPrompt, type Attachment} from './attachments.js';
import type {Chat, Dialog} from './chat.js';
import {draft, edit, editorView, insert, pasteDraft, replaceSlash, slashAtCursor, type Draft} from './editor.js';
import {Composer, composerTriggerLayout, DialogPanel, measurePanel, sidebarLines, Sidebar, slashBounds, SlashPopup, type Choice, type ChoicePanel, type SlashItem} from './panels.js';
import {IconOverlay, type IconName} from './icons.js';
import {gitReview} from './git.js';
import {matchPaths, openProjectFile, projectEntries, projectFiles, targetAt} from './references.js';
import {pinSession, readLocal, searchHistory, writeLocal} from './sessions.js';
import {Pointer, PointerContext, type Point} from './pointer.js';
import {findMatches, lineSelection, range, selectedText, type Range} from './selection.js';
import {cleanText, errorText, formatDuration, modelName, oneLine, relativeTime, thinkingName, userText, widthOf} from './text.js';
import {copyToClipboard, mouseOff, mouseOn, schemeOff, schemeOn, type TerminalEvent, type TerminalInput} from './terminal.js';
import {applyScheme, SPINNER_FRAMES} from './theme.js';
import {titleOf, type Item} from './transcript.js';
import {
  Action, activityRow, Between, type ChatRow, chatRows, color, contextDetails, contextGauge, Cut, emptyStateRows,
  type Feedback, laneWidth, layoutFor, Row, Toast, TranscriptRow, usageSummary,
} from './views.js';
import {openInRex, openWorkspace, rexContext, splitWorkspace} from './workspace.js';

type MenuKind = 'diff' | 'queue' | 'related' | 'message' | 'retry' | 'models' | 'levels' | 'branches' | 'sessions' | 'fork' | 'help' | 'archive' | 'actions' | 'rename' | 'context' | 'reply' | 'files' | 'commands' | 'code' | 'attachments';
type Menu = {id: number; folder?: string; kind: MenuKind; options?: Choice[]; description?: string; reply?: ChoicePanel['reply']};
const names: Record<MenuKind, string> = {
  diff: 'Git changes', queue: '等待发送', related: '关联会话', message: '消息操作', retry: '重新发送提问', attachments: '管理附件',
  actions: '会话操作', archive: '已归档', rename: '重命名会话', context: 'Context window',
  reply: '回复详情', files: '引用项目路径', commands: '命令', code: '代码',
  models: '选择模型', levels: '推理级别', branches: '切换分支', sessions: '会话历史', fork: '分叉会话', help: '快捷键与用量',
};
const searchLabels: Partial<Record<MenuKind, string>> = {
  archive: '搜索已归档会话…', files: '搜索项目文件，可附加行号…', commands: '搜索命令…',
  models: '搜索模型或提供商…', branches: '搜索本地分支…', sessions: '搜索标题或聊天内容…', fork: '搜索分叉点消息…',
};

const help: Choice[] = [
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
  {label: '切换模型 / 分支', detail: 'Ctrl+P / /branch'},
  {label: '展开 / 收起左侧会话栏', detail: 'Ctrl+B'},
  {label: '新建 / 搜索会话 / 分叉', detail: 'Ctrl+N / Ctrl+R / /fork'},
  {label: 'Compact context / Rex 分屏', detail: '/compact / /split'},
  {label: '停止生成 / 退出', detail: 'Esc / Ctrl+Q'},
  {label: '滚动 / 跟随最新', detail: 'PgUp · PgDn / Ctrl+End'},
];

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));

function extensionChoices(chat: Chat, dialog: Dialog): Choice[] {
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

const SOURCE_BADGES: Record<string, string> = {
  skill: '技能',
  prompt: '模板',
  extension: '扩展',
};

export function App({chat, terminal}: {chat: Chat; terminal: TerminalInput}) {
  const state = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const {columns, rows: height} = useWindowSize();
  const {exit} = useApp();
  const {setCursorPosition} = useCursor();
  const [pointer] = useState(() => new Pointer());
  const [find, setFind] = useState<Draft>();
  const [matchIndex, setMatchIndex] = useState(0);
  const [highlight, setHighlight] = useState<Range>();
  const drag = useRef<{origin: Point; moved: boolean} | undefined>(undefined);
  const [nativeSelect, setNativeSelect] = useState(false);
  const [workspace] = useState(() => rexContext());
  const [check, setCheck] = useState<{id: string; action: IconName}>();
  useEffect(() => {
    if (!check) return;
    const timer = setTimeout(() => setCheck(undefined), 1500);
    return () => clearTimeout(timer);
  }, [check]);
  const [palette, setPalette] = useState(color);
  const [value, setValue] = useState<Draft>(() => draft());
  const [attachments, setAttachments] = useState(new Map<string, Attachment[]>());
  const picking = useRef(false);
  const [focus, setFocus] = useState<'draft' | 'tools'>('draft');
  const sidebarKey = 'sidebar:' + chat.options.cwd;
  const [sidebarOpen, setSidebarOpen] = useState(() => readLocal(sidebarKey) === 'open');
  function toggleSidebar(open: boolean) {
    setSidebarOpen(open);
    if (!writeLocal(sidebarKey, open ? 'open' : 'closed')) showFeedback('无法保存侧栏偏好', 'warning');
  }
  const [sidebarOffset, setSidebarOffset] = useState(0);
  const [offset, setOffset] = useState<number>();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [toolFocus, setToolFocus] = useState<string>();
  const [menu, setMenu] = useState<Menu>();
  const [historyHits, setHistoryHits] = useState<{filter: string; ids: Set<string>}>();
  const [paths, setPaths] = useState<string[]>([]);
  const [selection, setSelection] = useState(0);
  const [codeOffset, setCodeOffset] = useState(0);
  const [slashSelection, setSlashSelection] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [query, setQuery] = useState<Draft>(() => draft());
  const [field, setField] = useState<Draft>(() => draft());
  const [feedback, setFeedback] = useState<Feedback>();
  const [tick, setTick] = useState(0);

  const serial = useRef(0);
  const appliedDraft = useRef(0);
  const values = useRef(new Map<string, Draft>());
  const positions = useRef(new Map<string, number>());
  const scratchKey = 'draft:' + chat.options.cwd + ':new';
  const lastDraft = useRef<{sessionId: string; key: string} | undefined>(undefined);
  const previousSession = useRef<string>(undefined);
  const currentValue = useRef(value);
  currentValue.current = value;
  const historyRef = useRef<string[]>([]);
  const historyIndex = useRef(-1);
  const savedDraft = useRef<Draft>(draft());

  const ready = state.phase === 'ready';
  const busy = state.phase === 'working' || state.phase === 'stopping';
  const animating = busy || state.phase === 'connecting' || state.phase === 'switching';

  useEffect(() => {
    if (!animating) return;
    const timer = setInterval(() => setTick(n => (n + 1) % 10000), 120);
    return () => clearInterval(timer);
  }, [animating]);

  const items = useMemo<Item[]>(() => state.pending
    ? [...state.items, {kind: 'user', id: 'pending-prompt', text: state.pending}]
    : state.items, [state.items, state.pending]);
  const requestedSidebar = sidebarOpen && columns >= 90 ? clamp(Math.floor(columns * 0.22), 26, 30) : 0;
  const effectiveMainWidth = columns - (requestedSidebar > 0 && columns - requestedSidebar - 1 >= 34 ? requestedSidebar + 1 : 0);
  const draftWidth = Math.max(4, laneWidth(effectiveMainWidth) - 6);
  const fullEditor = useMemo(() => editorView(value, draftWidth, 5), [value, draftWidth]);
  const sessionId = state.state?.sessionId;
  const hasConversation = state.items.some(item => item.kind === 'user');
  const draftKey = hasConversation ? 'draft:' + chat.options.cwd + ':' + sessionId : scratchKey;
  const files = attachments.get(sessionId ?? '') ?? [];
  const layout = layoutFor(columns, height, fullEditor.lineCount, requestedSidebar, files.length > 0);
  const small = columns < 32 || height < 10;
  const project = oneLine(basename(chat.options.cwd)) || '/';
  const namedSession = oneLine(state.state?.sessionName ?? '');
  const sessionTitle = namedSession || titleOf(state.items);
  const sessions = useMemo(() => {
    const list = state.sessions.map(session => session.id === sessionId ? {...session, title: sessionTitle} : session);
    if (sessionId && !list.some(session => session.id === sessionId)) {
      list.unshift({id: sessionId, title: sessionTitle, path: state.state?.sessionFile ?? '', modified: Date.now()});
    }
    return list;
  }, [sessionId, sessionTitle, state.sessions, state.state?.sessionFile]);
  const activeSession = sessions.find(s => s.id === sessionId);
  const sideLines = useMemo(() => sidebarLines(sessions, sessionId), [sessions, sessionId]);
  const sidebarCapacity = Math.max(1, height - layout.headerY - 5);
  const sideMax = Math.max(0, sideLines.length - sidebarCapacity);
  const sideActive = sideLines.findIndex(line => line.session?.id === sessionId);
  useEffect(() => {
    if (sideActive < 0) return;
    setSidebarOffset(old => clamp(old, Math.max(0, sideActive - sidebarCapacity + 1), Math.min(sideActive, sideMax)));
  }, [sessionId, sideActive, sidebarCapacity, sideMax]);
  const activeModel = state.state?.model;
  const model = modelName(activeModel);
  const thinking = thinkingName(state.state?.thinkingLevel);
  const ctxGauge = contextGauge(state);

  const searching = Boolean(find?.text.trim());
  const visibleExpanded = useMemo(() => searching ? new Set([...expanded, 'search:code']) : expanded, [searching, expanded]);
  const content = useMemo(() => {
    if (!items.length) return emptyStateRows(layout.lane - 4, layout.chatRows);
    return chatRows(items, layout.lane - 4, visibleExpanded, focus === 'tools' ? toolFocus : undefined, activeModel, animating ? tick : 0);
  }, [items, layout.lane, layout.chatRows, visibleExpanded, focus, toolFocus, activeModel, animating, tick, palette]);

  const toggleables = useMemo(() => content.flatMap(row => row.tool ? [row.tool] : []), [content]);
  const allSteps = useMemo(() => content.flatMap(row => row.children && row.tool ? [row.tool, ...row.children] : []), [content]);
  const findWidth = Math.max(6, layout.lane - 22);
  const matches = useMemo(() => find && items.length ? findMatches(content, layout.lane - 4, find.text) : [],
    [find, content, layout.lane, items.length]);
  const currentMatch = matches.length ? matches[matchIndex % matches.length] : undefined;
  const bottom = Math.max(0, content.length - layout.chatRows);
  const top = currentMatch ? clamp(currentMatch.start.y - Math.floor(layout.chatRows / 3), 0, bottom)
    : offset === undefined ? bottom : clamp(offset, 0, bottom);
  const scrollState = useRef({sessionId, content, top, width: layout.lane});
  useEffect(() => {
    const old = scrollState.current;
    if (old.sessionId === sessionId && old.width !== layout.lane && offset !== undefined) {
      const anchor = old.content[old.top]?.anchor;
      if (anchor !== undefined) {
        const first = old.content.findIndex(r => r.anchor === anchor);
        const next = content.findIndex(r => r.anchor === anchor);
        if (next >= 0) setOffset(clamp(next + Math.round((old.top - first) * old.width / layout.lane), 0, bottom));
      }
    }
    scrollState.current = {sessionId, content, top, width: layout.lane};
  }, [content, sessionId, top, offset, bottom, layout.lane]);
  const editor = fullEditor.lineCount <= layout.inputRows || layout.inputRows === 5
    ? fullEditor : editorView(value, draftWidth, layout.inputRows);
  const extension = state.dialog;

  useEffect(() => {
    drag.current = undefined;
    setHighlight(undefined);
  }, [sessionId, columns, height, menu, extension, nativeSelect]);

  useEffect(() => {
    const notice = state.notice;
    if (notice) setFeedback({text: notice.text, kind: notice.error ? 'warning' : 'info'});
  }, [state.notice]);

  useEffect(() => {
    if (!feedback) return;
    const delay = feedback.kind === 'warning' || feedback.kind === 'input' || feedback.quote ? 4000 : 2000;
    const timer = setTimeout(() => setFeedback(undefined), delay);
    return () => clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    const old = previousSession.current;
    if (!sessionId || old === sessionId) return;
    if (old) {
      values.current.set(old, currentValue.current);
      if (offset === undefined) positions.current.delete(old);
      else positions.current.set(old, offset);
    }
    const restored = !old || hasConversation ? readLocal(draftKey) : '';
    const saved = values.current.get(sessionId) ?? draft(restored);
    if (old || !currentValue.current.text) setValue(saved);
    if (old) clearFeedback();
    setFind(undefined);
    previousSession.current = sessionId;
    setOffset(positions.current.get(sessionId));
    setExpanded(new Set());
    setToolFocus(undefined);
    setFocus('draft');
    historyIndex.current = -1;
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    if (lastDraft.current?.sessionId === sessionId && lastDraft.current.key === scratchKey && draftKey !== scratchKey) {
      writeLocal(scratchKey, '');
    }
    lastDraft.current = {sessionId, key: draftKey};
    const save = () => {
      if (!writeLocal(draftKey, value.text)) showFeedback('无法保存草稿', 'warning');
    };
    const timer = setTimeout(save, 450);
    return () => {
      clearTimeout(timer);
      if (currentValue.current === value) save();
    };
  }, [sessionId, draftKey, value]);

  useEffect(() => {
    if (!state.draft || state.draft.sequence <= appliedDraft.current) return;
    const update = state.draft;
    appliedDraft.current = update.sequence;
    if (update.files?.length && update.sessionId) {
      const id = update.sessionId;
      const restored = update.files;
      setAttachments(old => new Map(old).set(id, [...restored, ...old.get(id) ?? []]));
    }
    if (!update.sessionId || sessionId === update.sessionId) {
      setValue(old => update.mode === 'replace'
        ? draft(update.text)
        : draft(update.text + (old.text ? '\n' + old.text : '')));
    }
  }, [state.draft, sessionId]);

  useEffect(() => {
    if (!extension) return;
    setField(draft(extension.method === 'editor' ? extension.prefill : ''));
    setSelection(0);
  }, [extension?.id]);

  // Built-in + Pi dynamic slash commands for autocomplete
  const allSlashItems = useMemo<SlashItem[]>(() => {
    const builtins: SlashItem[] = [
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
      ...(workspace ? [{command: '/split', description: '在 Rex 中打开右侧分屏终端', badge: 'Rex'}] : []),
      {command: '/help', description: '查看快捷键与会话用量'},
    ];
    const seen = new Set(builtins.map(item => item.command));
    const dynamic: SlashItem[] = [];
    for (const cmd of state.commands) {
      const name = '/' + cmd.name;
      if (seen.has(name)) continue;
      seen.add(name);
      dynamic.push({
        command: name,
        fromPi: true,
        description: oneLine(cmd.description || 'Pi 命令'),
        badge: SOURCE_BADGES[cmd.source] ?? cmd.source,
      });
    }
    return [...builtins, ...dynamic];
  }, [state.commands, workspace]);

  const slash = useMemo(() => slashAtCursor(value), [value]);
  const slashPrefix = !menu && !extension && !find && focus === 'draft' && !slashDismissed
    ? slash?.prefix : undefined;
  const slashMatches = useMemo(() => {
    if (!slashPrefix) return [];
    return allSlashItems.filter(item =>
      item.command.toLowerCase().includes(slashPrefix)
      || item.description.toLowerCase().includes(slashPrefix.slice(1)),
    );
  }, [slashPrefix, allSlashItems]);
  const slashOpen = slashMatches.length > 0 && !small;

  useEffect(() => {
    setSlashSelection(0);
    setSlashDismissed(false);
  }, [value.text, value.cursor]);

  const filter = query.text.trim().toLowerCase();
  const historySearch = menu?.kind === 'sessions' || menu?.kind === 'archive';
  useEffect(() => {
    if (!historySearch || !filter) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchHistory(sessions.filter(s => !!s.archived === (menu?.kind === 'archive')), filter, controller.signal)
        .then(ids => { if (!controller.signal.aborted) setHistoryHits({filter, ids}); });
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [historySearch, filter, sessions, menu?.kind]);

  const sessionChoices: Choice[] = (menu?.kind === 'archive' || menu?.kind === 'sessions' ? sessions : [])
    .filter(session => menu?.kind === 'archive' ? session.archived : !session.archived).map(session => {
    const meta = [
      session.messages ? `${session.messages} 条` : '',
      relativeTime(session.modified),
    ].filter(Boolean).join(' · ');
    return {
      label: session.title, search: historyHits?.filter === filter && historyHits.ids.has(session.id) ? filter : session.preview,
      detail: meta || undefined,
      active: session.id === sessionId,
      action: () => {
        if (menu?.kind === 'archive') {
          void changeArchive(session.id, false);
          return;
        }
        if (session.id === sessionId) showFeedback('已在当前会话');
        else if (session.path && guardReady('切换会话')) void chat.switchSession(session.path);
        setFocus('draft');
      },
    };
  });
  const searchLabel = menu ? searchLabels[menu.kind] : undefined;
  const choices = menu?.kind === 'sessions' || menu?.kind === 'archive' ? sessionChoices : menu?.options;
  const fileSearch = menu?.kind === 'files' && !!filter;
  useEffect(() => {
    if (!fileSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void projectFiles(chat.options.cwd, menu.folder ?? '', controller.signal).then(results => {
        if (!controller.signal.aborted) setPaths(results);
      });
    }, 100);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [fileSearch, menu?.folder, chat.options.cwd]);
  const rankedFiles = useMemo(() => fileSearch ? matchPaths(paths, filter) : [], [fileSearch, paths, filter]);
  const filtered = searchLabel && filter ? choices?.filter(option =>
    (option.label + ' ' + (option.detail ?? '') + ' ' + (option.search ?? '')).toLocaleLowerCase().includes(filter)) : choices;

  const triggers = composerTriggerLayout(layout.lane, model, thinking, state.branch, state.git);
  let panel: ChoicePanel | undefined;
  if (extension) {
    panel = {
      title: oneLine(extension.title) || 'Pi 扩展',
      description: extension.method === 'confirm' ? oneLine(extension.message) : undefined,
      options: extensionChoices(chat, extension),
      field: extension.method === 'input' || extension.method === 'editor' ? field : undefined,
      fieldRows: extension.method === 'editor' ? 5 : 1,
      placeholder: extension.method === 'input' ? oneLine(extension.placeholder ?? '') : undefined,
    };
  } else if (menu) {
    const quickPicker = menu.kind === 'models' || menu.kind === 'levels' || menu.kind === 'branches';
    const groupLabels: Partial<Record<MenuKind, string>> = {
      archive: '已归档 · 选择会话以恢复',
      branches: '本地分支',
      sessions: '会话历史',
      fork: '选择分叉点',
    };
    const anchorOffset = menu.kind === 'levels'
      ? triggers.levelOffset
      : menu.kind === 'branches'
        ? triggers.branchOffset
        : menu.kind === 'models' ? triggers.modelOffset : 0;
    panel = {
      title: menu.reply ? undefined : names[menu.kind],
      reply: menu.reply,
      metrics: menu.kind === 'context' && state.stats ? [
        ['Input', state.stats.tokens.input.toLocaleString('en-US')],
        ['Output', state.stats.tokens.output.toLocaleString('en-US')],
        ['Cache read', state.stats.tokens.cacheRead.toLocaleString('en-US')],
        ['Cost', '$' + Number(state.stats.cost.toPrecision(4))],
      ] : undefined,
      field: menu.kind === 'rename' ? field : undefined,
      groupLabel: groupLabels[menu.kind],
      options: fileSearch && rankedFiles.length ? rankedFiles.map(path => ({label: path, action: () => addReference(path)})) : filtered,
      description: menu.kind === 'help' ? usageSummary(state, Math.min(layout.lane, 62) - 4) || undefined : menu.description,
      search: searchLabel ? query : undefined,
      placeholder: searchLabel,
      readonly: menu.kind === 'help' || menu.kind === 'code' || menu.kind === 'diff',
      codeOffset: menu.kind === 'code' || menu.kind === 'diff' ? codeOffset : undefined,
      placement: menu.kind === 'context' ? 'composerRight' : quickPicker ? 'composer' : undefined,
      compact: menu.kind === 'levels',
      anchorOffset,
    };
  }
  const modal = panel && !small ? measurePanel(layout, panel, selection) : undefined;
  let cursor: {x: number; y: number} | undefined;
  if (modal && panel?.field) {
    const point = editorView(panel.field, modal.bodyWidth, modal.fieldRows).cursor;
    cursor = {x: modal.x + 1 + modal.padX + point.x, y: modal.y + modal.leading + point.y};
  } else if (modal && panel?.search) {
    const point = editorView(panel.search, modal.bodyWidth - 2, 1).cursor;
    cursor = {x: modal.x + 1 + modal.padX + 2 + point.x, y: modal.y + modal.searchY};
  } else if (!small && !panel && find) {
    cursor = {x: layout.laneLeft + 4 + editorView(find, findWidth, 1).cursor.x, y: layout.statusY};
  } else if (!small && !panel && focus === 'draft') {
    cursor = {x: layout.laneLeft + 3 + editor.cursor.x, y: layout.inputY + editor.cursor.y};
  }
  setCursorPosition(cursor);

  useEffect(() => {
    if (process.stdout.isTTY) process.stdout.write('\x1b]0;' + (state.title || 'Pi Chat · ' + project) + '\x07');
  }, [state.title, project]);

  function showFeedback(text: string, kind: Feedback['kind'] = 'info') {
    setFeedback({text, kind});
  }

  function clearFeedback() {
    setFeedback(undefined);
  }

  function guardReady(action: string): boolean {
    const phase = chat.snapshot().phase;
    if (phase === 'ready') {
      clearFeedback();
      return true;
    }
    showFeedback(phase === 'working' || phase === 'stopping'
      ? '这轮结束后可以' + action
      : phase === 'offline' ? 'Pi 已断开 · Ctrl+Q 退出' : '请稍候 · Pi 正在准备');
    return false;
  }

  async function changeArchive(id: string, archived: boolean) {
    try {
      await chat.setArchived(id, archived);
    } catch (error) {
      showFeedback('无法更新归档 · ' + errorText(error), 'warning');
    }
  }

  function showOptions(kind: MenuKind, options: Choice[], description?: string, reply?: ChoicePanel['reply']) {
    setMenu({id: ++serial.current, kind, options, description, reply});
    setSelection(0);
    setQuery(draft());
  }

  async function pickAttachment(source: 'disk' | 'clipboard') {
    if (!sessionId) return showFeedback('Pi 尚未就绪，请连接后再添加附件', 'input');
    if (picking.current) return showFeedback('正在添加附件…', 'input');
    picking.current = true;
    try {
      const added = await macAttachments(source);
      if (!added.length) return;
      if (chat.snapshot().state?.sessionId !== sessionId) {
        showFeedback('会话已切换，请重新添加附件', 'input');
        return;
      }
      const next = [...files, ...added];
      if (next.reduce((n, f) => n + f.size, 0) > maxBytes) throw new Error('附件合计不能超过 16 MiB');
      setAttachments(old => new Map(old).set(sessionId, next));
      setFocus('draft');
      clearFeedback();
    } catch (error) {
      showFeedback(errorText(error), 'input');
    } finally {
      picking.current = false;
    }
  }

  function manageAttachments() {
    clearFeedback();
    showOptions('attachments', [
      {label: '从磁盘选择文件', action: () => void pickAttachment('disk')},
      {label: '粘贴图片', detail: 'Ctrl+V', action: () => void pickAttachment('clipboard')},
      ...files.filter(f => 'image' in f).map(file => ({
        label: file.name, detail: '预览', action: () => void previewImage(file).catch(e => showFeedback(errorText(e), 'warning')),
      })),
      ...files.map(file => ({
        label: file.name, detail: '移除', action: () => {
          if (sessionId) setAttachments(old => new Map(old).set(sessionId, files.filter(f => f !== file)));
        },
      })),
    ]);
  }

  function addReference(path: string) {
    setValue(old => {
      const space = /\S$/.test(old.text.slice(0, old.cursor)) ? ' ' : '';
      return insert(old, space + '@' + (/\s/.test(path) ? JSON.stringify(path) : path) + ' ');
    });
  }

  function pickReference(relative = '') {
    const id = ++serial.current;
    setMenu({id, kind: 'files', folder: relative});
    setSelection(0);
    setQuery(draft());
    setPaths([]);
    void projectEntries(chat.options.cwd, relative).then(entries => {
      if (serial.current !== id) return;
      const options: Choice[] = entries.map(entry => ({
        label: entry.name + (entry.directory ? '/' : ''),
        action: () => entry.directory ? pickReference(entry.path) : addReference(entry.path),
      }));
      if (relative) options.unshift(
        {label: '‹ 上一级', action: () => pickReference(dirname(relative) === '.' ? '' : dirname(relative))},
        {label: '引用此目录', action: () => addReference(relative + '/')},
      );
      setMenu({id, kind: 'files', folder: relative, options, description: relative || project});
    }).catch(error => menuError(error, id, 'files'));
  }

  function openMenu(kind: MenuKind) {
    if (kind === 'queue') {
      const queue = state.queue;
      const labels = [...(queue?.steering ?? []), ...(queue?.followUp ?? [])].map(userText);
      return showOptions(kind, [
        {label: '保留队列', action: () => {}},
        {label: '撤回全部文字到草稿', action: () => void chat.clearQueue(true)},
        {label: '取消全部待发消息', action: () => void chat.clearQueue(false)},
        ...labels.map((text, i) => ({
          label: oneLine(text) || '[图片]', detail: i < (queue?.steering.length ?? 0) ? '引导' : '跟进',
          action: () => insertQuote(text),
        })),
      ], '操作影响全部待发消息。撤回仅恢复文字，图片需要重新添加。');
    }
    if (kind === 'actions') {
      const options: Choice[] = [
        {label: '新建会话', detail: 'Ctrl+N', action: newSession},
        {label: '搜索会话', detail: 'Ctrl+R', action: () => openMenu('sessions')},
        {label: '重命名', action: () => openMenu('rename')},
        {label: '分叉会话', action: () => openMenu('fork')},
      ];
      if (activeSession && state.sessions.some(s => s.id === activeSession.id)) {
        if (!activeSession.archived) options.push({label: activeSession.pinned ? '取消置顶' : '置顶当前会话',
          action: () => void pinSession(activeSession.id, !activeSession.pinned)
          .then(() => chat.refreshSessions()).catch(error => showFeedback(errorText(error), 'warning'))});
        const related = sessions.filter(s => s.path && (s.path === activeSession.parent || s.parent === activeSession.path));
        if (related.length) options.push({label: '关联会话', detail: String(related.length),
          action: () => showOptions('related', related.map(s => ({
            label: s.title, detail: s.path === activeSession.parent ? '原会话' : '分叉',
            action: () => { if (guardReady('切换会话')) void chat.switchSession(s.path); },
          })))});
        options.push({label: activeSession.archived ? '取消归档' : '归档当前会话',
          action: () => void changeArchive(activeSession.id, !activeSession.archived)});
      }
      options.push({label: '已归档', action: () => openMenu('archive')});
      if (workspace) options.push({label: '切换 Rex 工作区', detail: '⌘K', action: pickWorkspace});
      options.push({label: '命令面板', detail: 'Ctrl+K', action: () => openMenu('commands')},
        {label: '快捷键', detail: 'F1', action: () => openMenu('help')});
      return showOptions(kind, options);
    }
    if (kind === 'rename') {
      if (!guardReady('重命名')) return;
      setField(draft(sessionTitle));
      return showOptions(kind, []);
    }
    if (kind === 'commands') {
      return showOptions(kind, allSlashItems.map(item => ({
        label: item.command, detail: item.description, action: () => runWithDraft(item, value),
      })));
    }
    if (kind === 'context') {
      return showOptions(kind, [{label: 'Compact context', action: () => {
        if (guardReady('压缩上下文')) void chat.compact();
      }}], contextDetails(state));
    }
    if ((kind === 'models' || kind === 'levels' || kind === 'branches' || kind === 'fork') && !guardReady(names[kind])) return;
    if (kind === 'branches' && !state.branch) {
      showFeedback('当前工作目录没有 Git 分支');
      return;
    }
    const id = ++serial.current;
    setMenu({id, kind, options: kind === 'help' ? help : undefined});
    setQuery(draft());
    setSelection(Math.max(0, kind === 'sessions' ? sessions.filter(s => !s.archived).findIndex(session => session.id === sessionId) : 0));
    if (kind === 'sessions' || kind === 'archive') void chat.refreshSessions();
    if (kind === 'branches') {
      void chat.branches().then(({head, names}) => {
        if (serial.current !== id) return;
        const current = head?.detached ? undefined : head?.name;
        const options = names.map(name => ({
          label: oneLine(name), active: name === current,
          action: () => {
            if (name === current) showFeedback('已在当前分支');
            else if (guardReady('切换分支')) void chat.switchBranch(name);
          },
        }));
        setMenu({id, kind, options, description: options.length ? undefined : '暂无可切换的本地分支'});
        setSelection(Math.max(0, names.findIndex(name => name === current)));
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'models') {
      void chat.models().then(models => {
        const currentModel = state.state?.model;
        const options = models.map(item => ({
          label: modelName(item),
          detail: oneLine(item.provider + '/' + item.id),
          search: item.id + ' ' + item.provider,
          active: item.id === currentModel?.id && item.provider === currentModel?.provider,
          action: () => { if (guardReady('切换模型')) void chat.setModel(item.provider, item.id); },
        }));
        if (serial.current !== id) return;
        setMenu({id, kind, options, description: options.length ? undefined : '先在 Pi 中登录或配置模型。'});
        setSelection(Math.max(0, models.findIndex(item => item.id === currentModel?.id && item.provider === currentModel?.provider)));
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'levels') {
      void chat.levels().then(levels => {
        if (serial.current !== id) return;
        setMenu({id, kind, options: levels.map(level => ({
          label: thinkingName(level),
          active: level === state.state?.thinkingLevel,
          action: () => { if (guardReady('调整推理级别')) void chat.setLevel(level); },
        }))});
        setSelection(Math.max(0, levels.findIndex(level => level === state.state?.thinkingLevel)));
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'fork') {
      void chat.forkMessages().then(messages => {
        if (serial.current !== id) return;
        const options = [...messages].reverse().map((msg, idx) => ({
          label: oneLine(msg.text) || '(空消息)',
          detail: `#${messages.length - idx}`,
          action: () => { if (guardReady('分叉会话')) void chat.revisit(messages.length - idx - 1, false); },
        }));
        setMenu({id, kind, options, description: options.length ? '选择要从此分叉的历史提问' : '当前会话暂无可分叉的消息'});
        setSelection(0);
      }).catch(error => menuError(error, id, kind));
    }
  }

  function menuError(error: unknown, id: number, kind: MenuKind) {
    if (serial.current === id) setMenu({id, kind, options: [], description: errorText(error)});
  }

  function closeMenu() {
    if (extension) chat.reply({cancelled: true});
    else {
      serial.current++;
      setMenu(undefined);
    }
    setFocus('draft');
  }

  function choose(index: number) {
    if (panel?.readonly) {
      closeMenu();
      return;
    }
    const action = panel?.options?.[index]?.action;
    if (!action) return;
    if (!extension) closeMenu();
    action();
  }

  function newSession() {
    if (guardReady('新建会话')) {
      setFocus('draft');
      void chat.switchSession();
    }
  }

  function pickWorkspace() {
    if (!workspace) return;
    void openWorkspace(workspace)
      .catch(() => showFeedback('在 Rex 中按 ⌘K 切换工作区。'));
  }

  function openRexSplit() {
    if (!workspace) {
      showFeedback('当前不在 Rex 工作区中');
      return;
    }
    void splitWorkspace(workspace, chat.options.cwd, 'right')
      .catch(error => showFeedback('分屏失败 · ' + errorText(error), 'warning'));
  }

  function copyLastAssistant() {
    const last = [...state.items].reverse().find(item => item.kind === 'assistant');
    if (last && last.kind === 'assistant') {
      copyToClipboard(last.text);
      showFeedback('已复制最近一条回复', 'success');
    } else {
      showFeedback('当前会话暂无可复制的回复');
    }
  }

  function toggleAllExpand() {
    const targets = [...new Set([...allSteps, ...items.flatMap(i => i.kind === 'tool' ? [i.id] : [])])];
    if (!targets.length) {
      showFeedback('暂无可展开的工具或思考块');
      return;
    }
    if (!targets.every(id => expanded.has(id))) {
      setExpanded(new Set([...expanded, ...targets]));
    } else {
      setExpanded(new Set([...expanded].filter(id => !targets.includes(id))));
    }
  }

  function showGitStatus() {
    void chat.refreshGit().then(git => {
      if (!git) {
        showFeedback('当前目录不是 Git 仓库');
        return;
      }
      if (!git.dirty) {
        chat.addNotice(`Git 工作区干净 (${state.branch?.name ?? 'HEAD'})`);
        return;
      }
      const header = `Git 状态 (${state.branch?.name ?? 'HEAD'}) · 暂存 ${git.staged} · 修改 ${git.modified} · 未跟踪 ${git.untracked}`;
      chat.addNotice([header, ...git.files].join('\n'));
      setOffset(undefined);
    });
  }

  function stop() {
    clearFeedback();
    void chat.stop();
  }

  function executeCommand(rawText: string, mode: 'default' | 'followUp' = 'default') {
    const text = rawText.trim();
    if (!text) return;

    // Record into prompt history (dedupe consecutive identical)
    if (historyRef.current.at(-1) !== rawText) historyRef.current.push(rawText);
    historyIndex.current = -1;
    setValue(draft());
    setFocus('draft');
    setOffset(undefined);

    if (state.phase === 'stopping') {
      setValue(draft(rawText));
      showFeedback('正在停止，草稿已保留');
      return;
    }
    if (busy) {
      if (mode === 'followUp') {
        void chat.followUp(rawText).then(ok => { if (ok) showFeedback('已加入跟进队列'); });
      } else {
        void chat.steer(rawText).then(ok => { if (ok) showFeedback('已发送实时引导'); });
      }
      return;
    }

    if (!guardReady('发送消息')) {
      setValue(draft(rawText));
      return;
    }

    // Direct shell execution: !cmd (include in context) / !!cmd (exclude from context)
    if (text.startsWith('!')) {
      const exclude = text.startsWith('!!');
      const cmd = text.slice(exclude ? 2 : 1).trim();
      if (!cmd) {
        showFeedback('用法: !命令（写入上下文）或 !!命令（仅本地执行）');
        return;
      }
      void chat.runBash(cmd, exclude);
      return;
    }

    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(' ').trim();
    switch (cmd) {
      case '/new': newSession(); return;
      case '/archive': openMenu('archive'); return;
      case '/context': openMenu('context'); return;
      case '/resume': openMenu('sessions'); return;
      case '/model': openMenu('models'); return;
      case '/thinking': openMenu('levels'); return;
      case '/branch': openMenu('branches'); return;
      case '/fork': openMenu('fork'); return;
      case '/help': openMenu('help'); return;
      case '/copy': copyLastAssistant(); return;
      case '/expand': toggleAllExpand(); return;
      case '/diff': {
        const id = ++serial.current;
        setCodeOffset(0);
        setSelection(0);
        setMenu({id, kind: 'diff'});
        void gitReview(chat.options.cwd).then(lines => {
          if (serial.current !== id) return;
          const options = (lines.length ? lines : ['工作区没有变更']).map<Choice>(line => ({
            label: cleanText(line), tone: line.startsWith('+') ? 'success' : line.startsWith('-') ? 'error' :
              line.startsWith('@@') || line.startsWith('diff --') ? 'muted' : 'text',
          }));
          setMenu({id, kind: 'diff', options});
        }).catch(e => menuError(e, id, 'diff'));
        return;
      }
      case '/status': showGitStatus(); return;
      case '/split': openRexSplit(); return;
      case '/compact':
        void chat.compact(arg || undefined);
        return;
      case '/name':
        if (!arg) {
          showFeedback('用法: /name 新会话名称');
          return;
        }
        void chat.renameSession(arg).then(ok => { if (ok) showFeedback('已重命名为 ' + arg); });
        return;
      case '/export':
        showFeedback('正在导出 HTML…');
        void chat.exportHtml().then(path => {
          if (!path) return;
          showFeedback('已导出到 ' + path, 'success');
          if (workspace) void openInRex(workspace, path).catch(() => undefined);
        });
        return;
      default:
        void chat.prompt(rawText);
    }
  }

  function submit(mode: 'default' | 'followUp' = 'default') {
    if (picking.current) return showFeedback('正在添加附件…', 'input');
    if (!files.length) return executeCommand(value.text, mode);
    if (!sessionId || (!ready && state.phase !== 'working')) return showFeedback('请稍候，附件已保留', 'input');
    if (files.reduce((n, f) => n + f.size, 0) > maxBytes) return showFeedback('附件合计超过 16 MiB · Ctrl+G 移除附件', 'input');
    if (files.some(f => 'image' in f) && activeModel?.input && !activeModel.input.includes('image')) {
      return showFeedback('当前模型不支持图片 · Ctrl+P 切换模型，附件已保留', 'input');
    }
    if (/^[!/]/.test(value.text.trimStart())) return showFeedback('附件请随普通消息发送，或按 Ctrl+G 移除', 'input');
    setAttachments(old => {
      const next = new Map(old);
      next.delete(sessionId);
      return next;
    });
    if (value.text.trim() && historyRef.current.at(-1) !== value.text) historyRef.current.push(value.text);
    historyIndex.current = -1;
    setValue(draft());
    setFocus('draft');
    setOffset(undefined);
    clearFeedback();
    if (!busy) void chat.prompt(value.text, files);
    else if (mode === 'followUp') void chat.followUp(value.text, files).then(ok => { if (ok) showFeedback('已加入跟进队列'); });
    else void chat.steer(value.text, files).then(ok => { if (ok) showFeedback('已发送实时引导'); });
  }

  function runWithDraft(item: SlashItem, saved: Draft) {
    if (!guardReady('执行命令')) return;
    if (item.fromPi) {
      // Pi skills and templates take the existing draft as arguments. Let
      // the user review the resulting prompt before sending it.
      const prefix = item.command + ' ';
      const next = insert({...saved, cursor: 0}, prefix);
      setValue({...next, cursor: saved.cursor + prefix.length});
      return;
    }
    if (item.command === '/name') openMenu('rename');
    else executeCommand(item.command);
    setValue(saved);
  }

  function chooseSlash(index: number, completeOnly = false) {
    const item = slashMatches[index];
    if (!item || !slash) return;
    const inline = slash.start > 0 || value.cursor < value.text.length;
    if (completeOnly) {
      setValue(replaceSlash(value, slash.start, item.command + (inline ? '' : ' ')));
      return;
    }
    if (inline) return runWithDraft(item, replaceSlash(value, slash.start, ''));
    if (item.command === '/name') {
      setValue(draft('/name '));
      return;
    }
    executeCommand(item.command);
  }

  function scroll(delta: number) {
    setOffset(previous => {
      const position = Math.min(previous ?? bottom, bottom);
      const next = clamp(position + delta, 0, bottom);
      return next === bottom ? undefined : next;
    });
  }

  function selectTool(delta: number) {
    if (!toggleables.length) return;
    const index = toggleables.indexOf(toolFocus ?? '');
    const id = toggleables[clamp((index < 0 ? toggleables.length - 1 : index) + delta, 0, toggleables.length - 1)];
    setToolFocus(id);
    const row = content.findIndex(line => line.tool === id);
    if (row >= 0 && (row < top || row >= top + layout.chatRows)) setOffset(clamp(row, 0, bottom));
  }

  function toggleTool(id: string) {
    const next = new Set(expanded);
    if (!next.delete(id)) {
      next.add(id);
      const row = content.findIndex(line => line.tool === id);
      if (row >= 0) setOffset(Math.max(top, row - Math.max(0, layout.chatRows - 6)));
    }
    setExpanded(next);
  }

  function insertQuote(text: string) {
    const quoted = text.split('\n').map(line => '> ' + line).join('\n') + '\n\n';
    setValue(old => insert(old, (old.cursor ? '\n' : '') + quoted));
    setFocus('draft');
    clearFeedback();
  }

  function keyInput(input: string, key: Key) {
    if (key.eventType === 'release') return;
    if (key.ctrl && input === 'y') {
      process.stdout.write(nativeSelect ? mouseOn : mouseOff);
      setNativeSelect(!nativeSelect);
      return;
    }
    if (highlight) {
      setHighlight(undefined);
      drag.current = undefined;
      if (key.escape || (key.ctrl && input === 'c')) return;
    }
    if (key.ctrl && input.toLowerCase() === 'q') {
      exit();
      return;
    }
    if (panel) {
      if (key.escape || (key.ctrl && input === 'c')) {
        closeMenu();
      } else if (panel.codeOffset !== undefined && modal && (key.leftArrow || key.rightArrow)) {
        const longest = panel.options?.reduce((len, row) => Math.max(len, widthOf(row.label)), 0) ?? 0;
        setCodeOffset(old => clamp(old + (key.leftArrow ? -8 : 8), 0, Math.max(0, longest - modal.bodyWidth)));
      } else if (panel.field && modal) {
        if (menu?.kind === 'rename' && !extension) {
          if (!key.return) setField(old => edit(old, input, key, modal.bodyWidth));
          else if (oneLine(field.text)) {
            closeMenu();
            void chat.renameSession(oneLine(field.text)).then(ok => { if (ok) showFeedback('会话已重命名'); });
          }
        } else if (key.return && !key.shift && !key.meta) chat.reply({value: field.text});
        else if (extension?.method !== 'input' || !key.return) setField(old => edit(old, input, key, modal.bodyWidth));
      } else if (key.return) {
        choose(selection);
      } else if (key.upArrow || key.downArrow || key.pageUp || key.pageDown || (!panel.search && (key.home || key.end))) {
        const count = panel.options?.length ?? 0;
        const delta = key.upArrow ? -1 : key.downArrow ? 1 : key.pageUp ? -5 : key.pageDown ? 5 : key.home ? -count : count;
        setSelection(old => clamp(old + delta, 0, Math.max(0, count - 1)));
      } else if (panel.search && modal) {
        setQuery(old => edit(old, input, key, modal.bodyWidth - 2));
        if (input || key.backspace || key.delete) setSelection(0);
      }
      return;
    }

    if (key.ctrl && (key.upArrow || key.downArrow) && !find) {
      const questions = content.flatMap((row,i) => row.bubble && !content[i - 1]?.bubble ? [i] : []);
      const index = key.upArrow ? questions.findLast(i => i < top) : questions.find(i => i > top);
      setOffset(index === undefined ? (key.upArrow ? 0 : undefined) : Math.min(index, bottom));
      return;
    }
    if (key.ctrl && input === 'f') {
      setFind(find ? undefined : draft());
      setFocus('draft');
      setMatchIndex(0);
      return;
    }
    if (find) {
      if (key.escape || (key.ctrl && input === 'c')) setFind(undefined);
      else if (key.return || key.downArrow || key.upArrow) {
        const n = Math.max(1, matches.length);
        setMatchIndex(i => (i + (key.upArrow || key.shift ? n - 1 : 1)) % n);
      } else {
        setFind(edit(find, input, key, findWidth));
        setMatchIndex(0);
      }
      return;
    }

    // Inline slash autocomplete handling
    if (slashOpen) {
      if (key.escape) {
        setSlashDismissed(true);
        return;
      }
      if (key.upArrow || key.downArrow) {
        setSlashSelection(old => (old + (key.upArrow ? -1 : 1) + slashMatches.length) % slashMatches.length);
        return;
      }
      if (key.tab) {
        chooseSlash(slashSelection, true);
        return;
      }
      if (key.return && !key.shift && !key.meta) {
        chooseSlash(slashSelection);
        return;
      }
    }

    if (key.escape || (key.ctrl && input === 'c')) {
      if (busy) stop();
      else if (key.ctrl) exit();
      else setFocus('draft');
      return;
    }
    if (key.ctrl) {
      switch (input.toLowerCase()) {
        case 'v': void pickAttachment('clipboard'); return;
        case 'g': manageAttachments(); return;
        case 'b': columns >= 90 ? toggleSidebar(!sidebarOpen) : openMenu('sessions'); return;
        case 'k': openMenu('commands'); return;
        case 'l': openMenu('models'); return;
        case 'n': newSession(); return;
        case 'r': openMenu('sessions'); return;
        case 'p': openMenu('models'); return;
        case 't': openMenu('levels'); return;
        case 'o': toggleAllExpand(); return;
      }
      if (key.end) {
        setOffset(undefined);
        return;
      }
    }
    if (small) return;

    // Shift+Tab cycles thinking level quickly (Codex / Claude Code ergonomics)
    if (key.tab && key.shift) {
      if (guardReady('切换推理级别')) void chat.cycleLevel();
      return;
    }
    if (key.tab) {
      if (focus === 'draft' && toggleables.length) {
        selectTool(0);
        setFocus('tools');
      } else {
        setFocus('draft');
      }
      return;
    }
    if (key.pageDown || key.pageUp) {
      scroll(Math.max(1, layout.chatRows - 2) * (key.pageDown ? 1 : -1));
      return;
    }
    if (focus === 'tools') {
      if (key.upArrow || key.downArrow) selectTool(key.upArrow ? -1 : 1);
      if ((key.return || input === ' ') && toolFocus) toggleTool(toolFocus);
      return;
    }

    if (input === '@' && !key.meta && !key.ctrl && !/\S$/.test(value.text.slice(0, value.cursor))) {
      pickReference();
      return;
    }

    // Prompt input history on Up/Down when at top/bottom edge of composer
    if (key.upArrow && editor.cursor.y === 0 && historyRef.current.length > 0) {
      if (historyIndex.current === -1) {
        savedDraft.current = value;
        historyIndex.current = historyRef.current.length - 1;
      } else if (historyIndex.current > 0) {
        historyIndex.current--;
      }
      setValue(draft(historyRef.current[historyIndex.current] ?? ''));
      return;
    }
    if (key.downArrow && historyIndex.current >= 0 && editor.cursor.y >= editor.rows.length - 1) {
      if (historyIndex.current < historyRef.current.length - 1) {
        historyIndex.current++;
        setValue(draft(historyRef.current[historyIndex.current] ?? ''));
      } else {
        historyIndex.current = -1;
        setValue(savedDraft.current);
      }
      return;
    }

    // Alt+Enter queues follow-up when busy; inserts newline when idle
    if (key.return && key.meta && busy && (value.text.trim() || files.length)) {
      submit('followUp');
      return;
    }
    if (key.return && !key.shift && !key.meta) {
      submit();
      return;
    }
    historyIndex.current = -1;
    setValue(old => edit(old, input, key, draftWidth));
  }

  useInput(keyInput);
  usePaste(text => {
    if (panel?.field) setField(old => insert(old, extension?.method === 'input' || menu?.kind === 'rename' ? oneLine(text) : text));
    else if (panel?.search) {
      setQuery(old => insert(old, oneLine(text)));
      setSelection(0);
    } else if (!panel && find) {
      setFind(insert(find, oneLine(text)));
      setMatchIndex(0);
    } else if (!panel && focus === 'draft') setValue(old => pasteDraft(old, text));
  });

  const terminalEvent = useEffectEvent((event: TerminalEvent) => {
    if (event.kind === 'scheme') {
      setPalette(applyScheme(event.scheme));
      return;
    }
    if (!small && event.kind !== 'help' && event.kind !== 'wheel') {
      const point = {x: event.x - layout.laneLeft - 2, y: top + event.y - layout.chatY};
      if (event.kind === 'click') {
        drag.current = undefined;
        setHighlight(undefined);
        if (!panel && !slashOpen && items.length && point.x >= 0 && point.x < layout.lane - 4
          && event.y >= layout.chatY && event.y < layout.statusY) {
          drag.current = {origin: point, moved: false};
          return;
        }
      } else if (drag.current) {
        const {origin} = drag.current;
        drag.current.moved ||= point.x !== origin.x || point.y !== origin.y;
        const span = range(origin, point);
        if (drag.current.moved) setHighlight(span);
        if (event.kind === 'release') {
          const moved = drag.current.moved;
          drag.current = undefined;
          if (!moved) pointer.press(event, 'main');
          else {
            const text = selectedText(content, layout.lane - 4, span);
            if (text) {
              copyToClipboard(text);
              setFeedback({text: '已复制选中内容', kind: 'success', quote: text});
            }
            setHighlight(undefined);
          }
        }
        return;
      }
    }
    if (event.kind === 'help') {
      if (!extension) {
        if (menu?.kind === 'help') closeMenu();
        else openMenu('help');
      }
    } else if (!small && event.kind === 'wheel') {
      if (panel) {
        setSelection(old => clamp(old + event.delta, 0, Math.max(0, (panel.options?.length ?? 0) - 1)));
      } else if (layout.sidebarWidth > 0 && event.x < layout.sidebarWidth) {
        setSidebarOffset(old => clamp(Math.min(old, sideMax) + event.delta, 0, sideMax));
      } else {
        scroll(event.delta);
      }
    } else if (!small && event.kind === 'click') {
      const hit = pointer.press(event, panel ? 'dialog' : 'main');
      if (!hit && panel && !extension) closeMenu();
    }
  });
  useEffect(() => {
    const unsubscribe = terminal.listen(terminalEvent);
    if (workspace) process.stdout.write(schemeOn);
    return () => {
      if (workspace) process.stdout.write(schemeOff);
      unsubscribe();
    };
  }, [terminal, workspace]);

  if (small) return <Text color={color.secondary}>请放大窗格 · Ctrl+Q 退出</Text>;

  const lane = new Map<number, ReactNode>();
  const w = layout.lane;
  const spinner = animating ? SPINNER_FRAMES[tick % SPINNER_FRAMES.length] + ' ' : '';
  const toast = feedback?.kind !== 'input' ? feedback : undefined;
  lane.set(layout.headerY, <Between
    left={layout.sidebarWidth === 0 && <Action label="»" ariaLabel="打开会话"
      onPress={() => columns >= 90 ? toggleSidebar(true) : openMenu('sessions')} tone={color.secondary}/>}
    right={<Box columnGap={2}>
      {toast ? <Toast feedback={toast} width={w - 12} onQuote={insertQuote}/>
        : state.phase === 'switching' && <Cut text={spinner + state.activity} width={w - 12} tone={color.muted}/>}
      <Action label="···" ariaLabel="会话操作与快捷键" padding={0} onPress={() => openMenu('actions')} tone={color.muted}/>
    </Box>}/>);

  const activityY = busy && state.activity ? activityRow(layout, content, top, state.phase === 'stopping') : undefined;
  const elapsed = busy && state.turnStartedAt ? ' · ' + formatDuration(Date.now() - state.turnStartedAt) : '';
  const activity = spinner + state.activity + elapsed;
  if (activityY !== undefined && activityY !== layout.statusY) {
    lane.set(activityY, <Cut text={activity} width={w - 4} tone={color.muted}/>);
  }
  const offline = state.phase === 'offline';
  const offlineY = layout.formY + layout.formHeight < height ? height - 1 : layout.statusY;
  const disconnect = 'Pi 已断开 · Ctrl+Q 退出';
  if (offline && offlineY !== layout.statusY) {
    lane.set(offlineY, <Cut text={disconnect} width={w - 4} tone={color.error}/>);
  }
  const inputWarning = feedback?.kind === 'input' ? feedback.text : '';
  const statusText = offline && offlineY === layout.statusY ? disconnect
    : nativeSelect ? '原生选择模式 · Ctrl+Y 恢复鼠标操作'
    : inputWarning || (activityY === layout.statusY ? activity : ready ? state.activity : '');
  const statusTone = offline ? color.error : inputWarning ? color.warning : color.muted;
  const queueBadge = state.queuedCount > 0 ? `队列 ${state.queuedCount}` : '';
  const rightStatusWidth = (queueBadge ? queueBadge.length + 3 : 0) + (top < bottom ? 9 : 0);

  lane.set(layout.statusY, <Between
    left={<Cut text={statusText} width={Math.max(1, w - 4 - rightStatusWidth)} tone={statusTone}/>}
    right={<Box columnGap={1}>
      {queueBadge && <Action label={queueBadge} padding={0} tone={color.brand} onPress={() => openMenu('queue')}/>}
      {top < bottom && <Action label="↓ 最新" padding={0} onPress={() => setOffset(undefined)} tone={color.accent}/>}
    </Box>}/>);

  if (find) {
    lane.set(layout.statusY, <Between left={<Text color={color.text}>⌕ {editorView(find, findWidth, 1).rows[0] || '查找会话内容'}</Text>}
      right={<Box><Text color={color.muted}>{matches.length ? (matchIndex % matches.length + 1) + '/' + matches.length : '0/0'}</Text>
        <Action label="×" ariaLabel="关闭查找" onPress={() => setFind(undefined)}/></Box>}/>);
  }

  function retry(turn: number) {
    if (!guardReady('重试')) return;
    showOptions('retry', [
      {label: '取消', action: () => {}},
      {label: '分叉并重新发送', action: () => void chat.revisit(turn, true)},
    ], '用当前模型重发，保留原会话。文件修改不会撤销，命令和工具可能再次执行。');
  }

  function renderRow(row: ChatRow, width: number, index: number) {
    const id = row.code?.id ?? items[row.anchor ?? -1]?.id;
    const retryTurn = row.retryTurn;
    const copy = () => {
      copyToClipboard(row.code?.source ?? row.copy ?? '', error => {
        if (error) return showFeedback('复制失败', 'warning');
        if (id) setCheck({id, action: 'copy'});
      });
    };
    const fork = async () => {
      const turn = row.forkTurn;
      if (turn === undefined || !guardReady('分叉会话')) return;
      if (!await chat.forkFromTurn(turn)) return;
      // Loading a fork rebuilds the transcript with new message IDs.
      const item = chat.snapshot().items.findLast(i => i.kind === 'assistant' && i.reply?.turnIndex === turn);
      if (item) setCheck({id: item.id, action: 'fork'});
    };
    const info = () => {
      if (row.bubble) {
        const turn = row.bubble.turn;
        const item = items[row.anchor ?? -1];
        if (item?.kind !== 'user') return;
        const options: Choice[] = [
          {label: 'Copy', action: () => { copyToClipboard(item.text); showFeedback('已复制消息', 'success'); }},
        ];
        if (ready) options.unshift({label: 'edit', detail: '分叉并编辑', action: () => void chat.revisit(turn, false)});
        if (item.failed) options.unshift({label: 'Retry', action: () => retry(turn)});
        if (item.text.includes('[图片]') && item.id !== 'pending-prompt') {
          options.push({label: '预览图片', action: () => void chat.forkMessages().then(messages => {
            const pictures = recoverPrompt(messages[turn]?.content).files.filter(f => 'image' in f);
            if (!pictures.length) return showFeedback('没有可预览的图片');
            if (pictures.length === 1) return previewImage(pictures[0]!);
            showOptions('message', pictures.map(file => ({
              label: file.name, action: () => void previewImage(file).catch(e => showFeedback(errorText(e), 'warning')),
            })));
          }).catch(e => showFeedback(errorText(e), 'warning'))});
        }
        return showOptions('message', options);
      }
      if (row.code) {
        setCodeOffset(0);
        return showOptions('code', row.code.source.split('\n').map(label => ({label})), row.code.language + ' · ' + row.code.lines + ' 行');
      }
      const reply = row.reply;
      const options: Choice[] = [{label: 'Copy', icon: 'copy', action: copy}];
      if (row.forkTurn !== undefined) options.push({label: 'Fork', icon: 'fork', action: fork});
      const speed = reply?.durationMs && reply.output ? (reply.output * 1000 / reply.durationMs).toFixed(1) + ' tok/s' : '';
      const usage = [reply?.input != null ? reply.input + ' in' : '',
        reply?.output != null ? reply.output + ' out' : '',
        reply?.cost != null ? '$' + Number(reply.cost.toPrecision(4)) : '',
      ].filter(Boolean).join(' · ');
      showOptions('reply', options, undefined, {
        y: layout.chatY + index - top,
        lines: [row.text, speed, usage].filter(Boolean),
      });
    };
    const linked = row.codeLine === undefined && /[./]/.test(row.text) && !row.skipSelection && !row.copy && !row.bubble;
    return <TranscriptRow width={width} row={row} done={check && check.id === id ? check.action : undefined} nativeSelect={nativeSelect} highlight={lineSelection(row, index, width, highlight ?? currentMatch)}
      onPress={row.tool ? () => {
        setToolFocus(row.tool);
        toggleTool(row.tool!);
      } : linked ? ({x}) => {
        const target = targetAt(row.text, x - (row.marker ? 3 : 0));
        if (!target) return;
        const action = /^https?:/.test(target)
          ? workspace ? openInRex(workspace, target) : undefined
          : openProjectFile(chat.options.cwd, target);
        if (action) void action.catch(() => showFeedback('无法打开 ' + target, 'warning'));
      } : undefined}
      onCopy={copy} onFork={fork} onInfo={info}
      onModel={ready ? () => openMenu('models') : undefined}
      onRetry={retryTurn === undefined ? undefined : () => retry(retryTurn)}/>;
  }

  const main: ReactNode[] = [];
  for (let y = 0; y < height; y++) {
    if (y === layout.formY) {
      main.push(<Composer key="composer" layout={layout} value={value.text} view={editor}
        model={model} thinking={thinking} branch={state.branch} git={state.git}
        busy={busy} ready={ready} offline={offline} focused={focus === 'draft' && !panel} context={ctxGauge}
        onEdit={({x, y}) => {
          setFocus('draft');
          setValue(editor.clicked(Math.max(0, x - 2), y));
        }}
        onBranch={() => openMenu('branches')}
        onModel={() => openMenu('models')}
        onThinking={() => openMenu('levels')}
        filenames={files.map(file => file.name)} onManage={manageAttachments}
        onAdd={() => void pickAttachment('disk')}
        onContext={() => openMenu('context')}
        onSend={busy && !value.text.trim() && !files.length ? stop : () => submit()}
        onStop={stop}/>);
      y += layout.formHeight - 1;
    } else {
      const row = content[top + y - layout.chatY];
      main.push(y >= layout.chatY && y < layout.chatY + layout.chatRows && row && !lane.has(y)
        ? <Row key={y} width={w} padding={2}>
          {renderRow(row, w - 4, top + y - layout.chatY)}
        </Row>
        : <Row key={y} width={w} padding={2}>{lane.get(y)}</Row>);
    }
  }

  return <PointerContext.Provider value={pointer}>
    <Box width={columns} height={height} backgroundColor={workspace ? undefined : color.canvas}>
      {layout.sidebarWidth > 0 && <>
        <Sidebar width={layout.sidebarWidth} height={height} topPad={layout.headerY}
          lines={sideLines} onSearch={() => openMenu('sessions')} onArchive={() => openMenu('archive')}
          onActions={() => openMenu('actions')} activeId={sessionId} offset={sidebarOffset}
          ready={ready} onNew={newSession} onCollapse={() => toggleSidebar(false)}
          onSelect={session => {
            if (session.id === sessionId) showFeedback('已在当前会话');
            else if (session.path && guardReady('切换会话')) void chat.switchSession(session.path);
            setFocus('draft');
          }}/>
        <Box width={1} height={height - 2} marginY={1} flexDirection="column">
          {Array.from({length: height - 2}, (_, rowIndex) => <Text key={rowIndex} color={color.line}>│</Text>)}
        </Box>
      </>}
      <IconOverlay.Provider value={modal ?? (slashOpen ? slashBounds(layout, slashMatches.length) : undefined)}>
        <Box width={w} height={height} marginLeft={layout.laneLeft - layout.mainLeft} flexDirection="column">{main}</Box>
      </IconOverlay.Provider>
      {slashOpen && <SlashPopup layout={layout} items={slashMatches} selected={slashSelection} onChoose={chooseSlash}/>}
      {modal && panel && <DialogPanel panel={panel} selected={selection} metrics={modal} onClose={closeMenu} onChoose={choose}
        onSearch={({x}) => setQuery(editorView(query, modal.bodyWidth - 2, 1).clicked(Math.max(0, x - modal.padX - 2), 0))}
        onField={({x, y}) => setField(editorView(field, modal.bodyWidth, modal.fieldRows).clicked(Math.max(0, x - modal.padX), y))}/>}
    </Box>
  </PointerContext.Provider>;
}
