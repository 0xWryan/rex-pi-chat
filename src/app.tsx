import {Box, Text, useApp, useCursor, useInput, usePaste, useWindowSize, type Key} from 'ink';
import {basename, dirname} from 'node:path';
import {memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';

import {
  buildCollabChoices, buildMentionCandidates, BUILTIN_COMMANDS, builtinSlashItems, BUSY_SAFE_COMMANDS, clamp,
  clampDragPoint, extensionChoices, flattenSessionTree, HELP_CHOICES, isBuiltinOrBash, isPeerOnlyMentionContext,
  MAX_ATTACHMENT_SESSIONS, MAX_CACHED_SESSIONS, MENU_NAMES, mergeAttachments, normalizeOffset,
  pushBoundedHistory, reflowOffset, SEARCH_LABELS, setBounded, setBoundedMap, SOURCE_BADGES, splitCommand, type Menu, type MenuKind,
} from './app-helpers.js';
import {macAttachments, maxBytes, previewImage, readAttachments, recoverPrompt, type Attachment} from './attachments.js';
import type {Chat, Snapshot} from './chat.js';
import {createEditorLayout, draft, edit, editorView, insert, mentionAtCursor, pasteDraft, replaceSlash, slashAtCursor, type Draft} from './editor.js';
import {addWorktree, gitDiffFiles, gitLineStats, listWorktrees} from './git.js';
import {IconOverlay, type IconName} from './icons.js';
import {buildPlanPrompt, collectEnvironmentChoices, contextBreakdown, conversationOutline, extractTurnTodos, latestTurnAssistantText, rewindCheckpoints, streamOutputChars, type TodoSummary} from './inspector.js';
import {
  CHANGELOG, Composer, DialogPanel, ExtensionWidgets, extensionWidgetsHeight, measurePanel, Sidebar, sidebarLines,
  TodoDock, todoDockHeight, Welcome, slashBounds, SlashPopup, WorkspaceLabel, type Choice, type ChoicePanel, type SlashItem,
} from './panels.js';
import {parseDirectWorkerArgs} from './orchestrator.js';
import {buildHandoffPacket, callPeer, findPeer, listPeers, type PeerInfo, type PeerServer} from './peer-bus.js';
import {LAYER, Pointer, PointerContext, type Point} from './pointer.js';
import {hasTarget, matchPaths, openProjectFile, parseDraggedPaths, projectEntries, projectFiles, resolvePastedPaths, targetAt} from './references.js';
import {findMatches, lineSelection, range, selectedText, type Range} from './selection.js';
import {readLocal, searchHistory, type Session} from './sessions.js';
import {findModelMatch, modelKey, readUiSettings, recordRecentModel, writeUiSettingsAsync, type UiSettings} from './settings.js';
import {changeStats, createDiffClassifier, turnPreviews} from './turn-changes.js';
import {ActivityLine} from './spinner.js';
import {SubagentPanel, subagentPanelLayout, type SubagentPanelColumn} from './subagent-panel.js';
import {
  aggregateSubagentUsage, formatAgentModalLines, indexSubagents, isOrchestratedPanelRun, readSubagentTrace, runCounts,
  type SubagentAgent,
} from './subagents.js';
import {
  copyToClipboard, editInExternalEditor, mouseOff, mouseOn, notifyTerminal, schemeOff, schemeOn,
  type TerminalEvent, type TerminalInput,
} from './terminal.js';
import {cellWindow, cleanText, errorText, modelName, oneLine, relativeTime, shortTokens, thinkingName, userText, widthOf} from './text.js';
import {applyScheme, applyThemePreset, THEME_PRESETS, type ThemePreset} from './theme.js';
import {titleOf, type Item} from './transcript.js';
import {useDraftPersistence, writeLocalAsync} from './use-drafts.js';
import {
  Action, Between, type ChatRow, createChatLayout, color, contextDetails, contextGauge, Cut,
  type Feedback, laneWidth, layoutFor, Row, Toast, TranscriptRow, usageSummary,
} from './views.js';
import {openInRex, openWorkspace, rexContext, splitWorkspace} from './workspace.js';

type RowAction = 'copy' | 'fork' | 'info' | 'press';
type HighlightSlice = ReturnType<typeof lineSelection>;
type OverlayRect = {x: number; y: number; width: number; height: number};

const EMPTY_SUPERVISOR_MAP: ReadonlyMap<string, Extract<Item, {kind: 'supervisor'}>> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const GUIDE_LATEST = ['Ctrl+End 回到最新', 'Ctrl+End'] as const;
const GUIDE_TOOLS = ['↑↓ 选择 · Enter 查看 · Esc 返回', 'Enter 查看 · Esc 返回'] as const;
const GUIDE_SUBAGENTS = ['Ctrl+A 子代理 · Ctrl+K 命令', 'Ctrl+A 子代理'] as const;
const GUIDE_EMPTY = ['Ctrl+R 历史会话 · Ctrl+K 命令 · F1 帮助', 'Ctrl+R 历史 · F1 帮助'] as const;
const GUIDE_EXPAND = ['Ctrl+O 展开或收起 · Ctrl+K 命令 · F1 帮助', 'Ctrl+O 展开或收起'] as const;
const GUIDE_DEFAULT = ['Shift+Tab 推理级别 · Ctrl+K 命令 · F1 帮助', 'Ctrl+K 命令 · F1 帮助'] as const;

function sameTodoSummary(a?: TodoSummary, b?: TodoSummary): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.done !== b.done || a.total !== b.total || a.items.length !== b.items.length) return false;
  if (a.active?.text !== b.active?.text || a.active?.status !== b.active?.status) return false;
  for (let i = 0; i < a.items.length; i++) {
    if (a.items[i]!.text !== b.items[i]!.text || a.items[i]!.status !== b.items[i]!.status) return false;
  }
  return true;
}

function sameHighlight(a: HighlightSlice, b: HighlightSlice): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.before === b.before && a.selected === b.selected && a.after === b.after;
}

const rowLinkCache = new WeakMap<ChatRow, boolean>();

function rowHasLink(row: ChatRow): boolean {
  if (row.codeLine !== undefined || row.skipSelection || row.copy || row.bubble || !row.text) return false;
  const cached = rowLinkCache.get(row);
  if (cached !== undefined) return cached;
  const linked = hasTarget(row.text);
  rowLinkCache.set(row, linked);
  return linked;
}

const ChatLine = memo(function ChatLine({row, width, theme, done, focused, highlight, onAction, onModel}: {
  row: ChatRow; width: number; theme: typeof color; done?: IconName; focused?: boolean;
  highlight: HighlightSlice;
  onAction: (row: ChatRow, action: RowAction, x?: number) => void;
  onModel?: () => void;
}) {
  const pressable = Boolean(row.tool || (row.supervisor && !row.supervisor.resolved) || row.turnFiles || rowHasLink(row));
  const handlePress = useCallback(({x}: Point) => onAction(row, 'press', x), [onAction, row]);
  const handleCopy = useCallback(() => onAction(row, 'copy'), [onAction, row]);
  const handleFork = useCallback(() => onAction(row, 'fork'), [onAction, row]);
  const handleInfo = useCallback(() => onAction(row, 'info'), [onAction, row]);
  // TranscriptRow already bounds its text and interactive controls. Avoid
  // applying a second clipping region for every visible terminal line.
  return <Box width={width} height={1} flexShrink={0} paddingX={2}>
    <TranscriptRow width={width - 4} row={row} theme={theme} done={done} focused={focused} highlight={highlight}
      onPress={pressable ? handlePress : undefined}
      onCopy={handleCopy} onFork={handleFork} onInfo={handleInfo} onModel={onModel}/>
  </Box>;
}, (prev, next) =>
  prev.row === next.row
  && prev.width === next.width
  && prev.theme === next.theme
  && prev.done === next.done
  && prev.focused === next.focused
  && prev.onAction === next.onAction
  && prev.onModel === next.onModel
  && sameHighlight(prev.highlight, next.highlight));

const ChatViewport = memo(function ChatViewport({
  width, chatY, chatRows: visibleRows, laneLeft, content, top, items, check, selectionSpan,
  focusedTool, ready, theme, showWelcome, hasModal, overlayRect,
  onAction, onModel, onResume, onChangelog, onQuit, project, recent, onSelect, onWorktree,
}: {
  width: number; chatY: number; chatRows: number; laneLeft: number;
  content: ChatRow[]; top: number; items: Item[];
  check?: {id: string; action: IconName};
  selectionSpan?: Range;
  focusedTool?: string;
  ready: boolean;
  theme: typeof color;
  showWelcome: boolean;
  hasModal: boolean;
  overlayRect?: OverlayRect;
  onAction: (row: ChatRow, action: RowAction, x?: number) => void;
  onModel: () => void;
  project: string;
  recent: Session[];
  onSelect: (session: Session) => void;
  onWorktree?: () => void;
  onResume: () => void;
  onChangelog: () => void;
  onQuit: () => void;
}) {
  if (showWelcome) {
    return <Welcome project={project} recent={recent} onSelect={onSelect} onWorktree={onWorktree} width={width} height={visibleRows} theme={theme} onResume={onResume} onChangelog={onChangelog} onQuit={onQuit}/>;
  }
  const rows: ReactNode[] = [];
  for (let slot = 0; slot < visibleRows; slot++) {
    const y = chatY + slot;
    const index = top + slot;
    const row = content[index];
    const masked = overlayRect && y >= overlayRect.y - 1 && y <= overlayRect.y + overlayRect.height;
    if (hasModal || masked) {
      const text = row && !row.copy && !row.skipSelection
        ? (row.bubble ? '    ' : row.codeLine !== undefined ? ' ' : row.marker ? '   ' : '') + cleanText(row.text) : '';
      const leftWidth = masked ? Math.max(0, overlayRect.x - laneLeft - 4) : width - 4;
      const rightStart = masked ? overlayRect.x - laneLeft + overlayRect.width : width - 4;
      rows.push(<Row key={'slot:' + slot} width={width} padding={2}>
        <Box width={leftWidth}><Text color={color.backdrop}>{cellWindow(text, 0, leftWidth)}</Text></Box>
        {rightStart < width - 4 && <Box marginLeft={rightStart - leftWidth}>
          <Text color={color.backdrop}>{cellWindow(text, rightStart, width - 4 - rightStart)}</Text>
        </Box>}
      </Row>);
      continue;
    }
    rows.push(row
      ? <ChatLine key={'slot:' + slot} width={width} row={row} theme={theme}
        done={check && check.id === (row.code?.id ?? items[row.anchor ?? -1]?.id) ? check.action : undefined}
        focused={Boolean(focusedTool && row.tool === focusedTool)}
        highlight={lineSelection(row, index, width - 4, selectionSpan)}
        onAction={onAction} onModel={row.errorAction && ready ? onModel : undefined}/>
      : <Row key={'slot:' + slot} width={width} padding={2}/>);
  }
  return <>{rows}</>;
}, (prev, next) => {
  if (
    prev.width !== next.width
    || prev.chatY !== next.chatY
    || prev.chatRows !== next.chatRows
    || prev.laneLeft !== next.laneLeft
    || prev.top !== next.top
    || prev.check !== next.check
    || prev.selectionSpan !== next.selectionSpan
    || prev.focusedTool !== next.focusedTool
    || prev.ready !== next.ready
    || prev.theme !== next.theme
    || prev.showWelcome !== next.showWelcome
    || prev.hasModal !== next.hasModal
    || prev.overlayRect !== next.overlayRect
    || prev.onAction !== next.onAction
    || prev.onModel !== next.onModel
  ) return false;
  if (next.showWelcome) {
    return prev.project === next.project
      && prev.recent === next.recent
      && prev.onSelect === next.onSelect
      && prev.onWorktree === next.onWorktree
      && prev.onResume === next.onResume
      && prev.onChangelog === next.onChangelog
      && prev.onQuit === next.onQuit;
  }
  if (prev.content === next.content && (!next.check || prev.items === next.items)) return true;
  for (let slot = 0; slot < next.chatRows; slot++) {
    const idx = next.top + slot;
    const row = next.content[idx];
    if (prev.content[idx] !== row) return false;
    if (next.check && row && row.anchor !== undefined && prev.items[row.anchor]?.id !== next.items[row.anchor]?.id) {
      return false;
    }
  }
  return true;
});

function diffChoices(lines: string[]): Choice[] {
  const classify = createDiffClassifier();
  return lines.map(line => {
    const kind = classify(line);
    return {
      label: cleanText(line),
      tone: kind === 'add' ? 'success' : kind === 'remove' ? 'error' : /^(?:@@|diff --|index )/.test(line) ? 'muted' : 'text',
      bg: kind === 'add' ? 'diffAddBg' : kind === 'remove' ? 'diffDelBg' : undefined,
    };
  });
}

export function footerMetrics(width: number, ctxGauge: ReturnType<typeof contextGauge>, mode: UiSettings['statusLine'], git?: Snapshot['git'], cost?: number, stats?: string) {
  const usage = ctxGauge && (mode !== 'minimal' && width >= 54 && ctxGauge.tokens ? ctxGauge.tokens : ctxGauge.icon + ' ' + ctxGauge.label);
  const room = width - 8 - (usage ? widthOf(usage) + 3 : 0);
  const details = mode === 'detailed' ? [
    stats ?? (git?.dirty ? [git.staged && '已暂存 ' + git.staged, git.modified && '修改 ' + git.modified, git.untracked && '新增 ' + git.untracked].filter(Boolean).join(' ') : ''),
    cost != null && Number.isFinite(cost) ? '$' + cost.toFixed(2) : '',
  ].filter(Boolean) : [];
  while (details.length && widthOf(details.join(' · ')) + 20 > room) details.shift();
  const extra = details.join(' · ');
  return {usage, extra, workspaceWidth: room - (extra ? widthOf(extra) + 2 : 0)};
}

const StatusBar = memo(function StatusBar({
  width, hidden, find, findRow, matchCount, matchIndex,
  toast, statusIsLiveActivity, activity, startedAt, streamChars, showRate, animating,
  statusText, idleHints, statusTone, subagentBadge, queueBadge, showLatest, scrollPercent, showStop,
  onCloseFind, onInsertQuote, onSubagents, onQueue, onLatest, onStop, theme,
}: {
  width: number; hidden: boolean;
  find: boolean; findRow?: string; matchCount: number; matchIndex: number;
  toast?: Feedback;
  statusIsLiveActivity: boolean; activity: string; startedAt?: number; streamChars?: number; showRate?: boolean; animating: boolean;
  statusText: string; idleHints?: readonly string[]; statusTone: string;
  subagentBadge: string; queueBadge: string; showLatest: boolean; scrollPercent?: number; showStop: boolean;
  theme: typeof color;
  onCloseFind: () => void;
  onInsertQuote: (text: string) => void;
  onSubagents: () => void;
  onQueue: () => void;
  onLatest: () => void;
  onStop: () => void;
}) {
  if (hidden) return <Row width={width} padding={2}/>;
  if (find) {
    return <Row width={width} padding={2}>
      <Between left={<Text color={color.text}>⌕ {findRow || '查找会话内容'}</Text>}
        right={<Box><Text color={color.muted}>{matchCount ? (matchIndex % matchCount + 1) + '/' + matchCount : '0/0'}</Text>
          <Action label="×" ariaLabel="关闭查找" onPress={onCloseFind}/></Box>}/>
    </Row>;
  }
  const stop = width < 42 ? 'Esc' : 'Esc 停止';
  const reserve = (showStop ? widthOf(stop) + 1 : 0) + 16;
  if (widthOf(subagentBadge + queueBadge) + reserve + 2 > width) subagentBadge = '';
  const remaining = width - reserve - widthOf(subagentBadge + queueBadge) - 2;
  const latestLabel = !showLatest || remaining < 2 ? '' : remaining < 7 ? '↓'
    : scrollPercent !== undefined && remaining >= 12 ? `${scrollPercent}% ↓ 最新` : '↓ 最新';
  const rightStatusWidth = (subagentBadge ? widthOf(subagentBadge) + 1 : 0)
    + (queueBadge ? widthOf(queueBadge) + 1 : 0) + (latestLabel ? widthOf(latestLabel) + 1 : 0) + (showStop ? widthOf(stop) + 1 : 0);
  const statusWidth = Math.max(1, width - 4 - rightStatusWidth);
  const label = statusText || idleHints?.find(hint => widthOf(hint) <= statusWidth) || '';
  return <Row width={width} padding={2}>
    <Between
      left={toast && statusWidth >= 12 ? <Toast feedback={toast} width={statusWidth} onQuote={onInsertQuote} theme={theme}/>
        : statusIsLiveActivity
        ? <ActivityLine text={activity} width={statusWidth} theme={theme} tone={statusTone} startedAt={startedAt} streamChars={streamChars} showRate={showRate} animating={animating}/>
        : <Cut text={label} width={statusWidth} tone={statusTone}/>}
      right={<Box columnGap={1}>
        {subagentBadge && <Action label={subagentBadge} padding={0} tone={color.codeKeyword} onPress={onSubagents} ariaLabel="打开子代理面板"/>}
        {queueBadge && <Action label={queueBadge} padding={0} tone={color.brand} onPress={onQueue}/>}
        {latestLabel && <Action label={latestLabel} padding={0} onPress={onLatest} tone={color.accent} ariaLabel="滚动到底部"/>}
        {showStop && <Action label={stop} ariaLabel="停止生成" padding={0} onPress={onStop} tone={color.secondary}/>}
      </Box>}/>
  </Row>;
});

const FooterBar = memo(function FooterBar({
  width, sidebarOpen, cwd, branch, git, ctxGauge, hasWorkspace, mode, cost,
  onToggleSidebar, onBranch, onProject, onContext, onActions,
}: {
  width: number; sidebarOpen: boolean; cwd: string; mode: UiSettings['statusLine']; cost?: number;
  branch?: Snapshot['branch']; git?: Snapshot['git'];
  ctxGauge?: ReturnType<typeof contextGauge>;
  hasWorkspace: boolean;
  theme: typeof color;
  onToggleSidebar: () => void;
  onBranch: () => void;
  onProject: () => void;
  onContext: () => void;
  onActions: () => void;
}) {
  const [stats, setStats] = useState<{cwd: string; value?: string}>();
  useEffect(() => {
    if (mode !== 'detailed' || !git?.dirty) {
      setStats(undefined);
      return;
    }
    let current = true;
    void gitLineStats(cwd).then(value => { if (current) setStats({cwd, value}); });
    return () => { current = false; };
  }, [cwd, git, mode]);
  const {usage, extra, workspaceWidth} = footerMetrics(width, ctxGauge, mode, git, cost, git?.dirty && stats?.cwd === cwd ? stats.value : undefined);
  const sidebarIcon = sidebarOpen ? '«' : '»';
  return <Row width={width}>
    <Between
      left={<Box>
        <Action label={sidebarIcon + '  '} padding={0} ariaLabel={sidebarOpen ? '收起会话' : '打开会话'}
          onPress={onToggleSidebar} tone={color.secondary}/>
        <WorkspaceLabel width={workspaceWidth} cwd={mode === 'default' ? cwd : basename(cwd) || '/'}
          branch={branch} git={git} onBranch={onBranch} onProject={hasWorkspace ? onProject : undefined}/>
      </Box>}
      right={<Box columnGap={1}>
        {extra && <Text color={color.muted}>{extra}</Text>}
        {usage && ctxGauge && <Action label={usage} ariaLabel={'Context window · ' + ctxGauge.label + ' used'} padding={0}
          tone={ctxGauge.tone} onPress={onContext}/>}
        <Action label="  ···" padding={0} ariaLabel="会话操作与快捷键" onPress={onActions} tone={color.muted}/>
      </Box>}/>
  </Row>;
});

