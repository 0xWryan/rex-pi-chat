import {useLayoutEffect, useMemo, useRef, useState} from 'react';
import {type chatActivity, clamp, normalizeOffset, reflowOffset} from './app-helpers.js';
import {type Picture} from './attachments.js';
import {createEditorLayout, editorView, type Draft} from './editor.js';
import {extractTurnTodos, streamOutputChars, type TodoSummary} from './inspector.js';
import {planProgress} from './plan-steps.js';
import {extensionWidgetsHeight, todoDockHeight} from './panels.js';
import {useResetOnChange} from './use-reset-on-change.js';
import {findMatches} from './selection.js';
import {subagentPanelLayout} from './subagent-panel.js';
import {type useSubagentPanel} from './use-subagent-panel.js';
import {type Item} from './transcript.js';
import {type useSessionEditor} from './use-session-editor.js';
import {createChatLayout, color, laneWidth, layoutFor, promptRowIndices} from './views.js';
import {type Snapshot} from './chat.js';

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

type LayoutOptions = {
  columns: number;
  height: number;
  state: Snapshot;
  items: Item[];
  activity: ReturnType<typeof chatActivity>;
  agentPanel: ReturnType<typeof useSubagentPanel>;
  sessionEditor: ReturnType<typeof useSessionEditor>;
  palette: typeof color;
  showImages: boolean;
  todoExpanded: boolean;
  find?: Draft;
  matchIndex: number;
  expanded: Set<string>;
  offset?: number;
  setOffset: (offset?: number) => void;
};

