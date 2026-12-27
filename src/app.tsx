import {Jobs, type Job} from './jobs.js';
import {
  sessionRows,
  sessionTabs,
  diffLabels,
  diffTabs,
  tabs,
  collaborationRows, collaborationDetail, agentRows,
  toolRows,
  toolTabs,
  promptRows,
} from './workbench.js';
import {controlLetters,defaultControls,defaultKeys, shortcutNames, type Shortcut} from './shortcuts.js';
import {commandChoices, matchingSlashItems, slashItems} from './command-palette.js';
import type {PeerListener, PeerPolicy, PeerScope} from './peer-listener.js';
import {languageChoices, settingsMenu, policyLabels, showPeerMenu} from './settings-menu.js';
import {tr} from './locale.js';
import {Box, Text, useApp, useCursor, useInput, usePaste, useWindowSize, type Key} from 'ink';
import {basename, dirname} from 'node:path';
import {useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';

import {
  buildMentionCandidates, BUILTIN_COMMANDS, chatActivity, clamp,
  clampDragPoint, extensionChoices, flattenSessionTree, helpChoices, isBuiltinOrBash, isPeerOnlyMentionContext,
  MAX_ATTACHMENT_SESSIONS, MAX_CACHED_SESSIONS, MENU_NAMES, mergeAttachments, normalizeOffset,
  pushBoundedHistory, reflowOffset, resolveOutlinePreviewOffset, SEARCH_LABELS, setBounded, setBoundedMap, splitCommand, type Menu, type MenuKind,
} from './app-helpers.js';
import {pickNativeAttachments, maxBytes, previewImage, readAttachments, recoverPrompt, tools as attachmentTools, type Picture} from './attachments.js';
import type {Chat} from './chat.js';
import {usePendingQueue} from './use-pending-queue.js';
import {
  createEditorLayout, draft, edit, editorView, insert, mentionAtCursor,
  pasteDraft, recordDraftChange, replaceSlash, slashAtCursor,
  prependDraft, selectAll, selectionRange, type Draft,
} from './editor.js';
import {diffPage, gitDiffIndex, listWorktrees} from './git.js';
import {inlineImages} from './image-layer.js';
import {PictureStrip, PictureViewer} from './pictures.js';
import {IconOverlay, type IconName} from './icons.js';
import {buildPlanPrompt, collectEnvironmentChoices, contextBreakdown, conversationOutline, extractTurnTodos, latestTurnAssistantText, rewindCheckpoints, streamOutputChars, type TodoSummary} from './inspector.js';
import {renderMarkdown} from './markdown.js';
import {
  CHANGELOG, Composer, DialogPanel, ExtensionWidgets, extensionWidgetsHeight, measurePanel, modalDragSurface,
  TodoDock, todoDockHeight, slashBounds, SlashPopup, type Choice, type ChoicePanel, type SlashItem,
} from './panels.js';
import {dispatchCompletion, dispatchControl, routeKey} from './keyboard.js';
import {canExecute, executeBuiltin} from './command-executor.js';
import {handoffCommand, peerChoices} from './peer-menu.js';
import {createPeerReader, type PeerInfo} from './peer-bus.js';
import {LAYER, Pointer, PointerContext, type Point} from './pointer.js';
import {referencePreview, matchPaths, searchPaths, openProjectFile, projectFilePath, parseDraggedPaths, projectEntries, projectFiles, resolvePastedPaths, targetAt} from './references.js';
import {findMatches, modalSelectedText, modalTextEndpoint, range, selectedText, type Range} from './selection.js';
import {readLocal, searchHistory, type Session} from './sessions.js';
import {useDialogState, useDialogController} from './use-dialog.js';
import {findModelMatch, modelKey, readUiSettings, recordRecentModel, writeUiSettingsAsync, type UiSettings} from './settings.js';
import {changeStats, turnPreviews} from './turn-changes.js';
import {SubagentPanel, subagentPanelLayout} from './subagent-panel.js';
import {useSubagentPanel} from './use-subagent-panel.js';
import {agentStatusLabels, workflowResult} from './subagent-presentation.js';
import {
  aggregateSubagentUsage, findSubagentRun, formatAgentModalLines, indexSubagents, isOrchestratedPanelRun, readSubagentTrace, runCounts,
  type SubagentAgent,
} from './subagents.js';
import {
  copyToClipboard, editInExternalEditor, mouseOff, mouseOn, notifyTerminal, schemeOff, schemeOn,
  type TerminalEvent, type TerminalInput,
} from './terminal.js';
import {cleanText, errorText, hasSelectedModel, modelName, oneLine, shortTokens, thinkingName, userText, widthOf, wrap} from './text.js';
import {applyScheme, applyThemePreset, THEME_PRESETS, type ThemePreset} from './theme.js';
import {titleOf, type Item} from './transcript.js';
import {writeLocalAsync} from './use-drafts.js';
import {useSessionEditor} from './use-session-editor.js';
import {
  type ChatRow, createChatLayout, color, contextDetails, contextGauge,
  type Feedback, laneWidth, layoutFor, Row, usageSummary,
} from './views.js';
import {openInRex, openWorkspace, rexContext, splitWorkspace} from './workspace.js';

import {ChatViewport, FooterBar, StatusBar, diffChoices, footerMetrics, footerWidth, type RowAction} from './chat-viewport.js';
export {footerMetrics} from './chat-viewport.js';

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const GUIDE_LATEST = [tr('Ctrl+End 回到最新', 'Ctrl+End Latest'), 'Ctrl+End'] as const;
const GUIDE_TOOLS = [tr('↑↓ 选择 · Enter 查看 · Esc 返回', '↑↓ Select · Enter View · Esc Back'), tr('Enter 查看 · Esc 返回', 'Enter View · Esc Back')] as const;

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


const noPaths: string[] = [];
function usePathMatches(paths:string[], query:string | undefined, priority:string[]) {
  const request = useMemo(()=>query === undefined || paths.length < 12000 ? undefined : {paths,query,priority},[paths,query,priority]);
  const [result,setResult] = useState<{request:typeof request; paths:string[]}>();
  useEffect(()=>{
    if (!request) return;
    const controller = new AbortController();
    void searchPaths(request.paths,request.query,request.priority,controller.signal).then(matches=>{
      if (!controller.signal.aborted) setResult({request,paths:matches});
    });
    return ()=>controller.abort();
  },[request]);
  return useMemo(()=>{
    if (query === undefined) return noPaths;
    if (request) return result?.request === request ? result.paths : noPaths;
    return matchPaths(paths,query,priority);
  },[paths,query,priority,request,result]);
}

// Reset transient UI on a change of identity, even if the reset callback changes every render.
function useResetOnChange(keys: readonly unknown[], reset: () => void) {
  const previous = useRef(keys);
  useEffect(() => {
    const changed = keys.length !== previous.current.length || keys.some((key, i) => !Object.is(previous.current[i], key));
    previous.current = keys;
    if (changed) reset();
  });
}

export function App({chat, terminal, listener, onBindPeerNotice, onRedraw}: {
  chat: Chat;
  terminal: TerminalInput;
  listener: PeerListener;
  onBindPeerNotice?: (fn: (note: string) => void) => void;
  onRedraw?: () => void;
}) {
  const [{server: peerServer, status: listenStatus, policy, temporary}, setListener] = useState(listener.snapshot);
  const peerIntro = useRef(!listener.override && (listener.initial.firstRun || listener.initial.invalid));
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
  const [modalHighlight, setModalHighlight] = useState<Range>();
  const modalDragRef = useRef<{origin: Point; screenOrigin: Point; moved: boolean} | undefined>(undefined);
  const drag = useRef<{origin: Point; screenOrigin: Point; moved: boolean} | undefined>(undefined);
  const draftDrag = useRef<{
    view: ReturnType<typeof editorView>; anchor: number; text: string; origin: Point;
    top: number; moved: boolean; pointer: Point; timer?: ReturnType<typeof setInterval>;
  } | undefined>(undefined);
  const [nativeSelect, setNativeSelect] = useState(false);
  const [workspace] = useState(() => rexContext());
  const [expandedReply, setExpandedReply] = useState<ChatRow['reply']>();
  const [check, setCheck] = useState<{id: string; action: IconName}>();
  useEffect(() => {
    if (!check) return;
    const timer = setTimeout(() => setCheck(undefined), 1500);
    return () => clearTimeout(timer);
  }, [check]);
  const [uiSettings, setUiSettings] = useState<UiSettings>(() => readUiSettings());
  const [palette, setPalette] = useState(() => applyThemePreset(uiSettings.theme));
  const [showImages] = useState(() => inlineImages());
  const [preview, setPreview] = useState<Picture>();
  const [previewError, setPreviewError] = useState<string>();
  const [planMode, updatePlan] = useState(false);
  function setPlanMode(on: boolean) {
    chat.planning = on;
    updatePlan(on);
  }
  const [todoExpanded, setTodoExpanded] = useState(false);
  const pendingPlanReviewRef = useRef(false);
  const [feedback, setFeedback] = useState<Feedback>();
  const showFeedback = useCallback((text: string, kind: Feedback['kind'] = 'info') => {
    setFeedback({text, kind});
  }, []);
  const clearFeedback = useCallback(() => setFeedback(undefined), []);
  const guardReady = useCallback((action: string): boolean => {
    const phase = chat.snapshot().phase;
    if (phase === 'ready') {
      clearFeedback();
      return true;
    }
    showFeedback(phase === 'working' || phase === 'stopping'
      ? tr('这轮结束后可以', 'After this turn you can ') + action
      : phase === 'offline' ? tr('Pi 已断开 · Ctrl+R 重试 · Ctrl+Q 退出', 'Pi disconnected · Ctrl+R Retry · Ctrl+Q Quit') : tr('请稍候 · Pi 正在准备', 'Pi is starting…'));
    return false;
  }, [chat, clearFeedback, showFeedback]);
  const changeArchive = useCallback(async (id: string, archived: boolean) => {
    try {
      await chat.setArchived(id, archived);
    } catch (error) {
      showFeedback(tr('无法更新归档 · ', 'Archive update failed · ') + errorText(error), 'warning');
    }
  }, [chat, showFeedback]);

  const sessionEditor = useSessionEditor(chat, state, showFeedback, onSessionSwitch);
  const {value, setValue, currentValue, draftHistoryRef, historyRef, historyIndex, setAttachments,
    attachmentsRef, attachmentKey, liveFileKey, fileKey, files, firstQuestion, hasConversation,
    startupSend, setStartupSend, restoreRejected, clearDraftOrRestoreStash} = sessionEditor;
  const picking = useRef(false);
  const resolvingPastes = useRef(0);
  const [focus, setFocus] = useState<'draft' | 'tools' | 'subagents'>('draft');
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
  const [offset, setOffset] = useState<number>();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [toolFocus, setToolFocus] = useState<string>();
  const dialog = useDialogState();
  const {menu, setMenu, selection, setSelection, codeOffset, setCodeOffset, query, setQuery, field, setField,
    serial, outlineRestoreRef, showOptions, menuError} = dialog;
  const [historyHits, setHistoryHits] = useState<{filter: string; kind: MenuKind; archived: boolean; ids: Set<string>; snippets: Map<string,{id?: string; snippet:string}>}>();
  const [paths, setPaths] = useState<string[]>([]);
  const [slashSelection, setSlashSelection] = useState(0);
  const [dismissedSlashStart, setDismissedSlashStart] = useState<number>();
  const [mentionSelection, setMentionSelection] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number>();
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionPeers, setMentionPeers] = useState<PeerInfo[]>([]);
  const mentionFilesLoadedAt = useRef(0);
  const readPeers = useMemo(() => createPeerReader(peerServer?.id), [peerServer]);

  const positions = useRef(new Map<string, number>());


  const ready = state.phase === 'ready';
  const busy = state.phase === 'working' || state.phase === 'stopping';
  const animating = busy || state.phase === 'connecting' || state.phase === 'switching';

  const items = useMemo<Item[]>(() => state.pending
    ? [...state.items, {kind: 'user', id: 'pending-prompt', text: state.pending}]
    : state.items, [state.items, state.pending]);
  const activity = useMemo(() => chatActivity(items), [items]);
  const {pendingSupervisorByRun, latestUnresolvedSupervisor, hasActiveTool, lastToolIndex} = activity;
  const subagentRuns = useMemo(() => indexSubagents(items, state.asyncSubagents, lastToolIndex).runs,
    [items, state.asyncSubagents, lastToolIndex]);
  const agentPanel = useSubagentPanel(subagentRuns, uiSettings.autoOpenSubagents, focus, setFocus, showFeedback);
  const {openSubagentPanel, closeSubagentPanel, toggleSubagentPanel, subagentPanelOpen, subagentCol,
    subagentPhaseIdx, subagentAgentIdx, activeSubagentRunIndex, activeSubagentRun, latestMultiRun} = agentPanel;

  const pendingSupervisorRunIds = useMemo(
    () => pendingSupervisorByRun.size ? new Set(pendingSupervisorByRun.keys()) : EMPTY_STRING_SET,
    [pendingSupervisorByRun],
  );


  const draftWidth = Math.max(4, laneWidth(columns) - 6);
  const [layoutEditor] = useState(createEditorLayout);
  const fullEditor = useMemo(() => layoutEditor(value, draftWidth, 5), [layoutEditor, value, draftWidth]);
  const sessionId = state.state?.sessionId;
  const {localQueue, paused, setPaused, enqueue, queueActions, leaveSession, hasPending, clearLocalQueue} =
    usePendingQueue(chat, state, sessionEditor, Boolean(menu || state.dialog || planMode), showFeedback, showOptions);
  useLayoutEffect(() => {
    if (!peerServer) return;
    peerServer.isComposerBusy = () => Boolean(
      chat.planning || currentValue.current.text
      || (attachmentsRef.current.get(liveFileKey())?.length ?? 0)
      || picking.current,
    );
    return () => { peerServer.isComposerBusy = undefined; };
  }, [peerServer, chat, currentValue, attachmentsRef, liveFileKey]);
  const filenames = useMemo(() => files.map(file => file.name), [files]);
  const pictures = useMemo(() => files.filter((file): file is Picture => 'image' in file), [files]);
  const aboveWidgets = state.widgets;
  const widgetDockRows = extensionWidgetsHeight(aboveWidgets);
  const baseLayout = useMemo(
    () => layoutFor(columns, height, fullEditor.lineCount, files.length > 0, 0),
    [columns, height, fullEditor.lineCount, files.length],
  );
  const prevTodosRef = useRef<TodoSummary | undefined>(undefined);
  const turnTodos = useMemo(() => {
    const next = extractTurnTodos(items);
    if (sameTodoSummary(prevTodosRef.current, next)) return prevTodosRef.current;
    prevTodosRef.current = next;
    return next;
  }, [items]);
  const liveStreamChars = useMemo(() => busy ? streamOutputChars(items) : 0, [busy, items]);
  const hasRunningTool = busy && activity.hasRunningTool;
  const rawTodoRows = todoDockHeight(turnTodos, todoExpanded);
  const dockBudget = Math.max(0, baseLayout.chatRows - 4);
  const effectiveWidgetRows = widgetDockRows > 0 && widgetDockRows <= dockBudget ? widgetDockRows : 0;
  const effectiveTodoRows = rawTodoRows > 0 && rawTodoRows <= Math.max(0, dockBudget - effectiveWidgetRows) ? rawTodoRows : 0;
  const previewRows = showImages && pictures.length && dockBudget >= effectiveWidgetRows + effectiveTodoRows + 4 ? 4 : 0;
  const maxSubagentDock = Math.min(14, Math.max(0, dockBudget - effectiveWidgetRows - effectiveTodoRows - previewRows));
  const subagentDockRequested = subagentPanelOpen && activeSubagentRun && maxSubagentDock >= 8
    ? subagentPanelLayout(activeSubagentRun, baseLayout.lane, maxSubagentDock).totalHeight
    : 0;
  const requestedDock = subagentDockRequested + effectiveTodoRows + effectiveWidgetRows + previewRows;
  const layout = useMemo(
    () => requestedDock > 0
      ? layoutFor(columns, height, fullEditor.lineCount, files.length > 0, requestedDock)
      : baseLayout,
    [columns, height, fullEditor.lineCount, files.length, requestedDock, baseLayout],
  );
  const showWidgetDock = layout.dockHeight > 0 && effectiveWidgetRows > 0;
  const showTodoDock = layout.dockHeight > 0 && effectiveTodoRows > 0 && Boolean(turnTodos);
  const subagentDockHeight = layout.dockHeight > 0
    ? Math.max(0, layout.dockHeight - previewRows - (showWidgetDock ? effectiveWidgetRows : 0) - (showTodoDock ? effectiveTodoRows : 0))
    : 0;
  const small = columns < 32 || height < 10;
  const project = oneLine(basename(chat.options.cwd)) || '/';
  const peerName = listener.getName;
  const listenerFailed = tr('窗口监听失败，请检查配置及临时目录权限、路径长度', 'Listener failed. Check path length and Pi/temp directory permissions');
  const noListener = listenStatus === 'failed' ? listenerFailed : tr('已关闭本窗口监听', 'Incoming tasks off');
  const savedName = useMemo(() => state.sessions.find(s => s.id === sessionId)?.customName, [state.sessions, sessionId]);
  const namedSession = oneLine(state.state?.sessionName ?? '') || savedName;
  const sessionTitle = useMemo(() => namedSession || titleOf(firstQuestion ? [firstQuestion] : []), [namedSession, firstQuestion]);
  const sessions = useMemo(() => {
    const list = state.sessions.map(session => session.id === sessionId ? {...session, title: sessionTitle} : session);
    if (sessionId && !list.some(session => session.id === sessionId)) {
      list.unshift({id: sessionId, title: sessionTitle, path: state.state?.sessionFile ?? '', modified: Date.now()});
    }
    return list;
  }, [sessionId, sessionTitle, state.sessions, state.state?.sessionFile]);
  const activeSession = useMemo(() => sessions.find(s => s.id === sessionId), [sessions, sessionId]);
  const activeModel = state.state?.model;
  const model = modelName(activeModel);
  const thinking = thinkingName(state.state?.thinkingLevel);
  const ctxGauge = useMemo(() => contextGauge({stats: state.stats}, palette), [state.stats, palette]);

  const searching = Boolean(find?.text.trim());
  const visibleExpanded = useMemo(() => searching ? new Set([...expanded, 'search:code']) : expanded, [searching, expanded]);
  const [layoutChat] = useState(createChatLayout);
  const content = useMemo(
    () => layoutChat(items, layout.lane - 4, visibleExpanded, undefined, activeModel, state.forkOrigin, state.modelNames, state.asyncSubagents, palette),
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

  useResetOnChange([sessionId, columns, height, menu, extension, nativeSelect], () => {
    drag.current = undefined;
    modalDragRef.current = undefined;
    setHighlight(undefined);
    setModalHighlight(undefined);
  });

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

  function onSessionSwitch(sessionId: string, old?: string) {
    if (old) {
      leaveSession(old);
      clearFeedback();
      if (offset === undefined) positions.current.delete(old);
      else setBounded(positions.current, old, offset, MAX_CACHED_SESSIONS);
    }
    setFind(undefined);
    setExpandedReply(undefined);
    setOffset(positions.current.get(sessionId));
    setExpanded(new Set());
    setToolFocus(undefined);
    agentPanel.reset();
    setPlanMode(false);
    pendingPlanReviewRef.current = false;
    setTodoExpanded(false);
    setFocus('draft');
  }

  const initializeDialog = useEffectEvent(() => {
    if (!extension) return;
    setField(draft(extension.method === 'editor' ? extension.prefill : ''));
    setSelection(0);
    if (uiSettings.notifications && lastNotifiedDialogRef.current !== extension.id) {
      lastNotifiedDialogRef.current = extension.id;
      notifyTerminal(tr('Pi Chat · 需要确认', 'Pi Chat · Confirmation required'), oneLine(extension.title) || tr('扩展请求确认', 'Extension requests confirmation'));
    }
  });
  useEffect(() => {
    if (extension?.id !== undefined) initializeDialog();
  }, [extension?.id]);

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

  const reviewPlan = useEffectEvent((text: string) => openPlanReview(text));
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
        notifyTerminal('Pi Chat · ' + project, latestTurnHasMultiSubagent ? tr('子代理任务已完成', 'Agent task complete') : tr('长任务已完成', 'Task complete'));
      }
      prevTurnStartedRef.current = undefined;
      if (pendingPlanReviewRef.current) {
        pendingPlanReviewRef.current = false;
        const latestPlan = latestTurnAssistantText(chat.snapshot().items);
        if (latestPlan && !chat.snapshot().notice?.error) reviewPlan(latestPlan);
      }
    }
  }, [state.phase, state.turnStartedAt, uiSettings.notifications, project, latestTurnHasMultiSubagent, chat]);

  // Notify when an unresolved subagent supervisor decision arrives.
  useEffect(() => {
    if (!uiSettings.notifications || !latestUnresolvedSupervisor) return;
    if (lastNotifiedSupervisorRef.current === latestUnresolvedSupervisor.requestId) return;
    lastNotifiedSupervisorRef.current = latestUnresolvedSupervisor.requestId;
    notifyTerminal(
      tr('Pi Chat · 子代理请求决策', 'Pi Chat · Decision required'),
      `${latestUnresolvedSupervisor.agent}：${oneLine(latestUnresolvedSupervisor.message)}`,
    );
  }, [latestUnresolvedSupervisor, uiSettings.notifications]);

  // Built-in + Pi dynamic slash commands for autocomplete
  const allSlashItems = useMemo(() => slashItems(state.commands, Boolean(workspace)), [state.commands, workspace]);

  const slash = useMemo(() => slashAtCursor(value), [value]);
  const slashDismissed = slash !== undefined && dismissedSlashStart === slash.start;
  const slashPrefix = !menu && !extension && !find && focus === 'draft' && !slashDismissed
    ? slash?.prefix : undefined;
  const slashMatches = useMemo(() => {
    if (!slashPrefix) return [];
    return matchingSlashItems(allSlashItems,slashPrefix);
  }, [slashPrefix, allSlashItems]);
  const slashOpen = slashMatches.length > 0 && !small;
  const safeSlashSelection = slashMatches.length ? clamp(slashSelection, 0, slashMatches.length - 1) : 0;

  // Only clear dismissed state when cursor leaves the dismissed `/` token.
  useEffect(() => {
    if (dismissedSlashStart !== undefined && (!slash || slash.start !== dismissedSlashStart)) {
      setDismissedSlashStart(undefined);
    }
  }, [slash, dismissedSlashStart]);

  useResetOnChange([slashPrefix], () => setSlashSelection(0));

  // Inline @peer & @file fuzzy completion popup
  const mention = useMemo(() => mentionAtCursor(value), [value]);
  const mentionDismissed = mention !== undefined && dismissedMentionStart === mention.start;
  const mentionActive = Boolean(mention && !menu && !extension && !find && focus === 'draft' && !mentionDismissed && !slashOpen);
  const mentionPeerOnly = Boolean(mention && isPeerOnlyMentionContext(value.text, mention.start));
  useEffect(() => {
    if (dismissedMentionStart !== undefined && (!mention || mention.start !== dismissedMentionStart)) {
      setDismissedMentionStart(undefined);
    }
  }, [mention, dismissedMentionStart]);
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
    let active = true;
    void readPeers().then(peers => {
      if (active) setMentionPeers(peers);
    }).catch(() => {
      if (active) setMentionPeers([]);
    });
    return () => { active = false; };
  }, [mentionActive, readPeers]);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const preferredFiles = useMemo(()=>[...recentFiles,...(state.git?.files ?? []).map(f=>f.slice(3))],[recentFiles,state.git]);
  const rememberFile = useCallback((path: string) => {
    const base = path.replace(/(:\d+(-\d+)?|#[^/]+)$/,'');
    setRecentFiles(old=>[base,...old.filter(f=>f!==base)].slice(0,10));
  }, []);
  const addReference = useCallback((path: string) => {
    rememberFile(path);
    historyIndex.current = -1;
    setValue(old => {
      const space = /\S$/.test(old.text.slice(0, old.cursor)) ? ' ' : '';
      return insert(old, space + '@' + (/\s/.test(path) ? JSON.stringify(path) : path) + ' ');
    });
  }, [historyIndex, rememberFile, setValue]);
  const mentionMatches = usePathMatches(mentionFiles,mentionActive && !mentionPeerOnly ? mention?.query : undefined,preferredFiles);
  const mentionPaths = useMemo(()=>mentionMatches.slice(0,30),[mentionMatches]);
  const mentionCandidates = useMemo(
    () => mentionActive && mention
      ? buildMentionCandidates(mentionPeers, mentionPaths, mention.query, mentionPeerOnly)
      : [],
    [mentionActive, mentionPeers, mentionPaths, mention, mentionPeerOnly],
  );
  const mentionItems = useMemo<SlashItem[]>(() => mentionCandidates.map(c => c.item), [mentionCandidates]);
  const mentionOpen = mentionItems.length > 0 && !small;
  const safeMentionSelection = mentionItems.length ? clamp(mentionSelection, 0, mentionItems.length - 1) : 0;
  useResetOnChange([mention?.query, mentionActive, mentionPeerOnly], () => setMentionSelection(0));

  const filter = query.text.trim().toLowerCase();
  const tab = menu?.tab ?? (menu?.kind === 'archive' ? 3 : 0);
  const archivedTab = tab === 3;
  const historySearch = menu?.kind === 'sessions' || menu?.kind === 'archive' || menu?.kind === 'dashboard';
  const tabLabels = historySearch
    ? sessionTabs
    : menu?.kind === 'diff' && !menu.turnReview
      ? diffLabels
      : menu?.kind === 'tools'
        ? toolTabs
        : undefined;
  const historyKind = menu?.kind;
  useEffect(() => {
    if (!historySearch || !filter || !historyKind) return;
    const kind = historyKind;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const snippets = new Map<string,{id?: string; snippet:string}>();
      void searchHistory(
        sessions.filter((s) => !!s.archived === archivedTab),
        filter,
        controller.signal, snippets,
      ).then((ids) => {
        if (!controller.signal.aborted) setHistoryHits({filter, kind, archived: archivedTab, ids, snippets});
      });
    }, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [historySearch, filter, sessions, historyKind, archivedTab]);

  const pendingFind = useRef<{session:string; query:string} | undefined>(undefined);
  useEffect(() => {
    if (pendingFind.current?.session === sessionId && pendingFind.current && ready) {
      setFind(draft(pendingFind.current.query));
      setMatchIndex(0);
      pendingFind.current = undefined;
    }
  }, [sessionId,ready]);
  const sessionChoices = useMemo(() => {
    if (!historySearch) return [];
    const hits = historyHits?.filter === filter && historyHits.archived === archivedTab ? historyHits.snippets : undefined;
    return sessionRows(sessions, sessionId, tab, (s) => {
      if (s.archived) return void changeArchive(s.id, false);
      if (hits?.has(s.id) && s.id === sessionId) {
        setFind(draft(filter)); setMatchIndex(0);
      } else if (s.id === sessionId) showFeedback(tr('已在当前会话', 'Already active'));
      else if (s.path && guardReady(tr('切换会话', 'Switch session'))) {
        pendingFind.current = hits?.has(s.id) ? {session:s.id,query:filter} : undefined;
        void chat.switchSession(s.path);
      }
      setFocus('draft');
    }).map(option => {
      const hit = option.session && hits?.get(option.session.id);
      return filter ? {...option, group: undefined, snippet: hit?.snippet} : option;
    });
  }, [historySearch, sessions, sessionId, tab, historyHits, filter, archivedTab, chat, changeArchive, guardReady, showFeedback]);

  const collabOpen = menu?.kind === 'collab';
  const collabRuns = useMemo(() => collabOpen
    ? indexSubagents(items, state.asyncSubagents, lastToolIndex, 'delegation').runs : [],
    [collabOpen, items, state.asyncSubagents, lastToolIndex]);
  const collabRun = menu?.collabRunId ? findSubagentRun(collabRuns, menu.collabRunId) : undefined;
  const sessionActions = menu?.kind === 'actions' && !menu.options;
  const needsSessions = historySearch || sessionActions;
  const missingSession = needsSessions && ready && hasConversation && !state.sessions.some(s => s.id === sessionId);
  // The first on-disk entry can appear without a change of session ID or path.
  const sessionSource = useMemo(() => ({sessionId, file: state.state?.sessionFile}), [sessionId, state.state?.sessionFile]);
  useEffect(() => {
    if (needsSessions && sessionSource.sessionId) void chat.refreshSessions();
  }, [chat, needsSessions, sessionSource]);
  useEffect(() => {
    if (missingSession && sessionId) void chat.refreshSessions();
  }, [chat, missingSession, sessionId]);

  function actionChoices() {
    const options: Choice[] = [
      {label: tr('新建会话', 'New session'), detail: 'Ctrl+N', action: newSession},
      {label: tr('搜索会话', 'Search sessions'), detail: 'Ctrl+R', action: () => openMenu('sessions')},
      {label: MENU_NAMES.inspect, detail: '/inspect', action: () => openMenu('inspect')},
      {label: tr('重命名', 'Rename'), action: () => openMenu('rename')},
      {label: tr('分叉会话', 'Fork session'), action: () => openMenu('fork')},
    ];
    if (activeSession && state.sessions.some(s => s.id === activeSession.id)) {
      if (!activeSession.archived) options.push({label: activeSession.pinned ? tr('取消置顶', 'Unpin') : tr('置顶当前会话', 'Pin session'),
        action: () => void Promise.resolve(chat.setPinned(activeSession, !activeSession.pinned))
          .catch(error => showFeedback(errorText(error), 'warning'))});
      const related = sessions.filter(s => s.path && (s.path === activeSession.parent || s.parent === activeSession.path));
      if (related.length) options.push({label: tr('关联会话', 'Related sessions'), detail: String(related.length),
        action: () => showOptions('related', related.map(s => ({
          label: s.title, detail: s.path === activeSession.parent ? tr('原会话', 'Parent session') : tr('分叉', 'Fork'),
          action: () => { if (guardReady(tr('切换会话', 'Switch session'))) void chat.switchSession(s.path); },
        })))});
      options.push({label: activeSession.archived ? tr('取消归档', 'Restore') : tr('归档当前会话', 'Archive session'),
        action: () => void changeArchive(activeSession.id, !activeSession.archived)});
    }
    options.push({label: tr('已归档', 'Archived'), action: () => openMenu('archive')});
    for (const option of options) option.group = tr('会话', 'Session');
    if (workspace) options.push({group: tr('工作区', 'Workspace'), label: tr('切换 Rex 工作区', 'Switch Rex workspace'), detail: '⌘K', action: pickWorkspace});
    if (state.branch && footerMetrics(footerWidth(layout.lane), ctxGauge, uiSettings.statusLine, state.git, state.stats?.cost, undefined, listenStatus === 'auto').workspaceWidth < 14) options.push({group: tr('工作区', 'Workspace'), label: tr('切换分支', 'Switch branch'), action: () => openMenu('branches')});
    const fileAction = attachmentTools.disk || attachmentTools.clipboard ? tr('添加文件', 'Add file') : tr('引用项目路径', 'Reference path');
    options.push({group: tr('工作区', 'Workspace'), label: files.length ? tr('管理文件', 'Manage files') : fileAction, detail: 'Ctrl+G', action: manageAttachments});
    if (attachmentTools.clipboard) options.push({group: tr('工作区', 'Workspace'), label: tr('粘贴图片', 'Paste image'), detail: 'Ctrl+V', action: () => void pickAttachment('clipboard')});
    options.push(
      {group: tr('协作', 'Collaboration'), label: tr('协作中心', 'Collaboration'), detail: '/collab', action: () => openMenu('collab')},
      {group: tr('协作', 'Collaboration'), label: tr('管理窗口', 'Manage windows'), detail: '/window', action: () => openMenu('peers')},
      {group: tr('工具', 'Tools'), label: tr('工具记录', 'Tool log'), detail: '/tools', action: () => openMenu('tools')},
      {group: tr('工具', 'Tools'), label: tr('输入历史', 'Prompt history'), detail: '/history', action: () => openMenu('history')},
      {group: tr('工具', 'Tools'), label: tr('命令面板', 'Commands'), detail: 'Ctrl+K', action: () => openMenu('commands')},
      {group: tr('工具', 'Tools'), label: tr('快捷键', 'Shortcuts'), detail: 'F1', action: () => openMenu('help')});
    return options;
  }

  const [toolClock, setToolClock] = useState(Date.now);
  const workbenchRows = useMemo(() => {
    if (menu?.kind === 'collab') {
      if (menu.collabRunId) return collabRun ? agentRows(collabRun) : [];
      return collaborationRows(collabRuns);
    }
    if (menu?.kind === 'tools') return toolRows(items, tab, toolClock);
    return undefined;
  }, [menu, items, tab, collabRun, collabRuns, toolClock]);
  const liveRows = sessionActions ? actionChoices() : workbenchRows;

  const peerLabel = listenStatus === 'failed' ? tr('监听失败', 'Listener failed') : policyLabels[policy];
  const settingsChoices = menu?.kind === 'settings'
    ? settingsMenu(chat, uiSettings, {
        openKeys: () => openKeys(),
        openLanguage: () => showOptions('language', languageChoices(showFeedback), tr('重启后生效', 'Applies on restart')),
        peerLabel,
        openPeerSettings: () => openPeerSettings(false),
        guardReady,
        updateUiSettings,
        selectThemePreset,
        showFeedback,
      })
    : [];

  const viewingJobs = useRef(false);
  viewingJobs.current = menu?.kind === 'tasks' || menu?.kind === 'taskLog';
  const [, refreshJobs] = useState(0);
  const [jobs] = useState(() => new Jobs(chat.options.cwd, done => {
    if (viewingJobs.current) refreshJobs(n => n+1);
    if (done) {
      showFeedback('#' + done.id + ' · ' + done.status + ' · /tasks');
      if (uiSettingsRef.current.notifications && Date.now()-done.start >= 10000)
        notifyTerminal('Pi Chat · /tasks','#' + done.id + ' · ' + done.status);
    }
  }));
  useEffect(() => () => jobs.close(), [jobs]);
  const tickClock = menu?.kind === 'tasks' ? jobs.list.some(job => job.status === 'running')
    : menu?.kind === 'tools' && hasActiveTool;
  useEffect(() => {
    if (!tickClock) return;
    setToolClock(Date.now());
    const timer = setInterval(() => setToolClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tickClock]);
  function jobActions(j: Job) {
    const log = j.log.trimEnd() || '…';
    const url = log.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+/)?.[0];
    const options: Choice[] = [
      {label: tr('查看日志','View log'), action: () => {
        setQuery(draft());
        setSelection(0);
        setMenu({id:++serial.current,kind:'taskLog',job:j.id,description:oneLine(j.command),back:()=>jobActions(j)});
      }},
      {label: tr('引用末尾日志','Quote recent logs'), action: () => insertQuote(log.slice(-4000))},
      ...(url ? [{label: url, action: () => copyText(url, () => showFeedback('✓ ' + url))}] : []),
      ...(workspace ? [{label: tr('在 Rex 分屏打开工作目录','Split workspace'), action: () => splitWorkspace(workspace,chat.options.cwd).catch(err=>showFeedback(errorText(err),'warning'))}] : []),
      j.end ? {label: tr('重新运行','Restart'), action: () => runJob(j.command)}
        : {label: tr('停止进程组','Stop process group'), action: () => jobs.stop(j.id)},
    ];
    showOptions('actions', options, '#' + j.id + ' ' + j.command);
  }
  function runJob(command: string) {
    if (chat.planning) return planWarning();
    if (!command.trim()) return setValue(old=>prependDraft(old,'/bg '));
    const job = jobs.start(command);
    showFeedback(job ? '#' + job.id + ' · /tasks' : tr('最多 8 个并发任务','Limit of 8 running jobs'));
  }

  const searchLabel = historySearch ? SEARCH_LABELS.sessions : menu && !menu.turnReview && !menu.collabRunId ? SEARCH_LABELS[menu.kind] : undefined;
  const choices = historySearch ? sessionChoices
    : menu?.kind === 'settings' ? settingsChoices
    : menu?.kind === 'taskLog' ? jobs.list.find(j=>j.id===menu.job)?.log.trimEnd().split('\n').map((label):Choice=>({
      label,action:()=>{setMenu(undefined);insertQuote(label);},
    })) ?? [] : menu?.kind === 'tasks' ? jobs.list.map((j): Choice => ({
      label: '#' + j.id + ' ' + oneLine(j.command),
      detail: j.status + ' · ' + Math.floor(((j.end ?? Date.now()) - j.start)/1000) + 's',
      preview: [j.truncated ? '…' : j.status, ...j.log.trimEnd().split('\n').slice(-16)],
      search: j.log, action: () => jobActions(j),
    })) : liveRows ?? menu?.options;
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
  const rankedFiles = usePathMatches(paths, fileSearch ? filter : undefined,preferredFiles);
  const scoped = useMemo(
    () => (menu?.kind === 'diff' && !menu.turnReview && tab ? choices?.filter((o) => o.group === diffLabels[tab]) : choices),
    [choices, menu, tab],
  );
  const filtered = useMemo(
    () =>
      searchLabel && filter
        ? scoped?.filter(
            (option) =>
              (historySearch &&
                option.session &&
                historyHits?.filter === filter &&
                historyHits.kind === menu?.kind &&
                historyHits.archived === archivedTab &&
                historyHits.ids.has(option.session.id)) ||
              (option.label + ' ' + (option.detail ?? '') + ' ' + (option.search ?? '')).toLocaleLowerCase().includes(filter),
          )
        : scoped,
    [searchLabel, filter, scoped, historySearch, historyHits, menu?.kind, archivedTab],
  );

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
  const selectedDiff = menu?.kind === 'diff' && !menu.turnReview ? filtered?.[selection]?.diffFile : undefined;
  const [diffPreview,setDiffPreview] = useState<{file: typeof selectedDiff; lines:string[]}>();
  useEffect(()=>{
    if (!selectedDiff) return;
    const controller = new AbortController();
    const timer = setTimeout(()=>{
      void diffPage(chat.options.cwd,selectedDiff,0,80,controller.signal).then(({lines,more})=>{
        if (!controller.signal.aborted) setDiffPreview({file:selectedDiff,lines:[...lines.map(cleanText),...(more ? ['…'] : [])]});
      }).catch(()=>{});
    },180);
    return ()=>{ controller.abort(); clearTimeout(timer); };
  },[selectedDiff,chat.options.cwd]);
  const selectedPath = fileSearch ? rankedFiles[clamp(selection,0,rankedFiles.length-1)] : undefined;
  const [pathPreview,setPathPreview] = useState<{path:string; lines:string[]}>();
  useEffect(()=>{
    if (!selectedPath) return;
    let active = true;
    const timer = setTimeout(()=> {
      void referencePreview(chat.options.cwd,selectedPath).then(lines=>{
        if (active) setPathPreview({path:selectedPath,lines});
      }).catch(()=>{});
    },160);
    return ()=>{ active = false; clearTimeout(timer); };
  },[selectedPath,chat.options.cwd]);
  const fileSearchOptions = useMemo(
    () => fileSearch && rankedFiles.length ? rankedFiles.map(path => ({label: path, preview: pathPreview?.path === path ? pathPreview.lines : undefined, action: () => addReference(path)})) : undefined,
    [fileSearch, rankedFiles, pathPreview, addReference],
  );
  const helpDescription = useMemo(
    () => menu?.kind === 'help' ? usageSummary(state, Math.min(layout.lane, 62) - 4) || undefined : undefined,
    [menu?.kind, state, layout.lane],
  );
  const panel = useMemo<ChoicePanel | undefined>(() => {
    if (extension) {
      return {
        title: oneLine(extension.title) || tr('Pi 扩展', 'Pi extension'),
        description: extension.method === 'confirm' ? oneLine(extension.message) : undefined,
        options: extensionOptions,
        field: extension.method === 'input' || extension.method === 'editor' ? field : undefined,
        fieldRows: extension.method === 'editor' ? 5 : 1,
        placeholder: extension.method === 'input' ? oneLine(extension.placeholder ?? '') : undefined,
      };
    }
    if (!menu) return undefined;
    if (menu.kind === 'inspectDetail') {
      const width = Math.min(layout.lane, 66);
      const text = menu.inspectText;
      return {
        title: menu.inspectTitle, readonly: true,
        options: text === undefined ? undefined : wrap(text, width - (width >= 36 ? 8 : 6)).map(label => ({label})),
      };
    }
    const quickPicker = menu.kind === 'models' || menu.kind === 'levels' || menu.kind === 'branches';
    const groupLabels: Partial<Record<MenuKind, string>> = {
      archive: undefined,
      branches: tr('本地分支', 'Local branches'),
      sessions: undefined,
      fork: tr('选择分叉点', 'Choose fork point'),
      rewind: tr('选择要回退的检查点', 'Choose checkpoint'),
      tree: tr('分支树 · 回车分叉切换', 'Session tree · Enter to branch'),
    };
    const subMetrics: [string, string][] = contextSubUsage && contextSubUsage.agents > 0
      ? [
        ['Subagents', tr(`${contextSubUsage.agents} 个 · ${contextSubUsage.turns} turns`, `${contextSubUsage.agents} agents · ${contextSubUsage.turns} turns`)],
        ...(contextSubUsage.input || contextSubUsage.output
          ? [['Subagent tokens', `↑${shortTokens(contextSubUsage.input)} / ↓${shortTokens(contextSubUsage.output)}`] as [string, string]]
          : []),
        ...(contextSubUsage.cost > 0 ? [['Subagent cost', '$' + Number(contextSubUsage.cost.toPrecision(4))] as [string, string]] : []),
      ]
      : [];
    const description = () => {
      if (tabLabels) {
        if (historySearch) return undefined;
        const strip = tabs(tabLabels, tab, layout.lane);
        if (menu.kind === 'diff' && menu.description) return strip + '\n' + menu.description;
        return strip;
      }
      if (menu.kind === 'collab') {
        if (menu.collabRunId) return collabRun ? collaborationDetail(collabRun) : undefined;
        return collabRuns.length
          ? tr(`${collabRuns.length} 项任务 · Enter 详情 · Tab 窗口`, `${collabRuns.length} tasks · Enter Details · Tab Windows`)
          : tr('在对话中输入 @pi 独立检查当前修改\nTab 窗口管理', 'Try @pi Review the current changes in chat\nTab Manage windows');
      }
      if (menu.kind === 'help') return helpDescription;
      if (menu.kind === 'context' && ctxGauge) return undefined;
      return menu.description;
    };
    return {
      sessionHub: historySearch,
      inspectOverview: menu.kind === 'inspect',
      sessionTab: historySearch ? tab : undefined,
      title: menu.inspectSection?.label ?? (menu.collabRunId ? tr('任务详情', 'Task details') : historySearch ? MENU_NAMES.dashboard : menu.turnReview ? tr('本轮变更', 'Changes') : MENU_NAMES[menu.kind]),
      gauge: menu.kind === 'context' ? ctxGauge : undefined,
      breakdown: contextSegments,
      metrics: menu.kind === 'context' && state.stats ? [
        ['Input', state.stats.tokens.input.toLocaleString('en-US')],
        ['Output', state.stats.tokens.output.toLocaleString('en-US')],
        ['Cache read', state.stats.tokens.cacheRead.toLocaleString('en-US')],
        ['Cost', '$' + Number(state.stats.cost.toPrecision(4))],
        ...subMetrics,
      ] : undefined,
      field: menu.kind === 'peerName' || menu.kind === 'rename' || menu.kind === 'worktreeAdd' || menu.kind === 'peerMessage' ? field : undefined,
      groupLabel: groupLabels[menu.kind] === MENU_NAMES[menu.kind] ? undefined : groupLabels[menu.kind],
      options: fileSearchOptions ?? (selectedDiff && diffPreview?.file === selectedDiff
        ? filtered?.map(row=>row.diffFile === selectedDiff ? {...row,preview:diffPreview.lines} : row) : filtered),
      descriptionRows: menu.kind === 'peerPolicy' ? 4 : menu.kind === 'diff' || menu.step ? 3 : undefined,
      description: description(),
      emptyLabel: query.text ? undefined
        : menu.kind === 'collab' ? (menu.collabRunId ? tr('找不到该任务', 'Task unavailable') : tr('暂无协作记录', 'No collaboration history'))
        : menu.inspectSection ? tr('暂无条目', 'No entries') : menu.kind === 'tools' ? tr('暂无工具记录', 'No tool calls here')
        : menu.kind === 'history' ? tr('暂无历史输入', 'No prompts yet')
        : menu.kind === 'diff' && !menu.turnReview ? (menu.options?.length ? tr('此分类暂无变更', 'No changes here') : tr('工作区没有变更', 'No changes'))
        : historySearch ? tr('此分类暂无会话', 'No sessions here') : undefined,
      search: searchLabel ? query : undefined,
      placeholder: menu.kind === 'worktreeAdd' ? tr('输入新分支 / Worktree 名称（如 feat-ui）', 'New branch / worktree name')
        : menu.kind === 'peerMessage' ? tr('输入要发送给窗口的任务指令（回车投递）', 'Type a task and press Enter')
        : searchLabel,
      readonly: menu.kind === 'help' || menu.kind === 'changelog' || menu.kind === 'code' || menu.kind === 'subagent',
      codeOffset: menu.kind === 'code' || menu.kind === 'subagent' ? codeOffset : undefined,
      variant: menu.kind === 'inspect' ? 'actions' : menu.kind === 'context' || menu.kind === 'actions' || menu.kind === 'dashboard' || menu.kind === 'diff' || menu.kind === 'plan'
        ? menu.kind
        : historySearch || menu.kind === 'tasks' || menu.kind === 'files' || menu.kind === 'tools' || menu.kind === 'history' || menu.kind === 'outline' || menu.kind === 'peers' || menu.kind === 'collab' ? 'dashboard' : quickPicker ? 'picker' : undefined,
      compact: menu.kind === 'levels',
    };
  }, [
    extension, extensionOptions, menu, field, ctxGauge, contextSegments, contextSubUsage,
    state.stats,
    selectedDiff, diffPreview, fileSearchOptions, filtered, historySearch, tabLabels, tab, layout.lane, collabRuns, collabRun, helpDescription, searchLabel, query, codeOffset,
  ]);

  const modal = useMemo(() => panel && !small ? measurePanel(layout, panel, selection) : undefined, [panel, small, layout, selection]);
  const safeSelection = modal ? clamp(selection, 0, modal.maxSelect) : 0;

  const {choose, closeMenu, restoreList, handleDialogKey} = useDialogController(dialog, {
    chat, extension, panel, safeSelection, tab, filter, subagentPanelOpen, setFocus, setOffset, inspectSubagent,
  });

  // Live-scroll background transcript when navigating /outline; Esc restores pre-outline offset.
  useEffect(() => {
    const stateRef = outlineRestoreRef.current;
    if (menu?.kind !== 'outline' || !panel?.options || !stateRef) return;
    if (!stateRef.moved && safeSelection === stateRef.initialIndex) return;
    stateRef.moved = true;
    const hovered = panel.options[safeSelection];
    if (hovered?.anchor === undefined) return;
    setOffset(resolveOutlinePreviewOffset(content, hovered.anchor, bottom));
  }, [menu?.kind, panel?.options, safeSelection, content, bottom, outlineRestoreRef]);
  const panelFieldView = useMemo(
    () => modal && panel?.field ? editorView(panel.field, modal.bodyWidth, modal.fieldRows) : undefined,
    [modal, panel?.field],
  );
  const panelSearchView = useMemo(
    () => modal && panel?.search ? editorView(panel.search, modal.bodyWidth - 2, 1) : undefined,
    [modal, panel?.search],
  );
  const hasCodeOffset = panel?.codeOffset !== undefined;
  const codeOptions = hasCodeOffset ? panel?.options : undefined;
  const longestCodeWidth = useMemo(
    () => codeOptions
      ? codeOptions.reduce((len, row) => Math.max(len, widthOf(row.label)), 0)
      : 0,
    [codeOptions],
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
  setCursorPosition(preview ? undefined : cursor);

  useEffect(() => {
    if (extension) setPreview(undefined);
  }, [extension]);
  useResetOnChange([fileKey], () => setPreview(undefined));
  function showPicture(picture: Picture) {
    setPreviewError(undefined);
    setPreview(picture);
  }
  function viewPicture(picture: Picture) {
    if (showImages) showPicture(picture);
    else void previewImage(picture).catch(error => showFeedback(errorText(error), 'warning'));
  }

  useEffect(() => {
    if (!onBindPeerNotice) return;
    onBindPeerNotice(note => showFeedback(note, 'info'));
    return () => onBindPeerNotice(() => {});
  }, [onBindPeerNotice, showFeedback]);

  useEffect(() => {
    if (process.stdout.isTTY) process.stdout.write('\x1b]0;' + (state.title || 'Pi Chat · ' + project) + '\x07');
  }, [state.title, project]);


  function copyText(text: string, onSuccess: () => void) {
    copyToClipboard(text, error => {
      if (error) showFeedback(tr('复制失败 · ', 'Copy failed · ') + errorText(error), 'warning');
      else onSuccess();
    });
  }

  function newFromHub() {
    if (!historySearch || extension) return;
    closeMenu();
    newSession();
  }

  function confirmArchive(session: Session, back: () => void) {
    if (session.archived) {
      void changeArchive(session.id, false);
      return;
    }
    setMenu({id: ++serial.current, kind: 'message', description: session.title, back, options: [
      {label: tr('取消', 'Cancel'), action: () => {}},
      {label: tr('确认归档', 'Archive session'), action: () => void changeArchive(session.id, true)},
    ]});
    setSelection(0);
    setQuery(draft());
  }

  function storedSession(session: Session) {
    return Boolean(session.path && state.sessions.some(s => s.id === session.id && s.path === session.path));
  }

  function sessionMore(session: Session) {
    if (!menu || !historySearch || extension) return;
    const back = () => restoreList(menu, query, safeSelection);
    const current = session.id === sessionId;
    const stored = storedSession(session);
    const branch = async (copy: boolean) => {
      if (!guardReady(tr('切换会话', 'Switch session'))) return;
      setMenu(undefined);
      setFocus('draft');
      if (!current && !(await chat.switchSession(session.path))) return;
      if (chat.snapshot().state?.sessionId !== session.id) return;
      if (copy) await chat.cloneSession();
      else openMenu('fork');
    };
    const options: Choice[] = [];
    if (current || stored) options.push({label: tr('重命名', 'Rename'), keepOpen: true, action: () => {
      if (!guardReady(tr('重命名', 'Rename'))) return;
      setMenu({id: ++serial.current, kind: 'rename', renameTarget: session, back});
      setField(draft(session.title));
    }});
    if (stored && !session.archived) options.push({
      label: session.pinned ? tr('取消置顶', 'Unpin') : tr('置顶', 'Pin'), detail: 'Ctrl+P',
      action: () => void chat.setPinned(session, !session.pinned),
    });
    if (current || stored) options.push(
      {label: current ? tr('分叉会话', 'Fork session') : tr('打开并选择分叉点', 'Open and choose a fork point'), keepOpen: true, action: () => void branch(false)},
      {label: current ? tr('复制会话', 'Clone session') : tr('打开并复制会话', 'Open and clone session'), keepOpen: true, action: () => void branch(true)},
    );
    if (stored) options.push({
      label: session.archived ? tr('恢复归档', 'Restore session') : tr('归档', 'Archive'), detail: 'Ctrl+D',
      keepOpen: !session.archived, action: () => confirmArchive(session, back),
    });
    setMenu({id: ++serial.current, kind: 'actions', description: session.title, options, back});
    setSelection(0);
    setQuery(draft());
  }

  function openPeerSettings(intro: boolean) {
    const save = (next: PeerPolicy, scope: PeerScope) => {
      void listener.save(next, scope).then(({saved, state}) => {
        setListener(state);
        if (!saved) {
          if (scope === 'sync') return showFeedback(tr('默认值已变化，请重新打开设置', 'Default changed. Reopen settings.'), 'warning');
          showFeedback(next === 'off' && state.status === 'disabled'
            ? tr('本窗口已关闭监听，但无法保存设置', 'Listener off for this window. Save failed.')
            : tr('无法保存，请检查 Pi 配置目录权限', 'Could not save. Check Pi directory permissions'), 'warning');
          return;
        }
        if (state.status === 'failed') return showFeedback(listenerFailed, 'warning');
        const label = policyLabels[next];
        if (scope !== 'default') return showFeedback(tr(`当前窗口 · ${label}`, `This window · ${label}`), 'success');
        showFeedback(listener.override && next !== state.policy
          ? tr(`默认已设为${label}，本窗口仍使用启动参数`, `Saved: ${label}. CLI override still active`)
          : tr(`已保存 · ${label}`, `Saved · ${label}`), 'success');
      });
    };
    const preference = listener.preference();
    showPeerMenu({
      intro, current: policy, temporary, savedPolicy: preference.firstRun ? undefined : preference.policy, invalid: preference.invalid, override: listener.override,
      failure: listenStatus === 'failed' ? listenerFailed : undefined, name: peerServer?.getInfo().name,
      showOptions, save,
      rename: editWindowName,
    });
  }

  const showPeerIntro = useEffectEvent(() => openPeerSettings(true));
  useEffect(() => {
    if (!ready || extension || menu || small || startupSend) return;
    if (peerIntro.current) {
      peerIntro.current = false;
      showPeerIntro();
    }
  }, [ready, extension, menu, small, startupSend]);

  function editWindowName() {
    setField(draft(peerName()));
    showOptions('peerName', [], tr('仅修改当前窗口名称', 'Rename this window only'));
  }

  function renamePeer(name: string) {
    const updated = listener.rename(name);
    showFeedback(tr(`已将本窗口名称设为 @${updated}`, `Renamed to @${updated}`), 'success');
  }

  async function pickAttachment(source: 'disk' | 'clipboard') {
    const currentSession = liveFileKey();
    if (picking.current) return showFeedback(tr('正在添加附件…', 'Attaching…'), 'input');
    setStartupSend(undefined);
    picking.current = true;
    try {
      const added = await pickNativeAttachments(source);
      if (!added.length) return;
      if (liveFileKey() !== currentSession) {
        showFeedback(tr('会话已切换，请重新添加附件', 'Session changed. Attach again'), 'input');
        return;
      }
      const current = attachmentsRef.current.get(currentSession) ?? [];
      if ([...current, ...added].reduce((n, f) => n + f.size, 0) > maxBytes) {
        throw new Error(tr('附件合计不能超过 16 MiB', 'Attachments exceed 16 MiB'));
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
    if (!attachmentTools.disk && !attachmentTools.clipboard && !files.length) return pickReference();
    const targetSession = fileKey;
    const size = (n: number) =>
      n < 1024 ? n + ' B' : n < 1048576 ? Math.ceil(n / 1024) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';
    showOptions(
      'attachments',
      [
        attachmentTools.disk
          ? {label: tr('从磁盘选择文件', 'Choose file'), action: () => void pickAttachment('disk')}
          : {label: tr('引用项目路径', 'Reference path'), action: () => pickReference()},
        ...(attachmentTools.clipboard
          ? [{label: tr('粘贴图片', 'Paste image'), detail: 'Ctrl+V', action: () => void pickAttachment('clipboard')}]
          : []),
        ...pictures
          .filter(() => showImages || attachmentTools.preview)
          .map((file) => ({
            label: file.name,
            detail: tr('预览', 'Preview'),
            action: () => viewPicture(file),
          })),
        ...files.map((file) => ({
          label: file.name,
          detail: size(file.size) + ' · ' + tr('移除', 'Remove'),
          action: () => {
            setAttachments((old) => {
              const remaining = (old.get(targetSession) ?? []).filter((f) => f !== file);
              const next = new Map(old);
              if (remaining.length) next.set(targetSession, remaining);
              else next.delete(targetSession);
              return next;
            });
          },
        })),
        ...(files.length > 1
          ? [
              {
                label: tr('移除所有附件', 'Remove all attachments'),
                action: () => {
                  showOptions('attachments', [
                    {label: tr('取消', 'Cancel'), action: () => {}},
                    {
                      label: tr('确认移除', 'Remove all'),
                      action: () =>
                        setAttachments((old) => {
                          const remaining = (old.get(targetSession) ?? []).filter((f) => !files.includes(f));
                          const next = new Map(old);
                          if (remaining.length) next.set(targetSession, remaining);
                          else next.delete(targetSession);
                          return next;
                        }),
                    },
                  ]);
                },
              },
            ]
          : []),
      ],
      tr(`${files.length} 个附件`, `${files.length} attachments`) +
        ' · ' +
        size(files.reduce((n, f) => n + f.size, 0)) +
        ' / 16 MiB',
    );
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
        {label: tr('‹ 上一级', '‹ Up'), action: () => pickReference(dirname(relative) === '.' ? '' : dirname(relative))},
        {label: tr('引用此目录', 'Reference directory'), action: () => addReference(relative + '/')},
      );
      setMenu({id, kind: 'files', folder: relative, options, description: relative || project});
    }).catch(error => menuError(error, id, 'files'));
  }

  function peerActions(peers: PeerInfo[]) {
    const selfName = peerName();
    return peerChoices(peers, {
      chat,
      selfName,
      peerServer,
      listenStatus,
      noListener,
      showOptions,
      showFeedback,
      openSplit: workspace ? openRexSplit : undefined,
      message: (peer) => {
        peerTargetRef.current = peer;
        openMenu('peerMessage');
      },
      rename: editWindowName,
      reply: (peer, reply) => {
        setCodeOffset(0);
        setSelection(0);
        setMenu({
          id: ++serial.current,
          kind: 'code',
          description: tr(`@${peer.name} 最近回复 · Esc 返回窗口列表`, `@${peer.name} latest reply · Esc Back`),
          back: () => openMenu('peers'),
          options: reply.split('\n').map<Choice>((line) => ({label: cleanText(line)})),
        });
      },
    });
  }

  function shortcut(action?: Shortcut) {
    if (!action || action === 'none') return;
    if (action === 'diff') return runBuiltin('/diff', '');
    if (action === 'attachments') return manageAttachments();
    return openMenu(action);
  }

  function openKeys() {
    const keys = [...(uiSettingsRef.current.keys ?? defaultKeys), ...(uiSettingsRef.current.controls ?? defaultControls)];
    const keyLabel = (i:number) => i < defaultKeys.length ? 'F' + (i+3) : 'Ctrl+' + controlLetters[i-defaultKeys.length]!.toUpperCase();
    showOptions(
      'keys',
      [
        ...keys.map((key, i) => ({
          label: keyLabel(i),
          detail: shortcutNames[key],
          action: () => {
            setMenu({
              id: ++serial.current,
              kind: 'keys',
              description: keyLabel(i),
              back: () => {
                openKeys();
                setSelection(i);
              },
              options: Object.entries(shortcutNames).map(([id, label]) => ({
                label,
                detail: id !== 'none' && keys.some((other, j) => j !== i && other === id)
                  ? tr('重复绑定 ', 'Also bound to ') + keys.flatMap((k,j) => k === id && j !== i ? [keyLabel(j)] : []).join(', ') : undefined,
                active: key === id,
                keepOpen: true,
                action: () => {
                  const next = keys.slice();
                  next[i] = id as Shortcut;
                  updateUiSettings({keys: next.slice(0,8),controls: next.slice(8)});
                  openKeys();
                  setSelection(i);
                },
              })),
            });
            setSelection(0);
            setQuery(draft());
          },
        })),
        {
          label: tr('恢复默认快捷键', 'Restore defaults'),
          action: () => {
            updateUiSettings({keys: defaultKeys,controls: defaultControls});
            openKeys();
          },
        },
      ],
      tr('选择功能键或 Ctrl 组合键修改', 'Choose a function key or Ctrl shortcut.'),
    );
  }

  function openMenu(kind: MenuKind, back?: () => void) {
    if (chat.planning && ['collab','worktree','branches','peers','peerMessage','handoff'].includes(kind)) return planWarning();
    if (kind === 'history') {
      const history = historyRef.current.filter((text) => text.trim() !== '/history');
      return showOptions(
        kind,
        promptRows(history, (text) => {
          historyIndex.current = -1;
          setValue((old) => insert(old, text));
          setFocus('draft');
        }),
        tr('本次运行 · Enter 插入光标处，不会发送', 'This run · Enter inserts at cursor without sending'),
      );
    }
    if (kind === 'changelog') return showOptions(kind, CHANGELOG);
    if (kind === 'help') {
      const keys = uiSettings.keys ?? defaultKeys;
      const controls = uiSettings.controls ?? defaultControls;
      return showOptions(kind, [
        ...controls.map((key,index)=>({
          group: tr('当前快捷键 · F2','Current keys · F2'),label:shortcutNames[key],detail:'Ctrl+'+controlLetters[index]!.toUpperCase(),
        })),
        ...helpChoices(),
        ...keys.map((key, index) => ({
          group: tr('自定义快捷键 · F2', 'Function keys · F2'),
          label: shortcutNames[key],
          detail: 'F' + (index + 3),
        })),
      ]);
    }
    if (kind === 'queue') {
      const queue = state.queue;
      const labels = [...(queue?.steering ?? []), ...(queue?.followUp ?? [])].map(userText);
      return showOptions(kind, [
        ...localQueue.map(p => ({label: oneLine(p.text) || p.files.map(f=>f.name).join(', '), detail: tr('编辑 / 移动', 'Edit / move'), action: () => queueActions(p)})),
        {label: paused ? tr('恢复本地队列', 'Resume local queue') : tr('暂停本地队列','Pause local queue'), action: () => setPaused(!paused)},
        {label: tr('清空本会话本地队列','Clear local queue'), action: clearLocalQueue},
        {label: tr('保留队列', 'Keep queue'), action: () => {}},
        {label: tr('撤回全部文字到草稿', 'Restore text to draft'), action: () => void chat.clearQueue(true)},
        {label: tr('取消全部待发消息', 'Clear queue'), action: () => void chat.clearQueue(false)},
        ...labels.map((text, i) => ({
          label: oneLine(text) || '[图片]', detail: i < (queue?.steering.length ?? 0) ? tr('引导', 'Steer') : tr('跟进', 'Follow-up'),
          action: () => insertQuote(text),
        })),
      ], tr('下方撤回仅影响 Pi 队列。撤回会恢复文字和文本附件，图片需要重新添加。', 'Restore applies to Pi queue only. Restore text and documents, then attach images again.'));
    }
    if (kind === 'collab') {
      showOptions('collab',[]);
      return;
    }
    if (kind === 'rename') {
      if (!guardReady(tr('重命名', 'Rename'))) return;
      setField(draft(sessionTitle));
      return showOptions(kind, []);
    }
    if (kind === 'worktreeAdd') {
      setField(draft());
      return showOptions(kind, [], tr('在仓库同级目录创建隔离 Git Worktree 并切出对应分支', 'Create a sibling worktree with a new branch'));
    }
    if (kind === 'peerMessage') {
      setField(draft());
      const target = peerTargetRef.current;
      return showOptions(kind, [], target ? tr(`向 @${target.name} 投递任务指令`, `Send a local task to @${target.name}`) : tr('向窗口发送指令', 'Send task'));
    }
    if (kind === 'settings') {
      return showOptions(kind, [], tr('Enter 切换 · 界面偏好自动保存', 'Enter to toggle · Saved automatically'));
    }
    if (kind === 'outline') {
      const entries = conversationOutline(items);
      if (!entries.length) {
        showFeedback(tr('当前会话暂无对话大纲', 'No messages yet'));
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
      outlineRestoreRef.current = {saved: offset, initialIndex: currentIdx, moved: false};
      const options: Choice[] = entries.map((entry, idx) => {
        const clock = formatClock(entry.timestamp);
        const badges = [
          clock,
          entry.changedFiles.length ? tr(`改${entry.changedFiles.length}文`, `${entry.changedFiles.length} files`) : entry.toolCount ? tr(`${entry.toolCount}工具`, `${entry.toolCount} tools`) : '',
          entry.hasError ? tr('报错', 'Error') : '',
        ].filter(Boolean).join(' · ');
        const meta = [
          clock,
          entry.toolCount ? tr(`${entry.toolCount} 次工具调用`, `${entry.toolCount} calls`) : tr('纯对话', 'Chat'),
          entry.changedFiles.length ? tr(`修改 ${entry.changedFiles.length} 个文件`, `${entry.changedFiles.length} files changed`) : '',
          entry.hasError ? tr('含错误', 'Errors') : '',
        ].filter(Boolean).join(' · ');
        const title = `#${entry.turnIndex + 1} ${oneLine(entry.text) || tr('(空消息)', '(empty)')}`;
        const preview: string[] = [
          title,
          meta,
          '',
          tr('提问', 'Prompt'),
          oneLine(entry.text).slice(0, 220) || tr('(空消息)', '(empty)'),
          ...(entry.changedFiles.length ? ['', tr('改动文件', 'Changed files'), entry.changedFiles.slice(0, 6).join(' · ')] : []),
          ...(entry.replyPreview ? ['', tr('回复摘要', 'Reply summary'), oneLine(entry.replyPreview).slice(0, 260)] : []),
          '',
          tr('按 Enter 跳转到此轮位置', 'Enter to jump'),
        ];
        return {
          label: title,
          detail: badges || undefined,
          search: `${entry.text} ${entry.replyPreview} ${entry.changedFiles.join(' ')}`,
          active: idx === currentIdx,
          anchor: entry.anchor,
          preview,
          action: () => {
            outlineRestoreRef.current = undefined;
            const rowIdx = content.findIndex(row => row.anchor === entry.anchor);
            if (rowIdx >= 0) {
              setOffset(normalizeOffset(clamp(rowIdx, 0, bottom), bottom));
              showFeedback(tr(`已定位到第 #${entry.turnIndex + 1} 轮`, `Jumped to turn ${entry.turnIndex + 1}`));
            } else {
              setOffset(undefined);
            }
            setFocus('draft');
          },
        };
      });
      showOptions(kind, options, tr(`共 ${entries.length} 轮对话 · 回车跳转，支持搜索提问、回复与改动文件`, `${entries.length} turns · Search and press Enter`));
      setSelection(currentIdx);
      return;
    }
    if (kind === 'fork' || kind === 'rewind') {
      const checkpoints = rewindCheckpoints(chat.snapshot().items);
      if (!checkpoints.length) {
        showFeedback(tr('当前会话暂无可回退的检查点', 'No checkpoints'));
        return;
      }
      const options: Choice[] = [...checkpoints].reverse().map(cp => {
        const meta = [
          `#${cp.turnIndex + 1}`,
          cp.changedFiles ? tr(`改 ${cp.changedFiles} 文件`, `${cp.changedFiles} files`) : '',
          cp.toolCount ? tr(`${cp.toolCount} 工具`, `${cp.toolCount} tools`) : '',
        ].filter(Boolean).join(' · ');
        return {
          label: oneLine(cp.text) || tr('(空消息)', '(empty)'),
          detail: meta,
          action: () => { if (guardReady(tr('回退检查点', 'Rewind'))) void chat.revisit(cp.turnIndex, false); },
        };
      });
      return showOptions(kind, options, tr('分叉并恢复提问，保留原会话，不回滚磁盘文件', 'Fork and restore the prompt. Files stay unchanged'));
    }
    if (kind === 'commands') {
      const rows = commandChoices(allSlashItems, item => runWithDraft(item, value));
      const fav = readLocal('commands:favorites').split('\n');
      const recent = readLocal('commands:recent').split('\n');
      const sorted = [...new Set([...fav,...recent])].flatMap(label => {
        const row = rows.find(r=>r.label === label);
        return row ? [{...row, group: fav.includes(label) ? tr('★ 收藏','★ Favorites') : tr('最近','Recent')}] : [];
      });
      return showOptions(kind, [...sorted,...rows.filter(r=>!sorted.some(x=>x.label===r.label))],tr('Ctrl+P 收藏或取消','Ctrl+P toggle favorite'));
    }
    if (kind === 'context') {
      return showOptions(kind, [{label: tr('压缩上下文', 'Compact'), action: () => {
        if (guardReady(tr('压缩上下文', 'Compact'))) void chat.compact();
      }}], contextDetails(state));
    }
    if ((kind === 'models' || kind === 'levels' || kind === 'branches') && !guardReady(MENU_NAMES[kind])) return;
    if (kind === 'branches' && !state.branch) {
      showFeedback(tr('当前工作目录没有 Git 分支', 'No Git branch'));
      return;
    }
    const id = ++serial.current;
    setMenu({id, kind, back});
    setQuery(draft());
    setSelection(0);
    if (kind === 'inspect') {
      void chat.sessionCommands().then(commands => {
        if (serial.current !== id) return;
        return collectEnvironmentChoices(chat.options.cwd, commands);
      }).then(sections => {
        if (!sections || serial.current !== id) return;
        const overview: Menu = {id, kind};
        overview.options = sections.map((section, index) => ({
          label: section.label, detail: section.detail, keepOpen: true,
          action: () => {
            setSelection(0);
            setQuery(draft());
            setMenu({
              id: ++serial.current, kind: 'inspectList', inspectSection: section, description: section.note,
              options: section.entries.map(entry => ({
                label: entry.label, detail: entry.detail, search: entry.info, inspectEntry: entry,
              })),
              back: () => restoreList(overview, draft(), index),
            });
          },
        }));
        setMenu(overview);
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'peers') {
      void readPeers(true).then(peers => {
        if (serial.current !== id) return;
        const selfName = peerName();
        const options = peerActions(peers);
        setMenu({
          id,
          kind,
          options, back,
          description: peers.length
            ? tr(`${peers.length} 个在线窗口 · 当前窗口 @${selfName}`, `${peers.length} windows · @${selfName}`)
            : tr(`另开终端运行 pi-chat --name coder 并开启监听`, `Run pi-chat --name coder in another window and enable listening`),
        });
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'worktree') {
      void listWorktrees(chat.options.cwd).then(trees => {
        if (serial.current !== id) return;
        const options: Choice[] = [
          {
            group: tr('操作', 'Actions'),
            label: tr('+ 新建隔离 Worktree', '+ New worktree'),
            detail: tr('创建新分支工作树', 'Create branch and worktree'),
            action: () => openMenu('worktreeAdd'),
          },
          ...trees.map(wt => ({
            group: tr('已有 Worktrees', 'Existing worktrees'),
            label: wt.branch + (wt.detached ? ' (detached)' : ''),
            detail: basename(wt.path),
            active: wt.current,
            action: () => {
              if (wt.current) {
                showFeedback(tr('已在当前 Worktree · ', 'Already here · ') + wt.path);
                return;
              }
              if (workspace) {
                void splitWorkspace(workspace, wt.path, 'right')
                  .then(() => showFeedback(tr('已在 Rex 分屏打开 ', 'Opened Rex split ') + basename(wt.path), 'success'))
                  .catch(() => copyText(wt.path, () => showFeedback(tr('已复制路径 · ', 'Copied path · ') + wt.path, 'success')));
              } else {
                copyText(wt.path, () => showFeedback(tr('已复制路径 · ', 'Copied path · ') + wt.path, 'success'));
              }
            },
          })),
        ];
        setMenu({id, kind, options, description: trees.length ? tr('回车在 Rex 分屏打开或复制 Worktree 路径', 'Enter to open a Rex split or copy path') : tr('当前目录不是 Git 仓库', 'Not a Git repository')});
      }).catch(error => menuError(error, id, kind));
    }
    if (kind === 'branches') {
      void chat.branches().then(({head, names}) => {
        if (serial.current !== id) return;
        const current = head?.detached ? undefined : head?.name;
        const options = names.map(name => ({
          label: oneLine(name), active: name === current,
          action: () => {
            if (name === current) showFeedback(tr('已在当前分支', 'Already on this branch'));
            else if (guardReady(tr('切换分支', 'Switch branch'))) void chat.switchBranch(name);
          },
        }));
        setMenu({id, kind, options, description: options.length ? undefined : tr('暂无可切换的本地分支', 'No other branches')});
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
            group: tr('最近使用', 'Recent'),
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
        setMenu({id, kind, options, description: options.length ? tr('回车切换 · 也可用 /model 关键词直切或 Ctrl+P 轮换', 'Enter to switch · /model keyword or Ctrl+P to cycle') : tr('先在 Pi 中登录或配置模型。', 'Run pi-chat pi and enter /login, then restart Pi Chat.')});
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
          action: () => { if (guardReady(tr('调整推理级别', 'Change reasoning'))) void chat.setLevel(level); },
        }))});
        setSelection(Math.max(0, levels.findIndex(level => level === currentLevel)));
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
          group: tr('当前会话分支', 'Current session branch'),
          action: () => {
            if (node.isLeaf) showFeedback(tr('已在当前分支节点', 'Already here'));
            else if (!node.canFork) showFeedback(tr('该节点不可分叉', 'Cannot fork here'));
            else if (guardReady(tr('切换分支节点', 'Switch node'))) void chat.forkAtEntry(node.entryId);
          },
        }));
        if (state.forkOrigin?.parent) {
          const parentPath = state.forkOrigin.parent;
          const parentSession = sessions.find(s => s.path === parentPath);
          options.push({
            label: '↑ ' + (parentSession?.title || basename(parentPath)),
            detail: tr('原会话', 'Parent session'),
            group: tr('关联会话', 'Related sessions'),
            action: () => { if (guardReady(tr('切换会话', 'Switch session'))) void chat.switchSession(parentPath); },
          });
        }
        setMenu({id, kind, options, description: options.length ? undefined : tr('当前会话暂无分支节点', 'No branches')});
        setSelection(Math.max(0, options.findIndex(o => o.active)));
      }).catch(error => menuError(error, id, kind));
    }
  }

  function openExternalEditor(initialText: string) {
    const edited = editInExternalEditor(initialText, terminal, {
      restoreMouse: !nativeSelect,
      onAfterSpawn: () => {
        onRedraw?.();
        setRedrawTick(tick => tick + 1);
      },
    });
    if (edited.error) showFeedback(tr('外置编辑器失败 · ', 'Editor failed · ') + edited.error, 'warning');
    else if (edited.text !== undefined) {
      historyIndex.current = -1;
      setValue(draft(edited.text));
      setFocus('draft');
    }
  }

  function switchModelWithRecent(provider: string, modelId: string, label?: string) {
    if (!guardReady(tr('切换模型', 'Switch model'))) return;
    const prev = chat.snapshot().state?.model;
    void chat.setModel(provider, modelId).then(ok => {
      if (!ok) return;
      let nextRecent = uiSettings.recentModels;
      if (prev) nextRecent = recordRecentModel(nextRecent, prev.provider, prev.id);
      nextRecent = recordRecentModel(nextRecent, provider, modelId);
      updateUiSettings({recentModels: nextRecent});
      if (label) showFeedback(tr('已切换模型 · ', 'Model changed · ') + label, 'success');
    });
  }

  function quickCycleModel() {
    if (!guardReady(tr('切换模型', 'Switch model'))) return;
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
            showFeedback(tr('已轮换模型 · ', 'Cycled model · ') + label, 'success');
          } else {
            // Prune stale/unavailable model from recentModels and fall back to Pi's cycle_model.
            updateUiSettings({recentModels: uiSettings.recentModels.filter(item => item !== nextKey)});
            void chat.cycleModel().then(next => {
              if (next) showFeedback(tr('已轮换模型 · ', 'Cycled model · ') + modelName(next), 'success');
              else openMenu('models');
            });
          }
        });
        return;
      }
    }
    void chat.cycleModel().then(next => {
      if (next) showFeedback(tr('已轮换模型 · ', 'Cycled model · ') + modelName(next), 'success');
      else openMenu('models');
    });
  }

  function selectThemePreset(preset: ThemePreset) {
    const meta = THEME_PRESETS.find(t => t.id === preset);
    if (!meta) return;
    updateUiSettings({theme: preset});
    setPalette(applyThemePreset(preset));
    showFeedback(tr(`已切换主题 · ${meta.label}`, `Theme · ${meta.label}`), 'success');
  }

  function openPlanReview(planText: string) {
    const clean = planText.trim();
    if (!clean) {
      showFeedback(tr('暂无可供审阅的方案内容', 'No plan to review'));
      return;
    }
    const preview = [
      tr('实施计划预览', 'Plan preview'),
      tr('a 批准 · s 修改 · v 完整滚动 · c 复制 · Esc 退出', 'a Approve · s Edit · v View · c Copy · Esc Exit'),
      '',
      ...clean.split('\n').slice(0, 120),
    ];
    const options: Choice[] = [
      {
        group: tr('审阅操作', 'Review'),
        label: tr('批准并开始执行', 'Approve and start'),
        detail: 'a',
        preview,
        action: () => {
          setPlanMode(false);
          pendingPlanReviewRef.current = false;
          if (guardReady(tr('执行计划', 'Execute plan'))) {
            void chat.prompt(tr('方案已批准，请按上述计划开始实施，并在完成后运行相关测试验证。', 'Approved. Implement the plan and run the relevant tests.'));
          }
        },
      },
      {
        group: tr('审阅操作', 'Review'),
        label: tr('提出修改意见', 'Request edits'),
        detail: 's',
        preview,
        action: () => {
          setPlanMode(true);
          setValue(draft(tr('请修改上述方案：', 'Please revise the plan: ')));
          setFocus('draft');
        },
      },
      {
        group: tr('审阅操作', 'Review'),
        label: tr('查看完整方案（可滚动）', 'View plan'),
        detail: 'v',
        preview,
        action: () => {
          setCodeOffset(0);
          setSelection(0);
          setMenu({
            id: ++serial.current,
            kind: 'code',
            description: tr('完整实施计划 · ↑↓ 滚动 · ←→ 横移 · Esc 返回审阅', 'Plan · ↑↓ Scroll · ←→ Pan · Esc Back'),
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
        group: tr('审阅操作', 'Review'),
        label: tr('复制方案 Markdown', 'Copy Markdown'),
        detail: 'c',
        keepOpen: true,
        preview,
        action: () => copyText(clean, () => showFeedback(tr('已复制方案内容', 'Plan copied'), 'success')),
      },
      {
        group: tr('审阅操作', 'Review'),
        label: tr('退出审阅（关闭 Plan 模式）', 'Exit plan review'),
        detail: 'q',
        preview,
        action: () => {
          setPlanMode(false);
          showFeedback(tr('已退出 Plan 模式', 'Plan mode off'));
        },
      },
    ];
    showOptions('plan', options, tr('审阅完成后按 a 批准实施，按 v 滚动全文，或按 s 补充修改建议', 'a Approve · v View · s Suggest changes'));
  }

  function newSession() {
    if (guardReady(tr('新建会话', 'New session'))) {
      setFocus('draft');
      void chat.switchSession();
    }
  }

  function pickWorkspace() {
    if (!workspace) return;
    void openWorkspace(workspace)
      .catch(() => showFeedback(tr('在 Rex 中按 ⌘K 切换工作区。', 'Use ⌘K to switch Rex workspace.')));
  }

  function openRexSplit() {
    if (!workspace) {
      showFeedback(tr('当前不在 Rex 工作区中', 'Outside Rex'));
      return;
    }
    void splitWorkspace(workspace, chat.options.cwd, 'right')
      .catch(error => showFeedback(tr('分屏失败 · ', 'Split failed · ') + errorText(error), 'warning'));
  }

  function copyLastAssistant() {
    const last = [...state.items].reverse().find(item => item.kind === 'assistant');
    if (last && last.kind === 'assistant') {
      copyText(last.text, () => showFeedback(tr('已复制最近一条回复', 'Latest reply copied'), 'success'));
    } else {
      showFeedback(tr('当前会话暂无可复制的回复', 'Nothing to copy'));
    }
  }

  function beginAgentReply(template: string) {
    setFocus('draft');
    if (attachmentsRef.current.get(liveFileKey())?.length || picking.current || resolvingPastes.current) {
      showFeedback(tr('请先处理附件再回复子代理', 'Finish handling attachments before replying'), 'warning');
      return;
    }
    const current = currentValue.current;
    if (current.text) {
      showFeedback(tr('已保留草稿 · Ctrl+S 暂存后重试', 'Draft kept · Ctrl+S to stash, then retry'), 'info');
      return;
    }
    const next = draft(template);
    historyIndex.current = -1;
    draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, current, next, 'other');
    setValue(next);
  }

  function openSupervisorDecision(requestId: string, agent: string) {
    const sendReply = (msg: string) => {
      const command = tr(`请回复子代理 ${agent} 的决策请求 (replyTo: "${requestId}")：${msg}`, `Reply to agent ${agent} (replyTo: "${requestId}"): ${msg}`);
      if (chat.snapshot().phase === 'working') void chat.steer(command);
      else if (guardReady(tr('回复子代理', 'Reply to agent'))) void chat.prompt(command);
    };
    showOptions('supervisor', [
      {label: tr('✓ 批准执行', '✓ Approve'), detail: tr('允许子代理继续', 'Allow agent to continue'), action: () => sendReply(tr('批准执行，请按计划继续。', 'Approved. Continue as planned.'))},
      {label: tr('⏸ 继续待命', '⏸ Wait'), detail: tr('暂不执行新操作', 'Pause actions'), action: () => sendReply(tr('暂不执行新操作，请保持待命。', 'Please wait for further instructions.'))},
      {
        label: tr('✎ 自定义回复 / 改派任务', '✎ Reply or reassign'),
        detail: tr('填入输入框', 'Insert into draft'),
        action: () => beginAgentReply(tr(`回复子代理 ${agent} (replyTo: "${requestId}")：`, `Reply to agent ${agent} (replyTo: "${requestId}"): `)),
      },
    ], `${agent} · ${requestId.slice(0, 8)}`);
  }

  function inspectSubagent(agent: SubagentAgent, back?: () => void) {
    setCodeOffset(0);
    const id = ++serial.current;
    const hasTraceFile = Boolean(agent.sessionFile || agent.transcriptPath);
    const initial = formatAgentModalLines(agent);
    setMenu({
      id,
      kind: 'subagent',
      options: initial,
      description: hasTraceFile ? tr(`${agent.name} · 正在加载完整轨迹…`, `${agent.name} · Loading trace…`) : agent.name,
      ...(back ? {back} : {}),
    });
    setQuery(draft());
    setSelection(0);
    if (hasTraceFile) {
      void readSubagentTrace(agent).then(traceLines => {
        if (serial.current !== id) return;
        setMenu({id, kind: 'subagent', options: traceLines, description: agent.name, ...(back ? {back} : {})});
      }).catch(() => undefined);
    }
  }

  function toggleAllExpand() {
    const allSteps = content.flatMap(row => row.children && row.tool ? [row.tool, ...row.children] : []);
    const targets = [...new Set([...allSteps, ...items.flatMap(i => i.kind === 'tool' || i.kind === 'thinking' ? [i.id] : [])])];
    if (!targets.length) {
      showFeedback(tr('暂无可展开的工具或思考块', 'Nothing to expand'));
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
        showFeedback(tr('当前目录不是 Git 仓库', 'Not a Git repository'));
        return;
      }
      const branchName = chat.snapshot().branch?.name ?? 'HEAD';
      if (!git.dirty) {
        chat.addNotice(tr(`Git 工作区干净 (${branchName})`, `Git clean (${branchName})`));
        return;
      }
      const header = tr(`Git 状态 (${branchName}) · 暂存 ${git.staged} · 修改 ${git.modified} · 未跟踪 ${git.untracked}`, `Git (${branchName}) · ${git.staged} staged · ${git.modified} modified · ${git.untracked} untracked`);
      chat.addNotice([header, ...git.files].join('\n'));
      setOffset(undefined);
    });
  }

  function stop() {
    if (localQueue.length) setPaused(true);
    clearFeedback();
    pendingPlanReviewRef.current = false;
    void chat.stop();
  }

  function runBuiltin(cmd: string, arg: string, preserveDraft?: Draft) {
    if (preserveDraft) setValue(preserveDraft);
    if (!canExecute(cmd, chat, guardReady)) return;
    dispatchBuiltin(cmd, arg, preserveDraft);
  }

  function dispatchBuiltin(cmd: string, arg: string, preserveDraft?: Draft) {
    if (planMode && /^\/(bg|claude|codex|worktree|branch|reload|compact|collab|split|export|window|peers|peer-to-peer)$/.test(cmd)) return planWarning();
    if (cmd !== '/commands') {
      const recent = new Set([cmd,...readLocal('commands:recent').split('\n').filter(Boolean)]);
      void writeLocalAsync('commands:recent',[...recent].slice(0,6).join('\n'));
    }
    executeBuiltin(cmd, arg, {
      chat, openMenu, showFeedback,
      prefill: text => { setValue(draft(text)); setFocus('draft'); },
      showExport: path => { if (workspace) void openInRex(workspace, path).catch(() => undefined); },
      runViewAction: action => runViewAction(action, arg, preserveDraft),
    });
  }

  function runViewAction(cmd: string, arg: string, preserveDraft?: Draft) {
    switch (cmd) {
      case '/bg': runJob(arg); return;
      case '/tasks': showOptions('tasks', [], '/bg <command>'); return;
      case '/new': newSession(); return;
      case '/model':
        if (arg) {
          const reqSerial = serial.current;
          void chat.models().then(models => {
            if (serial.current !== reqSerial || chat.snapshot().phase !== 'ready') return;
            const match = findModelMatch(models, arg);
            if (match) {
              switchModelWithRecent(match.provider, match.id, modelName(match));
            } else {
              showFeedback(tr(`未找到匹配 "${arg}" 的模型`, `No model matching "${arg}"`), 'warning');
              openMenu('models');
              setQuery(draft(arg));
            }
          }).catch(error => showFeedback(tr('获取模型列表失败 · ', 'Model list failed · ') + errorText(error), 'warning'));
        } else {
          openMenu('models');
        }
        return;
      case '/plan':
        if (arg.toLowerCase() === 'review') {
          const latestPlan = [...items].reverse().find(i => i.kind === 'assistant' && i.text.trim());
          if (latestPlan && latestPlan.kind === 'assistant') openPlanReview(latestPlan.text);
          else showFeedback(tr('当前会话暂无可审阅的回复方案', 'No plan in this session'));
          return;
        }
        if (arg) {
          if (!guardReady(tr('启动 Plan 规划', 'Start planning'))) return;
          setPlanMode(true);
          pendingPlanReviewRef.current = true;
          void chat.prompt(buildPlanPrompt(arg), [], 'local', arg);
          return;
        }
        {
          const next = !planMode;
          setPlanMode(next);
          if (!next) pendingPlanReviewRef.current = false;
          showFeedback(next ? tr('已开启 Plan 只读规划模式 · 发送需求将先生成方案待审阅', 'Plan mode on · Review before execution') : tr('已关闭 Plan 规划模式', 'Plan mode off'));
        }
        return;
      case '/theme':
        if (arg) {
          const needle = arg.toLowerCase();
          const matched = THEME_PRESETS.find(t => t.id === needle || t.label.toLowerCase().includes(needle));
          if (matched) selectThemePreset(matched.id);
          else showFeedback(tr(`未找到主题 "${arg}" · 可选: ${THEME_PRESETS.map(t => t.id).join(', ')}`, `Theme "${arg}" not found · ${THEME_PRESETS.map(t => t.id).join(', ')}`), 'warning');
          return;
        }
        showOptions('actions', THEME_PRESETS.map(preset => ({
          group: tr('主题色板', 'Theme'),
          label: preset.label,
          detail: preset.description,
          active: uiSettings.theme === preset.id,
          action: () => selectThemePreset(preset.id),
        })), tr('选择界面主题色板（自动本地持久化）', 'Choose a theme · Saved locally'));
        return;
      case '/todos':
        if (!turnTodos) {
          showFeedback(tr('当前轮次暂无任务清单', 'No tasks'));
          return;
        }
        setTodoExpanded(open => !open);
        return;
      case '/quit':
        requestQuit(preserveDraft ?? draft());
        return;
      case '/copy': copyLastAssistant(); return;
      case '/expand': toggleAllExpand(); return;
      case '/edit': openExternalEditor(preserveDraft?.text ?? value.text); return;
      case '/agents': if (subagentRuns.length) toggleSubagentPanel(); else openMenu('collab'); return;
      case '/peer': {
        if (!peerServer) {
          showFeedback(noListener);
          return;
        }
        const nextName = arg.replace(/^@+/, '').trim();
        if (!nextName) {
          showFeedback(tr(`当前窗口角色名：@${peerName()} · 用法: /peer 新名称`, `@${peerName()} · /peer NAME to rename`));
          return;
        }
        renamePeer(nextName);
        return;
      }
      case '/peer-to-peer':
        return handoffCommand(arg, {chat, selfName: peerName(), peerId: peerServer?.id, guardReady, showFeedback, showOptions});
      case '/notify': {
        const next = !uiSettings.notifications;
        updateUiSettings({notifications: next});
        showFeedback(next ? tr('已开启完成与确认通知', 'Notifications enabled') : tr('已关闭桌面通知', 'Notifications off'));
        return;
      }
      case '/diff': {
        const id = ++serial.current;
        setCodeOffset(0);
        setSelection(0);
        setQuery(draft());
        setMenu({id, kind: 'diff'});
        void gitDiffIndex(chat.options.cwd).then(diffFiles => {
          if (serial.current !== id) return;
          if (!diffFiles.length) {
            setMenu({id, kind: 'diff', options: [], description: tr('工作区没有变更', 'No changes')});
            return;
          }
          const totalAdded = diffFiles.reduce((sum, f) => sum + f.added, 0);
          const totalDeleted = diffFiles.reduce((sum, f) => sum + f.deleted, 0);
          const diffDesc = tr(`${diffFiles.length} 个改动文件 · +${totalAdded} -${totalDeleted} · Enter 查看`, `${diffFiles.length} files · +${totalAdded} -${totalDeleted} · Enter to view`);
          const options: Choice[] = diffFiles.map(file => {
            const statParts = [file.added ? `+${file.added}` : '', file.deleted ? `-${file.deleted}` : ''].filter(Boolean);
            const statLabel = statParts.join(' ') || (file.section === 'Untracked' ? 'new' : '0');
            return {
              group: diffLabels[diffTabs.indexOf(file.section)],
              label: oneLine(file.path),
              detail: statLabel,
              search: `${file.path} ${file.section}`,
              preview: [`${file.path}  (${statLabel})`],
              diffFile: file,
            };
          });
          setMenu(old=>old?.id===id ? {...old,options,description:diffDesc} : old);
        }).catch(e => menuError(e, id, 'diff'));
        return;
      }
      case '/files': pickReference(); return;
      case '/status': showGitStatus(); return;
      case '/split': openRexSplit(); return;
    }
  }

  function executeCommand(rawText: string, mode: 'default' | 'followUp' = 'default', prevDraft?: Draft) {
    const text = rawText.trim();
    if (!text) return;
    const saved = prevDraft ?? draft(rawText);

    // Handle built-in slash commands (case-insensitive) BEFORE busy steer/followUp so they never leak to the LLM.
    const {cmd, arg} = splitCommand(text);
    if (BUILTIN_COMMANDS.has(cmd)) {
      if (!canExecute(cmd, chat, guardReady)) return;
      pushBoundedHistory(historyRef.current, rawText);
      historyIndex.current = -1;
      setValue(draft());
      setFocus('draft');
      setOffset(undefined);
      dispatchBuiltin(cmd, arg);
      return;
    }

    // Direct shell execution: !cmd / !!cmd — never send to steer/followUp while busy.
    if (text.startsWith('!')) {
      if (!guardReady(tr('执行 Shell 命令', 'Run shell'))) return;
      const exclude = text.startsWith('!!');
      const shellCmd = text.slice(exclude ? 2 : 1).trim();
      if (!shellCmd) {
        showFeedback(tr('用法: !命令（写入上下文）或 !!命令（仅本地执行）', '!command includes output in context, !!command runs locally'));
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
      showFeedback(tr('正在停止，草稿已保留', 'Stopping. Draft saved'));
      return;
    }
    if (live.phase !== 'working' && !guardReady(tr('发送消息', 'Send message'))) return;

    const targetSession = live.state?.sessionId;
    const prevDraftSeq = live.draft?.sequence ?? 0;
    pushBoundedHistory(historyRef.current, rawText);
    historyIndex.current = -1;
    clearDraftOrRestoreStash();
    setFocus('draft');
    setOffset(undefined);

    if (live.phase === 'working') {
      const req = mode === 'followUp' ? chat.followUp(rawText) : chat.steer(rawText);
      void req.then(ok => {
        if (ok) showFeedback(mode === 'followUp' ? tr('已加入跟进队列', 'Queued') : tr('已发送实时引导', 'Steering sent'));
        else restoreRejected(saved, [], targetSession, prevDraftSeq);
      });
      return;
    }
    agentPanel.closeFinished();
    const outgoing = planMode ? buildPlanPrompt(rawText) : rawText;
    if (planMode) pendingPlanReviewRef.current = true;
    void chat.prompt(outgoing, [], 'local', rawText).then(ok => {
      if (ok === false) {
        if (planMode) pendingPlanReviewRef.current = false;
        restoreRejected(saved, [], targetSession, prevDraftSeq);
      }
    });
  }

  function planWarning() {
    showFeedback(tr('只读规划中，先用 /plan 退出规划模式', 'Read-only plan active. Leave with /plan first'), 'warning');
  }

  function submit(mode: 'default' | 'followUp' = 'default') {
    if (planMode && !/^\/(quit|exit)$/i.test(value.text.trim()) && (busy || (/^[!/]/.test(value.text.trimStart()) && !/^\/(plan|help|quit|exit|diff|files|tasks)(?:\s|$)/i.test(value.text.trimStart())))) return planWarning();
    if (picking.current || resolvingPastes.current) return showFeedback(tr('正在添加附件…', 'Attaching…'), 'input');
    if (state.phase === 'connecting' && !state.state && (value.text.trim() || files.length)
        && !/^[!/]/.test(value.text.trimStart())) {
      clearFeedback();
      setStartupSend({text: value.text, files, plan: planMode});
      return;
    }
    if (mode === 'followUp' && busy && !files.length && value.text.trim() && !/^[!/]/.test(value.text.trimStart())) return enqueue();
    if (!files.length) return executeCommand(value.text, mode, value);
    const live = chat.snapshot();
    const liveSession = live.state?.sessionId;
    if (!liveSession || (live.phase !== 'ready' && live.phase !== 'working')) {
      return showFeedback(tr('请稍候，附件已保留', 'Please wait. Attachments retained'), 'input');
    }
    if (files.reduce((n, f) => n + f.size, 0) > maxBytes) {
      return showFeedback(tr('附件合计超过 16 MiB · Ctrl+G 移除附件', 'Over 16 MiB · Ctrl+G to remove files'), 'input');
    }
    const liveModel = live.state?.model;
    if (files.some(f => 'image' in f) && liveModel?.input && !liveModel.input.includes('image')) {
      return showFeedback(tr('当前模型不支持图片 · Ctrl+P 切换模型，附件已保留', 'Images unsupported · Ctrl+P to change model. Files retained'), 'input');
    }
    if (isBuiltinOrBash(value.text)) {
      return showFeedback(tr('附件请随普通消息或技能发送，或按 Ctrl+G 移除', 'Send attachments with messages or skills. Ctrl+G to remove'), 'input');
    }

    if (mode === 'followUp' && live.phase === 'working' && !/^[!/]/.test(value.text.trimStart())) return enqueue();
    const prevDraft = value;
    const prevFiles = files;
    const prevDraftSeq = live.draft?.sequence ?? 0;
    setAttachments(old => {
      const next = new Map(old);
      next.delete(attachmentKey(liveSession));
      return next;
    });
    if (value.text.trim()) pushBoundedHistory(historyRef.current, value.text);
    historyIndex.current = -1;
    clearFeedback();
    clearDraftOrRestoreStash();
    setFocus('draft');
    setOffset(undefined);

    if (live.phase === 'ready') {
      agentPanel.closeFinished();
      const outgoing = planMode ? buildPlanPrompt(prevDraft.text || tr('请基于附件内容制定只读实施计划', 'Create a read-only plan based on the attachments')) : prevDraft.text;
      if (planMode) pendingPlanReviewRef.current = true;
      void chat.prompt(outgoing, prevFiles, 'local', prevDraft.text).then(ok => {
        if (ok === false) {
          if (planMode) pendingPlanReviewRef.current = false;
          restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
        }
      });
    } else if (mode === 'followUp') {
      void chat.followUp(prevDraft.text, prevFiles).then(ok => {
        if (ok) showFeedback(tr('已加入跟进队列', 'Queued'));
        else restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
      });
    } else {
      void chat.steer(prevDraft.text, prevFiles).then(ok => {
        if (ok) showFeedback(tr('已发送实时引导', 'Steering sent'));
        else restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
      });
    }
  }

  // Keep the submitted draft visible. Never send edits, restored drafts or
  // commands automatically, or carry an armed submission across a failed start.
  const submitStartup = useEffectEvent(() => submit());
  useEffect(() => {
    if (!startupSend) return;
    if (startupSend.text !== value.text || startupSend.files !== files || startupSend.plan !== planMode) {
      setStartupSend(undefined);
      return;
    }
    if (state.phase === 'connecting') return;
    setStartupSend(undefined);
    if (ready && chat.snapshot().phase === 'ready' && !extension && !menu && !picking.current && !resolvingPastes.current) submitStartup();
  }, [startupSend, value.text, files, planMode, state.phase, extension, menu, chat, ready, setStartupSend]);

  function runWithDraft(item: SlashItem, saved: Draft) {
    if (item.fromPi) {
      // Pi skills and templates go at the start of the draft so the user can review or add arguments before sending.
      const prefix = item.command + ' ';
      const next = prependDraft(saved, prefix);
      historyIndex.current = -1;
      setValue({...next, cursor: saved.cursor + prefix.length});
      return;
    }
    if (item.command === '/name') {
      if (guardReady(tr('重命名', 'Rename'))) openMenu('rename');
      setValue(saved);
      return;
    }
    runBuiltin(item.command.toLowerCase(), '', saved);
  }

  function chooseMention(index: number) {
    const candidate = mentionCandidates[clamp(index, 0, Math.max(0, mentionCandidates.length - 1))];
    if (!candidate || !mention) return;
    if (candidate.kind === 'file') rememberFile(candidate.value);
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
        description: files.length + tr(' 个文件 · 操作累计 ', ' files · actions ') + changeStats(files)});
    };
    const options: Choice[] = files.map((file, index) => {
      const lines = previews.get(file.path) ?? [];
      const label = oneLine(file.path);
      const openFile = () => void openProjectFile(chat.options.cwd, file.path)
        .catch(() => showFeedback(tr('无法打开 ', 'Cannot open ') + label, 'warning'));
      return {
        label, detail: changeStats([file]), openFile,
        preview: [label, ...lines],
        action: () => {
          setCodeOffset(0);
          setSelection(0);
          setMenu({id: ++serial.current, kind: 'code', description: label + tr(' · Esc 返回本轮变更', ' · Esc Back'),
            back: () => showList(index), options: diffChoices(lines)});
        },
      };
    });
    options.push({label: tr('工作区 Diff', 'Workspace diff'), detail: '/diff', action: () => runBuiltin('/diff', '')});
    showList(0);
  }

  function toggleTool(id: string) {
    const index = content.findIndex(line => line.tool === id);
    const target = content[index];
    if (target?.turnFiles) return reviewTurn(target);
    if (target?.subagentRunId && (target.workflowResult || target.subagentAgentId)) {
      const run = findSubagentRun(subagentRuns, target.subagentRunId);
      if (!run) return;
      const agent = target.workflowResult ? workflowResult(run) : run.agents.find(a => a.id === target.subagentAgentId);
      if (agent) inspectSubagent(agent);
      return;
    }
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

  function copyDraftSelection() {
    const {start, end} = selectionRange(value);
    if (end > start) copyText(value.text.slice(start, end), () => showFeedback(tr('已复制选中内容', 'Selection copied'), 'success'));
  }

  function cutDraftSelection() {
    const {start, end} = selectionRange(value);
    if (start === end) return;
    setStartupSend(undefined);
    copyText(value.text.slice(start, end), () => {
      // Clipboard writes may finish after the selection or session changed.
      const current = currentValue.current;
      const range = selectionRange(current);
      if (current.text !== value.text || range.start !== start || range.end !== end || liveFileKey() !== fileKey) {
        showFeedback(tr('选区已变化，仅复制原选区', 'Selection changed. Original text copied only'));
        return;
      }
      const next = insert(current, '');
      historyIndex.current = -1;
      draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, current, next, 'other');
      setValue(old => old === current ? next : old);
      showFeedback(tr('已剪切选中内容', 'Selection cut'), 'success');
    });
  }

  function endDraftDrag() {
    clearInterval(draftDrag.current?.timer);
    draftDrag.current = undefined;
  }

  function requestQuit(saved: Draft = value) {
    const risk = jobs.list.some(j => !j.end) || busy || state.asyncSubagents?.runs.some(r => ['running','queued'].includes(r.state ?? ''))
      || saved.text.trim() || sessionEditor.hasUnsavedContent()
      || hasPending || state.queuedCount || picking.current || resolvingPastes.current || startupSend;
    if (risk && uiSettings.confirmQuitBusy && Date.now() - quitArmedAtRef.current > 2000) {
      quitArmedAtRef.current = Date.now();
      showFeedback(tr('有任务、队列或草稿 · 2 秒内再按 Ctrl+Q 确认退出', 'Work or drafts pending · Press Ctrl+Q again within 2s to quit'), 'warning');
      return;
    }
    sessionEditor.saveBeforeQuit(saved);
    exit();
  }

  function keyInput(input: string, key: Key) {
    if (key.eventType === 'release') return;
    endDraftDrag();
    const route = routeKey(input, key, {
      preview: Boolean(preview), small, dialog: Boolean(panel), searching: Boolean(find),
      drafting: focus === 'draft', selected: value.anchor !== undefined,
      armed: Boolean(startupSend), offline: state.phase === 'offline',
    });
    switch (route) {
      case 'ignore': return;
      case 'undo': return keyInput('z', {...key, super: false, ctrl: true});
      case 'cut': return cutDraftSelection();
      case 'copy': return copyDraftSelection();
      case 'selectAll': return setValue(selectAll(value));
      case 'closePreview': return setPreview(undefined);
      case 'openPreview':
        if (preview && attachmentTools.preview) void previewImage(preview).catch(error => setPreviewError(errorText(error)));
        return;
      case 'cancelStartup': return setStartupSend(undefined);
      case 'retry':
        setStartupSend(undefined);
        void chat.reload();
        return;
      case 'clearSelection': return setValue({...value, anchor: undefined, selectionTop: undefined});
      case 'quit': return requestQuit();
      case 'toggleMouse':
        process.stdout.write(nativeSelect ? mouseOn : mouseOff);
        setNativeSelect(!nativeSelect);
        return;
    }
    if (highlight) {
      setHighlight(undefined);
      drag.current = undefined;
      if (key.escape || (key.ctrl && input === 'c')) return;
    }
    if (route === 'dialog') return handleDialogKey(input, key, {
      showFeedback, insertQuote, openMenu, tabLabels, historySearch, newFromHub, sessionMore, storedSession,
      confirmArchive, modal, longestCodeWidth, renamePeer, peerTargetRef, peerName, workspace, copyText,
      insertAt() {
        historyIndex.current = -1;
        setValue(old => insert(old, '@'));
      },
    });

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
    if (route === 'find' && find) {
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

    if (mentionOpen && dispatchCompletion(key, mentionItems.length, {
      dismiss: () => setDismissedMentionStart(mention?.start),
      select: setMentionSelection,
      choose: () => chooseMention(safeMentionSelection),
    })) return;
    if (slashOpen && dispatchCompletion(key, slashMatches.length, {
      dismiss: () => setDismissedSlashStart(slash?.start),
      select: setSlashSelection,
      choose: completeOnly => chooseSlash(safeSlashSelection, completeOnly),
    })) return;

    if (key.escape || (key.ctrl && input === 'c')) {
      if (focus === 'subagents' && !key.ctrl) {
        closeSubagentPanel();
        return;
      }
      if (busy) stop();
      else if (key.ctrl) requestQuit();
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
            showFeedback(tr('已清空草稿（按 ↑ 可恢复）', 'Draft cleared (↑ restores)'));
          } else {
            openMenu('rewind');
          }
        } else {
          lastEscapeAtRef.current = now;
          showFeedback(hasDraft ? tr('再按一次 Esc 清空草稿', 'Esc again to clear draft') : tr('再按一次 Esc 打开 Rewind 检查点', 'Esc again to rewind'));
        }
      }
      return;
    }
    const control = controlLetters.indexOf(input.toLowerCase());
    if (key.ctrl && !key.meta && !key.shift && control >= 0) return shortcut((uiSettings.controls ?? defaultControls)[control]);
    if (key.ctrl && dispatchControl(input, key.end, focus === 'draft' && value.text.length > 0, {
      openMenu, newSession, toggleAgents: toggleSubagentPanel,
      externalEditor: () => openExternalEditor(value.text),
      pasteImage: () => {
        if (attachmentTools.clipboard) void pickAttachment('clipboard');
        else showFeedback(tr('缺少图片剪贴板工具 · Ctrl+G 可引用项目路径', 'No clipboard tool · Ctrl+G to reference files'), 'input');
      },
      attachments: manageAttachments,
      cycleModel: quickCycleModel, expand: toggleAllExpand, latest: () => setOffset(undefined),
    })) return;

    // Shift+Tab cycles thinking level quickly (Codex / Claude Code ergonomics)
    if (key.tab && key.shift) {
      if (guardReady(tr('切换推理级别', 'Switch reasoning'))) void chat.cycleLevel();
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
      return agentPanel.handleKey(input, key, {
        inspectSubagent, beginAgentReply, copyText, workspace, stop: busy ? stop : undefined, help: () => openMenu('help'),
        openAgent(targetAgent) {
          const pendingSup = targetAgent.runId ? pendingSupervisorByRun.get(targetAgent.runId) : undefined;
          if (pendingSup) openSupervisorDecision(pendingSup.requestId, pendingSup.agent);
          else inspectSubagent(targetAgent);
        },
      });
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
    if (key.upArrow && !value.text && localQueue.length) return openMenu('queue');
    if (sessionEditor.browseHistory(key, editor)) return;

    // Alt+Enter queues follow-up when busy; inserts newline when idle
    if (key.return && key.meta && busy && (value.text.trim() || files.length)) {
      submit('followUp');
      return;
    }
    if (key.return && !key.shift && !key.meta) {
      submit();
      return;
    }
    sessionEditor.editDraft(input, key, draftWidth);
  }

  useInput(keyInput);
  usePaste(text => {
    if (small || preview) return;
    if (panel?.field) setField(old => insert(old, extension?.method === 'input' || menu?.kind === 'rename' || menu?.kind === 'peerName' ? oneLine(text) : text));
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
        setValue(old => {
          const next = pasteDraft(old, text);
          draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, old, next, 'other');
          return next;
        });
        return;
      }
      const pasteSession = liveFileKey();
      resolvingPastes.current++;
      setStartupSend(undefined);
      void resolvePastedPaths(text, chat.options.cwd).then(async resolved => {
        if (liveFileKey() !== pasteSession) return;
        if (!resolved) {
          historyIndex.current = -1;
          setValue(old => pasteDraft(old, text));
          return;
        }
        const notes: string[] = [];
        if (resolved.imagePaths.length > 0) {
          try {
            const added = await readAttachments(resolved.imagePaths);
            if (liveFileKey() !== pasteSession) return;
            if (added.length) {
              const existing = attachmentsRef.current.get(pasteSession) ?? [];
              const merged = mergeAttachments(existing, added, 'append', maxBytes);
              if (merged.overflow) {
                showFeedback(tr('图片附件合计超过 16 MiB，未添加', 'Images exceed 16 MiB'), 'warning');
              } else {
                const nextMap = setBoundedMap(attachmentsRef.current, pasteSession, merged.files, MAX_ATTACHMENT_SESSIONS);
                attachmentsRef.current = nextMap;
                setAttachments(nextMap);
                notes.push(tr(`已挂载 ${added.length} 张图片 (${added.map(f => f.name).join(', ')})`, `Attached ${added.length} images (${added.map(f => f.name).join(', ')})`));
              }
            }
          } catch (error) {
            if (liveFileKey() !== pasteSession) return;
            showFeedback(tr('挂载图片失败 · ', 'Image failed · ') + errorText(error), 'warning');
          }
        }
        const mentionTokens = resolved.mentions.map(rel => '@' + (/\s/.test(rel) ? JSON.stringify(rel) : rel));
        const inlineParts = [...mentionTokens, ...resolved.passthrough];
        if (inlineParts.length > 0) {
          if (liveFileKey() !== pasteSession) return;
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
            notes.push(tr('已转为引用 ', 'Referenced ') + `${mentionTokens.slice(0, 3).join(' ')}${mentionTokens.length > 3 ? ` +${mentionTokens.length - 3}` : ''}`);
          }
        }
        if (notes.length > 0) showFeedback(notes.join(' · '), 'success');
      }).catch(() => {
        if (liveFileKey() !== pasteSession) return;
        historyIndex.current = -1;
        setValue(old => pasteDraft(old, text));
      }).finally(() => { resolvingPastes.current--; });
    }
  });

  useResetOnChange([sessionId, draftWidth, layout.inputRows, panel, find, value.text], endDraftDrag);
  useEffect(() => () => clearInterval(draftDrag.current?.timer), []);

  const updateDraftDrag = useEffectEvent((phase: 'drag' | 'release' | 'scroll') => {
    const active = draftDrag.current;
    if (!active) return;
    const {view, origin, pointer: {x, y}, anchor, text} = active;
    if (panel || find || text !== currentValue.current.text) return endDraftDrag();
    active.moved ||= x !== origin.x || y !== origin.y;
    if (phase === 'release') {
      endDraftDrag();
      if (!active.moved) {
        setValue({...view.clicked(x, y), selectionTop: view.top});
        return;
      }
    }
    const height = layout.inputRows;
    const direction = y < 0 ? -1 : y >= height ? 1 : 0;
    const lastTop = Math.max(0, view.lineCount - height);
    if (phase === 'scroll') active.top = clamp(active.top + direction, 0, lastTop);
    const canScroll = direction < 0 ? active.top > 0 : direction > 0 && active.top < lastTop;
    if (!canScroll) {
      clearInterval(active.timer);
      active.timer = undefined;
    } else if (phase === 'drag' && !active.timer) {
      active.timer = setInterval(() => updateDraftDrag('scroll'), 80);
    }
    // Keep the original visual lines throughout the gesture, including folded chips.
    const row = active.top - view.top + clamp(y, 0, height - 1);
    const hit = view.clicked(x, row, 'drag');
    setValue({...hit, anchor: hit.cursor === anchor ? undefined : anchor, selectionTop: active.top});
  });

  const terminalEvent = useEffectEvent((event: TerminalEvent) => {
    if (event.kind === 'scheme') {
      setPalette(applyScheme(event.scheme));
      return;
    }
    if (preview) {
      if (event.kind === 'click') setPreview(undefined);
      return;
    }
    if (small) return;
    if (event.kind === 'functionKey') {
      if (extension || menu || find || nativeSelect) return;
      return shortcut((uiSettings.keys ?? defaultKeys)[event.number - 3]);
    }
    if (event.kind !== 'help' && event.kind !== 'settings' && event.kind !== 'wheel') {
      const x = event.x - layout.laneLeft;
      const y = event.y - layout.inputY;
      const inChat = !panel && !slashOpen && !mentionOpen && items.length > 0 && x >= 2 && x < layout.lane - 2
        && event.y >= layout.chatY && event.y < layout.chatY + layout.chatRows;
      if (expandedReply && event.kind === 'click' && !inChat) setExpandedReply(undefined);
      const inDraft = !panel && !find && x >= 1 && x < layout.lane - 1 && y >= 0 && y < layout.inputRows;
      if (event.kind === 'context') {
        endDraftDrag();
        if (inDraft && value.text) {
          setFocus('draft');
          showOptions('draft', [
            {label: tr('复制', 'Copy'), tone: value.anchor === undefined ? 'muted' : 'text',
              action: value.anchor === undefined ? undefined : copyDraftSelection},
            {label: tr('剪切', 'Cut'), detail: '⌘X', tone: value.anchor === undefined ? 'muted' : 'text',
              action: value.anchor === undefined ? undefined : cutDraftSelection},
            {label: tr('全选', 'Select all'), action: () => setValue(selectAll(value))},
          ]);
          if (value.anchor === undefined) setSelection(2);
        }
        return;
      }
      if (event.kind === 'click') {
        endDraftDrag();
        if (inDraft) {
          drag.current = undefined;
          setHighlight(undefined);
          setFocus('draft');
          const origin = {x: Math.max(0, x - 4), y};
          const hit = editor.clicked(origin.x, y, 'drag');
          draftDrag.current = {view: editor, anchor: hit.cursor, text: value.text, origin,
            pointer: origin, top: editor.top, moved: false};
          setValue({...hit, selectionTop: editor.top});
          return;
        }
        if (!panel && value.anchor !== undefined) setValue({...value, anchor: undefined, selectionTop: undefined});
      } else if (draftDrag.current) {
        draftDrag.current.pointer = {x: Math.max(0, x - 4), y};
        updateDraftDrag(event.kind);
        return;
      }
      if (modal && panel) {
        const surface = modalDragSurface(modal, panel, safeSelection);
        if (event.kind === 'click') {
          modalDragRef.current = undefined;
          setModalHighlight(undefined);
          const origin = surface ? modalTextEndpoint(surface.lines, surface.rect, surface.scroll, event.x, event.y, false) : undefined;
          if (origin) {
            modalDragRef.current = {origin, screenOrigin: {x: event.x, y: event.y}, moved: false};
            return;
          }
        } else if (modalDragRef.current) {
          if (!surface) {
            if (event.kind === 'release') {
              modalDragRef.current = undefined;
              setModalHighlight(undefined);
            }
            return;
          }
          const {origin, screenOrigin} = modalDragRef.current;
          modalDragRef.current.moved ||= event.x !== screenOrigin.x || event.y !== screenOrigin.y;
          const head = modalTextEndpoint(surface.lines, surface.rect, surface.scroll, event.x, event.y, true) ?? origin;
          const span = range(origin, head);
          if (modalDragRef.current.moved) setModalHighlight(span);
          if (event.kind === 'release') {
            const moved = modalDragRef.current.moved;
            modalDragRef.current = undefined;
            if (!moved) pointer.press(event, 'dialog');
            else {
              const text = modalSelectedText(surface.lines, span);
              if (text) copyText(text, () => setFeedback({text: tr('已复制选中内容', 'Selection copied'), kind: 'success'}));
              setModalHighlight(undefined);
            }
          }
          return;
        }
      }
      const point = clampDragPoint(event.x, event.y, layout, top);
      if (event.kind === 'click') {
        drag.current = undefined;
        setHighlight(undefined);
        if (inChat) {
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
          if (!moved) {
            // Only collapsed replies register a stats button. Dispatch can open a different reply.
            if (expandedReply) setExpandedReply(undefined);
            pointer.press(event, 'main');
          } else {
            const text = selectedText(content, layout.lane - 4, span);
            if (text) {
              copyText(text, () => setFeedback({text: tr('已复制选中内容', 'Selection copied'), kind: 'success', quote: text}));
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
  const wheelRegion = useEffectEvent(() =>
    panel || slashOpen || mentionOpen ? 'menu' : 'chat');
  useEffect(() => {
    const unsubscribe = terminal.listen(terminalEvent, wheelRegion);
    if (process.stdout.isTTY) process.stdout.write(schemeOn);
    return () => {
      if (process.stdout.isTTY) process.stdout.write(schemeOff);
      unsubscribe();
    };
  }, [terminal]);

  // Stable callback bridge so React.memo subtrees (Composer, DialogPanel, SlashPopup, Toast) skip unrelated re-renders.
  const callbacks = {
    onRowAction,
    onJumpRow: (rowIndex: number) => setOffset(normalizeOffset(clamp(rowIndex, 0, bottom), bottom)),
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
    ...agentPanel.selection,
    onInspectSubagent: inspectSubagent,
    onToggleTodos: () => setTodoExpanded(open => !open),
    onCloseFind: () => setFind(undefined),
    onQueue: () => openMenu('queue'),
    onLatest: () => setOffset(undefined),
    onInspect: () => openMenu('inspect'),
    onSearchSessions: () => openMenu('sessions'),
    onProject: () => void pickWorkspace(),
    onPeerSettings: () => openPeerSettings(false),
    onActions: () => openMenu('actions'),
    onNew: newFromHub,
    onMore: sessionMore,
    onChooseSlash: (index: number) => chooseSlash(index),
    onChooseMention: (index: number) => chooseMention(index),
    onCloseMenu: closeMenu,
    onChooseMenu: choose,
    onSessionTab: (index: number) => {
      if (!menu || !historySearch || extension || tab === index) return;
      setMenu({...menu, tab: index});
      setSelection(0);
    },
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
    onJumpRow: (rowIndex: number) => callbacksRef.current.onJumpRow(rowIndex),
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
    onInspect: () => callbacksRef.current.onInspect(),
    onSearchSessions: () => callbacksRef.current.onSearchSessions(),
    onProject: () => callbacksRef.current.onProject(),
    onPeerSettings: () => callbacksRef.current.onPeerSettings(),
    onActions: () => callbacksRef.current.onActions(),
    onNew: () => callbacksRef.current.onNew(),
    onMore: (s: Session) => callbacksRef.current.onMore(s),
    onChooseSlash: (index: number) => callbacksRef.current.onChooseSlash(index),
    onChooseMention: (index: number) => callbacksRef.current.onChooseMention(index),
    onCloseMenu: () => callbacksRef.current.onCloseMenu(),
    onChooseMenu: (index: number) => callbacksRef.current.onChooseMenu(index),
    onSessionTab: (index: number) => callbacksRef.current.onSessionTab(index),
    onSearchClick: (pt: Point) => callbacksRef.current.onSearchClick(pt),
    onFieldClick: (pt: Point) => callbacksRef.current.onFieldClick(pt),
  }), []);

  const rawOverlay = modal
    ?? (slashOpen ? slashBounds(layout, slashMatches.length)
      : mentionOpen ? slashBounds(layout, mentionItems.length) : undefined);
  const {x: overlayX, y: overlayY, width: overlayWidth, height: overlayHeight} = rawOverlay ?? {};
  const overlayRect = useMemo(
    () => overlayX === undefined || overlayY === undefined || overlayWidth === undefined || overlayHeight === undefined
      ? undefined : {x: overlayX, y: overlayY, width: overlayWidth, height: overlayHeight},
    [overlayX, overlayY, overlayWidth, overlayHeight],
  );

  if (small) return <Text color={color.secondary}>{tr('请放大窗格 · Ctrl+Q 退出', 'Enlarge pane · Ctrl+Q Quit')}</Text>;

  if (preview) return <PictureViewer picture={preview} width={columns} height={height}
    canOpen={Boolean(attachmentTools.preview)} error={previewError}/>;

  const w = layout.lane;
  const toast = feedback?.kind !== 'input' ? feedback : undefined;
  const switching = state.phase === 'switching';
  const offline = state.phase === 'offline';
  const inputWarning = feedback?.kind === 'input' ? feedback.text : '';
  const statusIsLiveActivity = Boolean(animating && !nativeSelect && !inputWarning && state.activity);
  const statusText = offline ? tr('Pi 已断开 · Ctrl+R 重试 · Ctrl+Q 退出', 'Pi disconnected · Ctrl+R Retry · Ctrl+Q Quit')
    : nativeSelect ? tr('原生选择模式 · Ctrl+Y 恢复鼠标操作', 'Native selection · Ctrl+Y to restore mouse')
    : inputWarning || (ready ? state.activity : '');
  const statusTone = offline ? color.error : inputWarning ? color.warning : color.muted;
  const queueCount = state.queuedCount + localQueue.length;
  const queueBadge = queueCount ? (paused ? 'Ⅱ ' : '') + tr('队列 ', 'Queue ') + queueCount : '';
  const subagentBadge = (() => {
    if (subagentDockHeight > 0 || !activeSubagentRun) return '';
    if (!isOrchestratedPanelRun(activeSubagentRun) && activeSubagentRun.status !== 'running') return '';
    const counts = runCounts(activeSubagentRun);
    if (!counts.total || counts.unreported || activeSubagentRun.status === 'paused') {
      return tr('子代理 ', 'Agents ') + agentStatusLabels[activeSubagentRun.status]
        + (counts.unreported && activeSubagentRun.status !== 'unreported' ? ' · ' + counts.unreported + ' ' + agentStatusLabels.unreported : '');
    }
    const finished = counts.done + counts.failed + counts.stopped;
    return tr(`子代理 ${finished}/${counts.total}`, `Agents ${finished}/${counts.total}`) + (counts.delivered ? tr(` · ${counts.delivered} 已投递`, ` · ${counts.delivered} delivered`) : '');
  })();
  const showStop = busy && state.phase !== 'stopping';
  const showLatest = top < bottom && (!showStop || !queueBadge || w >= 40);

  const idleHints = ready && !modal ? focus === 'tools' ? GUIDE_TOOLS : showLatest && !value.text ? GUIDE_LATEST : undefined : undefined;

  function retry(turn: number) {
    if (!guardReady(tr('重试', 'Retry'))) return;
    showOptions('retry', [
      {label: tr('取消', 'Cancel'), action: () => {}},
      {label: tr('分叉并重新发送', 'Fork and resend'), action: () => void chat.revisit(turn, true)},
    ], tr('用当前模型重发，保留原会话。文件修改不会撤销，命令和工具可能再次执行。', 'Keeps the original session. Files remain changed. Tools may run again.'));
  }

  async function onRowAction(row: ChatRow, action: RowAction, x = 0) {
    if (action === 'stats') {
      setExpandedReply(row.reply);
    } else if (action === 'copy') {
      const id = row.code?.id ?? items[row.anchor ?? -1]?.id;
      copyText(row.code?.source ?? row.copy ?? '', () => {
        if (id) setCheck({id, action: 'copy'});
      });
    } else if (action === 'fork') {
      const turn = row.forkTurn;
      if (turn === undefined || !guardReady(tr('分叉会话', 'Fork session'))) return;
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
          {label: tr('复制', 'Copy'), action: () => copyText(item.text, () => showFeedback(tr('已复制消息', 'Message copied'), 'success'))},
        ];
        if (ready && !item.localOnly) options.unshift({label: tr('编辑', 'Edit'), detail: tr('分叉并编辑', 'Fork and edit'), action: () => void chat.revisit(turn, false)});
        if (!item.localOnly && item.failed) options.unshift({label: tr('重试', 'Retry'), action: () => retry(turn)});
        if ((showImages || attachmentTools.preview) && item.pictures?.length) {
          const pictures = item.pictures;
          options.push({label: tr('预览图片', 'Preview image'), action: () => {
            if (pictures.length === 1) return viewPicture(pictures[0]!);
            showOptions('message', pictures.map(file => ({label: file.name, action: () => viewPicture(file)})));
          }});
        } else if (attachmentTools.preview && !item.localOnly && item.text.includes('[图片]') && item.id !== 'pending-prompt') {
          options.push({label: tr('预览图片', 'Preview image'), action: () => {
            const reqId = ++serial.current;
            const reqSession = chat.snapshot().state?.sessionId;
            void chat.forkMessages().then(messages => {
              if (serial.current !== reqId || chat.snapshot().state?.sessionId !== reqSession) return;
              const pictures = recoverPrompt(messages[turn]?.content).files.filter(f => 'image' in f);
              if (!pictures.length) return showFeedback(tr('没有可预览的图片', 'No images'));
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
          detail: tr('原会话', 'Parent session'),
          action: () => { if (guardReady(tr('切换会话', 'Switch session'))) void chat.switchSession(parentPath); },
        }];
        return showOptions('related', options);
      }
      if (row.code) {
        setCodeOffset(0);
        const subtitle = (row.code.language || 'text') + ' · ' + row.code.lines + tr(' 行', ' lines');
        return showOptions('code', row.code.source.split('\n').map(label => ({label})), subtitle);
      }
      if (row.copy) {
        setCodeOffset(0);
        const fullPane = Math.max(layout.lane, layout.columns - 2);
        const viewerWidth = Math.max(20, fullPane - 2 - (fullPane >= 36 ? 6 : 4));
        const rendered = renderMarkdown(row.copy, viewerWidth);
        const subtitle = tr(`全屏查看 · ${rendered.length} 行 · ←→ 横移 · Esc 返回`, `Fullscreen · ${rendered.length} lines · ←→ Pan · Esc Back`);
        return showOptions('code', rendered.map(r => ({label: cleanText(r.text)})), subtitle);
      }
    } else if (action === 'press') {
      if (row.picture) return viewPicture(row.picture);
      if (row.supervisor && !row.supervisor.resolved) {
        return openSupervisorDecision(row.supervisor.requestId, row.supervisor.agent);
      }
      if (row.turnFiles?.length) return reviewTurn(row);
      if (row.tool) {
        setToolFocus(row.tool);
        return toggleTool(row.tool);
      }
      const target = targetAt(row.text, x - (row.marker ? 3 : 0));
      if (!target) return;
      if (showImages && !/^https?:/.test(target) && /\.(png|jpe?g|gif|webp)$/i.test(target)) {
        const req = ++serial.current;
        try {
          const [file] = await readAttachments([await projectFilePath(chat.options.cwd, target)]);
          if (!file || !('image' in file)) throw new Error(tr('图片格式不受支持', 'Unsupported image format'));
          if (req === serial.current && sessionId === chat.snapshot().state?.sessionId) showPicture(file);
        } catch (error) {
          showFeedback(errorText(error), 'warning');
        }
        return;
      }
      const opening = /^https?:/.test(target)
        ? workspace ? openInRex(workspace, target) : undefined
        : openProjectFile(chat.options.cwd, target);
      if (opening) void opening.catch(() => showFeedback(tr('无法打开 ', 'Cannot open ') + target, 'warning'));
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
      <IconOverlay.Provider value={overlayRect}>
        <Box width={w} height={height} marginLeft={layout.laneLeft} flexDirection="column">
          {layout.chatY > 0 && <Row width={w}/>}
          <ChatViewport width={w} chatY={layout.chatY} chatRows={layout.chatRows} laneLeft={layout.laneLeft}
            content={content} top={top} items={items} check={check} expandedReply={expandedReply} selectionSpan={selectionSpan}
            focusedTool={focusedTool} ready={ready} theme={palette}
            showWelcome={showWelcome} hasModal={Boolean(modal)} overlayRect={overlayRect}
            setupHint={ready && !hasSelectedModel(activeModel)} listenStatus={listenStatus}
            onAction={ui.onRowAction} onJumpRow={ui.onJumpRow} onModel={ui.onModel} onResume={ui.onSearchSessions}
            project={project}/>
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
                {previewRows > 0 && (overlayRect ? <Box height={previewRows}/> :
                  <PictureStrip pictures={pictures} width={w} onSelect={showPicture}/>)}
                {showWidgetDock && <ExtensionWidgets widgets={aboveWidgets} width={w} theme={palette}/>}
              </Box>
          )}
          <StatusBar width={w} hidden={Boolean(modal)} find={Boolean(find && findView)} findRow={findView?.rows[0]}
            matchCount={matches.length} matchIndex={matchIndex}
            toast={toast} statusIsLiveActivity={statusIsLiveActivity} activity={startupSend ? tr('连接后发送 · Esc 取消', 'Send when ready · Esc Cancel') : state.activity}
            startedAt={state.turnStartedAt} streamChars={liveStreamChars} showRate={!hasRunningTool} animating={animating}
            statusText={statusText} idleHints={idleHints} statusTone={statusTone}
            subagentBadge={subagentBadge} queueBadge={queueBadge} showLatest={showLatest} scrollPercent={scrollPercent} showStop={showStop} theme={palette}
            onCloseFind={ui.onCloseFind} onInsertQuote={ui.insertQuote} onSubagents={ui.onSubagents} onQueue={ui.onQueue}
            onInspect={ready && focus === 'draft' ? ui.onInspect : undefined} onLatest={ui.onLatest} onStop={ui.onStop}/>
          {hideComposer
            ? <Box width={w} height={layout.formHeight} flexShrink={0}/>
            : <Composer layout={layout} value={value.text} view={editor}
              model={model} thinking={thinking}
              busy={busy} canGuide={state.canGuide} stopping={state.phase === 'stopping'} ready={ready}
              offline={offline} focused={focus === 'draft' && !panel} planMode={planMode} theme={palette}
              onEdit={ui.onEdit} onModel={ui.onModel} onThinking={ui.onThinking}
              filenames={filenames} onManage={ui.onManage}/>}
          <Row width={w}/>
          <FooterBar onPeerSettings={listenStatus === 'auto' ? ui.onPeerSettings : undefined} mode={uiSettings.statusLine} cost={state.stats?.cost} width={footerWidth(w)} cwd={chat.options.cwd}
            branch={state.branch} git={state.git} ctxGauge={ctxGauge} hasWorkspace={Boolean(workspace)}
            theme={palette} onSessions={ui.onSearchSessions} onBranch={ui.onBranch}
            onProject={ui.onProject} onContext={ui.onContext} onActions={ui.onActions}/>
          {bottomPad > 0 && <Row width={w}/>}
        </Box>
      </IconOverlay.Provider>
      {slashOpen && <SlashPopup layout={layout} items={slashMatches} selected={safeSlashSelection} theme={palette} onChoose={ui.onChooseSlash}/>}
      {mentionOpen && <SlashPopup layout={layout} items={mentionItems} selected={safeMentionSelection} theme={palette} onChoose={ui.onChooseMention}/>}
      {modal && panel && <DialogPanel panel={panel} selected={safeSelection} metrics={modal}
        fieldView={panelFieldView} searchView={panelSearchView} modalSelection={modalHighlight} theme={palette}
        onSessionTab={ui.onSessionTab} onNew={ui.onNew} onMore={ui.onMore} onNavigate={setSelection} onClose={ui.onCloseMenu} onChoose={ui.onChooseMenu} onSearch={ui.onSearchClick} onField={ui.onFieldClick}/>}
    </Box>
  </PointerContext.Provider>;
}
