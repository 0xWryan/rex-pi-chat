import {Box, Text, useApp, useCursor, useInput, usePaste, useWindowSize, type Key} from 'ink';
import {basename, dirname} from 'node:path';
import {useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';

import {
  BUILTIN_COMMANDS, builtinSlashItems, BUSY_SAFE_COMMANDS, clamp, clampDragPoint, extensionChoices,
  HELP_CHOICES, isBuiltinOrBash, MAX_ATTACHMENT_SESSIONS, MAX_CACHED_SESSIONS, MENU_NAMES,
  mergeAttachments, migrateStreamExpansion, normalizeOffset, pushBoundedHistory, SEARCH_LABELS,
  setBounded, setBoundedMap, SOURCE_BADGES, type Menu, type MenuKind,
} from './app-helpers.js';
import {macAttachments, maxBytes, previewImage, recoverPrompt, type Attachment} from './attachments.js';
import type {Chat} from './chat.js';
import {draft, edit, editorView, insert, pasteDraft, replaceSlash, slashAtCursor, type Draft} from './editor.js';
import {gitReview} from './git.js';
import {IconOverlay, type IconName} from './icons.js';
import {
  Composer, composerTriggerLayout, DialogPanel, measurePanel, Sidebar, sidebarLines,
  slashBounds, SlashPopup, WorkspaceLabel, type Choice, type ChoicePanel, type SlashItem,
} from './panels.js';
import {LAYER, Pointer, PointerContext, type Point} from './pointer.js';
import {matchPaths, openProjectFile, projectEntries, projectFiles, targetAt} from './references.js';
import {findMatches, lineSelection, range, selectedText, type Range} from './selection.js';
import {readLocal, searchHistory, writeLocal, type Session} from './sessions.js';
import {ActivityLine} from './spinner.js';
import {copyToClipboard, mouseOff, mouseOn, schemeOff, schemeOn, type TerminalEvent, type TerminalInput} from './terminal.js';
import {cleanText, errorText, modelName, oneLine, relativeTime, thinkingName, userText, widthOf} from './text.js';
import {applyScheme} from './theme.js';
import {titleOf, type Item} from './transcript.js';
import {useDraftPersistence, writeLocalAsync} from './use-drafts.js';
import {
  Action, activityRow, Between, type ChatRow, chatRows, color, contextDetails, contextGauge, Cut, emptyStateRows,
  type Feedback, laneWidth, layoutFor, Row, Toast, TranscriptRow, usageSummary,
} from './views.js';
import {openInRex, openWorkspace, rexContext, splitWorkspace} from './workspace.js';

export function App({chat, terminal}: {chat: Chat; terminal: TerminalInput}) {
  const state = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const {columns, rows: height} = useWindowSize();
  const {exit} = useApp();
  const {setCursorPosition} = useCursor();
  const [pointer] = useState(() => new Pointer());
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
  const [palette, setPalette] = useState(color);
  const [value, setValue] = useState<Draft>(() => draft());
  const [attachments, setAttachments] = useState(() => new Map<string, Attachment[]>());
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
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
  const [historyHits, setHistoryHits] = useState<{filter: string; kind: MenuKind; ids: Set<string>}>();
  const [paths, setPaths] = useState<string[]>([]);
  const [selection, setSelection] = useState(0);
  const [codeOffset, setCodeOffset] = useState(0);
  const [slashSelection, setSlashSelection] = useState(0);
  const [dismissedSlashStart, setDismissedSlashStart] = useState<number>();
  const [query, setQuery] = useState<Draft>(() => draft());
  const [field, setField] = useState<Draft>(() => draft());
  const [feedback, setFeedback] = useState<Feedback>();

  const serial = useRef(0);
  const appliedDraft = useRef(0);
  const values = useRef(new Map<string, Draft>());
  const positions = useRef(new Map<string, number>());
  const scratchKey = 'draft:' + chat.options.cwd + ':new';
  const previousSession = useRef<string>(undefined);
  const previousItems = useRef<Item[]>(state.items);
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
  const requestedSidebar = sidebarOpen && columns >= 90 ? clamp(Math.floor(columns * 0.22), 26, 30) : 0;
  const effectiveMainWidth = columns - (requestedSidebar > 0 && columns - requestedSidebar - 1 >= 34 ? requestedSidebar + 1 : 0);
  const draftWidth = Math.max(4, laneWidth(effectiveMainWidth) - 6);
  const fullEditor = useMemo(() => editorView(value, draftWidth, 5), [value, draftWidth]);
  const sessionId = state.state?.sessionId;
  const hasConversation = state.items.some(item => item.kind === 'user');
  const draftKey = hasConversation ? 'draft:' + chat.options.cwd + ':' + sessionId : scratchKey;
  const files = attachments.get(sessionId ?? '') ?? [];
  const filenames = useMemo(() => files.map(file => file.name), [files]);
  const layout = useMemo(
    () => layoutFor(columns, height, fullEditor.lineCount, requestedSidebar, files.length > 0),
    [columns, height, fullEditor.lineCount, requestedSidebar, files.length > 0],
  );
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
  const ctxGauge = useMemo(() => contextGauge(state), [state.stats, palette]);

  // Preserve expanded state when live streaming thinking finalizes to a persisted ID.
  useEffect(() => {
    const prev = previousItems.current;
    previousItems.current = state.items;
    if (prev === state.items) return;
    setExpanded(old => migrateStreamExpansion(old, prev, state.items) ?? old);
  }, [state.items]);

  const searching = Boolean(find?.text.trim());
  const visibleExpanded = useMemo(() => searching ? new Set([...expanded, 'search:code']) : expanded, [searching, expanded]);
  const transcriptRows = useMemo(
    () => items.length ? chatRows(items, layout.lane - 4, visibleExpanded, focus === 'tools' ? toolFocus : undefined, activeModel) : [],
    [items, layout.lane, visibleExpanded, focus, toolFocus, activeModel, palette],
  );
  const emptyRows = useMemo(
    () => items.length ? [] : emptyStateRows(layout.lane - 4, layout.chatRows),
    [items.length, layout.lane, layout.chatRows, palette],
  );
  const content = items.length ? transcriptRows : emptyRows;

  const toggleables = useMemo(() => content.flatMap(row => row.tool ? [row.tool] : []), [content]);
  const allSteps = useMemo(() => content.flatMap(row => row.children && row.tool ? [row.tool, ...row.children] : []), [content]);
  const findWidth = Math.max(6, layout.lane - 22);
  const findView = useMemo(() => find ? editorView(find, findWidth, 1) : undefined, [find, findWidth]);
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
        if (next >= 0) {
          const scaled = next + Math.round((old.top - first) * old.width / layout.lane);
          setOffset(normalizeOffset(clamp(scaled, 0, bottom), bottom));
        }
      }
    }
    scrollState.current = {sessionId, content, top, width: layout.lane};
  }, [content, sessionId, top, offset, bottom, layout.lane]);

  const editor = useMemo(
    () => fullEditor.lineCount <= layout.inputRows || layout.inputRows === 5
      ? fullEditor : editorView(value, draftWidth, layout.inputRows),
    [fullEditor, layout.inputRows, value, draftWidth],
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
  }, [extension?.id]);

  // Built-in + Pi dynamic slash commands for autocomplete
  const allSlashItems = useMemo<SlashItem[]>(() => {
    const builtins = builtinSlashItems(Boolean(workspace));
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

  const filter = query.text.trim().toLowerCase();
  const historySearch = menu?.kind === 'sessions' || menu?.kind === 'archive';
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

  const searchLabel = menu ? SEARCH_LABELS[menu.kind] : undefined;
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
  const filtered = useMemo(() => (searchLabel && filter ? choices?.filter(option =>
    (option.label + ' ' + (option.detail ?? '') + ' ' + (option.search ?? '')).toLocaleLowerCase().includes(filter)) : choices),
    [searchLabel, filter, choices]);

  const triggers = useMemo(
    () => composerTriggerLayout(layout.lane, model, thinking),
    [layout.lane, model, thinking],
  );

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
        ? layout.sidebarWidth ? 2 : 6
        : menu.kind === 'models' ? triggers.modelOffset : 0;
    panel = {
      title: menu.reply ? undefined : MENU_NAMES[menu.kind],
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
      placement: menu.kind === 'context' ? 'headerRight' : menu.kind === 'branches' ? 'header' : quickPicker ? 'composer' : undefined,
      compact: menu.kind === 'levels',
      anchorOffset,
    };
  }

  const modal = panel && !small ? measurePanel(layout, panel, selection) : undefined;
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

  function showOptions(kind: MenuKind, options: Choice[], description?: string, reply?: ChoicePanel['reply']) {
    setMenu({id: ++serial.current, kind, options, description, reply});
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
    if ((kind === 'models' || kind === 'levels' || kind === 'branches' || kind === 'fork') && !guardReady(MENU_NAMES[kind])) return;
    if (kind === 'branches' && !state.branch) {
      showFeedback('当前工作目录没有 Git 分支');
      return;
    }
    const id = ++serial.current;
    setMenu({id, kind, options: kind === 'help' ? HELP_CHOICES : undefined});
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
        if (serial.current !== id) return;
        const currentModel = chat.snapshot().state?.model;
        const options = models.map(item => ({
          label: modelName(item),
          detail: oneLine(item.provider + '/' + item.id),
          search: item.id + ' ' + item.provider,
          active: item.id === currentModel?.id && item.provider === currentModel?.provider,
          action: () => { if (guardReady('切换模型')) void chat.setModel(item.provider, item.id); },
        }));
        setMenu({id, kind, options, description: options.length ? undefined : '先在 Pi 中登录或配置模型。'});
        setSelection(Math.max(0, models.findIndex(item => item.id === currentModel?.id && item.provider === currentModel?.provider)));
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
      copyText(last.text, () => showFeedback('已复制最近一条回复', 'success'));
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
    if (!BUSY_SAFE_COMMANDS.has(cmd) && !guardReady('执行命令')) {
      if (preserveDraft) setValue(preserveDraft);
      return;
    }
    if (preserveDraft) setValue(preserveDraft);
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
    }
  }

  function executeCommand(rawText: string, mode: 'default' | 'followUp' = 'default', prevDraft?: Draft) {
    const text = rawText.trim();
    if (!text) return;
    const saved = prevDraft ?? draft(rawText);

    // Handle built-in slash commands (case-insensitive) BEFORE busy steer/followUp so they never leak to the LLM.
    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd!.toLowerCase();
    const arg = rest.join(' ').trim();
    if (BUILTIN_COMMANDS.has(cmd)) {
      if (!BUSY_SAFE_COMMANDS.has(cmd) && !guardReady('执行命令')) return;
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
    void chat.prompt(rawText).then(ok => {
      if (ok === false) restoreRejected(saved, [], targetSession, prevDraftSeq);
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
      void chat.prompt(prevDraft.text, prevFiles).then(ok => {
        if (ok === false) restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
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
    if (!toggleables.length) return;
    const index = toggleables.indexOf(toolFocus ?? '');
    const id = toggleables[clamp((index < 0 ? toggleables.length - 1 : index) + delta, 0, toggleables.length - 1)];
    setToolFocus(id);
    const row = content.findIndex(line => line.tool === id);
    if (row >= 0 && (row < top || row >= top + layout.chatRows)) {
      setOffset(normalizeOffset(clamp(row, 0, bottom), bottom));
    }
  }

  function toggleTool(id: string) {
    const next = new Set(expanded);
    if (!next.delete(id)) {
      next.add(id);
      const row = content.findIndex(line => line.tool === id);
      if (row >= 0) {
        const desired = row - Math.max(0, layout.chatRows - 6);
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
      } else if (panel.codeOffset !== undefined && modal && (key.leftArrow || key.rightArrow)) {
        setCodeOffset(old => clamp(old + (key.leftArrow ? -8 : 8), 0, Math.max(0, longestCodeWidth - modal.bodyWidth)));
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
        choose(safeSelection);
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
      historyIndex.current = -1;
      setValue(old => pasteDraft(old, text));
    }
  });

  const terminalEvent = useEffectEvent((event: TerminalEvent) => {
    if (event.kind === 'scheme') {
      setPalette(applyScheme(event.scheme));
      return;
    }
    if (small) return;
    if (event.kind !== 'help' && event.kind !== 'wheel') {
      const point = clampDragPoint(event.x, event.y, layout, top);
      if (event.kind === 'click') {
        drag.current = undefined;
        setHighlight(undefined);
        if (!panel && !slashOpen && items.length && point.x >= 0 && point.x < layout.lane - 4
          && event.y >= layout.chatY && event.y < layout.statusY) {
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
    } else if (event.kind === 'wheel') {
      if (panel) {
        const maxSel = modal?.maxSelect ?? Math.max(0, (panel.options?.length ?? 0) - 1);
        setSelection(old => clamp(clamp(old, 0, maxSel) + event.delta, 0, maxSel));
      } else if (slashOpen) {
        setSlashSelection(old => clamp(clamp(old, 0, slashMatches.length - 1) + event.delta, 0, slashMatches.length - 1));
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
      } else {
        pointer.press(event, 'main');
      }
    }
  });

  useEffect(() => {
    const unsubscribe = terminal.listen(terminalEvent);
    if (process.stdout.isTTY) process.stdout.write(schemeOn);
    return () => {
      if (process.stdout.isTTY) process.stdout.write(schemeOff);
      unsubscribe();
    };
  }, [terminal]);

  // Stable callback bridge so React.memo subtrees (Composer, Sidebar, DialogPanel, SlashPopup, Toast) skip unrelated re-renders.
  const callbacks = {
    insertQuote,
    onEdit: ({x, y}: Point) => {
      setFocus('draft');
      setValue(editor.clicked(Math.max(0, x - 3), y));
    },
    onBranch: () => openMenu('branches'),
    onModel: () => openMenu('models'),
    onThinking: () => openMenu('levels'),
    onManage: manageAttachments,
    onAdd: () => void pickAttachment('disk'),
    onContext: () => openMenu('context'),
    onSend: () => {
      if (busy && !value.text.trim() && !files.length) stop();
      else submit();
    },
    onStop: stop,
    onCommands: () => openMenu('commands'),
    onSearchSessions: () => openMenu('sessions'),
    onArchive: () => openMenu('archive'),
    onActions: () => openMenu('actions'),
    onNew: newSession,
    onCollapse: () => toggleSidebar(false),
    onSelectSession: (session: Session) => {
      if (session.id === sessionId) showFeedback('已在当前会话');
      else if (session.path && guardReady('切换会话')) void chat.switchSession(session.path);
      setFocus('draft');
    },
    onChooseSlash: (index: number) => chooseSlash(index),
    onCloseMenu: closeMenu,
    onChooseMenu: choose,
    onSearchClick: ({x}: Point) => {
      if (panelSearchView && modal) setQuery(panelSearchView.clicked(Math.max(0, x - modal.padX - 2), 0));
    },
    onFieldClick: ({x, y}: Point) => {
      if (panelFieldView && modal) setField(panelFieldView.clicked(Math.max(0, x - modal.padX), y));
    },
  };
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const ui = useMemo(() => ({
    insertQuote: (text: string) => callbacksRef.current.insertQuote(text),
    onEdit: (pt: Point) => callbacksRef.current.onEdit(pt),
    onBranch: () => callbacksRef.current.onBranch(),
    onModel: () => callbacksRef.current.onModel(),
    onThinking: () => callbacksRef.current.onThinking(),
    onManage: () => callbacksRef.current.onManage(),
    onAdd: () => callbacksRef.current.onAdd(),
    onContext: () => callbacksRef.current.onContext(),
    onSend: () => callbacksRef.current.onSend(),
    onStop: () => callbacksRef.current.onStop(),
    onCommands: () => callbacksRef.current.onCommands(),
    onSearchSessions: () => callbacksRef.current.onSearchSessions(),
    onArchive: () => callbacksRef.current.onArchive(),
    onActions: () => callbacksRef.current.onActions(),
    onNew: () => callbacksRef.current.onNew(),
    onCollapse: () => callbacksRef.current.onCollapse(),
    onSelectSession: (session: Session) => callbacksRef.current.onSelectSession(session),
    onChooseSlash: (index: number) => callbacksRef.current.onChooseSlash(index),
    onCloseMenu: () => callbacksRef.current.onCloseMenu(),
    onChooseMenu: (index: number) => callbacksRef.current.onChooseMenu(index),
    onSearchClick: (pt: Point) => callbacksRef.current.onSearchClick(pt),
    onFieldClick: (pt: Point) => callbacksRef.current.onFieldClick(pt),
  }), []);

  const rawOverlay = modal ?? (slashOpen ? slashBounds(layout, slashMatches.length) : undefined);
  const overlayRect = useMemo(
    () => rawOverlay ? {x: rawOverlay.x, y: rawOverlay.y, width: rawOverlay.width, height: rawOverlay.height} : undefined,
    [rawOverlay?.x, rawOverlay?.y, rawOverlay?.width, rawOverlay?.height],
  );
  const dividerText = useMemo(() => height > 2 ? '│\n'.repeat(height - 3) + '│' : '', [height]);

  if (small) return <Text color={color.secondary}>请放大窗格 · Ctrl+Q 退出</Text>;

  const lane = new Map<number, ReactNode>();
  const w = layout.lane;
  const toast = feedback?.kind !== 'input' ? feedback : undefined;
  const switching = state.phase === 'switching';
  const usage = ctxGauge && (w >= 54 && ctxGauge.tokens ? ctxGauge.tokens : ctxGauge.icon + ' ' + ctxGauge.label);
  const workspaceWidth = w - 9 - (layout.sidebarWidth ? 0 : 4) - (usage ? widthOf(usage) + 5 : 0);
  lane.set(layout.headerY, <Between
    left={<Box columnGap={1}>
      {layout.sidebarWidth === 0 && <Action label="»" ariaLabel="打开会话"
        onPress={() => columns >= 90 ? toggleSidebar(true) : openMenu('sessions')} tone={color.secondary}/>}
      {!toast && !switching && workspaceWidth >= 4 && <WorkspaceLabel width={workspaceWidth} cwd={chat.options.cwd}
        branch={state.branch} git={state.git} onBranch={ui.onBranch} onProject={workspace ? pickWorkspace : undefined}/>}
    </Box>}
    right={<Box columnGap={2}>
      {toast ? <Toast feedback={toast} width={w - 12} onQuote={ui.insertQuote} theme={palette}/>
        : switching ? <ActivityLine text={state.activity} width={w - 12} tone={color.muted} animating/>
        : usage && ctxGauge && <>
          <Action label={usage} ariaLabel={'Context window · ' + ctxGauge.label + ' used'} padding={0}
            tone={ctxGauge.tone} onPress={ui.onContext}/>
          <Text color={color.borderActive}>│</Text>
        </>}
      <Action label="···" ariaLabel="会话操作与快捷键" padding={0} onPress={ui.onActions} tone={color.muted}/>
    </Box>}/>);

  const activityY = busy && state.activity ? activityRow(layout, content, top, state.phase === 'stopping') : undefined;
  if (activityY !== undefined && activityY !== layout.statusY) {
    lane.set(activityY, <ActivityLine text={state.activity} width={w - 4} tone={color.muted}
      startedAt={state.turnStartedAt} animating={animating}/>);
  }
  const offline = state.phase === 'offline';
  const offlineY = layout.formY + layout.formHeight < height ? height - 1 : layout.statusY;
  const disconnect = 'Pi 已断开 · Ctrl+Q 退出';
  if (offline && offlineY !== layout.statusY) {
    lane.set(offlineY, <Cut text={disconnect} width={w - 4} tone={color.error}/>);
  }
  const inputWarning = feedback?.kind === 'input' ? feedback.text : '';
  const statusIsLiveActivity = !offline && !nativeSelect && !inputWarning && activityY === layout.statusY;
  const statusText = offline && offlineY === layout.statusY ? disconnect
    : nativeSelect ? '原生选择模式 · Ctrl+Y 恢复鼠标操作'
    : inputWarning || (ready ? state.activity : '');
  const statusTone = offline ? color.error : inputWarning ? color.warning : color.muted;
  const queueBadge = state.queuedCount > 0 ? `队列 ${state.queuedCount}` : '';
  const rightStatusWidth = (queueBadge ? queueBadge.length + 3 : 0) + (top < bottom ? 9 : 0);
  const statusWidth = Math.max(1, w - 4 - rightStatusWidth);

  lane.set(layout.statusY, <Between
    left={statusIsLiveActivity
      ? <ActivityLine text={state.activity} width={statusWidth} tone={statusTone} startedAt={state.turnStartedAt} animating={animating}/>
      : <Cut text={statusText} width={statusWidth} tone={statusTone}/>}
    right={<Box columnGap={1}>
      {queueBadge && <Action label={queueBadge} padding={0} tone={color.brand} onPress={() => openMenu('queue')}/>}
      {top < bottom && <Action label="↓ 最新" padding={0} onPress={() => setOffset(undefined)} tone={color.accent}/>}
    </Box>}/>);

  if (find && findView) {
    lane.set(layout.statusY, <Between left={<Text color={color.text}>⌕ {findView.rows[0] || '查找会话内容'}</Text>}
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
      copyText(row.code?.source ?? row.copy ?? '', () => {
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
          {label: 'Copy', action: () => copyText(item.text, () => showFeedback('已复制消息', 'success'))},
        ];
        if (ready) options.unshift({label: 'edit', detail: '分叉并编辑', action: () => void chat.revisit(turn, false)});
        if (item.failed) options.unshift({label: 'Retry', action: () => retry(turn)});
        if (item.text.includes('[图片]') && item.id !== 'pending-prompt') {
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
    return <TranscriptRow width={width} row={row} theme={palette}
      done={check && check.id === id ? check.action : undefined}
      highlight={lineSelection(row, index, width, highlight ?? currentMatch)}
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
      onModel={ready ? ui.onModel : undefined}
      onRetry={retryTurn === undefined ? undefined : () => retry(retryTurn)}/>;
  }

  const main: ReactNode[] = [];
  for (let y = 0; y < height; y++) {
    if (y === layout.formY) {
      main.push(<Composer key="composer" layout={layout} value={value.text} view={editor}
        model={model} thinking={thinking} triggers={triggers}
        busy={busy} ready={ready} offline={offline} focused={focus === 'draft' && !panel} theme={palette}
        onEdit={ui.onEdit} onModel={ui.onModel} onThinking={ui.onThinking}
        filenames={filenames} onManage={ui.onManage} onAdd={ui.onAdd}
        onCommands={ui.onCommands} onSessions={ui.onSearchSessions}
        onSend={ui.onSend} onStop={ui.onStop}/>);
      y += layout.formHeight - 1;
    } else {
      const row = content[top + y - layout.chatY];
      main.push(y >= layout.chatY && y < layout.chatY + layout.chatRows && row && !lane.has(y)
        ? <Row key={y} width={w} padding={2} background={row.bubble ? color.bubble : undefined}>
          {renderRow(row, w - 4, top + y - layout.chatY)}
        </Row>
        : <Row key={y} width={w} padding={2}>{lane.get(y)}</Row>);
    }
  }

  return <PointerContext.Provider value={pointer}>
    <Box width={columns} height={height} backgroundColor={workspace ? undefined : color.canvas}>
      {layout.sidebarWidth > 0 && <>
        <Sidebar width={layout.sidebarWidth} height={height} topPad={layout.headerY}
          lines={sideLines} onSearch={ui.onSearchSessions} onArchive={ui.onArchive}
          onActions={ui.onActions} activeId={sessionId} offset={sidebarOffset}
          ready={ready} isRex={Boolean(workspace)} theme={palette}
          onNew={ui.onNew} onCollapse={ui.onCollapse} onSelect={ui.onSelectSession}/>
        <Box width={1} height={height - 2} marginY={1}>
          <Text color={color.line}>{dividerText}</Text>
        </Box>
      </>}
      <IconOverlay.Provider value={overlayRect}>
        <Box width={w} height={height} marginLeft={layout.laneLeft - layout.mainLeft} flexDirection="column">{main}</Box>
      </IconOverlay.Provider>
      {slashOpen && <SlashPopup layout={layout} items={slashMatches} selected={safeSlashSelection} theme={palette} onChoose={ui.onChooseSlash}/>}
      {modal && panel && <DialogPanel panel={panel} selected={safeSelection} metrics={modal}
        fieldView={panelFieldView} searchView={panelSearchView} theme={palette}
        onClose={ui.onCloseMenu} onChoose={ui.onChooseMenu} onSearch={ui.onSearchClick} onField={ui.onFieldClick}/>}
    </Box>
  </PointerContext.Provider>;
}
