import {rankChoices, viewerMatches, revealHit} from './dialog-search.js';
import {diffLabels, collaborationDetail} from './workbench.js';
import {tr} from './locale.js';
import {useCursor} from 'ink';
import {useEffect, useMemo, useState} from 'react';
import {
  clamp,
  extensionChoices,
  MENU_NAMES,
  resolveOutlinePreviewOffset,
  SEARCH_LABELS,
  type MenuKind,
} from './app-helpers.js';
import {type Picture} from './attachments.js';
import {type Chat, type Snapshot} from './chat.js';
import {editorView} from './editor.js';
import {diffPage} from './git.js';
import {contextBreakdown} from './inspector.js';
import {useResetOnChange} from './use-reset-on-change.js';
import {measurePanel, type Choice, type ChoicePanel, type PanelAction} from './panels.js';
import {referencePreview, projectFiles} from './references.js';
import {type useDialogState} from './use-dialog.js';
import {aggregateSubagentUsage, type SubagentRun} from './subagents.js';
import {cleanText, oneLine, shortTokens, widthOf, wrap} from './text.js';
import {type Item} from './transcript.js';
import {contextGauge} from './views.js';
import {type useChatLayout} from './use-chat-layout.js';
import {type useCompletions, usePathMatches} from './use-completions.js';

export type HistoryHits = {
  filter: string;
  kind: MenuKind;
  archived: boolean;
  ids: Set<string>;
  snippets: Map<string, {id?: string; snippet: string}>;
};

const emptyPaths: string[] = [];

type PanelOptions = {
  chat: Chat;
  state: Snapshot;
  items: Item[];
  dialog: ReturnType<typeof useDialogState>;
  viewport: ReturnType<typeof useChatLayout>;
  completions: ReturnType<typeof useCompletions>;
  choices?: Choice[];
  taskLogInfo?: {
    description?: string;
    sourceText?: string;
    footerActions?: PanelAction[];
  };
  queueInfo?: {
    description?: string;
    footerActions?: PanelAction[];
  };
  historySearch: boolean;
  historyHits?: HistoryHits;
  filter: string;
  tab: number;
  tabLabels?: string[];
  collabRuns: SubagentRun[];
  collabRun?: SubagentRun;
  ctxGauge: ReturnType<typeof contextGauge>;
  modalNotice?: {text: string; kind: 'info' | 'warning' | 'success' | 'input'};
  preview?: Picture;
  focus: string;
  setOffset: (offset?: number) => void;
};