export function useChatLayout(options: LayoutOptions) {
  const {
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
  } = options;
  const {value, files} = sessionEditor;
  const {activeSubagentRun, subagentPanelOpen} = agentPanel;
  const activeModel = state.state?.model;
  const busy = state.phase === 'working' || state.phase === 'stopping';
  const draftWidth = Math.max(4, laneWidth(columns) - 6);
  const [layoutEditor] = useState(createEditorLayout);
  const fullEditor = useMemo(() => layoutEditor(value, draftWidth, 5), [layoutEditor, value, draftWidth]);
  const sessionId = state.state?.sessionId;
  const filenames = useMemo(() => files.map((file) => file.name), [files]);
  const pictures = useMemo(() => files.filter((file): file is Picture => 'image' in file), [files]);
  const aboveWidgets = state.widgets;
  const widgetDockRows = extensionWidgetsHeight(aboveWidgets);
  const baseLayout = useMemo(
    () => layoutFor(columns, height, fullEditor.lineCount, files.length > 0, 0),
    [columns, height, fullEditor.lineCount, files.length],
  );
  const prevTodosRef = useRef<TodoSummary | undefined>(undefined);
  const turnTodos = useMemo(() => {
    if (state.stepPlan) return planProgress(state.stepPlan);
    const next = extractTurnTodos(items);
    if (sameTodoSummary(prevTodosRef.current, next)) return prevTodosRef.current;
    prevTodosRef.current = next;
    return next;
  }, [items, state.stepPlan]);
  const liveStreamChars = useMemo(() => (busy ? streamOutputChars(items) : 0), [busy, items]);
  const hasRunningTool = busy && activity.hasRunningTool;
  const rawTodoRows = todoDockHeight(turnTodos, todoExpanded, baseLayout.lane);
  const dockBudget = Math.max(0, baseLayout.chatRows - 4);
  const effectiveWidgetRows = widgetDockRows > 0 && widgetDockRows <= dockBudget ? widgetDockRows : 0;
  const effectiveTodoRows =
    rawTodoRows > 0 && rawTodoRows <= Math.max(0, dockBudget - effectiveWidgetRows) ? rawTodoRows : 0;
  const previewRows =
    showImages && pictures.length && dockBudget >= effectiveWidgetRows + effectiveTodoRows + 4 ? 4 : 0;
  const maxSubagentDock = Math.min(
    14,
    Math.max(0, dockBudget - effectiveWidgetRows - effectiveTodoRows - previewRows),
  );
  const subagentDockRequested =
    subagentPanelOpen && activeSubagentRun && maxSubagentDock >= 8
      ? subagentPanelLayout(activeSubagentRun, baseLayout.lane, maxSubagentDock).totalHeight
      : 0;
  const requestedDock = subagentDockRequested + effectiveTodoRows + effectiveWidgetRows + previewRows;
  const layout = useMemo(
    () =>
      requestedDock > 0
        ? layoutFor(columns, height, fullEditor.lineCount, files.length > 0, requestedDock)
        : baseLayout,
    [columns, height, fullEditor.lineCount, files.length, requestedDock, baseLayout],
  );
  const showWidgetDock = layout.dockHeight > 0 && effectiveWidgetRows > 0;
  const showTodoDock = layout.dockHeight > 0 && effectiveTodoRows > 0 && Boolean(turnTodos);
  const subagentDockHeight =
    layout.dockHeight > 0
      ? Math.max(
          0,
          layout.dockHeight -
            previewRows -
            (showWidgetDock ? effectiveWidgetRows : 0) -
            (showTodoDock ? effectiveTodoRows : 0),
        )
      : 0;
  const small = columns < 32 || height < 10;
  const searching = Boolean(find?.text.trim());
  const visibleExpanded = useMemo(
    () => (searching ? new Set([...expanded, 'search:code']) : expanded),
    [searching, expanded],
  );
  const [layoutChat] = useState(createChatLayout);
  // Keep row coordinates stable while actively dragging, even if streamed
  // Markdown reflows. Resume the latest transcript in one render on release.
  const [drag, setDrag] = useState<{
    rows: ReturnType<typeof layoutChat>;
    columns: number;
    height: number;
    sessionId?: string;
  }>();
  // The input reset runs after layout. Never use old coordinates for the
  // first frame of a resize or a different session.
  const dragRows =
    drag && drag.columns === columns && drag.height === height && drag.sessionId === sessionId
      ? drag.rows
      : undefined;
  const content = useMemo(
    () =>
      dragRows ??
      layoutChat(
        items,
        layout.lane - 4,
        visibleExpanded,
        undefined,
        activeModel,
        state.forkOrigin,
        state.modelNames,
        state.asyncSubagents,
        palette,
      ),
    [
      dragRows,
      layoutChat,
      items,
      layout.lane,
      visibleExpanded,
      activeModel,
      state.forkOrigin,
      state.modelNames,
      state.asyncSubagents,
      palette,
    ],
  );

  const prompts = promptRowIndices(content);
  const findQuery = find?.text.trim() ?? '';
  const findWidth = Math.max(6, layout.lane - (layout.lane >= 70 ? 48 : 28));
  const findView = useMemo(() => (find ? editorView(find, findWidth, 1) : undefined), [find, findWidth]);
  const matches = useMemo(
    () => (findQuery && items.length ? findMatches(content, layout.lane - 4, findQuery) : []),
    [findQuery, content, layout.lane, items.length],
  );
  const currentMatch = matches.length ? matches[matchIndex % matches.length] : undefined;
  const bottom = Math.max(0, content.length - layout.chatRows);
  const scrollState = useRef({sessionId, content, top: 0, bottom, width: layout.lane});
  const old = scrollState.current;
  const reflow =
    !currentMatch && offset !== undefined && old.sessionId === sessionId && old.width !== layout.lane;
  const [findTop, setFindTop] = useState<number>();
  useResetOnChange([sessionId, find?.text, matchIndex, layout.lane], () => setFindTop(undefined));
  const top = currentMatch
    ? clamp(findTop ?? currentMatch.start.y - Math.floor(layout.chatRows / 3), 0, bottom)
    : reflow
      ? reflowOffset(old.content, content, old.top, bottom)
      : offset === undefined
        ? bottom
        : clamp(offset, 0, bottom);
  useLayoutEffect(() => {
    scrollState.current = {sessionId, content, top, bottom, width: layout.lane};
    if (reflow) setOffset(normalizeOffset(top, bottom));
  }, [content, sessionId, top, reflow, bottom, layout.lane, setOffset]);

  const [draftTop, setDraftTop] = useState<number>();
  useResetOnChange([value, draftWidth, layout.inputRows, sessionId], () => setDraftTop(undefined));
  const editor = useMemo(
    () =>
      draftTop !== undefined
        ? editorView(value, draftWidth, layout.inputRows, undefined, draftTop)
        : fullEditor.lineCount <= layout.inputRows || layout.inputRows === 5
          ? fullEditor
          : layoutEditor(value, draftWidth, layout.inputRows),
    [draftTop, layoutEditor, fullEditor, layout.inputRows, value, draftWidth],
  );
  return {
    columns,
    height,
    layout,
    editor,
    draftWidth,
    filenames,
    pictures,
    aboveWidgets,
    turnTodos,
    liveStreamChars,
    hasRunningTool,
    previewRows,
    showWidgetDock,
    showTodoDock,
    subagentDockHeight,
    small,
    content,
    prompts,
    jumpToPrompt(index: number) {
      // A menu can outlive a resize or a streaming update. Resolve against the displayed layout.
      const live = scrollState.current;
      const positions = promptRowIndices(live.content);
      const row = positions[index];
      if (live.sessionId !== sessionId || row === undefined) return;
      setOffset(index === positions.length - 1 && row >= live.bottom ? undefined : row);
    },
    currentPrompt:
      offset === undefined
        ? prompts.length - 1
        : Math.max(
            0,
            prompts.findLastIndex((row) => row <= (reflow ? top : offset)),
          ),
    findWidth,
    findView,
    matches,
    currentMatch,
    setDragRows(rows?: ReturnType<typeof layoutChat>) {
      setDrag(rows && {rows, columns, height, sessionId});
    },
    setDraftTop,
    setFindTop,
    bottom,
    top,
  };
}