export function App({chat, terminal, peerServer, onBindPeerNotice, onRedraw}: {
  chat: Chat;
  terminal: TerminalInput;
  peerServer?: PeerServer;
  onBindPeerNotice?: (fn: (note: string) => void) => void;
  onRedraw?: () => void;
}) {
  const state = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const {columns, rows: height} = useWindowSize();
  const {exit} = useApp();
  const {setCursorPosition} = useCursor();
  const [pointer] = useState(() => new Pointer());
  const [, setRedrawTick] = useState(0);
  const peerTargetRef = useRef<PeerInfo | undefined>(undefined);
  const [find, setFind] = useState<Draft>();
  const [matchIndex, setMatchIndex] = useState(0);
  const [highlight, setHighlight] = useState<Range>();
  const drag = useRef<{origin: Point; screenOrigin: Point; moved: boolean} | undefined>(undefined);
  const [nativeSelect, setNativeSelect] = useState(false);
  const [workspace] = useState(() => rexContext());
  const [check, setCheck] = useState<{id: string; action: IconName}>();
  useEffect(() => {
    if (!check) return;
    const timer = setTimeout(() => setCheck(undefined), 1500);
    return () => clearTimeout(timer);
  }, [check]);
  const [uiSettings, setUiSettings] = useState<UiSettings>(() => readUiSettings());
  const [palette, setPalette] = useState(() => applyThemePreset(uiSettings.theme));
  const [planMode, setPlanMode] = useState(false);
  const [todoExpanded, setTodoExpanded] = useState(false);
  const pendingPlanReviewRef = useRef(false);
  const [value, setValue] = useState<Draft>(() => draft());
  const [attachments, setAttachments] = useState(() => new Map<string, Attachment[]>());
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const picking = useRef(false);
  const [focus, setFocus] = useState<'draft' | 'tools' | 'subagents'>('draft');
  const [subagentPanelOpen, setSubagentPanelOpen] = useState(false);
  const [subagentRunId, setSubagentRunId] = useState<string>();
  const [subagentCol, setSubagentCol] = useState<SubagentPanelColumn>('left');
  const [subagentPhaseIdx, setSubagentPhaseIdx] = useState(0);
  const [subagentAgentIdx, setSubagentAgentIdx] = useState(0);
  const autoOpenedRunRef = useRef<string>(undefined);
  const dismissedRunsRef = useRef<Set<string>>(new Set());
  const prevPhaseRef = useRef(state.phase);
  const prevTurnStartedRef = useRef<number | undefined>(state.turnStartedAt);
  const lastNotifiedDialogRef = useRef<string | undefined>(undefined);
  const lastNotifiedSupervisorRef = useRef<string | undefined>(undefined);
  const lastEscapeAtRef = useRef(0);
  const quitArmedAtRef = useRef(0);

  const uiSettingsRef = useRef(uiSettings);
  uiSettingsRef.current = uiSettings;
  const updateUiSettings = useCallback((patch: Partial<UiSettings>) => {
    const next = {...uiSettingsRef.current, ...patch};
    uiSettingsRef.current = next;
    setUiSettings(next);
    void writeUiSettingsAsync(next);
  }, []);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarOffset, setSidebarOffset] = useState(0);
  const [offset, setOffset] = useState<number>();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [toolFocus, setToolFocus] = useState<string>();
  const [menu, setMenu] = useState<Menu>();
  const [historyHits, setHistoryHits] = useState<{filter: string; kind: MenuKind; ids: Set<string>}>();
  const [paths, setPaths] = useState<string[]>([]);
  const [selection, setSelection] = useState(0);
  const [codeOffset, setCodeOffset] = useState(0);
  const [slashSelection, setSlashSelection] = useState(0);
  const [dismissedSlashStart, setDismissedSlashStart] = useState<number>();
  const [mentionSelection, setMentionSelection] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number>();
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionPeers, setMentionPeers] = useState<PeerInfo[]>([]);
  const mentionFilesLoadedAt = useRef(0);
  const mentionPeersLoadedAt = useRef(0);
  const [query, setQuery] = useState<Draft>(() => draft());
  const [field, setField] = useState<Draft>(() => draft());
  const [feedback, setFeedback] = useState<Feedback>();

  const serial = useRef(0);
  const appliedDraft = useRef(0);
  const values = useRef(new Map<string, Draft>());
  const positions = useRef(new Map<string, number>());
  const scratchKey = 'draft:' + chat.options.cwd + ':new';
  const previousSession = useRef<string>(undefined);
  const currentValue = useRef(value);
  currentValue.current = value;
  const historyRef = useRef<string[]>([]);
  const historyIndex = useRef(-1);
  const savedDraft = useRef<Draft>(draft());

  const ready = state.phase === 'ready';
  const busy = state.phase === 'working' || state.phase === 'stopping';
  const animating = busy || state.phase === 'connecting' || state.phase === 'switching';

  const items = useMemo<Item[]>(() => state.pending
    ? [...state.items, {kind: 'user', id: 'pending-prompt', text: state.pending}]
    : state.items, [state.items, state.pending]);
  const subagentRuns = useMemo(() => indexSubagents(items, state.asyncSubagents).runs, [items, state.asyncSubagents]);
  const multiSubagentRuns = useMemo(() => subagentRuns.filter(isOrchestratedPanelRun), [subagentRuns]);
  const latestMultiRun = multiSubagentRuns.at(-1);
  useEffect(() => {
    if (!latestMultiRun) {
      if (subagentPanelOpen && !subagentRuns.length) {
        setSubagentPanelOpen(false);
        if (focus === 'subagents') setFocus('draft');
      }
      return;
    }
    const active = latestMultiRun.status === 'running' || latestMultiRun.status === 'pending';
    if (uiSettings.autoOpenSubagents && active && autoOpenedRunRef.current !== latestMultiRun.id && !dismissedRunsRef.current.has(latestMultiRun.id)) {
      autoOpenedRunRef.current = latestMultiRun.id;
      setSubagentRunId(latestMultiRun.id);
      setSubagentPhaseIdx(0);
      setSubagentAgentIdx(0);
      setSubagentCol('left');
      setSubagentPanelOpen(true);
    }
  }, [latestMultiRun?.id, latestMultiRun?.status, subagentRuns.length, subagentPanelOpen, focus, uiSettings.autoOpenSubagents]);

  const pendingSupervisorByRun = useMemo(() => {
    let map: Map<string, Extract<Item, {kind: 'supervisor'}>> | undefined;
    for (const item of items) {
      if (item.kind === 'supervisor' && !item.resolved && item.runId) {
        (map ??= new Map()).set(item.runId, item);
      }
    }
    return map ?? EMPTY_SUPERVISOR_MAP;
  }, [items]);
  const pendingSupervisorRunIds = useMemo(
    () => pendingSupervisorByRun.size ? new Set(pendingSupervisorByRun.keys()) : EMPTY_STRING_SET,
    [pendingSupervisorByRun],
  );

  const activeSubagentRunIndex = useMemo(() => {
    if (!subagentRuns.length) return -1;
    if (subagentRunId) {
      const idx = subagentRuns.findIndex(r => r.id === subagentRunId);
      if (idx >= 0) return idx;
    }
    return subagentRuns.length - 1;
  }, [subagentRuns, subagentRunId]);
  const activeSubagentRun = activeSubagentRunIndex >= 0 ? subagentRuns[activeSubagentRunIndex] : undefined;

  const requestedSidebar = sidebarOpen && columns >= 90 ? clamp(Math.floor(columns * 0.22), 26, 30) : 0;
  const effectiveMainWidth = columns - (requestedSidebar > 0 && columns - requestedSidebar - 1 >= 34 ? requestedSidebar + 1 : 0);
  const draftWidth = Math.max(4, laneWidth(effectiveMainWidth) - 6);
  const [layoutEditor] = useState(createEditorLayout);
  const fullEditor = useMemo(() => layoutEditor(value, draftWidth, 5), [layoutEditor, value, draftWidth]);
  const sessionId = state.state?.sessionId;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const firstQuestion = state.items.find(item => item.kind === 'user');
  const hasConversation = Boolean(firstQuestion);
  const draftKey = hasConversation ? 'draft:' + chat.options.cwd + ':' + sessionId : scratchKey;
  const files = useMemo(() => attachments.get(sessionId ?? '') ?? [], [attachments, sessionId]);
  useLayoutEffect(() => {
    if (!peerServer) return;
    peerServer.isComposerBusy = () => Boolean(
      currentValue.current.text
      || (attachmentsRef.current.get(sessionIdRef.current ?? '')?.length ?? 0)
      || picking.current,
    );
    return () => { peerServer.isComposerBusy = undefined; };
  }, [peerServer]);
  const filenames = useMemo(() => files.map(file => file.name), [files]);
  const aboveWidgets = state.widgets;
  const widgetDockRows = extensionWidgetsHeight(aboveWidgets);
  const baseLayout = useMemo(
    () => layoutFor(columns, height, fullEditor.lineCount, requestedSidebar, files.length > 0, 0),
    [columns, height, fullEditor.lineCount, requestedSidebar, files.length > 0],
  );
  const prevTodosRef = useRef<TodoSummary | undefined>(undefined);
  const turnTodos = useMemo(() => {
    const next = extractTurnTodos(items);
    if (sameTodoSummary(prevTodosRef.current, next)) return prevTodosRef.current;
    prevTodosRef.current = next;
    return next;
  }, [items]);
  const liveStreamChars = useMemo(() => busy ? streamOutputChars(items) : 0, [busy, items]);
  const hasRunningTool = useMemo(() => busy && items.some(item => item.kind === 'tool' && item.status === 'running'), [busy, items]);
  const rawTodoRows = todoDockHeight(turnTodos, todoExpanded);
  const dockBudget = Math.max(0, baseLayout.chatRows - 4);
  const effectiveWidgetRows = widgetDockRows > 0 && widgetDockRows <= dockBudget ? widgetDockRows : 0;
  const effectiveTodoRows = rawTodoRows > 0 && rawTodoRows <= Math.max(0, dockBudget - effectiveWidgetRows) ? rawTodoRows : 0;
  const maxSubagentDock = Math.min(14, Math.max(0, dockBudget - effectiveWidgetRows - effectiveTodoRows));
  const subagentDockRequested = subagentPanelOpen && activeSubagentRun && maxSubagentDock >= 8
    ? subagentPanelLayout(activeSubagentRun, baseLayout.lane, maxSubagentDock).totalHeight
    : 0;
  const requestedDock = subagentDockRequested + effectiveTodoRows + effectiveWidgetRows;
  const layout = useMemo(
    () => requestedDock > 0
      ? layoutFor(columns, height, fullEditor.lineCount, requestedSidebar, files.length > 0, requestedDock)
      : baseLayout,
    [columns, height, fullEditor.lineCount, requestedSidebar, files.length > 0, requestedDock, baseLayout],
  );
  const showWidgetDock = layout.dockHeight > 0 && effectiveWidgetRows > 0;
  const showTodoDock = layout.dockHeight > 0 && effectiveTodoRows > 0 && Boolean(turnTodos);
  const subagentDockHeight = layout.dockHeight > 0
    ? Math.max(0, layout.dockHeight - (showWidgetDock ? effectiveWidgetRows : 0) - (showTodoDock ? effectiveTodoRows : 0))
    : 0;
  const small = columns < 32 || height < 10;
  const project = oneLine(basename(chat.options.cwd)) || '/';
  const namedSession = oneLine(state.state?.sessionName ?? '');
  const sessionTitle = useMemo(() => namedSession || titleOf(firstQuestion ? [firstQuestion] : []), [namedSession, firstQuestion]);
  const sessions = useMemo(() => {
    const list = state.sessions.map(session => session.id === sessionId ? {...session, title: sessionTitle} : session);
    if (sessionId && !list.some(session => session.id === sessionId)) {
      list.unshift({id: sessionId, title: sessionTitle, path: state.state?.sessionFile ?? '', modified: Date.now()});
    }
    return list;
  }, [sessionId, sessionTitle, state.sessions, state.state?.sessionFile]);
  const recent = useMemo(() => sessions.filter(s => s.id !== sessionId && s.path && !s.archived)
    .sort((a, b) => b.modified - a.modified).slice(0, 3), [sessions, sessionId]);
  const activeSession = useMemo(() => sessions.find(s => s.id === sessionId), [sessions, sessionId]);
  const sideLines = useMemo(() => layout.sidebarWidth ? sidebarLines(sessions, sessionId) : [],
    [layout.sidebarWidth, sessions, sessionId]);
  const sidebarCapacity = Math.max(1, height - layout.chatY - 5);
  const sideMax = Math.max(0, sideLines.length - sidebarCapacity);
  const sideActive = useMemo(() => sideLines.findIndex(line => line.session?.id === sessionId), [sideLines, sessionId]);
  useEffect(() => {
    if (sideActive < 0) return;
    setSidebarOffset(old => clamp(old, Math.max(0, sideActive - sidebarCapacity + 1), Math.min(sideActive, sideMax)));
  }, [sessionId, sideActive, sidebarCapacity, sideMax]);
  const activeModel = state.state?.model;
  const model = modelName(activeModel);
  const thinking = thinkingName(state.state?.thinkingLevel);
  const ctxGauge = useMemo(() => contextGauge(state), [state.stats, palette]);

  const searching = Boolean(find?.text.trim());
  const visibleExpanded = useMemo(() => searching ? new Set([...expanded, 'search:code']) : expanded, [searching, expanded]);
  const [layoutChat] = useState(createChatLayout);
  const content = useMemo(
    () => layoutChat(items, layout.lane - 4, visibleExpanded, undefined, activeModel, state.forkOrigin, state.modelNames, state.asyncSubagents),
    [layoutChat, items, layout.lane, visibleExpanded, activeModel, state.forkOrigin, state.modelNames, state.asyncSubagents, palette],
  );

  const findQuery = find?.text.trim() ?? '';
  const findWidth = Math.max(6, layout.lane - 22);
  const findView = useMemo(() => find ? editorView(find, findWidth, 1) : undefined, [find, findWidth]);
  const matches = useMemo(() => findQuery && items.length ? findMatches(content, layout.lane - 4, findQuery) : [],
    [findQuery, content, layout.lane, items.length]);
  const currentMatch = matches.length ? matches[matchIndex % matches.length] : undefined;
  const bottom = Math.max(0, content.length - layout.chatRows);
  const scrollState = useRef({sessionId, content, top: 0, width: layout.lane});
  const old = scrollState.current;
  const reflow = !currentMatch && offset !== undefined && old.sessionId === sessionId && old.width !== layout.lane;
  const top = currentMatch ? clamp(currentMatch.start.y - Math.floor(layout.chatRows / 3), 0, bottom)
    : reflow ? reflowOffset(old.content, content, old.top, bottom)
    : offset === undefined ? bottom : clamp(offset, 0, bottom);
  useLayoutEffect(() => {
    scrollState.current = {sessionId, content, top, width: layout.lane};
    if (reflow) setOffset(normalizeOffset(top, bottom));
  }, [content, sessionId, top, reflow, bottom, layout.lane]);

  const editor = useMemo(
    () => fullEditor.lineCount <= layout.inputRows || layout.inputRows === 5
      ? fullEditor : layoutEditor(value, draftWidth, layout.inputRows),
    [layoutEditor, fullEditor, layout.inputRows, value, draftWidth],
  );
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
      setBounded(values.current, old, currentValue.current, MAX_CACHED_SESSIONS);
      if (offset === undefined) positions.current.delete(old);
      else setBounded(positions.current, old, offset, MAX_CACHED_SESSIONS);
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
    setSubagentPanelOpen(false);
    setSubagentRunId(undefined);
    setSubagentPhaseIdx(0);
    setSubagentAgentIdx(0);
    setSubagentCol('left');
    setPlanMode(false);
    pendingPlanReviewRef.current = false;
    setTodoExpanded(false);
    autoOpenedRunRef.current = undefined;
    dismissedRunsRef.current.clear();
    setFocus('draft');
    historyIndex.current = -1;
  }, [sessionId]);

  useDraftPersistence({
    sessionId,
    draftKey,
    scratchKey,
    value,
    currentValue,
    onSaveError: () => showFeedback('无法保存草稿', 'warning'),
  });

  useEffect(() => {
    if (!state.draft || state.draft.sequence <= appliedDraft.current) return;
    const update = state.draft;
    appliedDraft.current = update.sequence;
    if (update.files?.length) {
      const targetId = update.sessionId ?? sessionId;
      if (targetId) {
        const restored = update.files;
        setAttachments(old => {
          const {files: merged} = mergeAttachments(old.get(targetId) ?? [], restored, update.mode, maxBytes);
          return setBoundedMap(old, targetId, merged, MAX_ATTACHMENT_SESSIONS);
        });
      }
    }
    if (!update.sessionId || sessionId === update.sessionId) {
      setValue(old => update.mode === 'replace'
        ? draft(update.text)
        : draft(update.text + (old.text ? '\n' + old.text : '')));
    } else {
      // Preserve draft updates belonging to a session the user already navigated away from.
      const targetKey = 'draft:' + chat.options.cwd + ':' + update.sessionId;
      const existing = values.current.get(update.sessionId) ?? draft(readLocal(targetKey));
      const merged = update.mode === 'replace'
        ? draft(update.text)
        : draft(update.text + (existing.text ? '\n' + existing.text : ''));
      setBounded(values.current, update.sessionId, merged, MAX_CACHED_SESSIONS);
      void writeLocalAsync(targetKey, merged.text);
    }
  }, [state.draft, sessionId, chat.options.cwd]);

  useEffect(() => {
    if (!extension) return;
    setField(draft(extension.method === 'editor' ? extension.prefill : ''));
    setSelection(0);
    if (uiSettings.notifications && lastNotifiedDialogRef.current !== extension.id) {
      lastNotifiedDialogRef.current = extension.id;
      notifyTerminal('Pi Chat · 需要确认', oneLine(extension.title) || '扩展请求确认');
    }
  }, [extension?.id, uiSettings.notifications]);

  // Notify when a long turn (>= 10s) or a multi-agent run in THIS turn finishes.
  const latestTurnHasMultiSubagent = useMemo(() => {
    if (!latestMultiRun) return false;
    let lastUserIdx = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.kind === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    return latestMultiRun.anchor > lastUserIdx;
  }, [items, latestMultiRun]);

  useEffect(() => {
    const prev = prevPhaseRef.current;
    const started = prevTurnStartedRef.current;
    prevPhaseRef.current = state.phase;
    if (state.turnStartedAt !== undefined) prevTurnStartedRef.current = state.turnStartedAt;
    if (prev === 'stopping' && state.phase !== 'stopping') {
      pendingPlanReviewRef.current = false;
      prevTurnStartedRef.current = undefined;
      return;
    }
    if (prev === 'working' && state.phase === 'ready') {
      const elapsed = started !== undefined ? Date.now() - started : 0;
      if (uiSettings.notifications && (elapsed >= 10_000 || latestTurnHasMultiSubagent)) {
        notifyTerminal('Pi Chat · ' + project, latestTurnHasMultiSubagent ? '子代理任务已完成' : '长任务已完成');
      }
      prevTurnStartedRef.current = undefined;
      if (pendingPlanReviewRef.current) {
        pendingPlanReviewRef.current = false;
        const latestPlan = latestTurnAssistantText(chat.snapshot().items);
        if (latestPlan) openPlanReview(latestPlan);
      }
    }
  }, [state.phase, state.turnStartedAt, uiSettings.notifications, project, latestTurnHasMultiSubagent]);

  // Notify when an unresolved subagent supervisor decision arrives.
  const latestUnresolvedSupervisor = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const entry = items[i]!;
      if (entry.kind === 'supervisor' && !entry.resolved) return entry;
    }
    return undefined;
  }, [items]);
  useEffect(() => {
    if (!uiSettings.notifications || !latestUnresolvedSupervisor) return;
    if (lastNotifiedSupervisorRef.current === latestUnresolvedSupervisor.requestId) return;
    lastNotifiedSupervisorRef.current = latestUnresolvedSupervisor.requestId;
    notifyTerminal(
      'Pi Chat · 子代理请求决策',
      `${latestUnresolvedSupervisor.agent}：${oneLine(latestUnresolvedSupervisor.message)}`,
    );
  }, [latestUnresolvedSupervisor?.requestId, uiSettings.notifications]);

  // Built-in + Pi dynamic slash commands for autocomplete
  const allSlashItems = useMemo<SlashItem[]>(() => {
    const builtins = builtinSlashItems(Boolean(workspace));
    const seen = new Set(builtins.map(item => item.command));
    const dynamic: SlashItem[] = [];
    for (const cmd of state.commands) {
      if (cmd.name === '__orch_record') continue;
      if (cmd.name.startsWith('__')) continue;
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
  const slashDismissed = slash !== undefined && dismissedSlashStart === slash.start;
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
  const safeSlashSelection = slashMatches.length ? clamp(slashSelection, 0, slashMatches.length - 1) : 0;

  // Only clear dismissed state when cursor leaves the dismissed `/` token.
  useEffect(() => {
    if (dismissedSlashStart !== undefined && (!slash || slash.start !== dismissedSlashStart)) {
      setDismissedSlashStart(undefined);
    }
  }, [slash?.start, dismissedSlashStart]);

  useEffect(() => {
    setSlashSelection(0);
  }, [slashPrefix]);

  // Inline @peer & @file fuzzy completion popup
  const mention = useMemo(() => mentionAtCursor(value), [value]);
  const mentionDismissed = mention !== undefined && dismissedMentionStart === mention.start;
  const mentionActive = Boolean(mention && !menu && !extension && !find && focus === 'draft' && !mentionDismissed && !slashOpen);
  const mentionPeerOnly = Boolean(mention && isPeerOnlyMentionContext(value.text, mention.start));
  useEffect(() => {
    if (dismissedMentionStart !== undefined && (!mention || mention.start !== dismissedMentionStart)) {
      setDismissedMentionStart(undefined);
    }
  }, [mention?.start, dismissedMentionStart]);
  useEffect(() => {
    if (!mentionActive || mentionPeerOnly) return;
    if (mentionFiles.length > 0 && Date.now() - mentionFilesLoadedAt.current < 15_000) return;
    const controller = new AbortController();
    void projectFiles(chat.options.cwd, '', controller.signal).then(results => {
      if (!controller.signal.aborted) {
        mentionFilesLoadedAt.current = Date.now();
        setMentionFiles(results);
      }
    });
    return () => controller.abort();
  }, [mentionActive, mentionPeerOnly, chat.options.cwd, mentionFiles.length]);
  useEffect(() => {
    if (!mentionActive) return;
    if (Date.now() - mentionPeersLoadedAt.current < 2_000) return;
    let active = true;
    void listPeers({excludeId: peerServer?.id, verifySocket: true, pingTimeoutMs: 500}).then(peers => {
      if (active) {
        mentionPeersLoadedAt.current = Date.now();
        setMentionPeers(peers);
      }
    }).catch(() => {
      if (active) setMentionPeers([]);
    });
    return () => { active = false; };
  }, [mentionActive, peerServer?.id]);
  const mentionPaths = useMemo(
    () => mentionActive && mention && !mentionPeerOnly ? matchPaths(mentionFiles, mention.query).slice(0, 30) : [],
    [mentionActive, mentionPeerOnly, mentionFiles, mention?.query],
  );
  const mentionCandidates = useMemo(
    () => mentionActive && mention
      ? buildMentionCandidates(mentionPeers, mentionPaths, mention.query, mentionPeerOnly)
      : [],
    [mentionActive, mentionPeers, mentionPaths, mention?.query, mentionPeerOnly],
  );
  const mentionItems = useMemo<SlashItem[]>(() => mentionCandidates.map(c => c.item), [mentionCandidates]);
  const mentionOpen = mentionItems.length > 0 && !small;
  const safeMentionSelection = mentionItems.length ? clamp(mentionSelection, 0, mentionItems.length - 1) : 0;
  useEffect(() => {
    setMentionSelection(0);
  }, [mention?.query, mentionActive, mentionPeerOnly]);

  const filter = query.text.trim().toLowerCase();
  const historySearch = menu?.kind === 'sessions' || menu?.kind === 'archive' || menu?.kind === 'dashboard';
  useEffect(() => {
    if (!historySearch || !filter || !menu) return;
    const kind = menu.kind;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchHistory(sessions.filter(s => !!s.archived === (kind === 'archive')), filter, controller.signal)
        .then(ids => { if (!controller.signal.aborted) setHistoryHits({filter, kind, ids}); });
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [historySearch, filter, sessions, menu?.kind]);

  const sessionChoices = useMemo<Choice[]>(() => {
    if (menu?.kind !== 'archive' && menu?.kind !== 'sessions') return [];
    const kind = menu.kind;
    return sessions
      .filter(session => kind === 'archive' ? session.archived : !session.archived)
      .map(session => {
        const meta = [
          session.messages ? `${session.messages} 条` : '',
          relativeTime(session.modified),
        ].filter(Boolean).join(' · ');
        const matched = historyHits?.filter === filter && historyHits.kind === kind && historyHits.ids.has(session.id);
        return {
          label: session.title,
          search: matched ? filter : session.preview,
          detail: meta || undefined,
          active: session.id === sessionId,
          action: () => {
            if (kind === 'archive') {
              void changeArchive(session.id, false);
              return;
            }
            if (session.id === sessionId) showFeedback('已在当前会话');
            else if (session.path && guardReady('切换会话')) void chat.switchSession(session.path);
            setFocus('draft');
          },
        };
      });
  }, [menu?.kind, sessions, sessionId, historyHits, filter]);

  const dashboardChoices = useMemo<Choice[]>(() => {
    if (menu?.kind !== 'dashboard') return [];
    const activeList = sessions.filter(s => !s.archived);
    const ordered = [
      ...activeList.filter(s => s.id === sessionId),
      ...activeList.filter(s => s.id !== sessionId && s.pinned),
      ...activeList.filter(s => s.id !== sessionId && !s.pinned),
    ];
    return ordered.map(session => {
      const isCurrent = session.id === sessionId;
      const group = isCurrent ? '当前会话' : session.pinned ? '已置顶' : '最近会话';
      const meta = [
        session.messages ? `${session.messages} 条消息` : '',
        relativeTime(session.modified),
        session.pinned ? '已置顶' : '',
      ].filter(Boolean).join(' · ');
      const matched = historyHits?.filter === filter && historyHits.kind === 'dashboard' && historyHits.ids.has(session.id);
      const previewText = session.preview ? oneLine(session.preview) : '(暂无对话预览)';
      const previewLines = [
        session.title,
        meta || '工作区会话',
        '',
        '最近内容',
        previewText,
        ...(session.parent ? ['', '分叉自：' + basename(session.parent)] : []),
        '',
        isCurrent ? '当前正在查看此会话' : '按 Enter 切换到此会话',
      ];
      return {
        group,
        label: session.title,
        search: matched ? filter : session.preview,
        detail: relativeTime(session.modified) || undefined,
        active: isCurrent,
        preview: previewLines,
        action: () => {
          if (isCurrent) showFeedback('已在当前会话');
          else if (session.path && guardReady('切换会话')) void chat.switchSession(session.path);
          setFocus('draft');
        },
      };
    });
  }, [menu?.kind, sessions, sessionId, historyHits, filter]);

  const settingsChoices = useMemo<Choice[]>(() => {
    if (menu?.kind !== 'settings') return [];
    const s = state.state;
    const autoCompaction = Boolean(s?.autoCompactionEnabled);
    const steering = s?.steeringMode ?? 'all';
    const followUp = s?.followUpMode ?? 'all';
    return [
      {
        group: 'Pi 运行设置',
        label: '自动压缩上下文',
        detail: autoCompaction ? '开启' : '关闭',
        active: autoCompaction,
        keepOpen: true,
        action: () => { if (guardReady('修改设置')) void chat.setAutoCompaction(!autoCompaction); },
      },
      {
        group: 'Pi 运行设置',
        label: '引导消息模式',
        detail: steering === 'all' ? '全部' : '逐条',
        keepOpen: true,
        action: () => { if (guardReady('修改设置')) void chat.setSteeringMode(steering === 'all' ? 'one-at-a-time' : 'all'); },
      },
      {
        group: 'Pi 运行设置',
        label: '跟进队列模式',
        detail: followUp === 'all' ? '全部' : '逐条',
        keepOpen: true,
        action: () => { if (guardReady('修改设置')) void chat.setFollowUpMode(followUp === 'all' ? 'one-at-a-time' : 'all'); },
      },
      {
        group: 'Pi 运行设置',
        label: '失败自动重试',
        detail: uiSettings.autoRetry ? '开启' : '关闭',
        active: uiSettings.autoRetry,
        keepOpen: true,
        action: () => {
          if (!guardReady('修改设置')) return;
          const next = !uiSettings.autoRetry;
          updateUiSettings({autoRetry: next});
          void chat.setAutoRetry(next);
          showFeedback(next ? '已开启失败自动重试' : '已关闭失败自动重试');
        },
      },
      {
        group: '界面与通知偏好（本地持久化）',
        label: '底部状态栏',
        detail: {minimal: '极简', default: '默认', detailed: '详细'}[uiSettings.statusLine],
        keepOpen: true,
        action: () => updateUiSettings({statusLine: uiSettings.statusLine === 'default' ? 'detailed' : uiSettings.statusLine === 'detailed' ? 'minimal' : 'default'}),
      },
      {
        group: '界面与通知偏好（本地持久化）',
        label: '界面主题色板',
        detail: THEME_PRESETS.find(t => t.id === uiSettings.theme)?.label ?? uiSettings.theme,
        keepOpen: true,
        action: () => {
          const curIdx = THEME_PRESETS.findIndex(t => t.id === uiSettings.theme);
          const nextPreset = THEME_PRESETS[(curIdx + 1) % THEME_PRESETS.length]!;
          selectThemePreset(nextPreset.id);
        },
      },
      {
        group: '界面与通知偏好（本地持久化）',
        label: '长任务完成与确认桌面通知',
        detail: uiSettings.notifications ? '开启' : '关闭',
        active: uiSettings.notifications,
        keepOpen: true,
        action: () => {
          const next = !uiSettings.notifications;
          updateUiSettings({notifications: next});
          showFeedback(next ? '已开启桌面通知' : '已关闭桌面通知');
        },
      },
      {
        group: '界面与通知偏好（本地持久化）',
        label: '多子代理启动时自动展开面板',
        detail: uiSettings.autoOpenSubagents ? '开启' : '关闭',
        active: uiSettings.autoOpenSubagents,
        keepOpen: true,
        action: () => {
          const next = !uiSettings.autoOpenSubagents;
          updateUiSettings({autoOpenSubagents: next});
          showFeedback(next ? '已开启自动展开子代理面板' : '已关闭自动展开子代理面板');
        },
      },
      {
        group: '界面与通知偏好（本地持久化）',
        label: '有任务或草稿时确认退出',
        detail: uiSettings.confirmQuitBusy ? '开启' : '关闭',
        active: uiSettings.confirmQuitBusy,
        keepOpen: true,
        action: () => {
          const next = !uiSettings.confirmQuitBusy;
          updateUiSettings({confirmQuitBusy: next});
          showFeedback(next ? '已开启安全退出确认' : '已关闭安全退出确认');
        },
      },
    ];
  }, [menu?.kind, state.state, uiSettings, updateUiSettings]);

  const searchLabel = menu && !menu.turnReview ? SEARCH_LABELS[menu.kind] : undefined;
  const choices = menu?.kind === 'sessions' || menu?.kind === 'archive' ? sessionChoices
    : menu?.kind === 'dashboard' ? dashboardChoices
    : menu?.kind === 'settings' ? settingsChoices
    : menu?.options;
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
  const filtered = useMemo(() => (searchLabel && filter ? choices?.filter(option =>
    (option.label + ' ' + (option.detail ?? '') + ' ' + (option.search ?? '')).toLocaleLowerCase().includes(filter)) : choices),
    [searchLabel, filter, choices]);

  const contextTokens = state.stats?.contextUsage?.tokens ?? undefined;
  const contextSegments = useMemo(
    () => menu?.kind === 'context' ? contextBreakdown(items, contextTokens) : undefined,
    [menu?.kind, items, contextTokens],
  );
  const contextSubUsage = useMemo(
    () => menu?.kind === 'context' ? aggregateSubagentUsage(items) : undefined,
    [menu?.kind, items],
  );

  const extensionOptions = useMemo(() => extension ? extensionChoices(chat, extension) : undefined, [chat, extension]);
  const fileSearchOptions = useMemo(
    () => fileSearch && rankedFiles.length ? rankedFiles.map(path => ({label: path, action: () => addReference(path)})) : undefined,
    [fileSearch, rankedFiles],
  );
  const hasItems = state.items.length > 0;
  const helpDescription = useMemo(
    () => menu?.kind === 'help' ? usageSummary(state, Math.min(layout.lane, 62) - 4) || undefined : undefined,
    [menu?.kind, state.stats, hasItems, layout.lane],
  );
  const panel = useMemo<ChoicePanel | undefined>(() => {
    if (extension) {
      return {
        title: oneLine(extension.title) || 'Pi 扩展',
        description: extension.method === 'confirm' ? oneLine(extension.message) : undefined,
        options: extensionOptions,
        field: extension.method === 'input' || extension.method === 'editor' ? field : undefined,
        fieldRows: extension.method === 'editor' ? 5 : 1,
        placeholder: extension.method === 'input' ? oneLine(extension.placeholder ?? '') : undefined,
      };
    }
    if (!menu) return undefined;
    const quickPicker = menu.kind === 'models' || menu.kind === 'levels' || menu.kind === 'branches';
    const groupLabels: Partial<Record<MenuKind, string>> = {
      archive: '已归档 · 选择会话以恢复',
      branches: '本地分支',
      sessions: '会话历史',
      fork: '选择分叉点',
      rewind: '选择要回退的检查点',
      tree: '分支树 · 回车分叉切换',
    };
    const subMetrics: [string, string][] = contextSubUsage && contextSubUsage.agents > 0
      ? [
        ['Subagents', `${contextSubUsage.agents} 个 · ${contextSubUsage.turns} turns`],
        ...(contextSubUsage.input || contextSubUsage.output
          ? [['Subagent tokens', `↑${shortTokens(contextSubUsage.input)} / ↓${shortTokens(contextSubUsage.output)}`] as [string, string]]
          : []),
        ...(contextSubUsage.cost > 0 ? [['Subagent cost', '$' + Number(contextSubUsage.cost.toPrecision(4))] as [string, string]] : []),
      ]
      : [];
    return {
      title: menu.turnReview ? '本轮变更' : MENU_NAMES[menu.kind],
      gauge: menu.kind === 'context' ? ctxGauge : undefined,
      breakdown: contextSegments,
      metrics: menu.kind === 'context' && state.stats ? [
        ['Input', state.stats.tokens.input.toLocaleString('en-US')],
        ['Output', state.stats.tokens.output.toLocaleString('en-US')],
        ['Cache read', state.stats.tokens.cacheRead.toLocaleString('en-US')],
        ['Cost', '$' + Number(state.stats.cost.toPrecision(4))],
        ...subMetrics,
      ] : undefined,
      field: menu.kind === 'rename' || menu.kind === 'worktreeAdd' || menu.kind === 'peerMessage' ? field : undefined,
      groupLabel: groupLabels[menu.kind] === MENU_NAMES[menu.kind] ? undefined : groupLabels[menu.kind],
      options: fileSearchOptions ?? filtered,
      description: menu.kind === 'help' ? helpDescription : menu.kind === 'context' && ctxGauge ? undefined : menu.description,
      search: searchLabel ? query : undefined,
      placeholder: menu.kind === 'worktreeAdd' ? '输入新分支 / Worktree 名称（如 feat-ui）'
        : menu.kind === 'peerMessage' ? '输入要发送给伙伴的任务指令（回车投递）'
        : searchLabel,
      readonly: menu.kind === 'help' || menu.kind === 'changelog' || menu.kind === 'code' || menu.kind === 'subagent' || menu.kind === 'inspect',
      codeOffset: menu.kind === 'code' || menu.kind === 'subagent' ? codeOffset : undefined,
      variant: menu.kind === 'context' || menu.kind === 'actions' || menu.kind === 'dashboard' || menu.kind === 'diff' || menu.kind === 'plan'
        ? menu.kind
        : menu.kind === 'outline' || menu.kind === 'peers' || menu.kind === 'collab' ? 'dashboard' : quickPicker ? 'picker' : undefined,
      compact: menu.kind === 'levels',
    };
  }, [
    extension, extensionOptions, menu, field, ctxGauge, contextSegments, contextSubUsage,
    menu?.kind === 'context' ? state.stats : undefined,
    fileSearchOptions, filtered, helpDescription, searchLabel, query, codeOffset,
  ]);

  const modal = useMemo(() => panel && !small ? measurePanel(layout, panel, selection) : undefined, [panel, small, layout, selection]);
  const safeSelection = modal ? clamp(selection, 0, modal.maxSelect) : 0;
  const panelFieldView = useMemo(
    () => modal && panel?.field ? editorView(panel.field, modal.bodyWidth, modal.fieldRows) : undefined,
    [modal?.bodyWidth, modal?.fieldRows, panel?.field],
  );
  const panelSearchView = useMemo(
    () => modal && panel?.search ? editorView(panel.search, modal.bodyWidth - 2, 1) : undefined,
    [modal?.bodyWidth, panel?.search],
  );
  const longestCodeWidth = useMemo(
    () => panel?.codeOffset !== undefined && panel.options
      ? panel.options.reduce((len, row) => Math.max(len, widthOf(row.label)), 0)
      : 0,
    [panel?.codeOffset !== undefined, panel?.options],
  );

  let cursor: {x: number; y: number} | undefined;
  if (modal && panelFieldView) {
    cursor = {x: modal.x + 1 + modal.padX + panelFieldView.cursor.x, y: modal.y + modal.leading + panelFieldView.cursor.y};
  } else if (modal && panelSearchView) {
    cursor = {x: modal.x + 1 + modal.padX + 2 + panelSearchView.cursor.x, y: modal.y + modal.searchY};
  } else if (!small && !panel && findView) {
    cursor = {x: layout.laneLeft + 4 + findView.cursor.x, y: layout.statusY};
  } else if (!small && !panel && focus === 'draft') {
    cursor = {x: layout.laneLeft + 4 + editor.cursor.x, y: layout.inputY + editor.cursor.y};
  }
  setCursorPosition(cursor);

  useEffect(() => {
    if (!onBindPeerNotice) return;
    onBindPeerNotice(note => showFeedback(note, 'info'));
    return () => onBindPeerNotice(() => {});
  }, [onBindPeerNotice]);

  useEffect(() => {
    if (process.stdout.isTTY) process.stdout.write('\x1b]0;' + (state.title || 'Pi Chat · ' + project) + '\x07');
  }, [state.title, project]);

  function showFeedback(text: string, kind: Feedback['kind'] = 'info') {
    setFeedback({text, kind});
  }

  function clearFeedback() {
    setFeedback(undefined);
  }

  function copyText(text: string, onSuccess: () => void) {
    copyToClipboard(text, error => {
      if (error) showFeedback('复制失败 · ' + errorText(error), 'warning');
      else onSuccess();
    });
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

  function showOptions(kind: MenuKind, options: Choice[], description?: string) {
    setMenu({id: ++serial.current, kind, options, description});
    setSelection(0);
    setQuery(draft());
  }

  async function pickAttachment(source: 'disk' | 'clipboard') {
    const currentSession = chat.snapshot().state?.sessionId;
    if (!currentSession) return showFeedback('Pi 尚未就绪，请连接后再添加附件', 'input');
    if (picking.current) return showFeedback('正在添加附件…', 'input');
    picking.current = true;
    try {
      const added = await macAttachments(source);
      if (!added.length) return;
      if (chat.snapshot().state?.sessionId !== currentSession) {
        showFeedback('会话已切换，请重新添加附件', 'input');
        return;
      }
      const current = attachmentsRef.current.get(currentSession) ?? [];
      if ([...current, ...added].reduce((n, f) => n + f.size, 0) > maxBytes) {
        throw new Error('附件合计不能超过 16 MiB');
      }
      setAttachments(old => {
        const latest = old.get(currentSession) ?? [];
        const {files: merged} = mergeAttachments(latest, added, 'append', maxBytes);
        return setBoundedMap(old, currentSession, merged, MAX_ATTACHMENT_SESSIONS);
      });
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
    const targetSession = sessionId;
    showOptions('attachments', [
      {label: '从磁盘选择文件', action: () => void pickAttachment('disk')},
      {label: '粘贴图片', detail: 'Ctrl+V', action: () => void pickAttachment('clipboard')},
      ...files.filter(f => 'image' in f).map(file => ({
        label: file.name, detail: '预览', action: () => void previewImage(file).catch(e => showFeedback(errorText(e), 'warning')),
      })),
      ...files.map(file => ({
        label: file.name, detail: '移除', action: () => {
          if (!targetSession) return;
          setAttachments(old => {
            const remaining = (old.get(targetSession) ?? []).filter(f => f !== file);
            const next = new Map(old);
            if (remaining.length) next.set(targetSession, remaining);
            else next.delete(targetSession);
            return next;
          });
        },
      })),
    ]);
  }

  function addReference(path: string) {
    historyIndex.current = -1;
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
    if (kind === 'changelog') return showOptions(kind, CHANGELOG);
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
      ], '操作影响全部待发消息。撤回会恢复文字和文本附件，图片需要重新添加。');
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
          action: () => void Promise.resolve(chat.setPinned(activeSession, !activeSession.pinned))
            .catch(error => showFeedback(errorText(error), 'warning'))});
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
      for (const option of options) option.group = '会话';
      if (workspace) options.push({group: '工作区', label: '切换 Rex 工作区', detail: '⌘K', action: pickWorkspace});
      if (state.branch && footerMetrics(layout.lane, ctxGauge, uiSettings.statusLine, state.git, state.stats?.cost).workspaceWidth < 14) options.push({group: '工作区', label: '切换分支', action: () => openMenu('branches')});
      options.push({group: '工作区', label: files.length ? '管理文件' : '添加文件', detail: 'Ctrl+G', action: manageAttachments},
        {group: '工作区', label: '粘贴图片', detail: 'Ctrl+V', action: () => void pickAttachment('clipboard')},
        {group: '多 Agent 编排', label: '多 Agent 协作中心', detail: '使用与介绍', action: () => openMenu('collab')},
        {group: '多 Agent 编排', label: '在线 Pi Chat 伙伴', detail: '@' + (peerServer?.getInfo().name ?? project), action: () => openMenu('peers')},
        {group: '多 Agent 编排', label: '直连 Codex CLI', detail: '/codex', action: () => { setValue(draft('/codex ')); setFocus('draft'); }},
        {group: '多 Agent 编排', label: '直连 Claude CLI', detail: '/claude', action: () => { setValue(draft('/claude ')); setFocus('draft'); }},
        {group: '多 Agent 编排', label: '上下文任务交接', detail: '/peer-to-peer', action: () => executeCommand('/peer-to-peer')},
        {group: '工具', label: '命令面板', detail: 'Ctrl+K', action: () => openMenu('commands')},
        {group: '工具', label: '快捷键', detail: 'F1', action: () => openMenu('help')});
      return showOptions(kind, options);
    }
    if (kind === 'collab') {
      const id = ++serial.current;
      const selfName = peerServer?.getInfo().name ?? project;
      const makeChoices = (onlinePeers: readonly PeerInfo[]) => buildCollabChoices({
        selfName,
        peerListening: Boolean(peerServer?.isListening()),
        onlinePeers,
        hasWorkspace: Boolean(workspace),
        hasSubagentRuns: subagentRuns.length > 0,
        actions: {
          prefill: text => {
            setValue(draft(text));
            setFocus('draft');
          },
          openPeers: () => openMenu('peers'),
          openHandoff: () => executeCommand('/peer-to-peer'),
          openAgents: () => {
            if (!subagentRuns.length) {
              showFeedback('当前会话暂无子代理运行记录，可先用 /codex、/claude 或 @ 发起编排');
              return;
            }
            setSubagentPanelOpen(true);
            setFocus('subagents');
          },
          openSplit: workspace ? openRexSplit : undefined,
        },
      });
      setMenu({
        id,
        kind,
        options: makeChoices(mentionPeers),
        description: `当前窗口 @${selfName} · 选中左侧项目可查看用法并直接执行`,
      });
      setQuery(draft());
      setSelection(0);
      void listPeers({excludeId: peerServer?.id, verifySocket: true}).then(onlinePeers => {
        if (serial.current !== id) return;
        setMenu({
          id,
          kind,
          options: makeChoices(onlinePeers),
          description: onlinePeers.length
            ? `当前窗口 @${selfName} · 检测到 ${onlinePeers.length} 个在线伙伴 · 选中可查看说明并直接执行`
            : `当前窗口 @${selfName} · 选中左侧项目可查看用法并直接执行`,
        });
      }).catch(() => undefined);
      return;
    }
    if (kind === 'rename') {
      if (!guardReady('重命名')) return;
      setField(draft(sessionTitle));
      return showOptions(kind, []);
    }
    if (kind === 'worktreeAdd') {
      setField(draft());
      return showOptions(kind, [], '在仓库同级目录创建隔离 Git Worktree 并切出对应分支');
    }
    if (kind === 'peerMessage') {
      setField(draft());
      const target = peerTargetRef.current;
      return showOptions(kind, [], target ? `直接通过本地 Socket 向 @${target.name} 投递任务指令` : '向伙伴发送指令');
    }
    if (kind === 'settings') {
      return showOptions(kind, [], 'Enter 切换 · 界面偏好自动保存');
    }
    if (kind === 'outline') {
      const entries = conversationOutline(items);
      if (!entries.length) {
        showFeedback('当前会话暂无对话大纲');
        return;
      }
      const formatClock = (ts?: number) => {
        if (!ts || !Number.isFinite(ts)) return '';
        const d = new Date(ts);
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      };
      let visibleAnchor: number | undefined;
      for (let i = top; i < content.length; i++) {
        if (content[i]?.anchor !== undefined) {
          visibleAnchor = content[i]!.anchor;
          break;
        }
      }
      let currentIdx = entries.length - 1;
      if (visibleAnchor !== undefined) {
        const found = entries.findLastIndex(entry => entry.anchor <= visibleAnchor);
        if (found >= 0) currentIdx = found;
      }
      const options: Choice[] = entries.map((entry, idx) => {
        const clock = formatClock(entry.timestamp);
        const badges = [
          clock,
          entry.changedFiles.length ? `改${entry.changedFiles.length}文` : entry.toolCount ? `${entry.toolCount}工具` : '',
          entry.hasError ? '报错' : '',
        ].filter(Boolean).join(' · ');
        const meta = [
          clock,
          entry.toolCount ? `${entry.toolCount} 次工具调用` : '纯对话',
          entry.changedFiles.length ? `修改 ${entry.changedFiles.length} 个文件` : '',
          entry.hasError ? '含错误' : '',
        ].filter(Boolean).join(' · ');
        const title = `#${entry.turnIndex + 1} ${oneLine(entry.text) || '(空消息)'}`;
        const preview: string[] = [
          title,
          meta,
          '',
          '提问',
          oneLine(entry.text).slice(0, 220) || '(空消息)',
          ...(entry.changedFiles.length ? ['', '改动文件', entry.changedFiles.slice(0, 6).join(' · ')] : []),
          ...(entry.replyPreview ? ['', '回复摘要', oneLine(entry.replyPreview).slice(0, 260)] : []),
          '',
          '按 Enter 跳转到此轮位置',
        ];
        return {
          label: title,
          detail: badges || undefined,
          search: `${entry.text} ${entry.replyPreview} ${entry.changedFiles.join(' ')}`,
          active: idx === currentIdx,
          preview,
          action: () => {
            const rowIdx = content.findIndex(row => row.anchor === entry.anchor);
            if (rowIdx >= 0) {
              setOffset(normalizeOffset(clamp(rowIdx, 0, bottom), bottom));
              showFeedback(`已定位到第 #${entry.turnIndex + 1} 轮`);
            } else {
              setOffset(undefined);
            }
            setFocus('draft');
          },
        };
      });
      showOptions(kind, options, `共 ${entries.length} 轮对话 · 回车跳转，支持搜索提问、回复与改动文件`);
      setSelection(currentIdx);
      return;
    }
    if (kind === 'rewind') {
      const checkpoints = rewindCheckpoints(items);
      if (!checkpoints.length) {
        showFeedback('当前会话暂无可回退的检查点');
        return;
      }
      const options: Choice[] = [...checkpoints].reverse().map(cp => {
        const meta = [
          `#${cp.turnIndex + 1}`,
          cp.changedFiles ? `改 ${cp.changedFiles} 文件` : '',
          cp.toolCount ? `${cp.toolCount} 工具` : '',
        ].filter(Boolean).join(' · ');
        return {
          label: oneLine(cp.text) || '(空消息)',
          detail: meta,
          action: () => { if (guardReady('回退检查点')) void chat.revisit(cp.turnIndex, false); },
        };
      });
      return showOptions(kind, options, '选择后将从该轮分叉并恢复提问到输入框，原会话保持不变');
    }
    if (kind === 'commands') {
      const settingsCmds = new Set(['/settings', '/inspect', '/context', '/notify', '/help', '/changelog']);
      const collabCmds = new Set(['/claude', '/codex', '/peers', '/peer', '/peer-to-peer', '/agents']);
      return showOptions(kind, allSlashItems.map(item => ({
        group: item.fromPi
          ? 'Pi 扩展与技能'
          : collabCmds.has(item.command)
            ? '多 Agent 编排'
            : settingsCmds.has(item.command)
              ? '设置与诊断'
              : '会话与工作流',
        label: item.command,
        detail: item.description,
        action: () => runWithDraft(item, value),
      })));
    }
    if (kind === 'context') {
      return showOptions(kind, [{label: '压缩上下文', action: () => {
        if (guardReady('压缩上下文')) void chat.compact();
      }}], contextDetails(state));
    }
    if ((kind === 'models' || kind === 'levels' || kind === 'branches' || kind === 'fork') && !guardReady(MENU_NAMES[kind])) return;
    if (kind === 'branches' && !state.branch) {
      showFeedback('当前工作目录没有 Git 分支');
      return;
    }
    const id = ++serial.current;
    setMenu({id, kind, options: kind === 'help' ? HELP_CHOICES : undefined});
    setQuery(draft());
    setSelection(Math.max(0, kind === 'sessions' ? sessions.filter(s => !s.archived).findIndex(session => session.id === sessionId) : 0));
    if (kind === 'sessions' || kind === 'archive' || kind === 'dashboard') void chat.refreshSessions();
    if (kind === 'inspect') {
      void collectEnvironmentChoices(chat.options.cwd, state, state.commands).then(options => {
        if (serial.current !== id) return;
        setMenu({id, kind, options});
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'peers') {
      void listPeers({excludeId: peerServer?.id, verifySocket: true}).then(peers => {
        if (serial.current !== id) return;
        const selfInfo = peerServer?.getInfo();
        const selfName = selfInfo?.name ?? project;
        const options: Choice[] = [
          ...peers.map<Choice>(peer => {
            const phaseLabel = peer.phase === 'working' ? '运行中' : peer.phase === 'ready' ? '空闲' : peer.phase;
            const preview = [
              `@${peer.name} (${peer.id})`,
              `${phaseLabel} · ${peer.branch ?? '无分支'} · ${peer.model ?? '默认模型'}`,
              '',
              '工作目录',
              peer.cwd,
              ...(peer.title ? ['', '当前会话', peer.title] : []),
              '',
              '按 Enter 选择协作操作（发任务 / Handoff / 查看回复 / AI 编排）',
            ];
            return {
              group: '在线伙伴',
              label: `@${peer.name}`,
              detail: `${phaseLabel}${peer.branch ? ' · ' + peer.branch : ''}`,
              search: `${peer.name} ${peer.id} ${peer.cwd} ${peer.branch ?? ''} ${peer.title ?? ''}`,
              preview,
              action: () => {
                showOptions('actions', [
                  {
                    group: `与 @${peer.name} 协作`,
                    label: '直接发送任务指令',
                    detail: 'Socket',
                    action: () => {
                      peerTargetRef.current = peer;
                      openMenu('peerMessage');
                    },
                  },
                  {
                    group: `与 @${peer.name} 协作`,
                    label: '交接当前上下文并立即执行 (Handoff)',
                    detail: '自动运行',
                    action: () => {
                      const packet = buildHandoffPacket(items, state, chat.options.cwd, undefined, selfName);
                      void callPeer(peer.socketPath, {
                        type: 'handoff', summary: packet, from: selfName, autoSend: true,
                      }, 30_000).then(res => {
                        if (res.ok) showFeedback(`已将上下文交接给 @${peer.name} 并开始执行`, 'success');
                        else showFeedback(`交接失败 · ${res.error ?? '未知错误'}`, 'warning');
                      }).catch(err => showFeedback('交接失败 · ' + errorText(err), 'warning'));
                    },
                  },
                  {
                    group: `与 @${peer.name} 协作`,
                    label: '交接当前上下文（预填到对方输入框）',
                    detail: '待对方确认',
                    action: () => {
                      const packet = buildHandoffPacket(items, state, chat.options.cwd, undefined, selfName);
                      void callPeer(peer.socketPath, {
                        type: 'handoff', summary: packet, from: selfName, autoSend: false,
                      }, 15_000).then(res => {
                        if (res.ok) showFeedback(`已将交接摘要预填到 @${peer.name} 输入框`, 'success');
                        else showFeedback(`交接失败 · ${res.error ?? '未知错误'}`, 'warning');
                      }).catch(err => showFeedback('交接失败 · ' + errorText(err), 'warning'));
                    },
                  },
                  {
                    group: `与 @${peer.name} 协作`,
                    label: '让本窗口 Pi 编排它执行任务',
                    detail: 'orchestrate_agents',
                    action: () => {
                      setValue(draft(`请用 orchestrate_agents 委派给 @${peer.name}：`));
                      setFocus('draft');
                    },
                  },
                  {
                    group: `与 @${peer.name} 协作`,
                    label: '查看 @' + peer.name + ' 最近一条回复',
                    action: () => {
                      void callPeer(peer.socketPath, {type: 'status'}, 5000).then(res => {
                        if (!res.ok) {
                          showFeedback('读取状态失败 · ' + (res.error ?? ''), 'warning');
                          return;
                        }
                        const reply = res.lastReply?.trim() || '(该伙伴暂无回复内容)';
                        setCodeOffset(0);
                        setSelection(0);
                        setMenu({
                          id: ++serial.current,
                          kind: 'code',
                          description: `@${peer.name} 最近回复 · Esc 返回伙伴列表`,
                          back: () => openMenu('peers'),
                          options: reply.split('\n').map<Choice>(line => ({label: cleanText(line)})),
                        });
                      }).catch(err => showFeedback('读取失败 · ' + errorText(err), 'warning'));
                    },
                  },
                ], `@${peer.name} · ${peer.cwd}`);
              },
            };
          }),
          ...(workspace ? [{
            group: '操作',
            label: '+ 在 Rex 右分屏打开新伙伴窗口',
            detail: '/split',
            preview: ['在 Rex 右侧新建终端分屏', '可在新窗口运行 pi-chat --name coder，自动接入本地 Peer 总线'],
            action: openRexSplit,
          }] : []),
          {
            group: '本窗口身份',
            label: `当前窗口：@${selfName}`,
            detail: peerServer?.isListening() ? '在线' : '未监听',
            active: true,
            preview: [
              `本窗口角色名：@${selfName}`,
              peerServer
                ? (peerServer.isListening() ? `Peer ID: ${peerServer.id}` : `Peer Bus 未监听 (${peerServer.id})`)
                : '未启用 Peer Bus',
              '',
              '用法提示',
              '• /peer coder  修改本窗口角色名',
              '• /peer-to-peer @伙伴 下一步目标  直接交接',
              '• /claude <任务> 或 /codex <任务>  直连 CLI 秒启',
            ],
            action: () => {
              setValue(draft('/peer '));
              setFocus('draft');
            },
          },
        ];
        setMenu({
          id,
          kind,
          options,
          description: peers.length
            ? `发现 ${peers.length} 个在线 Pi Chat 伙伴 · 本窗口为 @${selfName}`
            : `暂无其他在线 Pi Chat 伙伴 · 可另开终端运行 pi-chat --name coder 自动发现`,
        });
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'worktree') {
      void listWorktrees(chat.options.cwd).then(trees => {
        if (serial.current !== id) return;
        const options: Choice[] = [
          {
            group: '操作',
            label: '+ 新建隔离 Worktree',
            detail: '创建新分支工作树',
            action: () => openMenu('worktreeAdd'),
          },
          ...trees.map(wt => ({
            group: '已有 Worktrees',
            label: wt.branch + (wt.detached ? ' (detached)' : ''),
            detail: basename(wt.path),
            active: wt.current,
            action: () => {
              if (wt.current) {
                showFeedback('已在当前 Worktree · ' + wt.path);
                return;
              }
              if (workspace) {
                void splitWorkspace(workspace, wt.path, 'right')
                  .then(() => showFeedback('已在 Rex 分屏打开 ' + basename(wt.path), 'success'))
                  .catch(() => copyText(wt.path, () => showFeedback('已复制路径 · ' + wt.path, 'success')));
              } else {
                copyText(wt.path, () => showFeedback('已复制路径 · ' + wt.path, 'success'));
              }
            },
          })),
        ];
        setMenu({id, kind, options, description: trees.length ? '回车在 Rex 分屏打开或复制 Worktree 路径' : '当前目录不是 Git 仓库'});
      }).catch(error => menuError(error, id, kind));
    }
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
        if (serial.current !== id) return;
        const currentModel = chat.snapshot().state?.model;
        const byKey = new Map(models.map(item => [modelKey(item.provider, item.id), item]));
        const recentKeys = new Set<string>();
        const recentOptions: Choice[] = [];
        for (const key of uiSettings.recentModels) {
          const item = byKey.get(key);
          if (!item || recentKeys.has(key)) continue;
          recentKeys.add(key);
          recentOptions.push({
            label: modelName(item),
            group: '最近使用',
            detail: oneLine(item.provider),
            search: item.id + ' ' + item.provider,
            active: item.id === currentModel?.id && item.provider === currentModel?.provider,
            action: () => switchModelWithRecent(item.provider, item.id, modelName(item)),
          });
        }
        const ordered = [...models]
          .filter(item => !recentKeys.has(modelKey(item.provider, item.id)))
          .sort((a, b) => a.provider.localeCompare(b.provider));
        const providerOptions: Choice[] = ordered.map(item => ({
          label: modelName(item),
          group: oneLine(item.provider),
          search: item.id + ' ' + item.provider,
          active: item.id === currentModel?.id && item.provider === currentModel?.provider,
          action: () => switchModelWithRecent(item.provider, item.id, modelName(item)),
        }));
        const options = [...recentOptions, ...providerOptions];
        setMenu({id, kind, options, description: options.length ? '回车切换 · 也可用 /model 关键词直切或 Ctrl+P 轮换' : '先在 Pi 中登录或配置模型。'});
        setSelection(Math.max(0, options.findIndex(item => item.active)));
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'levels') {
      void chat.levels().then(levels => {
        if (serial.current !== id) return;
        const currentLevel = chat.snapshot().state?.thinkingLevel;
        setMenu({id, kind, options: levels.map(level => ({
          label: thinkingName(level),
          active: level === currentLevel,
          action: () => { if (guardReady('调整推理级别')) void chat.setLevel(level); },
        }))});
        setSelection(Math.max(0, levels.findIndex(level => level === currentLevel)));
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
    if (kind === 'tree') {
      void chat.sessionTree().then(({tree, leafId}) => {
        if (serial.current !== id) return;
        const flat = flattenSessionTree(tree, leafId);
        const options: Choice[] = flat.map(node => ({
          label: node.label,
          detail: node.detail,
          active: node.active,
          group: '当前会话分支',
          action: () => {
            if (node.isLeaf) showFeedback('已在当前分支节点');
            else if (!node.canFork) showFeedback('该节点不可分叉');
            else if (guardReady('切换分支节点')) void chat.forkAtEntry(node.entryId);
          },
        }));
        if (state.forkOrigin?.parent) {
          const parentPath = state.forkOrigin.parent;
          const parentSession = sessions.find(s => s.path === parentPath);
          options.push({
            label: '↑ ' + (parentSession?.title || basename(parentPath)),
            detail: '原会话',
            group: '关联会话',
            action: () => { if (guardReady('切换会话')) void chat.switchSession(parentPath); },
          });
        }
        setMenu({id, kind, options, description: options.length ? undefined : '当前会话暂无分支节点'});
        setSelection(Math.max(0, options.findIndex(o => o.active)));
      }).catch(error => menuError(error, id, kind));
    }
  }

  function menuError(error: unknown, id: number, kind: MenuKind) {
    if (serial.current === id) setMenu({id, kind, options: [], description: errorText(error)});
  }

  function closeMenu() {
    if (!extension && menu?.back) {
      menu.back();
      return;
    }
    const returnToSubagents = !extension && menu?.kind === 'subagent' && subagentPanelOpen;
    if (extension) chat.reply({cancelled: true});
    else {
      serial.current++;
      setMenu(undefined);
    }
    setFocus(returnToSubagents ? 'subagents' : 'draft');
  }

  function choose(index: number) {
    if (panel?.readonly) {
      closeMenu();
      return;
    }
    const option = panel?.options?.[index];
    if (!option?.action) return;
    if (!extension && !option.keepOpen) closeMenu();
    option.action();
  }

  function openExternalEditor(initialText: string) {
    const edited = editInExternalEditor(initialText, terminal, {
      restoreMouse: !nativeSelect,
      onAfterSpawn: () => {
        onRedraw?.();
        setRedrawTick(tick => tick + 1);
      },
    });
    if (edited.error) showFeedback('外置编辑器失败 · ' + edited.error, 'warning');
    else if (edited.text !== undefined) {
      historyIndex.current = -1;
      setValue(draft(edited.text));
      setFocus('draft');
    }
  }

  function switchModelWithRecent(provider: string, modelId: string, label?: string) {
    if (!guardReady('切换模型')) return;
    const prev = chat.snapshot().state?.model;
    void chat.setModel(provider, modelId).then(ok => {
      if (!ok) return;
      let nextRecent = uiSettings.recentModels;
      if (prev) nextRecent = recordRecentModel(nextRecent, prev.provider, prev.id);
      nextRecent = recordRecentModel(nextRecent, provider, modelId);
      updateUiSettings({recentModels: nextRecent});
      if (label) showFeedback('已切换模型 · ' + label, 'success');
    });
  }

  function quickCycleModel() {
    if (!guardReady('切换模型')) return;
    const recent = uiSettings.recentModels;
    if (recent.length >= 2) {
      const current = chat.snapshot().state?.model;
      const curKey = current ? modelKey(current.provider, current.id) : '';
      const curIdx = recent.indexOf(curKey);
      const nextKey = recent[(curIdx >= 0 ? curIdx + 1 : 0) % recent.length]!;
      const slashIdx = nextKey.indexOf('/');
      if (slashIdx > 0) {
        const provider = nextKey.slice(0, slashIdx);
        const modelId = nextKey.slice(slashIdx + 1);
        const label = state.modelNames.get(nextKey) ?? modelId;
        void chat.setModel(provider, modelId).then(ok => {
          if (ok) {
            showFeedback('已轮换模型 · ' + label, 'success');
          } else {
            // Prune stale/unavailable model from recentModels and fall back to Pi's cycle_model.
            updateUiSettings({recentModels: uiSettings.recentModels.filter(item => item !== nextKey)});
            void chat.cycleModel().then(next => {
              if (next) showFeedback('已轮换模型 · ' + modelName(next), 'success');
              else openMenu('models');
            });
          }
        });
        return;
      }
    }
    void chat.cycleModel().then(next => {
      if (next) showFeedback('已轮换模型 · ' + modelName(next), 'success');
      else openMenu('models');
    });
  }

  function selectThemePreset(preset: ThemePreset) {
    const meta = THEME_PRESETS.find(t => t.id === preset);
    if (!meta) return;
    updateUiSettings({theme: preset});
    setPalette(applyThemePreset(preset));
    showFeedback(`已切换主题 · ${meta.label}`, 'success');
  }

  function openPlanReview(planText: string) {
    const clean = planText.trim();
    if (!clean) {
      showFeedback('暂无可供审阅的方案内容');
      return;
    }
    const preview = [
      '实施计划预览',
      'a 批准 · s 修改 · v 完整滚动 · c 复制 · Esc 退出',
      '',
      ...clean.split('\n').slice(0, 120),
    ];
    const options: Choice[] = [
      {
        group: '审阅操作',
        label: '批准并开始执行',
        detail: 'a',
        preview,
        action: () => {
          setPlanMode(false);
          pendingPlanReviewRef.current = false;
          if (guardReady('执行计划')) {
            void chat.prompt('方案已批准，请按上述计划开始实施，并在完成后运行相关测试验证。');
          }
        },
      },
      {
        group: '审阅操作',
        label: '提出修改意见',
        detail: 's',
        preview,
        action: () => {
          setPlanMode(true);
          setValue(draft('请修改上述方案：'));
          setFocus('draft');
        },
      },
      {
        group: '审阅操作',
        label: '查看完整方案（可滚动）',
        detail: 'v',
        preview,
        action: () => {
          setCodeOffset(0);
          setSelection(0);
          setMenu({
            id: ++serial.current,
            kind: 'code',
            description: '完整实施计划 · ↑↓ 滚动 · ←→ 横移 · Esc 返回审阅',
            back: () => openPlanReview(clean),
            options: clean.split('\n').map<Choice>(line => ({
              label: cleanText(line),
              tone: /^#{1,6}\s/.test(line) ? 'accent'
                : /^\s*[-*]\s+\[[ xX]\]/.test(line) ? 'inlineCode'
                : 'text',
            })),
          });
        },
      },
      {
        group: '审阅操作',
        label: '复制方案 Markdown',
        detail: 'c',
        keepOpen: true,
        preview,
        action: () => copyText(clean, () => showFeedback('已复制方案内容', 'success')),
      },
      {
        group: '审阅操作',
        label: '退出审阅（关闭 Plan 模式）',
        detail: 'q',
        preview,
        action: () => {
          setPlanMode(false);
          showFeedback('已退出 Plan 模式');
        },
      },
    ];
    showOptions('plan', options, '审阅完成后按 a 批准实施，按 v 滚动全文，或按 s 补充修改建议');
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
      copyText(last.text, () => showFeedback('已复制最近一条回复', 'success'));
    } else {
      showFeedback('当前会话暂无可复制的回复');
    }
  }

  function openSupervisorDecision(requestId: string, agent: string) {
    const sendReply = (msg: string) => {
      const command = `请回复子代理 ${agent} 的决策请求 (replyTo: "${requestId}")：${msg}`;
      if (chat.snapshot().phase === 'working') void chat.steer(command);
      else if (guardReady('回复子代理')) void chat.prompt(command);
    };
    showOptions('supervisor', [
      {label: '✓ 批准执行', detail: '允许子代理继续', action: () => sendReply('批准执行，请按计划继续。')},
      {label: '⏸ 继续待命', detail: '暂不执行新操作', action: () => sendReply('暂不执行新操作，请保持待命。')},
      {
        label: '✎ 自定义回复 / 改派任务',
        detail: '填入输入框',
        action: () => {
          setValue(draft(`回复子代理 ${agent} (replyTo: "${requestId}")：`));
          setFocus('draft');
        },
      },
    ], `${agent} · ${requestId.slice(0, 8)}`);
  }

  function inspectSubagent(agent: SubagentAgent) {
    setCodeOffset(0);
    const id = ++serial.current;
    const hasTraceFile = Boolean(agent.sessionFile || agent.transcriptPath);
    const initial = formatAgentModalLines(agent);
    setMenu({
      id,
      kind: 'subagent',
      options: initial,
      description: hasTraceFile ? `${agent.name} · 正在加载完整轨迹…` : agent.name,
    });
    setQuery(draft());
    setSelection(0);
    if (hasTraceFile) {
      void readSubagentTrace(agent).then(traceLines => {
        if (serial.current !== id) return;
        setMenu({id, kind: 'subagent', options: traceLines, description: agent.name});
      }).catch(() => undefined);
    }
  }

  function openSubagentPanel(runId?: string, takeFocus = true) {
    if (!subagentRuns.length) {
      showFeedback('当前会话暂无子代理运行记录');
      return;
    }
    const target = (runId && subagentRuns.find(r => r.id === runId)) || activeSubagentRun || subagentRuns.at(-1)!;
    dismissedRunsRef.current.delete(target.id);
    setSubagentRunId(target.id);
    setSubagentPhaseIdx(0);
    setSubagentAgentIdx(0);
    setSubagentCol('left');
    setSubagentPanelOpen(true);
    if (takeFocus) setFocus('subagents');
  }

  function closeSubagentPanel() {
    if (activeSubagentRun) dismissedRunsRef.current.add(activeSubagentRun.id);
    setSubagentPanelOpen(false);
    if (focus === 'subagents') setFocus('draft');
  }

  function toggleSubagentPanel() {
    if (!subagentRuns.length) {
      showFeedback('当前会话暂无子代理运行记录');
      return;
    }
    if (subagentPanelOpen && focus === 'subagents') {
      closeSubagentPanel();
    } else if (subagentPanelOpen) {
      setFocus('subagents');
    } else {
      openSubagentPanel(undefined, true);
    }
  }

  function toggleAllExpand() {
    const allSteps = content.flatMap(row => row.children && row.tool ? [row.tool, ...row.children] : []);
    const targets = [...new Set([...allSteps, ...items.flatMap(i => i.kind === 'tool' || i.kind === 'thinking' ? [i.id] : [])])];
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
      const branchName = chat.snapshot().branch?.name ?? 'HEAD';
      if (!git.dirty) {
        chat.addNotice(`Git 工作区干净 (${branchName})`);
        return;
      }
      const header = `Git 状态 (${branchName}) · 暂存 ${git.staged} · 修改 ${git.modified} · 未跟踪 ${git.untracked}`;
      chat.addNotice([header, ...git.files].join('\n'));
      setOffset(undefined);
    });
  }

  function stop() {
    clearFeedback();
    pendingPlanReviewRef.current = false;
    void chat.stop();
  }

  function restoreRejected(prevDraft: Draft, prevFiles: Attachment[], targetSession: string | undefined, prevDraftSeq: number) {
    if ((chat.snapshot().draft?.sequence ?? 0) !== prevDraftSeq) return;
    if (prevDraft.text) {
      if (!targetSession || chat.snapshot().state?.sessionId === targetSession) {
        setValue(old => old.text ? draft(prevDraft.text + '\n' + old.text) : prevDraft);
      } else {
        const targetKey = 'draft:' + chat.options.cwd + ':' + targetSession;
        const existing = values.current.get(targetSession) ?? draft(readLocal(targetKey));
        const merged = existing.text ? draft(prevDraft.text + '\n' + existing.text) : prevDraft;
        setBounded(values.current, targetSession, merged, MAX_CACHED_SESSIONS);
        void writeLocalAsync(targetKey, merged.text);
      }
    }
    if (prevFiles.length && targetSession) {
      setAttachments(old => {
        const {files: merged} = mergeAttachments(old.get(targetSession) ?? [], prevFiles, 'prepend', maxBytes);
        return setBoundedMap(old, targetSession, merged, MAX_ATTACHMENT_SESSIONS);
      });
    }
  }

  function runBuiltin(cmd: string, arg: string, preserveDraft?: Draft) {
    const allowOfflineReload = cmd === '/reload' && chat.snapshot().phase === 'offline';
    if (!BUSY_SAFE_COMMANDS.has(cmd) && !allowOfflineReload && !guardReady('执行命令')) {
      if (preserveDraft) setValue(preserveDraft);
      return;
    }
    if (preserveDraft) setValue(preserveDraft);
    switch (cmd) {
      case '/new':
      case '/clear': newSession(); return;
      case '/clone':
        void chat.cloneSession().then(ok => { if (ok) showFeedback('已克隆当前会话', 'success'); });
        return;
      case '/reload':
        showFeedback('正在重载 Pi 配置与扩展…');
        void chat.reload().then(ok => { if (ok) showFeedback('已重载 Pi 配置与扩展', 'success'); });
        return;
      case '/archive': openMenu('archive'); return;
      case '/context': openMenu('context'); return;
      case '/dashboard': openMenu('dashboard'); return;
      case '/resume': openMenu('sessions'); return;
      case '/rewind': openMenu('rewind'); return;
      case '/model':
        if (arg) {
          const reqSerial = serial.current;
          void chat.models().then(models => {
            if (serial.current !== reqSerial || chat.snapshot().phase !== 'ready') return;
            const match = findModelMatch(models, arg);
            if (match) {
              switchModelWithRecent(match.provider, match.id, modelName(match));
            } else {
              showFeedback(`未找到匹配 "${arg}" 的模型`, 'warning');
              openMenu('models');
              setQuery(draft(arg));
            }
          }).catch(error => showFeedback('获取模型列表失败 · ' + errorText(error), 'warning'));
        } else {
          openMenu('models');
        }
        return;
      case '/thinking': openMenu('levels'); return;
      case '/branch': openMenu('branches'); return;
      case '/worktree': openMenu('worktree'); return;
      case '/fork': openMenu('fork'); return;
      case '/tree': openMenu('tree'); return;
      case '/outline': openMenu('outline'); return;
      case '/plan':
        if (arg.toLowerCase() === 'review') {
          const latestPlan = [...items].reverse().find(i => i.kind === 'assistant' && i.text.trim());
          if (latestPlan && latestPlan.kind === 'assistant') openPlanReview(latestPlan.text);
          else showFeedback('当前会话暂无可审阅的回复方案');
          return;
        }
        if (arg) {
          if (!guardReady('启动 Plan 规划')) return;
          setPlanMode(true);
          pendingPlanReviewRef.current = true;
          void chat.prompt(buildPlanPrompt(arg));
          return;
        }
        setPlanMode(old => {
          const next = !old;
          if (!next) pendingPlanReviewRef.current = false;
          showFeedback(next ? '已开启 Plan 只读规划模式 · 发送需求将先生成方案待审阅' : '已关闭 Plan 规划模式');
          return next;
        });
        return;
      case '/theme':
        if (arg) {
          const needle = arg.toLowerCase();
          const matched = THEME_PRESETS.find(t => t.id === needle || t.label.toLowerCase().includes(needle));
          if (matched) selectThemePreset(matched.id);
          else showFeedback(`未找到主题 "${arg}" · 可选: ${THEME_PRESETS.map(t => t.id).join(', ')}`, 'warning');
          return;
        }
        showOptions('actions', THEME_PRESETS.map(preset => ({
          group: '主题色板',
          label: preset.label,
          detail: preset.description,
          active: uiSettings.theme === preset.id,
          action: () => selectThemePreset(preset.id),
        })), '选择界面主题色板（自动本地持久化）');
        return;
      case '/todos':
        if (!turnTodos) {
          showFeedback('当前轮次暂无任务清单');
          return;
        }
        setTodoExpanded(open => !open);
        return;
      case '/settings': openMenu('settings'); return;
      case '/inspect': openMenu('inspect'); return;
      case '/help': openMenu('help'); return;
      case '/changelog': openMenu('changelog'); return;
      case '/quit':
      case '/exit':
        exit();
        return;
      case '/copy': copyLastAssistant(); return;
      case '/expand': toggleAllExpand(); return;
      case '/edit': openExternalEditor(preserveDraft?.text ?? value.text); return;
      case '/agents': toggleSubagentPanel(); return;
      case '/peers': openMenu('peers'); return;
      case '/peer': {
        const nextName = arg.replace(/^@+/, '').trim();
        if (!nextName) {
          const cur = peerServer?.getInfo().name ?? project;
          showFeedback(`当前窗口角色名：@${cur} · 用法: /peer 新名称`);
          return;
        }
        if (!peerServer) {
          showFeedback('当前模式未启用 Peer Bus');
          return;
        }
        const updated = peerServer.setName(nextName);
        if (chat.options.env) chat.options.env.PI_CHAT_PEER_NAME = updated.name;
        showFeedback(`已将本窗口角色名设为 @${updated.name}`, 'success');
        return;
      }
      case '/claude':
      case '/codex': {
        const target = cmd === '/codex' ? 'codex' : 'claude';
        const label = target === 'codex' ? 'Codex' : 'Claude Code';
        if (!arg) {
          setValue(draft(`${cmd} `));
          setFocus('draft');
          showFeedback(
            target === 'codex'
              ? '用法: /codex [--model 模型] [--sandbox 模式] [--worktree 分支] [--resume ID] <任务>'
              : '用法: /claude [--model 模型] [--worktree 分支] [--resume ID] <任务>',
          );
          return;
        }
        const parsed = parseDirectWorkerArgs(arg);
        if (!parsed.task) {
          setValue(draft(`${cmd} ${arg} `));
          setFocus('draft');
          showFeedback(`请补充要交给 ${label} 执行的任务内容`, 'warning');
          return;
        }
        if (!guardReady(`直连执行 ${label} 任务`)) return;
        void chat.runDirectWorker(target, {...parsed, rawCommand: `${cmd} ${arg}`});
        return;
      }
      case '/peer-to-peer': {
        const selfName = peerServer?.getInfo().name ?? project;
        const targetMatch = /^@(\S+)(?:\s+([\s\S]*))?$/.exec(arg);
        if (targetMatch) {
          const peerRef = targetMatch[1]!;
          const goal = (targetMatch[2] ?? '').trim() || undefined;
          const packet = buildHandoffPacket(items, state, chat.options.cwd, goal, selfName);
          showFeedback(`正在交接上下文到 @${peerRef}…`);
          void findPeer(peerRef, {excludeId: peerServer?.id}).then(peer => {
            if (!peer) {
              showFeedback(`找不到在线伙伴 @${peerRef} · 用 /peers 查看在线窗口`, 'warning');
              return;
            }
            return callPeer(peer.socketPath, {
              type: 'handoff',
              summary: packet,
              goal,
              from: selfName,
              autoSend: Boolean(goal),
            }, 30_000).then(res => {
              if (res.ok) {
                showFeedback(
                  goal ? `已交接给 @${peer.name} 并开始执行` : `已将交接摘要预填到 @${peer.name} 输入框`,
                  'success',
                );
              } else {
                showFeedback(`交接失败 · ${res.error ?? '未知错误'}`, 'warning');
              }
            });
          }).catch(err => showFeedback('交接失败 · ' + errorText(err), 'warning'));
          return;
        }
        const goal = arg || undefined;
        const packet = buildHandoffPacket(items, state, chat.options.cwd, goal, selfName);
        const startLocalHandoff = () => {
          if (!guardReady('新建交接会话')) return;
          void chat.switchSession().then(ok => {
            if (ok) {
              chat.prefillDraft(packet);
              showFeedback('已新建干净会话并预填交接摘要（按 Enter 发送）', 'success');
            }
          });
        };
        void listPeers({excludeId: peerServer?.id, verifySocket: true}).then(peers => {
          if (!peers.length) {
            startLocalHandoff();
            return;
          }
          showOptions('handoff', [
            ...peers.map<Choice>(peer => ({
              group: '交接到在线伙伴',
              label: `交接到 @${peer.name}（立即执行）`,
              detail: peer.phase === 'working' ? '运行中' : '空闲',
              action: () => {
                void callPeer(peer.socketPath, {
                  type: 'handoff', summary: packet, goal, from: selfName, autoSend: true,
                }, 30_000).then(res => {
                  if (res.ok) showFeedback(`已交接给 @${peer.name} 并开始执行`, 'success');
                  else showFeedback(`交接失败 · ${res.error ?? '未知错误'}`, 'warning');
                }).catch(err => showFeedback('交接失败 · ' + errorText(err), 'warning'));
              },
            })),
            {
              group: '当前窗口交接',
              label: '在本窗口开新会话并预填交接摘要',
              detail: '释放上下文',
              action: startLocalHandoff,
            },
          ], '选择交接目标（上下文将精炼打包后传递）');
        }).catch(() => startLocalHandoff());
        return;
      }
      case '/notify': {
        const next = !uiSettings.notifications;
        updateUiSettings({notifications: next});
        showFeedback(next ? '已开启完成与确认通知' : '已关闭桌面通知');
        return;
      }
      case '/diff': {
        const id = ++serial.current;
        setCodeOffset(0);
        setSelection(0);
        setQuery(draft());
        setMenu({id, kind: 'diff'});
        void gitDiffFiles(chat.options.cwd).then(diffFiles => {
          if (serial.current !== id) return;
          if (!diffFiles.length) {
            setMenu({id, kind: 'diff', options: [], description: '工作区没有变更'});
            return;
          }
          const totalAdded = diffFiles.reduce((sum, f) => sum + f.added, 0);
          const totalDeleted = diffFiles.reduce((sum, f) => sum + f.deleted, 0);
          const diffDesc = `${diffFiles.length} 个改动文件 · +${totalAdded} -${totalDeleted} · 回车展开单文件完整 Diff`;
          const options: Choice[] = diffFiles.map((file, fileIdx) => {
            const statParts = [file.added ? `+${file.added}` : '', file.deleted ? `-${file.deleted}` : ''].filter(Boolean);
            const statLabel = statParts.join(' ') || (file.section === 'Untracked' ? 'new' : '0');
            const bodyLines = file.lines.length > 1 && file.lines[0]?.startsWith('diff --git ')
              ? file.lines.slice(1)
              : file.lines;
            return {
              group: file.section,
              label: file.path,
              detail: statLabel,
              search: `${file.path} ${file.section}`,
              preview: [`${file.path}  (${statLabel})`, ...bodyLines.slice(0, 120).map(cleanText)],
              action: () => {
                setCodeOffset(0);
                setSelection(0);
                setMenu({
                  id: ++serial.current,
                  kind: 'code',
                  description: `${file.path} · ${file.section} · ${statLabel} · Esc 返回文件列表`,
                  back: () => {
                    setCodeOffset(0);
                    setQuery(draft());
                    setMenu({id: ++serial.current, kind: 'diff', options, description: diffDesc});
                    setSelection(fileIdx);
                  },
                  options: diffChoices(file.lines),
                });
              },
            };
          });
          setMenu({
            id,
            kind: 'diff',
            options,
            description: diffDesc,
          });
        }).catch(e => menuError(e, id, 'diff'));
        return;
      }
      case '/files': pickReference(); return;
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
    }
  }

  function executeCommand(rawText: string, mode: 'default' | 'followUp' = 'default', prevDraft?: Draft) {
    const text = rawText.trim();
    if (!text) return;
    const saved = prevDraft ?? draft(rawText);

    // Handle built-in slash commands (case-insensitive) BEFORE busy steer/followUp so they never leak to the LLM.
    const {cmd, arg} = splitCommand(text);
    if (BUILTIN_COMMANDS.has(cmd)) {
      const allowOfflineReload = cmd === '/reload' && chat.snapshot().phase === 'offline';
      if (!BUSY_SAFE_COMMANDS.has(cmd) && !allowOfflineReload && !guardReady('执行命令')) return;
      pushBoundedHistory(historyRef.current, rawText);
      historyIndex.current = -1;
      setValue(draft());
      setFocus('draft');
      setOffset(undefined);
      runBuiltin(cmd, arg);
      return;
    }

    // Direct shell execution: !cmd / !!cmd — never send to steer/followUp while busy.
    if (text.startsWith('!')) {
      if (!guardReady('执行 Shell 命令')) return;
      const exclude = text.startsWith('!!');
      const shellCmd = text.slice(exclude ? 2 : 1).trim();
      if (!shellCmd) {
        showFeedback('用法: !命令（写入上下文）或 !!命令（仅本地执行）');
        return;
      }
      pushBoundedHistory(historyRef.current, rawText);
      historyIndex.current = -1;
      setValue(draft());
      setFocus('draft');
      setOffset(undefined);
      void chat.runBash(shellCmd, exclude);
      return;
    }

    const live = chat.snapshot();
    if (live.phase === 'stopping') {
      showFeedback('正在停止，草稿已保留');
      return;
    }
    if (live.phase !== 'working' && !guardReady('发送消息')) return;

    const targetSession = live.state?.sessionId;
    const prevDraftSeq = live.draft?.sequence ?? 0;
    pushBoundedHistory(historyRef.current, rawText);
    historyIndex.current = -1;
    setValue(draft());
    setFocus('draft');
    setOffset(undefined);

    if (live.phase === 'working') {
      const req = mode === 'followUp' ? chat.followUp(rawText) : chat.steer(rawText);
      void req.then(ok => {
        if (ok) showFeedback(mode === 'followUp' ? '已加入跟进队列' : '已发送实时引导');
        else restoreRejected(saved, [], targetSession, prevDraftSeq);
      });
      return;
    }
    if (subagentPanelOpen && activeSubagentRun && activeSubagentRun.status !== 'running' && activeSubagentRun.status !== 'pending') {
      setSubagentPanelOpen(false);
    }
    const outgoing = planMode ? buildPlanPrompt(rawText) : rawText;
    if (planMode) pendingPlanReviewRef.current = true;
    void chat.prompt(outgoing).then(ok => {
      if (ok === false) {
        if (planMode) pendingPlanReviewRef.current = false;
        restoreRejected(saved, [], targetSession, prevDraftSeq);
      }
    });
  }

  function submit(mode: 'default' | 'followUp' = 'default') {
    if (picking.current) return showFeedback('正在添加附件…', 'input');
    if (!files.length) return executeCommand(value.text, mode, value);
    const live = chat.snapshot();
    const liveSession = live.state?.sessionId;
    if (!liveSession || (live.phase !== 'ready' && live.phase !== 'working')) {
      return showFeedback('请稍候，附件已保留', 'input');
    }
    if (files.reduce((n, f) => n + f.size, 0) > maxBytes) {
      return showFeedback('附件合计超过 16 MiB · Ctrl+G 移除附件', 'input');
    }
    const liveModel = live.state?.model;
    if (files.some(f => 'image' in f) && liveModel?.input && !liveModel.input.includes('image')) {
      return showFeedback('当前模型不支持图片 · Ctrl+P 切换模型，附件已保留', 'input');
    }
    if (isBuiltinOrBash(value.text)) {
      return showFeedback('附件请随普通消息或技能发送，或按 Ctrl+G 移除', 'input');
    }

    const prevDraft = value;
    const prevFiles = files;
    const prevDraftSeq = live.draft?.sequence ?? 0;
    setAttachments(old => {
      const next = new Map(old);
      next.delete(liveSession);
      return next;
    });
    if (value.text.trim()) pushBoundedHistory(historyRef.current, value.text);
    historyIndex.current = -1;
    setValue(draft());
    setFocus('draft');
    setOffset(undefined);
    clearFeedback();

    if (live.phase === 'ready') {
      if (subagentPanelOpen && activeSubagentRun && activeSubagentRun.status !== 'running' && activeSubagentRun.status !== 'pending') {
        setSubagentPanelOpen(false);
      }
      const outgoing = planMode ? buildPlanPrompt(prevDraft.text || '请基于附件内容制定只读实施计划') : prevDraft.text;
      if (planMode) pendingPlanReviewRef.current = true;
      void chat.prompt(outgoing, prevFiles).then(ok => {
        if (ok === false) {
          if (planMode) pendingPlanReviewRef.current = false;
          restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
        }
      });
    } else if (mode === 'followUp') {
      void chat.followUp(prevDraft.text, prevFiles).then(ok => {
        if (ok) showFeedback('已加入跟进队列');
        else restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
      });
    } else {
      void chat.steer(prevDraft.text, prevFiles).then(ok => {
        if (ok) showFeedback('已发送实时引导');
        else restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
      });
    }
  }

  function runWithDraft(item: SlashItem, saved: Draft) {
    if (item.fromPi) {
      // Pi skills and templates go at the start of the draft so the user can review or add arguments before sending.
      const prefix = item.command + ' ';
      const next = insert({...saved, cursor: 0}, prefix);
      historyIndex.current = -1;
      setValue({...next, cursor: saved.cursor + prefix.length});
      return;
    }
    if (item.command === '/name') {
      if (guardReady('重命名')) openMenu('rename');
      setValue(saved);
      return;
    }
    runBuiltin(item.command.toLowerCase(), '', saved);
  }

  function chooseMention(index: number) {
    const candidate = mentionCandidates[clamp(index, 0, Math.max(0, mentionCandidates.length - 1))];
    if (!candidate || !mention) return;
    const trailingSpace = value.text[value.cursor] === ' ' ? '' : ' ';
    const formatted = candidate.kind === 'peer' || candidate.kind === 'worker'
      ? '@' + candidate.value + trailingSpace
      : '@' + (/\s/.test(candidate.value) ? JSON.stringify(candidate.value) : candidate.value) + trailingSpace;
    historyIndex.current = -1;
    setValue(replaceSlash(value, mention.start, formatted));
  }

  function chooseSlash(index: number, completeOnly = false) {
    const item = slashMatches[clamp(index, 0, Math.max(0, slashMatches.length - 1))];
    if (!item || !slash) return;
    const inline = slash.start > 0 || value.cursor < value.text.length;
    if (completeOnly) {
      historyIndex.current = -1;
      setValue(replaceSlash(value, slash.start, item.command + (inline ? '' : ' ')));
      return;
    }
    if (item.fromPi) {
      const withoutTrigger = replaceSlash(value, slash.start, '');
      runWithDraft(item, withoutTrigger);
      return;
    }
    if (inline) return runWithDraft(item, replaceSlash(value, slash.start, ''));
    if (item.command === '/name') {
      historyIndex.current = -1;
      setValue(draft('/name '));
      return;
    }
    executeCommand(item.command, 'default', value);
  }

  function scroll(delta: number) {
    setOffset(previous => {
      const position = Math.min(previous ?? bottom, bottom);
      const next = clamp(position + delta, 0, bottom);
      return normalizeOffset(next, bottom);
    });
  }

  function selectTool(delta: number) {
    const toggleables: string[] = [];
    for (const line of content) if (line.tool) toggleables.push(line.tool);
    if (!toggleables.length) return false;
    const index = toggleables.indexOf(toolFocus ?? '');
    const id = toggleables[clamp((index < 0 ? toggleables.length - 1 : index) + delta, 0, toggleables.length - 1)];
    setToolFocus(id);
    const row = content.findIndex(line => line.tool === id);
    if (row >= 0 && (row < top || row >= top + layout.chatRows)) {
      setOffset(normalizeOffset(clamp(row, 0, bottom), bottom));
    }
    return true;
  }

  function reviewTurn(row: ChatRow) {
    const files = row.turnFiles;
    if (!files || row.anchor === undefined) return;
    const previews = turnPreviews(items, row.anchor);
    const showList = (index: number) => {
      setSelection(index);
      setCodeOffset(0);
      setQuery(draft());
      setMenu({id: ++serial.current, kind: 'diff', turnReview: true, options,
        description: files.length + ' 个文件 · 操作累计 ' + changeStats(files)});
    };
    const options: Choice[] = files.map((file, index) => {
      const lines = previews.get(file.path) ?? [];
      const label = oneLine(file.path);
      const openFile = () => void openProjectFile(chat.options.cwd, file.path)
        .catch(() => showFeedback('无法打开 ' + label, 'warning'));
      return {
        label, detail: changeStats([file]), openFile,
        preview: [label, ...lines],
        action: () => {
          setCodeOffset(0);
          setSelection(0);
          setMenu({id: ++serial.current, kind: 'code', description: label + ' · Esc 返回本轮变更',
            back: () => showList(index), options: diffChoices(lines)});
        },
      };
    });
    options.push({label: '工作区 Diff', detail: '/diff', action: () => runBuiltin('/diff', '')});
    showList(0);
  }

  function toggleTool(id: string) {
    const index = content.findIndex(line => line.tool === id);
    const target = content[index];
    if (target?.turnFiles) return reviewTurn(target);
    const next = new Set(expanded);
    if (next.delete(id)) {
      if (target?.children && id.startsWith('steps:')) {
        for (const child of target.children) next.delete(child);
      }
    } else {
      next.add(id);
      if (index >= 0) {
        const desired = index - Math.max(0, layout.chatRows - 6);
        if (desired > top) setOffset(normalizeOffset(desired, bottom));
      }
    }
    setExpanded(next);
  }

  function insertQuote(text: string) {
    const quoted = text.split('\n').map(line => '> ' + line).join('\n') + '\n\n';
    historyIndex.current = -1;
    setValue(old => insert(old, (old.cursor ? '\n' : '') + quoted));
    setFocus('draft');
    clearFeedback();
  }

  function keyInput(input: string, key: Key) {
    if (key.eventType === 'release') return;
    if (key.ctrl && input.toLowerCase() === 'q') {
      const hasLiveAsync = Boolean(state.asyncSubagents?.runs.some(r => r.state === 'running' || r.state === 'queued'));
      const needsConfirm = uiSettings.confirmQuitBusy && (busy || hasLiveAsync || Boolean(value.text.trim()));
      const now = Date.now();
      if (needsConfirm && now - quitArmedAtRef.current > 2000) {
        quitArmedAtRef.current = now;
        showFeedback('仍有运行中任务或草稿 · 2 秒内再按 Ctrl+Q 确认退出', 'warning');
        return;
      }
      exit();
      return;
    }
    if (small) return;
    if (key.ctrl && input.toLowerCase() === 'y') {
      process.stdout.write(nativeSelect ? mouseOn : mouseOff);
      setNativeSelect(!nativeSelect);
      return;
    }
    if (highlight) {
      setHighlight(undefined);
      drag.current = undefined;
      if (key.escape || (key.ctrl && input === 'c')) return;
    }
    if (panel) {
      if (key.escape || (key.ctrl && input === 'c')) {
        closeMenu();
      } else if (menu?.turnReview && !extension && !key.ctrl && !key.meta && input.toLowerCase() === 'o') {
        panel.options?.[safeSelection]?.openFile?.();
      } else if (panel.codeOffset !== undefined && modal && (key.leftArrow || key.rightArrow)) {
        setCodeOffset(old => clamp(old + (key.leftArrow ? -8 : 8), 0, Math.max(0, longestCodeWidth - modal.bodyWidth)));
      } else if (panel.field && modal) {
        if (menu?.kind === 'rename' && !extension) {
          if (!key.return) setField(old => edit(old, input, key, modal.bodyWidth));
          else if (oneLine(field.text)) {
            closeMenu();
            void chat.renameSession(oneLine(field.text)).then(ok => { if (ok) showFeedback('会话已重命名'); });
          }
        } else if (menu?.kind === 'peerMessage' && !extension) {
          if (!key.return) setField(old => edit(old, input, key, modal.bodyWidth));
          else if (oneLine(field.text)) {
            const msg = field.text.trim();
            const target = peerTargetRef.current;
            closeMenu();
            if (!target) return;
            const selfName = peerServer?.getInfo().name ?? project;
            showFeedback(`正在投递指令给 @${target.name}…`);
            void callPeer(target.socketPath, {
              type: 'prompt',
              message: msg,
              from: selfName,
              wait: false,
              steerIfBusy: true,
            }, 15_000).then(res => {
              if (res.ok) showFeedback(`已投递给 @${target.name}`, 'success');
              else showFeedback(`投递失败 · ${res.error ?? '未知错误'}`, 'warning');
            }).catch(err => showFeedback('投递失败 · ' + errorText(err), 'warning'));
          }
        } else if (menu?.kind === 'worktreeAdd' && !extension) {
          if (!key.return) setField(old => edit(old, input, key, modal.bodyWidth));
          else if (oneLine(field.text)) {
            const name = oneLine(field.text);
            closeMenu();
            showFeedback('正在创建 Worktree · ' + name + '…');
            void addWorktree(chat.options.cwd, name).then(target => {
              if (workspace) {
                void splitWorkspace(workspace, target, 'right')
                  .then(() => showFeedback('已创建并在分屏打开 ' + basename(target), 'success'))
                  .catch(() => copyText(target, () => showFeedback('已创建 Worktree · ' + target, 'success')));
              } else {
                copyText(target, () => showFeedback('已创建 Worktree · ' + target, 'success'));
              }
            }).catch(error => showFeedback('创建 Worktree 失败 · ' + errorText(error), 'warning'));
          }
        } else if (key.return && !key.shift && !key.meta) chat.reply({value: field.text});
        else if (extension?.method !== 'input' || !key.return) setField(old => edit(old, input, key, modal.bodyWidth));
      } else if (key.return) {
        choose(safeSelection);
      } else if (menu?.kind === 'plan' && !key.ctrl && !key.meta && ['a', 's', 'v', 'c', 'q'].includes(input.toLowerCase())) {
        const keyMap: Record<string, number> = {a: 0, s: 1, v: 2, c: 3, q: 4};
        choose(keyMap[input.toLowerCase()]!);
      } else if (key.upArrow || key.downArrow || key.pageUp || key.pageDown || (!panel.search && (key.home || key.end))) {
        const maxSel = modal?.maxSelect ?? Math.max(0, (panel.options?.length ?? 0) - 1);
        const page = modal && panel.codeOffset !== undefined ? Math.max(5, modal.count - 1) : 5;
        const delta = key.upArrow ? -1 : key.downArrow ? 1 : key.pageUp ? -page : key.pageDown ? page : key.home ? -maxSel : maxSel;
        setSelection(old => clamp(clamp(old, 0, maxSel) + delta, 0, maxSel));
      } else if (panel.search && modal) {
        // Typing '@' again at the empty root of the file picker inserts a literal '@' and closes the picker.
        if (menu?.kind === 'files' && !query.text && !menu.folder && input === '@' && !key.ctrl && !key.meta) {
          closeMenu();
          historyIndex.current = -1;
          setValue(old => insert(old, '@'));
          return;
        }
        const next = edit(query, input, key, modal.bodyWidth - 2);
        setQuery(next);
        if (next.text !== query.text) setSelection(0);
      }
      return;
    }

    if (key.ctrl && (key.upArrow || key.downArrow) && !find) {
      const questions = content.flatMap((row, i) => row.bubble && !content[i - 1]?.bubble ? [i] : []);
      const index = key.upArrow ? questions.findLast(i => i < top) : questions.find(i => i > top);
      setOffset(index === undefined ? (key.upArrow ? 0 : undefined) : normalizeOffset(Math.min(index, bottom), bottom));
      return;
    }
    if (key.ctrl && input.toLowerCase() === 'f') {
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
        const next = edit(find, input, key, findWidth);
        setFind(next);
        if (next.text !== find.text) setMatchIndex(0);
      }
      return;
    }

    // Inline @file mention autocomplete handling
    if (mentionOpen) {
      if (key.escape) {
        setDismissedMentionStart(mention?.start);
        return;
      }
      if (key.upArrow || key.downArrow) {
        setMentionSelection(old => (clamp(old, 0, mentionItems.length - 1) + (key.upArrow ? -1 : 1) + mentionItems.length) % mentionItems.length);
        return;
      }
      if (key.tab || (key.return && !key.shift && !key.meta)) {
        chooseMention(safeMentionSelection);
        return;
      }
    }

    // Inline slash autocomplete handling
    if (slashOpen) {
      if (key.escape) {
        setDismissedSlashStart(slash?.start);
        return;
      }
      if (key.upArrow || key.downArrow) {
        setSlashSelection(old => (clamp(old, 0, slashMatches.length - 1) + (key.upArrow ? -1 : 1) + slashMatches.length) % slashMatches.length);
        return;
      }
      if (key.tab) {
        chooseSlash(safeSlashSelection, true);
        return;
      }
      if (key.return && !key.shift && !key.meta) {
        chooseSlash(safeSlashSelection);
        return;
      }
    }

    if (key.escape || (key.ctrl && input === 'c')) {
      if (focus === 'subagents' && !key.ctrl) {
        closeSubagentPanel();
        return;
      }
      if (busy) stop();
      else if (key.ctrl) exit();
      else if (focus !== 'draft') setFocus('draft');
      else {
        const hasDraft = Boolean(value.text.trim());
        const hasUserTurn = items.some(item => item.kind === 'user');
        if (!hasDraft && !hasUserTurn) {
          lastEscapeAtRef.current = 0;
          return;
        }
        const now = Date.now();
        if (now - lastEscapeAtRef.current <= 450) {
          lastEscapeAtRef.current = 0;
          if (hasDraft) {
            pushBoundedHistory(historyRef.current, value.text);
            historyIndex.current = -1;
            setValue(draft());
            showFeedback('已清空草稿（按 ↑ 可恢复）');
          } else {
            openMenu('rewind');
          }
        } else {
          lastEscapeAtRef.current = now;
          showFeedback(hasDraft ? '再按一次 Esc 清空草稿' : '再按一次 Esc 打开 Rewind 检查点');
        }
      }
      return;
    }
    if (key.ctrl) {
      switch (input.toLowerCase()) {
        case 'a':
          // Preserve Emacs Ctrl+A (jump to line start) while editing non-empty draft text.
          if (focus !== 'draft' || !value.text.length) {
            toggleSubagentPanel();
            return;
          }
          break;
        case 'x': openExternalEditor(value.text); return;
        case ',': openMenu('settings'); return;
        case 'v': void pickAttachment('clipboard'); return;
        case 'g': manageAttachments(); return;
        case 'b': columns >= 90 ? setSidebarOpen(open => !open) : openMenu('sessions'); return;
        case 'k': openMenu('commands'); return;
        case 'l': openMenu('models'); return;
        case 'n': newSession(); return;
        case 'r': openMenu('sessions'); return;
        case 'p': quickCycleModel(); return;
        case 't': openMenu('levels'); return;
        case 'o': toggleAllExpand(); return;
      }
      if (key.end) {
        setOffset(undefined);
        return;
      }
    }

    // Shift+Tab cycles thinking level quickly (Codex / Claude Code ergonomics)
    if (key.tab && key.shift) {
      if (guardReady('切换推理级别')) void chat.cycleLevel();
      return;
    }
    if (key.tab) {
      if (focus === 'subagents') {
        setFocus('draft');
      } else if (focus === 'draft' && selectTool(0)) {
        setFocus('tools');
      } else {
        setFocus('draft');
      }
      return;
    }
    if (focus === 'subagents' && activeSubagentRun && subagentDockHeight > 0) {
      const multiPhase = activeSubagentRun.phases.length > 1;
      const safePhase = clamp(subagentPhaseIdx, 0, Math.max(0, activeSubagentRun.phases.length - 1));
      const phaseAgents = multiPhase ? (activeSubagentRun.phases[safePhase]?.agents ?? []) : activeSubagentRun.agents;
      const safeAgent = clamp(subagentAgentIdx, 0, Math.max(0, phaseAgents.length - 1));
      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        if (multiPhase && subagentCol === 'left') {
          const nextPhase = clamp(safePhase + delta, 0, Math.max(0, activeSubagentRun.phases.length - 1));
          setSubagentPhaseIdx(nextPhase);
          setSubagentAgentIdx(0);
        } else {
          setSubagentAgentIdx(clamp(safeAgent + delta, 0, Math.max(0, phaseAgents.length - 1)));
        }
      } else if (multiPhase && key.rightArrow) {
        setSubagentCol('right');
      } else if (multiPhase && key.leftArrow) {
        setSubagentCol('left');
      } else if (input === '[' && activeSubagentRunIndex > 0) {
        const prevRun = subagentRuns[activeSubagentRunIndex - 1]!;
        setSubagentRunId(prevRun.id);
        setSubagentPhaseIdx(0);
        setSubagentAgentIdx(0);
        setSubagentCol('left');
      } else if (input === ']' && activeSubagentRunIndex < subagentRuns.length - 1) {
        const nextRun = subagentRuns[activeSubagentRunIndex + 1]!;
        setSubagentRunId(nextRun.id);
        setSubagentPhaseIdx(0);
        setSubagentAgentIdx(0);
        setSubagentCol('left');
      } else if (key.return || input === ' ') {
        if (multiPhase && subagentCol === 'left' && phaseAgents.length > 1) {
          setSubagentCol('right');
        } else {
          const targetAgent = phaseAgents[safeAgent];
          if (targetAgent) {
            const pendingSup = targetAgent.runId ? pendingSupervisorByRun.get(targetAgent.runId) : undefined;
            if (pendingSup) openSupervisorDecision(pendingSup.requestId, pendingSup.agent);
            else inspectSubagent(targetAgent);
          }
        }
      } else if (input.toLowerCase() === 's') {
        const targetAgent = phaseAgents[safeAgent];
        if (targetAgent) {
          const ref = targetAgent.runId ? ` (id: "${targetAgent.runId}")` : '';
          setValue(draft(`请引导子代理 ${targetAgent.name}${ref}：`));
          setFocus('draft');
        }
      } else if (input.toLowerCase() === 'c') {
        const targetAgent = phaseAgents[safeAgent];
        const payload = targetAgent?.output || targetAgent?.error || targetAgent?.task || '';
        if (payload) copyText(payload, () => showFeedback(`已复制 ${targetAgent!.name} 输出`, 'success'));
        else showFeedback('该子代理暂无可复制的输出');
      } else if (input.toLowerCase() === 'o') {
        const targetAgent = phaseAgents[safeAgent];
        const filePath = targetAgent?.sessionFile || targetAgent?.transcriptPath;
        if (!filePath) showFeedback('该子代理暂无本地轨迹文件');
        else if (workspace) {
          void openInRex(workspace, filePath).catch(() => copyText(filePath, () => showFeedback('已复制轨迹路径', 'success')));
        } else {
          copyText(filePath, () => showFeedback('已复制轨迹路径 · ' + basename(filePath), 'success'));
        }
      } else if (input.toLowerCase() === 'x' && busy) {
        stop();
      } else if (input === '?') {
        openMenu('help');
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
      if (input === '?') openMenu('help');
      return;
    }

    // Prompt input history on Up/Down when at document top/bottom visual line of composer
    if (key.upArrow && editor.activeLine === 0 && historyRef.current.length > 0) {
      if (historyIndex.current === -1) {
        savedDraft.current = value;
        historyIndex.current = historyRef.current.length - 1;
        setValue(draft(historyRef.current[historyIndex.current] ?? ''));
      } else if (historyIndex.current > 0) {
        historyIndex.current--;
        setValue(draft(historyRef.current[historyIndex.current] ?? ''));
      }
      return;
    }
    if (key.downArrow && historyIndex.current >= 0 && editor.activeLine >= editor.lineCount - 1) {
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
    const next = edit(value, input, key, draftWidth);
    if (next.text !== value.text) historyIndex.current = -1;
    setValue(next);
  }

  useInput(keyInput);
  usePaste(text => {
    if (small) return;
    if (panel?.field) setField(old => insert(old, extension?.method === 'input' || menu?.kind === 'rename' ? oneLine(text) : text));
    else if (panel?.search) {
      setQuery(old => insert(old, oneLine(text)));
      setSelection(0);
    } else if (!panel && find) {
      setFind(insert(find, oneLine(text)));
      setMatchIndex(0);
    } else if (!panel && focus === 'draft') {
      const inShellMode = currentValue.current.text.trimStart().startsWith('!');
      if (inShellMode || !parseDraggedPaths(text)) {
        historyIndex.current = -1;
        setValue(old => pasteDraft(old, text));
        return;
      }
      const pasteSession = chat.snapshot().state?.sessionId;
      void resolvePastedPaths(text, chat.options.cwd).then(async resolved => {
        if (chat.snapshot().state?.sessionId !== pasteSession) return;
        if (!resolved) {
          historyIndex.current = -1;
          setValue(old => pasteDraft(old, text));
          return;
        }
        const notes: string[] = [];
        if (resolved.imagePaths.length > 0) {
          if (!pasteSession) {
            historyIndex.current = -1;
            setValue(old => pasteDraft(old, text));
            showFeedback('Pi 尚未就绪，图片暂以路径粘贴', 'input');
            return;
          }
          try {
            const added = await readAttachments(resolved.imagePaths);
            if (chat.snapshot().state?.sessionId !== pasteSession) return;
            if (added.length) {
              const existing = attachmentsRef.current.get(pasteSession) ?? [];
              const merged = mergeAttachments(existing, added, 'append', maxBytes);
              if (merged.overflow) {
                showFeedback('图片附件合计超过 16 MiB，未添加', 'warning');
              } else {
                const nextMap = setBoundedMap(attachmentsRef.current, pasteSession, merged.files, MAX_ATTACHMENT_SESSIONS);
                attachmentsRef.current = nextMap;
                setAttachments(nextMap);
                notes.push(`已挂载 ${added.length} 张图片 (${added.map(f => f.name).join(', ')})`);
              }
            }
          } catch (error) {
            if (chat.snapshot().state?.sessionId !== pasteSession) return;
            showFeedback('挂载图片失败 · ' + errorText(error), 'warning');
          }
        }
        const mentionTokens = resolved.mentions.map(rel => '@' + (/\s/.test(rel) ? JSON.stringify(rel) : rel));
        const inlineParts = [...mentionTokens, ...resolved.passthrough];
        if (inlineParts.length > 0) {
          if (chat.snapshot().state?.sessionId !== pasteSession) return;
          const joined = inlineParts.join(' ');
          historyIndex.current = -1;
          setValue(old => {
            const before = old.text.slice(0, old.cursor);
            const trail = old.text[old.cursor] === ' ' ? '' : ' ';
            // If the user already typed a trailing standalone '@' right before dropping a workspace file, replace it instead of producing '@ @path'.
            if (mentionTokens.length > 0 && /(?:^|[\s\p{Script=Han}，。！？、；：（）])@$/u.test(before)) {
              return replaceSlash(old, old.cursor - 1, joined + trail);
            }
            const lead = /\S$/.test(before) ? ' ' : '';
            return insert(old, lead + joined + trail);
          });
          if (mentionTokens.length > 0) {
            notes.push(`已转为引用 ${mentionTokens.slice(0, 3).join(' ')}${mentionTokens.length > 3 ? ` +${mentionTokens.length - 3}` : ''}`);
          }
        }
        if (notes.length > 0) showFeedback(notes.join(' · '), 'success');
      }).catch(() => {
        if (chat.snapshot().state?.sessionId !== pasteSession) return;
        historyIndex.current = -1;
        setValue(old => pasteDraft(old, text));
      });
    }
  });

  const terminalEvent = useEffectEvent((event: TerminalEvent) => {
    if (event.kind === 'scheme') {
      setPalette(applyScheme(event.scheme));
      return;
    }
    if (small) return;
    if (event.kind !== 'help' && event.kind !== 'settings' && event.kind !== 'wheel') {
      const point = clampDragPoint(event.x, event.y, layout, top);
      if (event.kind === 'click') {
        drag.current = undefined;
        setHighlight(undefined);
        if (!panel && !slashOpen && !mentionOpen && items.length && point.x >= 0 && point.x < layout.lane - 4
          && event.y >= layout.chatY && event.y < layout.chatY + layout.chatRows) {
          drag.current = {origin: point, screenOrigin: {x: event.x, y: event.y}, moved: false};
          return;
        }
      } else if (drag.current) {
        const {origin, screenOrigin} = drag.current;
        drag.current.moved ||= event.x !== screenOrigin.x || event.y !== screenOrigin.y;
        const span = range(origin, point);
        if (drag.current.moved) setHighlight(span);
        if (event.kind === 'release') {
          const moved = drag.current.moved;
          drag.current = undefined;
          if (!moved) pointer.press(event, 'main');
          else {
            const text = selectedText(content, layout.lane - 4, span);
            if (text) {
              copyText(text, () => setFeedback({text: '已复制选中内容', kind: 'success', quote: text}));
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
    } else if (event.kind === 'settings') {
      if (!extension) {
        if (menu?.kind === 'settings') closeMenu();
        else openMenu('settings');
      }
    } else if (event.kind === 'wheel') {
      if (panel) {
        const maxSel = modal?.maxSelect ?? Math.max(0, (panel.options?.length ?? 0) - 1);
        setSelection(old => clamp(clamp(old, 0, maxSel) + event.delta, 0, maxSel));
      } else if (slashOpen) {
        setSlashSelection(old => clamp(clamp(old, 0, slashMatches.length - 1) + event.delta, 0, slashMatches.length - 1));
      } else if (mentionOpen) {
        setMentionSelection(old => clamp(clamp(old, 0, mentionItems.length - 1) + event.delta, 0, mentionItems.length - 1));
      } else if (layout.sidebarWidth > 0 && event.x < layout.sidebarWidth) {
        setSidebarOffset(old => clamp(Math.min(old, sideMax) + event.delta, 0, sideMax));
      } else if (!(find && currentMatch)) {
        scroll(event.delta);
      }
    } else if (event.kind === 'click') {
      if (panel) {
        const hit = pointer.press(event, 'dialog');
        if (!hit && !extension) closeMenu();
      } else if (slashOpen) {
        const hit = pointer.press(event, 'main', LAYER.popup);
        if (!hit) setDismissedSlashStart(slash?.start);
      } else if (mentionOpen) {
        const hit = pointer.press(event, 'main', LAYER.popup);
        if (!hit) setDismissedMentionStart(mention?.start);
      } else {
        pointer.press(event, 'main');
      }
    }
  });

  // Trackpad gestures can drift across cells without changing the scroll target.
  const wheelRegion = useEffectEvent((x: number) =>
    panel || slashOpen || mentionOpen ? 'menu' : x < layout.sidebarWidth ? 'sidebar' : 'chat');
  useEffect(() => {
    const unsubscribe = terminal.listen(terminalEvent, wheelRegion);
    if (process.stdout.isTTY) process.stdout.write(schemeOn);
    return () => {
      if (process.stdout.isTTY) process.stdout.write(schemeOff);
      unsubscribe();
    };
  }, [terminal]);

  // Stable callback bridge so React.memo subtrees (Composer, Sidebar, DialogPanel, SlashPopup, Toast) skip unrelated re-renders.
  const callbacks = {
    onRowAction,
    insertQuote,
    onEdit: ({x, y}: Point) => {
      setFocus('draft');
      setValue(editor.clicked(Math.max(0, x - 3), y));
    },
    onBranch: () => openMenu('branches'),
    onModel: () => openMenu('models'),
    onThinking: () => openMenu('levels'),
    onManage: manageAttachments,
    onContext: () => openMenu('context'),
    onStop: stop,
    onSubagents: () => openSubagentPanel(undefined, true),
    onFocusSubagents: () => setFocus('subagents'),
    onCloseSubagents: closeSubagentPanel,
    onSelectSubagentPhase: (index: number) => {
      setSubagentCol('left');
      setSubagentPhaseIdx(index);
      setSubagentAgentIdx(0);
    },
    onSelectSubagentAgent: (index: number) => {
      if (activeSubagentRun && activeSubagentRun.phases.length > 1) setSubagentCol('right');
      setSubagentAgentIdx(index);
    },
    onInspectSubagent: inspectSubagent,
    onPrevSubagentRun: () => {
      if (activeSubagentRunIndex > 0) {
        setSubagentRunId(subagentRuns[activeSubagentRunIndex - 1]!.id);
        setSubagentPhaseIdx(0);
        setSubagentAgentIdx(0);
        setSubagentCol('left');
      }
    },
    onNextSubagentRun: () => {
      if (activeSubagentRunIndex < subagentRuns.length - 1) {
        setSubagentRunId(subagentRuns[activeSubagentRunIndex + 1]!.id);
        setSubagentPhaseIdx(0);
        setSubagentAgentIdx(0);
        setSubagentCol('left');
      }
    },
    onToggleTodos: () => setTodoExpanded(open => !open),
    onCloseFind: () => setFind(undefined),
    onQueue: () => openMenu('queue'),
    onLatest: () => setOffset(undefined),
    onSearchSessions: () => openMenu('sessions'),
    onChangelog: () => openMenu('changelog'),
    onWorktree: () => openMenu('worktreeAdd'),
    onQuit: () => exit(),
    onToggleSidebar: () => columns >= 90 ? setSidebarOpen(open => !open) : openMenu('sessions'),
    onProject: () => void pickWorkspace(),
    onArchive: () => openMenu('archive'),
    onActions: () => openMenu('actions'),
    onNew: newSession,
    onCollapse: () => setSidebarOpen(false),
    onSelectSession: (session: Session) => {
      if (session.id === sessionId) showFeedback('已在当前会话');
      else if (session.path && guardReady('切换会话')) void chat.switchSession(session.path);
      setFocus('draft');
    },
    onChooseSlash: (index: number) => chooseSlash(index),
    onChooseMention: (index: number) => chooseMention(index),
    onCloseMenu: closeMenu,
    onChooseMenu: choose,
    onSearchClick: ({x}: Point) => {
      if (panelSearchView && modal) setQuery(panelSearchView.clicked(Math.max(0, x - 2), 0));
    },
    onFieldClick: ({x, y}: Point) => {
      if (panelFieldView && modal) setField(panelFieldView.clicked(Math.max(0, x), y));
    },
  };
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const ui = useMemo(() => ({
    onRowAction: (row: ChatRow, action: RowAction, x?: number) => callbacksRef.current.onRowAction(row, action, x),
    insertQuote: (text: string) => callbacksRef.current.insertQuote(text),
    onEdit: (pt: Point) => callbacksRef.current.onEdit(pt),
    onBranch: () => callbacksRef.current.onBranch(),
    onModel: () => callbacksRef.current.onModel(),
    onThinking: () => callbacksRef.current.onThinking(),
    onManage: () => callbacksRef.current.onManage(),
    onContext: () => callbacksRef.current.onContext(),
    onStop: () => callbacksRef.current.onStop(),
    onSubagents: () => callbacksRef.current.onSubagents(),
    onFocusSubagents: () => callbacksRef.current.onFocusSubagents(),
    onCloseSubagents: () => callbacksRef.current.onCloseSubagents(),
    onSelectSubagentPhase: (index: number) => callbacksRef.current.onSelectSubagentPhase(index),
    onSelectSubagentAgent: (index: number) => callbacksRef.current.onSelectSubagentAgent(index),
    onInspectSubagent: (agent: SubagentAgent) => callbacksRef.current.onInspectSubagent(agent),
    onPrevSubagentRun: () => callbacksRef.current.onPrevSubagentRun(),
    onNextSubagentRun: () => callbacksRef.current.onNextSubagentRun(),
    onToggleTodos: () => callbacksRef.current.onToggleTodos(),
    onCloseFind: () => callbacksRef.current.onCloseFind(),
    onQueue: () => callbacksRef.current.onQueue(),
    onLatest: () => callbacksRef.current.onLatest(),
    onSearchSessions: () => callbacksRef.current.onSearchSessions(),
    onChangelog: () => callbacksRef.current.onChangelog(),
    onWorktree: () => callbacksRef.current.onWorktree(),
    onQuit: () => callbacksRef.current.onQuit(),
    onToggleSidebar: () => callbacksRef.current.onToggleSidebar(),
    onProject: () => callbacksRef.current.onProject(),
    onArchive: () => callbacksRef.current.onArchive(),
    onActions: () => callbacksRef.current.onActions(),
    onNew: () => callbacksRef.current.onNew(),
    onCollapse: () => callbacksRef.current.onCollapse(),
    onSelectSession: (session: Session) => callbacksRef.current.onSelectSession(session),
    onChooseSlash: (index: number) => callbacksRef.current.onChooseSlash(index),
    onChooseMention: (index: number) => callbacksRef.current.onChooseMention(index),
    onCloseMenu: () => callbacksRef.current.onCloseMenu(),
    onChooseMenu: (index: number) => callbacksRef.current.onChooseMenu(index),
    onSearchClick: (pt: Point) => callbacksRef.current.onSearchClick(pt),
    onFieldClick: (pt: Point) => callbacksRef.current.onFieldClick(pt),
  }), []);

  const rawOverlay = modal
    ?? (slashOpen ? slashBounds(layout, slashMatches.length)
      : mentionOpen ? slashBounds(layout, mentionItems.length) : undefined);
  const overlayRect = useMemo(
    () => rawOverlay ? {x: rawOverlay.x, y: rawOverlay.y, width: rawOverlay.width, height: rawOverlay.height} : undefined,
    [rawOverlay?.x, rawOverlay?.y, rawOverlay?.width, rawOverlay?.height],
  );
  const dividerText = useMemo(() => height > 2 ? '│\n'.repeat(height - 3) + '│' : '', [height]);

  if (small) return <Text color={color.secondary}>请放大窗格 · Ctrl+Q 退出</Text>;

  const w = layout.lane;
  const toast = feedback?.kind !== 'input' ? feedback : undefined;
  const switching = state.phase === 'switching';
  const offline = state.phase === 'offline';
  const inputWarning = feedback?.kind === 'input' ? feedback.text : '';
  const statusIsLiveActivity = Boolean(animating && !nativeSelect && !inputWarning && state.activity);
  const statusText = offline ? 'Pi 已断开 · Ctrl+Q 退出'
    : nativeSelect ? '原生选择模式 · Ctrl+Y 恢复鼠标操作'
    : inputWarning || (ready ? state.activity : '');
  const statusTone = offline ? color.error : inputWarning ? color.warning : color.muted;
  const queueBadge = state.queuedCount > 0 ? `队列 ${state.queuedCount}` : '';
  const subagentBadge = (() => {
    if (subagentDockHeight > 0 || !activeSubagentRun) return '';
    if (!isOrchestratedPanelRun(activeSubagentRun) && activeSubagentRun.status !== 'running') return '';
    const counts = runCounts(activeSubagentRun);
    const finished = counts.done + counts.failed + counts.stopped;
    return `子代理 ${finished}/${counts.total}` + (counts.delivered ? ` · ${counts.delivered} 已投递` : '');
  })();
  const showStop = busy && state.phase !== 'stopping';
  const showLatest = top < bottom && (!showStop || !queueBadge || w >= 40);

  const hasExpandableSteps = useMemo(() => items.some(i => i.kind === 'tool' || i.kind === 'thinking'), [items]);
  const guide = showLatest ? GUIDE_LATEST
    : focus === 'tools' ? GUIDE_TOOLS
    : activeSubagentRun && !value.text && focus === 'draft' ? GUIDE_SUBAGENTS
    : !items.length ? GUIDE_EMPTY
    : ready && hasExpandableSteps ? GUIDE_EXPAND
    : GUIDE_DEFAULT;
  const idleHints = ready && (!value.text || focus === 'tools') && !modal ? guide : undefined;

  function retry(turn: number) {
    if (!guardReady('重试')) return;
    showOptions('retry', [
      {label: '取消', action: () => {}},
      {label: '分叉并重新发送', action: () => void chat.revisit(turn, true)},
    ], '用当前模型重发，保留原会话。文件修改不会撤销，命令和工具可能再次执行。');
  }

  async function onRowAction(row: ChatRow, action: RowAction, x = 0) {
    if (action === 'copy') {
      const id = row.code?.id ?? items[row.anchor ?? -1]?.id;
      copyText(row.code?.source ?? row.copy ?? '', () => {
        if (id) setCheck({id, action: 'copy'});
      });
    } else if (action === 'fork') {
      const turn = row.forkTurn;
      if (turn === undefined || !guardReady('分叉会话')) return;
      if (!await chat.forkFromTurn(turn)) return;
      // Loading a fork rebuilds the transcript with new message IDs.
      const item = chat.snapshot().items.findLast(i => i.kind === 'assistant' && i.reply?.turnIndex === turn);
      if (item) setCheck({id: item.id, action: 'fork'});
    } else if (action === 'info') {
      if (row.bubble) {
        const turn = row.bubble.turn;
        const item = items[row.anchor ?? -1];
        if (item?.kind !== 'user') return;
        const options: Choice[] = [
          {label: '复制', action: () => copyText(item.text, () => showFeedback('已复制消息', 'success'))},
        ];
        if (ready && !item.localOnly) options.unshift({label: '编辑', detail: '分叉并编辑', action: () => void chat.revisit(turn, false)});
        if (!item.localOnly && item.failed) options.unshift({label: '重试', action: () => retry(turn)});
        if (!item.localOnly && item.text.includes('[图片]') && item.id !== 'pending-prompt') {
          options.push({label: '预览图片', action: () => {
            const reqId = ++serial.current;
            const reqSession = chat.snapshot().state?.sessionId;
            void chat.forkMessages().then(messages => {
              if (serial.current !== reqId || chat.snapshot().state?.sessionId !== reqSession) return;
              const pictures = recoverPrompt(messages[turn]?.content).files.filter(f => 'image' in f);
              if (!pictures.length) return showFeedback('没有可预览的图片');
              if (pictures.length === 1) return previewImage(pictures[0]!);
              showOptions('message', pictures.map(file => ({
                label: file.name, action: () => void previewImage(file).catch(e => showFeedback(errorText(e), 'warning')),
              })));
            }).catch(e => {
              if (serial.current === reqId) showFeedback(errorText(e), 'warning');
            });
          }});
        }
        return showOptions('message', options);
      }
      if (row.forkBanner && state.forkOrigin) {
        const parentPath = state.forkOrigin.parent;
        const parentSession = sessions.find(s => s.path === parentPath);
        const options: Choice[] = [{
          label: parentSession?.title || basename(parentPath),
          detail: '原会话',
          action: () => { if (guardReady('切换会话')) void chat.switchSession(parentPath); },
        }];
        return showOptions('related', options);
      }
      if (row.code) {
        setCodeOffset(0);
        const subtitle = (row.code.language || 'text') + ' · ' + row.code.lines + ' 行';
        return showOptions('code', row.code.source.split('\n').map(label => ({label})), subtitle);
      }
    } else if (action === 'press') {
      if (row.supervisor && !row.supervisor.resolved) {
        return openSupervisorDecision(row.supervisor.requestId, row.supervisor.agent);
      }
      if (row.turnFiles?.length) return reviewTurn(row);
      if (row.subagentAgentId && row.subagentRunId) {
        const run = subagentRuns.find(r => r.id === row.subagentRunId);
        const agent = run?.agents.find(a => a.id === row.subagentAgentId);
        if (agent) return inspectSubagent(agent);
      }
      if (row.tool) {
        setToolFocus(row.tool);
        return toggleTool(row.tool);
      }
      const target = targetAt(row.text, x - (row.marker ? 3 : 0));
      if (!target) return;
      const opening = /^https?:/.test(target)
        ? workspace ? openInRex(workspace, target) : undefined
        : openProjectFile(chat.options.cwd, target);
      if (opening) void opening.catch(() => showFeedback('无法打开 ' + target, 'warning'));
    }
  }

  // Keep a clear gutter around dialogs. Never paint message styles or graphics under them.
  const dialogBottom = modal ? modal.y + modal.height : 0;
  const hideDock = Boolean(modal && dialogBottom > layout.dockY);
  const hideComposer = dialogBottom > layout.formY;
  const showWelcome = layout.chatRows >= 4 && !items.length && !state.forkOrigin && !value.text && !files.length
    && !panel && !slashOpen && !mentionOpen && !find && !busy && !switching;
  const scrollPercent = showLatest && bottom > 0 ? Math.round((top / bottom) * 100) : undefined;
  const bottomPad = height - 1 - layout.footerY;
  const selectionSpan = highlight ?? currentMatch;
  const focusedTool = focus === 'tools' ? toolFocus : undefined;

  return <PointerContext.Provider value={pointer}>
    <Box width={columns} height={height}>
      {layout.sidebarWidth > 0 && <>
        <Sidebar width={layout.sidebarWidth} height={height} topPad={layout.chatY}
          lines={sideLines} onSearch={ui.onSearchSessions} onArchive={ui.onArchive}
          onActions={ui.onActions} activeId={sessionId} offset={sidebarOffset}
          ready={ready} theme={palette}
          onNew={ui.onNew} onCollapse={ui.onCollapse} onSelect={ui.onSelectSession}/>
        <Box width={1} height={height - 2} marginY={1}>
          <Text color={color.line}>{dividerText}</Text>
        </Box>
      </>}
      <IconOverlay.Provider value={overlayRect}>
        <Box width={w} height={height} marginLeft={layout.laneLeft - layout.mainLeft} flexDirection="column">
          {layout.chatY > 0 && <Row width={w}/>}
          <ChatViewport width={w} chatY={layout.chatY} chatRows={layout.chatRows} laneLeft={layout.laneLeft}
            content={content} top={top} items={items} check={check} selectionSpan={selectionSpan}
            focusedTool={focusedTool} ready={ready} theme={palette}
            showWelcome={showWelcome} hasModal={Boolean(modal)} overlayRect={overlayRect}
            onAction={ui.onRowAction} onModel={ui.onModel} onResume={ui.onSearchSessions}
            project={project + (state.branch ? ' · ' + state.branch.name : '')} recent={recent}
            onWorktree={state.branch && ready ? ui.onWorktree : undefined} onSelect={ui.onSelectSession}
            onChangelog={ui.onChangelog} onQuit={ui.onQuit}/>
          {layout.dockHeight > 0 && (
            hideDock
              ? <Box width={w} height={layout.dockHeight} flexShrink={0}/>
              : <Box width={w} height={layout.dockHeight} flexDirection="column" flexShrink={0}>
                {subagentDockHeight > 0 && activeSubagentRun && <SubagentPanel
                  run={activeSubagentRun}
                  runIndex={activeSubagentRunIndex}
                  runCount={subagentRuns.length}
                  width={w}
                  maxHeight={subagentDockHeight}
                  focused={focus === 'subagents' && !panel}
                  column={subagentCol}
                  selectedPhase={subagentPhaseIdx}
                  selectedAgent={subagentAgentIdx}
                  busy={busy}
                  pendingSupervisorRunIds={pendingSupervisorRunIds}
                  theme={palette}
                  onFocus={ui.onFocusSubagents}
                  onClose={ui.onCloseSubagents}
                  onSelectPhase={ui.onSelectSubagentPhase}
                  onSelectAgent={ui.onSelectSubagentAgent}
                  onInspectAgent={ui.onInspectSubagent}
                  onPrevRun={ui.onPrevSubagentRun}
                  onNextRun={ui.onNextSubagentRun}/>}
                {showTodoDock && turnTodos && <TodoDock summary={turnTodos} width={w} expanded={todoExpanded} theme={palette} onToggle={ui.onToggleTodos}/>}
                {showWidgetDock && <ExtensionWidgets widgets={aboveWidgets} width={w} theme={palette}/>}
              </Box>
          )}
          <StatusBar width={w} hidden={Boolean(modal)} find={Boolean(find && findView)} findRow={findView?.rows[0]}
            matchCount={matches.length} matchIndex={matchIndex}
            toast={toast} statusIsLiveActivity={statusIsLiveActivity} activity={state.activity}
            startedAt={state.turnStartedAt} streamChars={liveStreamChars} showRate={!hasRunningTool} animating={animating}
            statusText={statusText} idleHints={idleHints} statusTone={statusTone}
            subagentBadge={subagentBadge} queueBadge={queueBadge} showLatest={showLatest} scrollPercent={scrollPercent} showStop={showStop} theme={palette}
            onCloseFind={ui.onCloseFind} onInsertQuote={ui.insertQuote} onSubagents={ui.onSubagents} onQueue={ui.onQueue}
            onLatest={ui.onLatest} onStop={ui.onStop}/>
          {hideComposer
            ? <Box width={w} height={layout.formHeight} flexShrink={0}/>
            : <Composer layout={layout} value={value.text} view={editor}
              model={model} thinking={thinking}
              busy={busy} canGuide={state.canGuide} stopping={state.phase === 'stopping'} ready={ready}
              offline={offline} focused={focus === 'draft' && !panel} planMode={planMode} theme={palette}
              onEdit={ui.onEdit} onModel={ui.onModel} onThinking={ui.onThinking}
              filenames={filenames} onManage={ui.onManage}/>}
          <Row width={w}/>
          <FooterBar mode={uiSettings.statusLine} cost={state.stats?.cost} width={w} sidebarOpen={Boolean(layout.sidebarWidth)} cwd={chat.options.cwd}
            branch={state.branch} git={state.git} ctxGauge={ctxGauge} hasWorkspace={Boolean(workspace)}
            theme={palette} onToggleSidebar={ui.onToggleSidebar} onBranch={ui.onBranch}
            onProject={ui.onProject} onContext={ui.onContext} onActions={ui.onActions}/>
          {bottomPad > 0 && <Row width={w}/>}
        </Box>
      </IconOverlay.Provider>
      {slashOpen && <SlashPopup layout={layout} items={slashMatches} selected={safeSlashSelection} theme={palette} onChoose={ui.onChooseSlash}/>}
      {mentionOpen && <SlashPopup layout={layout} items={mentionItems} selected={safeMentionSelection} theme={palette} onChoose={ui.onChooseMention}/>}
      {modal && panel && <DialogPanel panel={panel} selected={safeSelection} metrics={modal}
        fieldView={panelFieldView} searchView={panelSearchView} theme={palette}
        onNavigate={setSelection} onClose={ui.onCloseMenu} onChoose={ui.onChooseMenu} onSearch={ui.onSearchClick} onField={ui.onFieldClick}/>}
    </Box>
  </PointerContext.Provider>;
}