export function useDialogLayout(options: PanelOptions) {
  const {
    chat,
    state,
    items,
    dialog,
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
  } = options;
  const {layout, small, content, findView, bottom, editor} = viewport;
  const {menu, setMenu, field, query, selection, codeOffset, outlineRestoreRef} = dialog;
  const {viewer, previewOffset, setPreviewOffset, setSelection, setCodeOffset} = dialog;
  const needle = viewer?.query.text;
  const viewerRows = choices ?? menu?.options;
  const hits = useMemo(() => (needle ? viewerMatches(viewerRows ?? [], needle) : []), [needle, viewerRows]);
  const currentHit = hits[viewer?.index ?? 0];
  const {preferredFiles, addReference} = completions;
  const extension = state.dialog;
  const archivedTab = tab === 3;
  const {setCursorPosition} = useCursor();
  const [pathIndex, setPathIndex] = useState<{id: number; paths: string[]}>();
  const paths = pathIndex && pathIndex.id === menu?.id ? pathIndex.paths : emptyPaths;
  const searchLabel = historySearch
    ? SEARCH_LABELS.sessions
    : menu && !menu.turnReview && !menu.collabRunId && menu.kind !== 'taskLog'
      ? SEARCH_LABELS[menu.kind]
      : undefined;
  const fileSearch = menu?.kind === 'files' && !!filter;
  useEffect(() => {
    if (!fileSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void projectFiles(chat.options.cwd, menu.folder ?? '', controller.signal).then((results) => {
        if (!controller.signal.aborted) setPathIndex({id: menu.id, paths: results});
      });
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [fileSearch, menu?.id, menu?.folder, chat.options.cwd]);
  const rankedFiles = usePathMatches(paths, fileSearch ? filter : undefined, preferredFiles);
  const scoped = useMemo(
    () =>
      menu?.kind === 'diff' && !menu.turnReview && tab
        ? choices?.filter((o) => o.group === diffLabels[tab])
        : choices,
    [choices, menu, tab],
  );
  const filtered = useMemo(
    () =>
      searchLabel && filter
        ? scoped &&
          rankChoices(
            scoped,
            filter,
            historySearch &&
              historyHits?.filter === filter &&
              historyHits.kind === menu?.kind &&
              historyHits.archived === archivedTab
              ? historyHits.ids
              : undefined,
          )
        : scoped,
    [searchLabel, filter, scoped, historySearch, historyHits, menu?.kind, archivedTab],
  );

  const contextTokens = state.stats?.contextUsage?.tokens ?? undefined;
  const contextSegments = useMemo(
    () => (menu?.kind === 'context' ? contextBreakdown(items, contextTokens) : undefined),
    [menu?.kind, items, contextTokens],
  );
  const contextSubUsage = useMemo(
    () => (menu?.kind === 'context' ? aggregateSubagentUsage(items) : undefined),
    [menu?.kind, items],
  );

  const extensionOptions = useMemo(
    () => (extension ? extensionChoices(chat, extension) : undefined),
    [chat, extension],
  );
  const selectedDiff =
    menu?.kind === 'diff' && !menu.turnReview ? filtered?.[selection]?.diffFile : undefined;
  const [diffPreview, setDiffPreview] = useState<{file: typeof selectedDiff; lines: string[]}>();
  useEffect(() => {
    if (!selectedDiff) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void diffPage(chat.options.cwd, selectedDiff, 0, 80, controller.signal)
        .then(({lines, more}) => {
          if (!controller.signal.aborted)
            setDiffPreview({
              file: selectedDiff,
              lines: [
                ...lines.map(cleanText),
                ...(more ? [tr('… Enter 展开 Diff', '… Enter for diff')] : []),
              ],
            });
        })
        .catch(() => {});
    }, 180);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [selectedDiff, chat.options.cwd]);
  const selectedPath = fileSearch ? rankedFiles[clamp(selection, 0, rankedFiles.length - 1)] : undefined;
  const [pathPreview, setPathPreview] = useState<{path: string; lines: string[]}>();
  useEffect(() => {
    if (!selectedPath) return;
    let active = true;
    const timer = setTimeout(() => {
      void referencePreview(chat.options.cwd, selectedPath)
        .then((lines) => {
          if (active) setPathPreview({path: selectedPath, lines});
        })
        .catch(() => {});
    }, 160);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [selectedPath, chat.options.cwd]);
  const fileSearchOptions = useMemo(
    () =>
      fileSearch && rankedFiles.length
        ? rankedFiles.map((path) => ({
            label: path,
            preview: pathPreview?.path === path ? pathPreview.lines : undefined,
            action: () => addReference(path),
          }))
        : undefined,
    [fileSearch, rankedFiles, pathPreview, addReference],
  );
  const panel = useMemo<ChoicePanel | undefined>(() => {
    if (extension) {
      return {
        title: oneLine(extension.title) || tr('Pi 扩展', 'Pi extension'),
        notice: modalNotice,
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
        title: menu.inspectTitle,
        notice: modalNotice,
        readonly: true,
        options:
          text === undefined
            ? undefined
            : wrap(text, width - (width >= 36 ? 8 : 6)).map((label) => ({label})),
      };
    }
    const quickPicker = menu.kind === 'models' || menu.kind === 'levels' || menu.kind === 'branches';
    const groupLabels: Partial<Record<MenuKind, string>> = {
      archive: undefined,
      branches: tr('本地分支', 'Local branches'),
      sessions: undefined,
      fork: tr('选择提问起点', 'Choose a prompt'),
      rewind: tr('选择提问起点', 'Choose a prompt'),
      tree: tr('分支树 · 回车分叉切换', 'Session tree · Enter to branch'),
    };
    const subMetrics: [string, string][] =
      contextSubUsage && contextSubUsage.agents > 0
        ? [
            [
              tr('子代理', 'Subagents'),
              tr(
                `${contextSubUsage.agents} 个 · ${contextSubUsage.turns} 轮`,
                `${contextSubUsage.agents} agents · ${contextSubUsage.turns} turns`,
              ),
            ],
            ...(contextSubUsage.input || contextSubUsage.output
              ? [
                  [
                    tr('子代理用量', 'Subagent tokens'),
                    `↑${shortTokens(contextSubUsage.input)} / ↓${shortTokens(contextSubUsage.output)}`,
                  ] as [string, string],
                ]
              : []),
            ...(contextSubUsage.cost > 0
              ? [
                  [tr('子代理费用', 'Subagent cost'), '$' + Number(contextSubUsage.cost.toPrecision(4))] as [
                    string,
                    string,
                  ],
                ]
              : []),
          ]
        : [];
    const description = () => {
      if (tabLabels) {
        if (menu.kind === 'diff') return menu.description;
        if (menu.kind === 'help')
          return tab === 1
            ? tr('按 F2 → 自定义快捷键 修改或禁用', 'Press F2 → Function keys to remap or disable')
            : undefined;
        return undefined;
      }
      if (menu.kind === 'collab') {
        if (menu.collabRunId) return collabRun ? collaborationDetail(collabRun) : undefined;
        return collabRuns.length
          ? tr(
              `${collabRuns.length} 项任务 · Enter 详情 · Tab 窗口`,
              `${collabRuns.length} tasks · Enter Details · Tab Windows`,
            )
          : tr(
              '在对话中输入 @pi 独立检查当前修改\nTab 窗口管理',
              'Try @pi Review the current changes in chat\nTab Manage windows',
            );
      }
      if (menu.kind === 'taskLog') return taskLogInfo?.description ?? menu.description;
      if (menu.kind === 'queue') return queueInfo?.description ?? menu.description;
      if (menu.kind === 'context' && ctxGauge) return undefined;
      return menu.description;
    };
    return {
      sessionHub: historySearch,
      loading: menu.loading,
      notice: modalNotice,
      viewerCount: viewer ? hits.length : undefined,
      viewerIndex: viewer?.index,
      viewerHit: currentHit,
      footerActions:
        menu.kind === 'taskLog'
          ? taskLogInfo?.footerActions
          : menu.kind === 'queue'
            ? queueInfo?.footerActions
            : menu.footerActions,
      patch: Boolean(menu.patch),
      inspectOverview: menu.kind === 'inspect',
      sessionTab: tabLabels ? tab : undefined,
      tabLabels,
      title:
        menu.inspectSection?.label ??
        (menu.collabRunId
          ? tr('任务详情', 'Task details')
          : historySearch
            ? MENU_NAMES.dashboard
            : menu.turnReview
              ? tr('本轮变更', 'Changes')
              : MENU_NAMES[menu.kind]),
      gauge: menu.kind === 'context' ? ctxGauge : undefined,
      breakdown: contextSegments,
      metrics:
        menu.kind === 'context' && state.stats
          ? [
              [tr('输入', 'Input'), state.stats.tokens.input.toLocaleString('en-US')],
              [tr('输出', 'Output'), state.stats.tokens.output.toLocaleString('en-US')],
              [tr('缓存读取', 'Cache read'), state.stats.tokens.cacheRead.toLocaleString('en-US')],
              [tr('费用', 'Cost'), '$' + Number(state.stats.cost.toPrecision(4))],
              ...subMetrics,
            ]
          : undefined,
      fieldRows: menu.btwField ? 4 : undefined,
      field:
        menu.btwField ??
        (menu.kind === 'peerName' ||
        menu.kind === 'rename' ||
        menu.kind === 'worktreeAdd' ||
        menu.kind === 'peerMessage'
          ? field
          : undefined),
      groupLabel: groupLabels[menu.kind] === MENU_NAMES[menu.kind] ? undefined : groupLabels[menu.kind],
      options:
        fileSearchOptions ??
        (selectedDiff && diffPreview?.file === selectedDiff
          ? filtered?.map((row) =>
              row.diffFile === selectedDiff ? {...row, preview: diffPreview.lines} : row,
            )
          : filtered),
      descriptionRows: menu.kind === 'peerPolicy' ? 4 : menu.kind === 'diff' || menu.step ? 3 : undefined,
      description: description(),
      emptyLabel: query.text
        ? undefined
        : menu.kind === 'collab'
          ? menu.collabRunId
            ? tr('找不到该任务', 'Task unavailable')
            : tr('暂无协作记录', 'No collaboration history')
          : menu.inspectSection
            ? tr('暂无条目', 'No entries')
            : menu.kind === 'tools'
              ? tr('暂无工具记录', 'No tool calls here')
              : menu.kind === 'history'
                ? tr('暂无历史输入', 'No prompts yet')
                : menu.kind === 'queue'
                  ? tr('暂无待发消息', 'Queue is empty')
                  : menu.kind === 'diff' && !menu.turnReview
                    ? menu.options?.length
                      ? tr('此分类暂无变更', 'No changes here')
                      : tr('工作区没有变更', 'No changes')
                    : historySearch
                      ? tr('此分类暂无会话', 'No sessions here')
                      : undefined,
      search: viewer?.query ?? (searchLabel ? query : undefined),
      placeholder:
        menu.kind === 'worktreeAdd'
          ? tr('输入新分支 / Worktree 名称（如 feat-ui）', 'New branch / worktree name')
          : menu.kind === 'peerMessage'
            ? tr('输入要发送给窗口的任务指令（回车投递）', 'Type a task and press Enter')
            : searchLabel,
      readonly:
        menu.kind === 'help' ||
        menu.kind === 'changelog' ||
        menu.kind === 'code' ||
        menu.kind === 'subagent' ||
        menu.kind === 'plan',
      codeOffset:
        menu.kind === 'code' ||
        menu.kind === 'subagent' ||
        menu.kind === 'changelog' ||
        menu.kind === 'plan' ||
        menu.kind === 'taskLog'
          ? codeOffset
          : undefined,
      variant:
        menu.kind === 'inspect'
          ? 'actions'
          : menu.kind === 'context' ||
              menu.kind === 'actions' ||
              menu.kind === 'dashboard' ||
              menu.kind === 'diff' ||
              menu.kind === 'plan'
            ? menu.kind
            : historySearch ||
                menu.kind === 'btw' ||
                menu.kind === 'tasks' ||
                menu.kind === 'files' ||
                menu.kind === 'tools' ||
                menu.kind === 'history' ||
                menu.kind === 'outline' ||
                menu.kind === 'peers' ||
                menu.kind === 'collab'
              ? 'dashboard'
              : quickPicker
                ? 'picker'
                : undefined,
      compact: menu.kind === 'levels',
    };
  }, [
    extension,
    extensionOptions,
    menu,
    field,
    ctxGauge,
    modalNotice,
    contextSegments,
    contextSubUsage,
    state.stats,
    selectedDiff,
    diffPreview,
    fileSearchOptions,
    filtered,
    taskLogInfo,
    queueInfo,
    historySearch,
    tabLabels,
    tab,
    layout.lane,
    collabRuns,
    collabRun,
    searchLabel,
    viewer,
    hits,
    currentHit,
    query,
    codeOffset,
  ]);

  useResetOnChange([tab, selection, filter, layout.lane], () => setPreviewOffset(0));
  useResetOnChange([menu?.id], () => setPreviewOffset(menu?.restoreTop ?? 0));
  const modal = useMemo(
    () => (panel && !small ? measurePanel(layout, panel, selection, previewOffset) : undefined),
    [panel, small, layout, selection, previewOffset],
  );
  function scrollPreview(delta: number) {
    const split = modal?.splitPreview;
    if (!split || (!split.top && !split.more)) return false;
    if (delta < 0 || split.more)
      setPreviewOffset((old) => Math.max(0, Math.min(old, split.more ? Infinity : split.top) + delta));
    return true;
  }
  const viewerWidth = modal?.bodyWidth;
  // Live logs rebuild matches on each render. Only jump for a changed hit.
  useResetOnChange([currentHit?.row, currentHit?.column, currentHit?.end, viewerWidth, viewer?.jump], () => {
    if (!currentHit || !viewerWidth) return;
    setSelection(currentHit.row);
    setCodeOffset((old) => revealHit(old, viewerWidth, currentHit));
    if (!extension && menu?.kind === 'taskLog') {
      const anchorId = viewerRows?.[currentHit.row]?.logLineId;
      setMenu((cur) =>
        cur?.id === menu.id
          ? {...cur, jobFollow: false, jobAnchorId: anchorId, jobAnchorEvicted: false}
          : cur,
      );
    }
  });
  const safeSelection = modal ? clamp(selection, 0, modal.maxSelect) : 0;
  // Live-scroll background transcript when navigating /outline; Esc restores pre-outline offset.
  useEffect(() => {
    const stateRef = outlineRestoreRef.current;
    if (menu?.kind !== 'outline' || !panel?.options || !stateRef) return;
    if (!stateRef.moved && safeSelection === stateRef.initialIndex) return;
    stateRef.moved = true;
    const hovered = panel.options[safeSelection];
    if (hovered?.anchor === undefined) return;
    setOffset(resolveOutlinePreviewOffset(content, hovered.anchor, bottom));
  }, [menu?.kind, panel?.options, safeSelection, content, bottom, outlineRestoreRef, setOffset]);
  const panelFieldView = useMemo(
    () => (modal && panel?.field ? editorView(panel.field, modal.bodyWidth, modal.fieldRows) : undefined),
    [modal, panel?.field],
  );
  const panelSearchView = useMemo(
    () => (modal && panel?.search ? editorView(panel.search, modal.bodyWidth - 2, 1) : undefined),
    [modal, panel?.search],
  );
  const hasCodeOffset = panel?.codeOffset !== undefined;
  const codeOptions = hasCodeOffset ? panel?.options : undefined;
  const longestCodeWidth = useMemo(
    () => (codeOptions ? codeOptions.reduce((len, row) => Math.max(len, widthOf(row.label)), 0) : 0),
    [codeOptions],
  );

  let cursor: {x: number; y: number} | undefined;
  if (modal && panelFieldView) {
    cursor = {
      x: modal.x + 1 + modal.padX + panelFieldView.cursor.x,
      y: modal.y + modal.leading + panelFieldView.cursor.y,
    };
  } else if (modal && panelSearchView) {
    cursor = {x: modal.x + 1 + modal.padX + 2 + panelSearchView.cursor.x, y: modal.y + modal.searchY};
  } else if (!small && !panel && findView) {
    cursor = {x: layout.laneLeft + 4 + findView.cursor.x, y: layout.statusY};
  } else if (
    !small &&
    !panel &&
    focus === 'draft' &&
    editor.cursor.y >= 0 &&
    editor.cursor.y < layout.inputRows
  ) {
    cursor = {x: layout.laneLeft + 4 + editor.cursor.x, y: layout.inputY + editor.cursor.y};
  }
  setCursorPosition(preview ? undefined : cursor);
  return {panel, modal, scrollPreview, safeSelection, panelFieldView, panelSearchView, longestCodeWidth};
}
