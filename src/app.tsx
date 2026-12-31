import {useSessionActions} from './session-actions.js';
import {useSideQuestion} from './use-side-question.js';
import {useWorkbenchMenus} from './use-workbench-menus.js';
import {sessionRows, sessionTabs, diffLabels, toolTabs} from './workbench.js';
import {controlLetters, defaultControls, type Shortcut} from './shortcuts.js';
import {type PeerListener, type PeerPolicy, type PeerScope} from './peer-listener.js';
import {policyLabels, showPeerMenu} from './settings-menu.js';
import {tr} from './locale.js';
import {useApp, useInput, useWindowSize, type Key} from 'ink';
import {basename} from 'node:path';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  chatActivity,
  clamp,
  MAX_CACHED_SESSIONS,
  normalizeOffset,
  pushBoundedHistory,
  setBounded,
} from './app-helpers.js';
import {previewImage, tools as attachmentTools, type Picture} from './attachments.js';
import {type Chat} from './chat.js';
import {usePendingQueue} from './use-pending-queue.js';
import {draft, edit, insert, recordDraftChange, selectAll, type Draft} from './editor.js';
import {inlineImages} from './image-layer.js';
import {type IconName} from './icons.js';
import {latestTurnAssistantText} from './inspector.js';
import {type Choice} from './panels.js';
import {dispatchCompletion, dispatchControl, routeKey} from './keyboard.js';
import {peerChoices} from './peer-menu.js';
import {createPeerReader, type PeerInfo} from './peer-bus.js';
import {Pointer, type Point} from './pointer.js';
import {searchHistory} from './sessions.js';
import {useDialogState, useDialogController} from './use-dialog.js';
import {
  modelKey,
  readUiSettings,
  recordRecentModel,
  writeUiSettingsAsync,
  type UiSettings,
} from './settings.js';
import {useSubagentPanel} from './use-subagent-panel.js';
import {
  findSubagentRun,
  formatAgentModalLines,
  indexSubagents,
  readSubagentTrace,
  type SubagentAgent,
} from './subagents.js';
import {
  copyToClipboard,
  editInExternalEditor,
  mouseOff,
  mouseOn,
  notifyTerminal,
  type TerminalInput,
} from './terminal.js';
import {cleanText, errorText, modelName, oneLine} from './text.js';
import {applyThemePreset, THEME_PRESETS, type ThemePreset} from './theme.js';
import {titleOf, type Item} from './transcript.js';
import {useSessionEditor} from './use-session-editor.js';
import {type ChatRow, contextGauge, type Feedback} from './views.js';
import {openWorkspace, rexContext, splitWorkspace} from './workspace.js';
import {useChatLayout} from './use-chat-layout.js';
import {useCompletions} from './use-completions.js';
import {useResetOnChange} from './use-reset-on-change.js';
import {useTerminalInput} from './use-terminal-input.js';
import {createMenuActions} from './menu-actions.js';
import {useCommandActions} from './use-command-actions.js';
import {ChatScreen} from './chat-screen.js';
import {useDialogLayout, type HistoryHits} from './use-dialog-layout.js';
import {createAttachmentActions} from './attachment-actions.js';
import {createRowActions} from './row-actions.js';
import {createPlanReview} from './plan-review.js';

export {footerMetrics} from './chat-viewport.js';

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export function App({
  chat,
  terminal,
  listener,
  onBindPeerNotice,
  onRedraw,
}: {
  chat: Chat;
  terminal: TerminalInput;
  listener: PeerListener;
  onBindPeerNotice?: (fn: (note: string) => void) => void;
  onRedraw?: () => void;
}) {
  const [{server: peerServer, status: listenStatus, policy, temporary}, setListener] = useState(
    listener.snapshot,
  );
  const [peerInvalid, setPeerInvalid] = useState(
    () => !listener.override && Boolean(listener.initial.invalid),
  );
  const invalidPeerNotified = useRef(false);
  const state = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const {columns, rows: height} = useWindowSize();
  const {exit} = useApp();

  const [pointer] = useState(() => new Pointer());
  const [, setRedrawTick] = useState(0);
  const peerTargetRef = useRef<PeerInfo | undefined>(undefined);
  const [find, setFind] = useState<Draft>();
  const [matchIndex, setMatchIndex] = useState(0);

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
  const pendingPlanReviewRef = useRef<symbol>(undefined);
  const modalKeyRef = useRef<string | undefined>(undefined);
  const [feedback, setRawFeedback] = useState<Feedback & {modalKey?: string}>();
  const setFeedback = useCallback(
    (next: Feedback | undefined) =>
      setRawFeedback(next ? {...next, modalKey: modalKeyRef.current} : undefined),
    [],
  );
  const showFeedback = useCallback((text: string, kind: Feedback['kind'] = 'info') => {
    setRawFeedback({text, kind, modalKey: modalKeyRef.current});
  }, []);
  const clearFeedback = useCallback(() => setRawFeedback(undefined), []);
  const guardReady = useCallback(
    (action: string): boolean => {
      const phase = chat.snapshot().phase;
      if (phase === 'ready') {
        clearFeedback();
        return true;
      }
      showFeedback(
        phase === 'working' || phase === 'stopping'
          ? tr('这轮结束后可以', 'After this turn you can ') + action
          : phase === 'offline'
            ? tr('Pi 已断开 · Ctrl+R 重试 · Ctrl+Q 退出', 'Pi disconnected · Ctrl+R Retry · Ctrl+Q Quit')
            : tr('请稍候 · Pi 正在准备', 'Pi is starting…'),
      );
      return false;
    },
    [chat, clearFeedback, showFeedback],
  );
  const changeArchive = useCallback(
    async (id: string, archived: boolean) => {
      try {
        await chat.setArchived(id, archived);
      } catch (error) {
        showFeedback(tr('无法更新归档 · ', 'Archive update failed · ') + errorText(error), 'warning');
      }
    },
    [chat, showFeedback],
  );

  const sessionEditor = useSessionEditor(chat, state, showFeedback, onSessionSwitch);
  const {
    value,
    setValue,
    currentValue,
    draftHistoryRef,
    historyRef,
    historyIndex,
    attachmentsRef,
    liveFileKey,
    fileKey,
    files,
    firstQuestion,
    hasConversation,
    startupSend,
    setStartupSend,
  } = sessionEditor;
  const picking = useRef(false);
  const resolvingPastes = useRef(0);
  const [focus, setFocus] = useState<'draft' | 'tools' | 'subagents'>('draft');
  const prevPhaseRef = useRef(state.phase);
  const prevTurnStartedRef = useRef<number | undefined>(state.turnStartedAt);
  const lastNotifiedDialogRef = useRef<string | undefined>(undefined);
  const lastNotifiedSupervisorRef = useRef<string | undefined>(undefined);
  const lastEscapeAtRef = useRef(0);
  const quitArmedAtRef = useRef(0);
  const quittingRef = useRef(false);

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
  // Extension choices must never inherit selection changes from a background menu.
  const [extensionSelection, setExtensionSelection] = useState(0);
  const visibleDialog = state.dialog
    ? {...dialog, selection: extensionSelection, setSelection: setExtensionSelection}
    : dialog;
  const {menu, setMenu, setSelection, setCodeOffset, query, setQuery, setField, serial, showOptions} = dialog;
  const [historyHits, setHistoryHits] = useState<HistoryHits>();

  const readPeers = useMemo(() => createPeerReader(peerServer?.id), [peerServer]);

  const positions = useRef(new Map<string, number>());

  const ready = state.phase === 'ready';
  const busy = state.phase === 'working' || state.phase === 'stopping';

  const items = useMemo<Item[]>(
    () =>
      state.pending
        ? [...state.items, {kind: 'user', id: 'pending-prompt', text: state.pending}]
        : state.items,
    [state.items, state.pending],
  );
  const activity = useMemo(() => chatActivity(items), [items]);
  const {pendingSupervisorByRun, latestUnresolvedSupervisor, hasActiveTool, lastToolIndex} = activity;
  const subagentRuns = useMemo(
    () => indexSubagents(items, state.asyncSubagents, lastToolIndex).runs,
    [items, state.asyncSubagents, lastToolIndex],
  );
  const agentPanel = useSubagentPanel(
    subagentRuns,
    uiSettings.autoOpenSubagents,
    focus,
    setFocus,
    showFeedback,
  );
  const {
    openSubagentPanel,
    closeSubagentPanel,
    toggleSubagentPanel,
    subagentPanelOpen,
    activeSubagentRun,
    latestMultiRun,
  } = agentPanel;

  const pendingSupervisorRunIds = useMemo(
    () => (pendingSupervisorByRun.size ? new Set(pendingSupervisorByRun.keys()) : EMPTY_STRING_SET),
    [pendingSupervisorByRun],
  );

  const sessionId = state.state?.sessionId;
  const queue = usePendingQueue(
    chat,
    state,
    sessionEditor,
    Boolean((menu && !menu.sideQuestion) || state.dialog || planMode || state.stepPlan?.status === 'running'),
    showFeedback,
  );
  const {localQueue, setPaused, leaveSession, hasPending} = queue;
  useLayoutEffect(() => {
    if (!peerServer) return;
    peerServer.isComposerBusy = () =>
      Boolean(
        chat.planning ||
          currentValue.current.text ||
          (attachmentsRef.current.get(liveFileKey())?.length ?? 0) ||
          picking.current,
      );
    return () => {
      peerServer.isComposerBusy = undefined;
    };
  }, [peerServer, chat, currentValue, attachmentsRef, liveFileKey]);
  const viewport = useChatLayout({
    columns,
    height,
    state,
    items,
    activity,
    agentPanel,
    sessionEditor,
    palette,
    showImages,
    todoExpanded,
    find,
    matchIndex,
    expanded,
    offset,
    setOffset,
  });
  const {draftWidth, layout, editor, subagentDockHeight, small, content, findWidth, matches, bottom, top} =
    viewport;
  useLayoutEffect(() => {
    if (focus === 'subagents' && (!activeSubagentRun || !subagentDockHeight || small)) setFocus('draft');
  }, [focus, activeSubagentRun, subagentDockHeight, small]);
  const project = oneLine(basename(chat.options.cwd)) || '/';
  const peerName = listener.getName;
  const listenerFailed = tr(
    '窗口监听失败，请检查配置及临时目录权限、路径长度',
    'Listener failed. Check path length and Pi/temp directory permissions',
  );
  const noListener =
    listenStatus === 'failed' ? listenerFailed : tr('已关闭本窗口监听', 'Incoming tasks off');
  const savedName = useMemo(
    () => state.sessions.find((s) => s.id === sessionId)?.customName,
    [state.sessions, sessionId],
  );
  const namedSession = oneLine(state.state?.sessionName ?? '') || savedName;
  const sessionTitle = useMemo(
    () => namedSession || titleOf(firstQuestion ? [firstQuestion] : []),
    [namedSession, firstQuestion],
  );
  const sessions = useMemo(() => {
    const list = state.sessions.map((session) =>
      session.id === sessionId ? {...session, title: sessionTitle} : session,
    );
    if (sessionId && !list.some((session) => session.id === sessionId)) {
      list.unshift({
        id: sessionId,
        title: sessionTitle,
        path: state.state?.sessionFile ?? '',
        modified: Date.now(),
      });
    }
    return list;
  }, [sessionId, sessionTitle, state.sessions, state.state?.sessionFile]);
  const activeSession = useMemo(() => sessions.find((s) => s.id === sessionId), [sessions, sessionId]);

  const ctxGauge = useMemo(() => contextGauge({stats: state.stats}, palette), [state.stats, palette]);

  const extension = state.dialog;
  const modalKey = extension ? 'ext:' + extension.id : menu ? 'menu:' + menu.id : undefined;
  modalKeyRef.current = modalKey;
  const modalNotice = feedback && modalKey && feedback.modalKey === modalKey ? feedback : undefined;

  useEffect(() => {
    const notice = state.notice;
    if (notice) setFeedback({text: notice.text, kind: notice.error ? 'warning' : 'info'});
  }, [state.notice, setFeedback]);

  useEffect(() => {
    if (!feedback) return;
    const delay = feedback.kind === 'warning' || feedback.kind === 'input' || feedback.quote ? 4000 : 2000;
    const timer = setTimeout(() => setRawFeedback(undefined), delay);
    return () => clearTimeout(timer);
  }, [feedback]);

  function onSessionSwitch(sessionId: string, old?: string) {
    if (old) {
      // Invalidate outstanding loaders and back callbacks owned by the previous session.
      serial.current++;
      setMenu(undefined);
      dialog.outlineRestoreRef.current = undefined;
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
    pendingPlanReviewRef.current = undefined;
    setTodoExpanded(false);
    setFocus('draft');
  }

  const initializeDialog = useEffectEvent(() => {
    if (!extension) return;
    setField(draft(extension.method === 'editor' ? extension.prefill : ''));
    setExtensionSelection(0);
    if (uiSettings.notifications && lastNotifiedDialogRef.current !== extension.id) {
      lastNotifiedDialogRef.current = extension.id;
      notifyTerminal(
        tr('Pi Chat · 需要确认', 'Pi Chat · Confirmation required'),
        oneLine(extension.title) || tr('扩展请求确认', 'Extension requests confirmation'),
      );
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
      pendingPlanReviewRef.current = undefined;
      prevTurnStartedRef.current = undefined;
      return;
    }
    if (prev === 'working' && state.phase === 'ready') {
      const elapsed = started !== undefined ? Date.now() - started : 0;
      if (uiSettings.notifications && (elapsed >= 10_000 || latestTurnHasMultiSubagent)) {
        notifyTerminal(
          'Pi Chat · ' + project,
          latestTurnHasMultiSubagent
            ? tr('子代理任务已完成', 'Agent task complete')
            : tr('长任务已完成', 'Task complete'),
        );
      }
      prevTurnStartedRef.current = undefined;
      if (pendingPlanReviewRef.current) {
        pendingPlanReviewRef.current = undefined;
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

  const completions = useCompletions({
    chat,
    state,
    workspace,
    sessionEditor,
    readPeers,
    small,
    enabled: !menu && !extension && !find && focus === 'draft',
  });
  const {
    slash,
    slashMatches,
    slashOpen,
    safeSlashSelection,
    setSlashSelection,
    setDismissedSlashStart,
    mention,
    mentionItems,
    mentionOpen,
    safeMentionSelection,
    setMentionSelection,
    setDismissedMentionStart,
    chooseMention,
  } = completions;

  const filter = query.text.trim().toLowerCase();
  const tab = menu?.tab ?? (menu?.kind === 'archive' ? 3 : 0);
  const archivedTab = tab === 3;
  const historySearch = menu?.kind === 'sessions' || menu?.kind === 'archive' || menu?.kind === 'dashboard';
  const helpTabs = useMemo(() => [tr('常用快捷键', 'Essentials'), tr('全部键位', 'All bindings')], []);
  const tabLabels = historySearch
    ? sessionTabs
    : menu?.kind === 'diff' && !menu.turnReview
      ? diffLabels
      : menu?.kind === 'tools'
        ? toolTabs
        : menu?.kind === 'help'
          ? helpTabs
          : undefined;
  const historyKind = menu?.kind;
  useEffect(() => {
    if (!historySearch || !filter || !historyKind) return;
    const kind = historyKind;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const snippets = new Map<string, {id?: string; snippet: string}>();
      void searchHistory(
        sessions.filter((s) => !!s.archived === archivedTab),
        filter,
        controller.signal,
        snippets,
      ).then((ids) => {
        if (!controller.signal.aborted) setHistoryHits({filter, kind, archived: archivedTab, ids, snippets});
      });
    }, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [historySearch, filter, sessions, historyKind, archivedTab]);

  const pendingFind = useRef<{session: string; query: string} | undefined>(undefined);
  useEffect(() => {
    if (pendingFind.current?.session === sessionId && pendingFind.current && ready) {
      setFind(draft(pendingFind.current.query));
      setMatchIndex(0);
      pendingFind.current = undefined;
    }
  }, [sessionId, ready]);
  const sessionChoices = useMemo(() => {
    if (!historySearch) return [];
    const hits =
      historyHits?.filter === filter && historyHits.archived === archivedTab
        ? historyHits.snippets
        : undefined;
    return sessionRows(sessions, sessionId, tab, (s) => {
      if (s.archived) return void changeArchive(s.id, false);
      if (hits?.has(s.id) && s.id === sessionId) {
        setFind(draft(filter));
        setMatchIndex(0);
      } else if (s.id === sessionId) showFeedback(tr('已在当前会话', 'Already active'));
      else if (s.path && guardReady(tr('切换会话', 'Switch session'))) {
        pendingFind.current = hits?.has(s.id) ? {session: s.id, query: filter} : undefined;
        void chat.switchSession(s.path);
      }
      setFocus('draft');
    }).map((option) => {
      const hit = option.session && hits?.get(option.session.id);
      return filter ? {...option, group: undefined, snippet: hit?.snippet} : option;
    });
  }, [
    historySearch,
    sessions,
    sessionId,
    tab,
    historyHits,
    filter,
    archivedTab,
    chat,
    changeArchive,
    guardReady,
    showFeedback,
  ]);

  const collabOpen = menu?.kind === 'collab';
  const collabRuns = useMemo(
    () => (collabOpen ? indexSubagents(items, state.asyncSubagents, lastToolIndex, 'delegation').runs : []),
    [collabOpen, items, state.asyncSubagents, lastToolIndex],
  );
  const collabRun = menu?.collabRunId ? findSubagentRun(collabRuns, menu.collabRunId) : undefined;
  const sessionActions = menu?.kind === 'actions' && !menu.options;
  const needsSessions = historySearch || sessionActions;
  const missingSession =
    needsSessions && ready && hasConversation && !state.sessions.some((s) => s.id === sessionId);
  // The first on-disk entry can appear without a change of session ID or path.
  const sessionSource = useMemo(
    () => ({sessionId, file: state.state?.sessionFile}),
    [sessionId, state.state?.sessionFile],
  );
  useEffect(() => {
    if (needsSessions && sessionSource.sessionId) void chat.refreshSessions();
  }, [chat, needsSessions, sessionSource]);
  useEffect(() => {
    if (missingSession && sessionId) void chat.refreshSessions();
  }, [chat, missingSession, sessionId]);

  const actionContext = {
    chat,
    state,
    items,
    sessionEditor,
    dialog,
    queue,
    viewport,
    completions,
    workspace,
    uiSettings,
    peerName,
    guardReady,
    showFeedback,
    setFocus,
    setOffset,
    switchModelWithRecent,
  };
  const {pickAttachment, manageAttachments, pickReference} = createAttachmentActions(actionContext, {
    showImages,
    project,
    picking,
    clearFeedback,
    viewPicture,
  });
  const {onRowAction, onChatContext, insertQuote, toggleTool} = createRowActions(actionContext, {
    sessions,
    setExpandedReply,
    setCheck,
    showImages,
    showPicture,
    viewPicture,
    expanded,
    setExpanded,
    setToolFocus,
    subagentRuns,
    inspectSubagent,
    openSupervisorDecision,
    copyText,
    clearFeedback,
    runBuiltin: (cmd, arg) => runBuiltin(cmd, arg),
  });
  const {choices, runJob, jobs, openActionsMenu, openTaskLog, taskLogInfo, queueInfo} = useWorkbenchMenus(
    actionContext,
    {
      activeSession,
      sessions,
      sessionChoices,
      historySearch,
      changeArchive,
      confirmArchive: (session, back) => confirmArchive(session, back),
      pickWorkspace,
      ctxGauge,
      listenStatus,
      policy,
      hasActiveTool,
      tab,
      collabRun,
      collabRuns,
      manageAttachments,
      newSession,
      openPeerSettings,
      uiSettingsRef,
      updateUiSettings,
      selectThemePreset,
      insertQuote,
      copyText,
      openMenu: (kind) => openMenu(kind),
      planWarning: () => planWarning(),
    },
  );
  const {panel, modal, scrollPreview, safeSelection, panelFieldView, panelSearchView, longestCodeWidth} =
    useDialogLayout({
      chat,
      state,
      items,
      dialog: visibleDialog,
      viewport,
      completions,
      choices,
      taskLogInfo,
      queueInfo,
      historySearch,
      historyHits,
      filter,
      tab,
      tabLabels,
      collabRuns,
      collabRun,
      ctxGauge,
      modalNotice,
      preview,
      focus,
      setOffset,
    });

  const {choose, closeMenu, restoreList, handleDialogKey} = useDialogController(visibleDialog, {
    chat,
    extension,
    panel,
    safeSelection,
    tab,
    filter,
    subagentPanelOpen,
    setFocus,
    setOffset,
    inspectSubagent,
    openTaskLog,
    taskLogSourceText: taskLogInfo.sourceText,
  });
  const {newFromHub, sessionMore, storedSession, confirmArchive} = useSessionActions(actionContext, {
    historySearch,
    safeSelection,
    changeArchive,
    closeMenu,
    newSession,
    restoreList,
    openMenu: (kind) => openMenu(kind),
  });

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
    else void previewImage(picture).catch((error) => showFeedback(errorText(error), 'warning'));
  }

  useEffect(() => {
    if (!onBindPeerNotice) return;
    onBindPeerNotice((note) => showFeedback(note, 'info'));
    return () => onBindPeerNotice(() => {});
  }, [onBindPeerNotice, showFeedback]);

  useEffect(() => {
    if (process.stdout.isTTY)
      process.stdout.write('\x1b]0;' + (state.title || 'Pi Chat · ' + project) + '\x07');
  }, [state.title, project]);

  function copyText(text: string, onSuccess: () => void) {
    copyToClipboard(text, (error) => {
      if (error) showFeedback(tr('复制失败 · ', 'Copy failed · ') + errorText(error), 'warning');
      else onSuccess();
    });
  }

  function openPeerSettings(intro: boolean) {
    const save = (next: PeerPolicy, scope: PeerScope) => {
      void listener.save(next, scope).then(({saved, state}) => {
        setListener(state);
        if (saved && scope === 'default') setPeerInvalid(false);
        if (!saved) {
          if (scope === 'sync')
            return showFeedback(
              tr('默认值已变化，请重新打开设置', 'Default changed. Reopen settings.'),
              'warning',
            );
          showFeedback(
            next === 'off' && state.status === 'disabled'
              ? tr('本窗口已关闭监听，但无法保存设置', 'Listener off for this window. Save failed.')
              : tr('无法保存，请检查 Pi 配置目录权限', 'Could not save. Check Pi directory permissions'),
            'warning',
          );
          return;
        }
        if (state.status === 'failed') return showFeedback(listenerFailed, 'warning');
        const label = policyLabels[next];
        if (scope !== 'default')
          return showFeedback(tr(`当前窗口 · ${label}`, `This window · ${label}`), 'success');
        showFeedback(
          listener.override && next !== state.policy
            ? tr(`默认已设为${label}，本窗口仍使用启动参数`, `Saved: ${label}. CLI override still active`)
            : tr(`已保存 · ${label}`, `Saved · ${label}`),
          'success',
        );
      });
    };
    const preference = listener.preference();
    showPeerMenu({
      intro,
      current: policy,
      temporary,
      savedPolicy: preference.firstRun ? undefined : preference.policy,
      invalid: preference.invalid,
      override: listener.override,
      failure: listenStatus === 'failed' ? listenerFailed : undefined,
      name: peerServer?.getInfo().name,
      showOptions,
      save,
      rename: editWindowName,
    });
  }

  const notifyInvalidPeer = useEffectEvent(() =>
    showFeedback(
      tr(
        '窗口协作配置异常，已保持关闭监听 · /window 或 F2 修复',
        'Window collaboration config invalid; listener off · /window or F2',
      ),
      'warning',
    ),
  );
  useEffect(() => {
    if (!ready || !peerInvalid || invalidPeerNotified.current) return;
    invalidPeerNotified.current = true;
    notifyInvalidPeer();
  }, [ready, peerInvalid]);

  function editWindowName() {
    setField(draft(peerName()));
    showOptions('peerName', [], tr('仅修改当前窗口名称', 'Rename this window only'));
  }

  function renamePeer(name: string) {
    const updated = listener.rename(name);
    showFeedback(tr(`已将本窗口名称设为 @${updated}`, `Renamed to @${updated}`), 'success');
  }

  function peerActions(peers: PeerInfo[]) {
    const selfName = peerName();
    const pref = listener.override ? undefined : listener.preference();
    const peerPrompt = pref?.invalid
      ? {kind: 'invalid' as const, open: () => openPeerSettings(false)}
      : pref?.firstRun
        ? {kind: 'firstRun' as const, open: () => openPeerSettings(true)}
        : undefined;
    return peerChoices(peers, {
      chat,
      selfName,
      peerServer,
      listenStatus,
      noListener,
      showOptions,
      showFeedback,
      serial,
      openSplit: workspace ? openRexSplit : undefined,
      peerPrompt,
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
          description: tr(
            `@${peer.name} 最近回复 · Esc 返回窗口列表`,
            `@${peer.name} latest reply · Esc Back`,
          ),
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

  const openMenu = createMenuActions(actionContext, {
    peerTargetRef,
    readPeers,
    peerActions,
    sessions,
    sessionTitle,
    offset,
    copyText,
    insertQuote,
    restoreList,
    runWithDraft: (item, saved) => runWithDraft(item, saved),
    planWarning: () => planWarning(),
  });
  function openExternalEditor(initialText: string) {
    const edited = editInExternalEditor(initialText, terminal, {
      restoreMouse: !nativeSelect,
      onAfterSpawn: () => {
        onRedraw?.();
        setRedrawTick((tick) => tick + 1);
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
    void chat.setModel(provider, modelId).then((ok) => {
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
        void chat.setModel(provider, modelId).then((ok) => {
          if (ok) {
            showFeedback(tr('已轮换模型 · ', 'Cycled model · ') + label, 'success');
          } else {
            // Prune stale/unavailable model from recentModels and fall back to Pi's cycle_model.
            updateUiSettings({recentModels: uiSettings.recentModels.filter((item) => item !== nextKey)});
            void chat.cycleModel().then((next) => {
              if (next) showFeedback(tr('已轮换模型 · ', 'Cycled model · ') + modelName(next), 'success');
              else openMenu('models');
            });
          }
        });
        return;
      }
    }
    void chat.cycleModel().then((next) => {
      if (next) showFeedback(tr('已轮换模型 · ', 'Cycled model · ') + modelName(next), 'success');
      else openMenu('models');
    });
  }

  function selectThemePreset(preset: ThemePreset) {
    const meta = THEME_PRESETS.find((t) => t.id === preset);
    if (!meta) return;
    updateUiSettings({theme: preset});
    setPalette(applyThemePreset(preset));
    showFeedback(tr(`已切换主题 · ${meta.label}`, `Theme · ${meta.label}`), 'success');
  }

  const openPlanReview = createPlanReview(actionContext, {pendingPlanReviewRef, setPlanMode, copyText});
  function newSession() {
    if (guardReady(tr('新建会话', 'New session'))) {
      setFocus('draft');
      void chat.switchSession();
    }
  }

  function pickWorkspace() {
    if (!workspace) return;
    void openWorkspace(workspace).catch(() =>
      showFeedback(tr('在 Rex 中按 ⌘K 切换工作区。', 'Use ⌘K to switch Rex workspace.')),
    );
  }

  function openRexSplit() {
    if (!workspace) {
      showFeedback(tr('当前不在 Rex 工作区中', 'Outside Rex'));
      return;
    }
    void splitWorkspace(workspace, chat.options.cwd, 'right').catch((error) =>
      showFeedback(tr('分屏失败 · ', 'Split failed · ') + errorText(error), 'warning'),
    );
  }

  function copyLastAssistant() {
    const last = [...state.items].reverse().find((item) => item.kind === 'assistant');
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
      const command = tr(
        `请回复子代理 ${agent} 的决策请求 (replyTo: "${requestId}")：${msg}`,
        `Reply to agent ${agent} (replyTo: "${requestId}"): ${msg}`,
      );
      if (chat.snapshot().phase === 'working') void chat.steer(command);
      else if (guardReady(tr('回复子代理', 'Reply to agent'))) void chat.prompt(command);
    };
    showOptions(
      'supervisor',
      [
        {
          label: tr('✓ 批准执行', '✓ Approve'),
          detail: tr('允许子代理继续', 'Allow agent to continue'),
          action: () => sendReply(tr('批准执行，请按计划继续。', 'Approved. Continue as planned.')),
        },
        {
          label: tr('⏸ 继续待命', '⏸ Wait'),
          detail: tr('暂不执行新操作', 'Pause actions'),
          action: () =>
            sendReply(tr('暂不执行新操作，请保持待命。', 'Please wait for further instructions.')),
        },
        {
          label: tr('✎ 自定义回复 / 改派任务', '✎ Reply or reassign'),
          detail: tr('填入输入框', 'Insert into draft'),
          action: () =>
            beginAgentReply(
              tr(
                `回复子代理 ${agent} (replyTo: "${requestId}")：`,
                `Reply to agent ${agent} (replyTo: "${requestId}"): `,
              ),
            ),
        },
      ],
      `${agent} · ${requestId.slice(0, 8)}`,
    );
  }

  function inspectSubagent(agent: SubagentAgent, back?: () => void) {
    setCodeOffset(0);
    const id = ++serial.current;
    const hasTraceFile = Boolean(agent.sessionFile || agent.transcriptPath);
    const initial = formatAgentModalLines(agent);
    setMenu({
      id,
      kind: 'subagent',
      loading: hasTraceFile,
      options: initial,
      description: hasTraceFile
        ? tr(`${agent.name} · 正在加载完整轨迹…`, `${agent.name} · Loading trace…`)
        : agent.name,
      ...(back ? {back} : {}),
    });
    setQuery(draft());
    setSelection(0);
    if (hasTraceFile) {
      void readSubagentTrace(agent)
        .then((traceLines) => {
          if (serial.current !== id) return;
          setMenu({
            id,
            kind: 'subagent',
            options: traceLines,
            description: agent.name,
            ...(back ? {back} : {}),
          });
        })
        .catch(() =>
          setMenu((old) =>
            old?.id === id
              ? {...old, loading: false, description: tr('轨迹加载失败', 'Trace unavailable')}
              : old,
          ),
        );
    }
  }

  function toggleAllExpand() {
    const allSteps = content.flatMap((row) => (row.children && row.tool ? [row.tool, ...row.children] : []));
    const targets = [
      ...new Set([
        ...allSteps,
        ...items.flatMap((i) => (i.kind === 'tool' || i.kind === 'thinking' ? [i.id] : [])),
      ]),
    ];
    if (!targets.length) {
      showFeedback(tr('暂无可展开的工具或思考块', 'Nothing to expand'));
      return;
    }
    if (!targets.every((id) => expanded.has(id))) {
      setExpanded(new Set([...expanded, ...targets]));
    } else {
      setExpanded(new Set([...expanded].filter((id) => !targets.includes(id))));
    }
  }

  function showGitStatus() {
    void chat.refreshGit().then((git) => {
      if (!git) {
        showFeedback(tr('当前目录不是 Git 仓库', 'Not a Git repository'));
        return;
      }
      const branchName = chat.snapshot().branch?.name ?? 'HEAD';
      if (!git.dirty) {
        chat.addNotice(tr(`Git 工作区干净 (${branchName})`, `Git clean (${branchName})`));
        return;
      }
      const header = tr(
        `Git 状态 (${branchName}) · 暂存 ${git.staged} · 修改 ${git.modified} · 未跟踪 ${git.untracked}`,
        `Git (${branchName}) · ${git.staged} staged · ${git.modified} modified · ${git.untracked} untracked`,
      );
      chat.addNotice([header, ...git.files].join('\n'));
      setOffset(undefined);
    });
  }

  function stop() {
    if (localQueue.length) setPaused(true);
    clearFeedback();
    pendingPlanReviewRef.current = undefined;
    void chat.stop();
  }

  const side = useSideQuestion(actionContext);
  const {submit, runBuiltin, runWithDraft, planWarning, chooseSlash} = useCommandActions(actionContext, {
    ask: side.open,
    planMode,
    setPlanMode,
    pendingPlanReviewRef,
    picking,
    resolvingPastes,
    peerServer,
    noListener,
    agentPanel,
    hasSubagents: subagentRuns.length > 0,
    setTodoExpanded,
    clearFeedback,
    updateUiSettings,
    runJob,
    renamePeer,
    pickReference,
    openMenu,
    openExternalEditor,
    selectThemePreset,
    openPlanReview,
    newSession,
    openRexSplit,
    copyLastAssistant,
    toggleAllExpand,
    showGitStatus,
    requestQuit,
  });

  function stepFind(delta: number) {
    viewport.setFindTop(undefined);
    const n = Math.max(1, matches.length);
    setMatchIndex((i) => (i + delta + n) % n);
  }
  function scroll(delta: number) {
    if (viewport.currentMatch) {
      viewport.setFindTop((previous) => clamp((previous ?? top) + delta, 0, bottom));
      return;
    }
    setOffset((previous) => {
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
    const id =
      toggleables[clamp((index < 0 ? toggleables.length - 1 : index) + delta, 0, toggleables.length - 1)];
    setToolFocus(id);
    const row = content.findIndex((line) => line.tool === id);
    if (row >= 0 && (row < top || row >= top + layout.chatRows)) {
      setOffset(normalizeOffset(clamp(row, 0, bottom), bottom));
    }
    return true;
  }

  function requestQuit(saved: Draft = value) {
    if (quittingRef.current) return;
    const risk =
      side.running ||
      jobs.list.some((j) => !j.end) ||
      busy ||
      state.asyncSubagents?.runs.some((r) => ['running', 'queued'].includes(r.state ?? '')) ||
      saved.text.trim() ||
      sessionEditor.hasUnsavedContent() ||
      hasPending ||
      state.queuedCount ||
      state.stepPlan?.status === 'paused' ||
      picking.current ||
      resolvingPastes.current ||
      startupSend;
    if (risk && uiSettings.confirmQuitBusy && Date.now() - quitArmedAtRef.current > 2000) {
      quitArmedAtRef.current = Date.now();
      showFeedback(
        tr(
          '2 秒内再按 Ctrl+Q 退出 · 有任务、队列或草稿',
          'Ctrl+Q again in 2s to quit · Work or drafts pending',
        ),
        'warning',
      );
      return;
    }
    quittingRef.current = true;
    sessionEditor.saveBeforeQuit(saved);
    void Promise.allSettled([side.close()]).then(() => exit());
  }

  const terminalInput = useTerminalInput({
    terminal,
    chat,
    state,
    pointer,
    onRowAction,
    onChatContext,
    scrollPreview,
    agentPanel,
    viewport,
    sessionEditor,
    completions,
    dialog: visibleDialog,
    panel,
    modal,
    uiSettings,
    nativeSelect,
    find,
    setFind,
    setMatchIndex,
    focus,
    setFocus,
    preview,
    setPreview,
    expandedReply,
    setExpandedReply,
    setPalette,
    setFeedback,
    showFeedback,
    resolvingPastes,
    shortcut,
    openMenu,
    closeMenu,
    scroll,
    copyText,
  });
  const {highlight, endDraftDrag, clearSelection, cutDraftSelection, copyDraftSelection} = terminalInput;

  function keyInput(input: string, key: Key) {
    if (key.eventType === 'release') return;
    terminalInput.resetClicks();
    endDraftDrag();
    const route = routeKey(input, key, {
      preview: Boolean(preview),
      small,
      dialog: Boolean(panel),
      searching: Boolean(find),
      drafting: focus === 'draft',
      selected: value.anchor !== undefined,
      armed: Boolean(startupSend),
      offline: state.phase === 'offline',
    });
    if (route === 'ignore') return;
    const hadHighlight = Boolean(highlight);
    clearSelection();
    switch (route) {
      case 'undo':
        return keyInput('z', {...key, super: false, ctrl: true});
      case 'cut':
        return cutDraftSelection();
      case 'copy':
        return copyDraftSelection();
      case 'selectAll':
        return setValue(selectAll(value));
      case 'closePreview':
        return setPreview(undefined);
      case 'openPreview':
        if (preview && attachmentTools.preview)
          void previewImage(preview).catch((error) => setPreviewError(errorText(error)));
        return;
      case 'cancelStartup':
        return setStartupSend(undefined);
      case 'retry':
        setStartupSend(undefined);
        void chat.reload();
        return;
      case 'clearSelection':
        return setValue({...value, anchor: undefined, selectionTop: undefined});
      case 'quit':
        return requestQuit();
      case 'toggleMouse':
        process.stdout.write(nativeSelect ? mouseOn : mouseOff);
        setNativeSelect(!nativeSelect);
        return;
    }
    if (hadHighlight && (key.escape || (key.ctrl && input === 'c'))) return;
    if (
      route === 'dialog' &&
      modal &&
      (key.pageUp || key.pageDown) &&
      scrollPreview((key.pageUp ? -1 : 1) * Math.max(1, modal.dashboardRows - 1))
    )
      return;
    if (route === 'dialog')
      return handleDialogKey(input, key, {
        showFeedback,
        insertQuote,
        openMenu,
        tabLabels,
        historySearch,
        newFromHub,
        sessionMore,
        storedSession,
        confirmArchive,
        modal,
        longestCodeWidth,
        renamePeer,
        peerTargetRef,
        peerName,
        workspace,
        copyText,
        insertAt() {
          historyIndex.current = -1;
          setValue((old) => insert(old, '@'));
        },
      });

    if (key.ctrl && (key.upArrow || key.downArrow) && !find) {
      const questions = viewport.prompts;
      const index = key.upArrow ? questions.findLast((i) => i < top) : questions.find((i) => i > top);
      setOffset(
        index === undefined
          ? key.upArrow
            ? 0
            : undefined
          : normalizeOffset(Math.min(index, bottom), bottom),
      );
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
        stepFind(key.upArrow || key.shift ? -1 : 1);
      } else {
        const next = edit(find, input, key, findWidth);
        setFind(next);
        if (next.text !== find.text) setMatchIndex(0);
      }
      return;
    }

    if (
      mentionOpen &&
      dispatchCompletion(key, mentionItems.length, {
        dismiss: () => setDismissedMentionStart(mention?.start),
        select: setMentionSelection,
        choose: () => chooseMention(safeMentionSelection),
      })
    )
      return;
    if (
      slashOpen &&
      dispatchCompletion(key, slashMatches.length, {
        dismiss: () => setDismissedSlashStart(slash?.start),
        select: setSlashSelection,
        choose: (completeOnly) => chooseSlash(safeSlashSelection, completeOnly),
      })
    )
      return;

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
        const hasUserTurn = items.some((item) => item.kind === 'user');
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
          showFeedback(
            hasDraft
              ? tr('再按一次 Esc 清空草稿', 'Esc again to clear draft')
              : tr('再按一次 Esc 从历史提问创建分支', 'Esc again to branch from a prompt'),
          );
        }
      }
      return;
    }
    const control = controlLetters.indexOf(input.toLowerCase());
    if (key.ctrl && !key.meta && !key.shift && control >= 0)
      return shortcut((uiSettings.controls ?? defaultControls)[control]);
    if (
      key.ctrl &&
      dispatchControl(input, key.end, focus === 'draft' && value.text.length > 0, {
        openMenu,
        newSession,
        toggleAgents: toggleSubagentPanel,
        externalEditor: () => openExternalEditor(value.text),
        pasteImage: () => {
          if (attachmentTools.clipboard) void pickAttachment('clipboard');
          else
            showFeedback(
              tr(
                '缺少图片剪贴板工具 · Ctrl+G 可引用项目路径',
                'No clipboard tool · Ctrl+G to reference files',
              ),
              'input',
            );
        },
        attachments: manageAttachments,
        cycleModel: quickCycleModel,
        expand: toggleAllExpand,
        latest: () => setOffset(undefined),
      })
    )
      return;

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
      } else if (activeSubagentRun && subagentDockHeight > 0) {
        setFocus('subagents');
      } else {
        setFocus('draft');
      }
      return;
    }
    if (focus === 'subagents' && activeSubagentRun && subagentDockHeight > 0) {
      return agentPanel.handleKey(input, key, {
        inspectSubagent,
        beginAgentReply,
        copyText,
        workspace,
        stop: busy ? stop : undefined,
        help: () => openMenu('help'),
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

  const callbacks = {
    sideRunning: side.running,
    onSide: side.open,
    onRowAction,
    onJumpRow: (rowIndex: number) => setOffset(normalizeOffset(clamp(rowIndex, 0, bottom), bottom)),
    onOutline: () => openMenu('outline'),
    insertQuote,
    onStash: sessionEditor.toggleStash,
    onEdit: ({x, y}: Point) => {
      setFocus('draft');
      setValue(editor.clicked(Math.max(0, x - 3), y));
    },
    onBranch: () => openMenu('branches'),
    onModel: () => openMenu('models'),
    onThinking: () => openMenu('levels'),
    onManage: manageAttachments,
    onSelectPicture: showPicture,
    onContext: () => openMenu('context'),
    onStop: stop,
    onSubagents: () => openSubagentPanel(undefined, true),
    onFocusSubagents: () => setFocus('subagents'),
    onCloseSubagents: closeSubagentPanel,
    ...agentPanel.selection,
    onInspectSubagent: inspectSubagent,
    onToggleTodos: () => setTodoExpanded((open) => !open),
    onResumePlan:
      ready && state.stepPlan?.status === 'paused'
        ? () => {
            const saved = chat.snapshot().stepPlan;
            if (saved?.status === 'paused' && guardReady(tr('继续计划', 'Resume plan'))) {
              openPlanReview(saved.text, saved);
            }
          }
        : undefined,
    onStepFind: stepFind,
    onCloseFind: () => setFind(undefined),
    onQueue: () => openMenu('queue'),
    onLatest: () => setOffset(undefined),
    onSearchSessions: () => openMenu('sessions'),
    onProject: () => void pickWorkspace(),
    onPeerSettings: () => openPeerSettings(false),
    onActions: () => {
      if (state.state?.sessionId) void chat.refreshSessions();
      openActionsMenu();
    },
    onNew: newFromHub,
    onMore: sessionMore,
    onChooseSlash: (index: number) => chooseSlash(index),
    onChooseMention: (index: number) => chooseMention(index),
    onCloseMenu: closeMenu,
    onChooseMenu: choose,
    onNavigateMenu: (index: number) => {
      if (index !== visibleDialog.selection) visibleDialog.setActionFocus(0);
      visibleDialog.setSelection(index);
      if (!extension && menu?.kind === 'taskLog') {
        const anchorId = panel?.options?.[index]?.logLineId;
        setMenu((cur) =>
          cur?.id === menu.id
            ? {...cur, jobFollow: false, jobAnchorId: anchorId, jobAnchorEvicted: false}
            : cur,
        );
      }
    },
    onSessionTab: (index: number) => {
      if (!menu || !tabLabels || extension || tab === index) return;
      setMenu({...menu, tab: index});
      setSelection(0);
    },
    onSearchClick: ({x}: Point) => {
      if (panelSearchView && modal) {
        const next = panelSearchView.clicked(Math.max(0, x - 2), 0);
        if (dialog.viewer) dialog.setViewer({...dialog.viewer, query: next});
        else setQuery(next);
      }
    },
    onFieldClick: ({x, y}: Point) => {
      if (panelFieldView && modal) {
        const next = panelFieldView.clicked(Math.max(0, x), y);
        if (!extension && menu?.btwClick) menu.btwClick(next);
        else setField(next);
      }
    },
  };

  return (
    <ChatScreen
      context={extension ? {...actionContext, dialog: visibleDialog} : actionContext}
      agentPanel={agentPanel}
      runCount={subagentRuns.length}
      pendingSupervisorRunIds={pendingSupervisorRunIds}
      terminalInput={terminalInput}
      uiSettings={uiSettings}
      palette={palette}
      pointer={pointer}
      listenStatus={listenStatus}
      peerInvalid={peerInvalid}
      focus={focus}
      toolFocus={toolFocus}
      feedback={feedback}
      preview={preview}
      previewError={previewError}
      expandedReply={expandedReply}
      check={check}
      planMode={planMode}
      todoExpanded={todoExpanded}
      nativeSelect={nativeSelect}
      find={find}
      matchIndex={matchIndex}
      project={project}
      ctxGauge={ctxGauge}
      modal={modal}
      panel={panel}
      safeSelection={safeSelection}
      panelFieldView={panelFieldView}
      panelSearchView={panelSearchView}
      callbacks={callbacks}
    />
  );
}
