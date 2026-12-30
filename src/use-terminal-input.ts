import {stickyPromptFor} from './chat-viewport.js';
import {type useSubagentPanel} from './use-subagent-panel.js';
import {subagentPanelLayout} from './subagent-panel.js';
import {defaultKeys, type Shortcut} from './shortcuts.js';
import {tr} from './locale.js';
import {usePaste} from 'ink';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  clamp,
  chatDragDirection,
  clampDragPoint,
  MAX_ATTACHMENT_SESSIONS,
  mergeAttachments,
  setBoundedMap,
  type MenuKind,
} from './app-helpers.js';
import {maxBytes, readAttachments, type Picture} from './attachments.js';
import {type Chat, type Snapshot} from './chat.js';
import {
  wordBounds,
  allFolds,
  editorView,
  insert,
  pasteDraft,
  recordDraftChange,
  replaceSlash,
  selectAll,
  selectionRange,
  type Draft,
} from './editor.js';
import {type measurePanel, modalDragSurface, type ChoicePanel} from './panels.js';
import {LAYER, Pointer, type Point} from './pointer.js';
import {targetAt, parseDraggedPaths, resolvePastedPaths} from './references.js';
import {
  clickText,
  modalSelectedText,
  modalTextEndpoint,
  range,
  selectedText,
  type Range,
} from './selection.js';
import {type useDialogState} from './use-dialog.js';
import {type UiSettings} from './settings.js';
import {focusOff, focusOn, schemeOff, schemeOn, type TerminalEvent, type TerminalInput} from './terminal.js';
import {errorText, oneLine} from './text.js';
import {applyScheme} from './theme.js';
import {type useSessionEditor, type ShowFeedback} from './use-session-editor.js';
import {type ChatRow, type Feedback} from './views.js';
import {type useChatLayout} from './use-chat-layout.js';
import {type useCompletions} from './use-completions.js';
import {useResetOnChange} from './use-reset-on-change.js';

type TerminalOptions = {
  terminal: TerminalInput;
  agentPanel: ReturnType<typeof useSubagentPanel>;
  chat: Chat;
  state: Snapshot;
  pointer: Pointer;
  viewport: ReturnType<typeof useChatLayout>;
  sessionEditor: ReturnType<typeof useSessionEditor>;
  completions: ReturnType<typeof useCompletions>;
  dialog: ReturnType<typeof useDialogState>;
  panel?: ChoicePanel;
  modal?: ReturnType<typeof measurePanel>;

  uiSettings: UiSettings;
  nativeSelect: boolean;
  find?: Draft;
  setFind: (draft: Draft) => void;
  setMatchIndex: (index: number) => void;
  focus: string;
  setFocus: (focus: 'draft') => void;
  preview?: Picture;
  setPreview: (picture?: Picture) => void;
  expandedReply?: ChatRow['reply'];
  setExpandedReply: (reply?: ChatRow['reply']) => void;
  setPalette: (palette: ReturnType<typeof applyScheme>) => void;
  setFeedback: (feedback: Feedback) => void;
  showFeedback: ShowFeedback;
  resolvingPastes: RefObject<number>;
  shortcut: (action?: Shortcut) => void;
  openMenu: (kind: MenuKind) => void;
  closeMenu: () => void;
  scroll: (delta: number) => void;
  onRowAction: (row: ChatRow, action: 'info' | 'press', x: number) => void;
  onChatContext: (index: number) => void;
  scrollPreview: (delta: number) => boolean;
  copyText: (text: string, success: () => void) => void;
};

export function useTerminalInput(options: TerminalOptions) {
  const {
    chat,
    terminal,
    state,
    pointer,
    viewport,
    sessionEditor,
    completions,
    dialog,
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
    scrollPreview,
    agentPanel,
    copyText,
  } = options;
  const {columns, height, layout, editor, draftWidth, small, top, content, bottom, subagentDockHeight} =
    viewport;
  const {menu, setSelection, setField, setQuery, showOptions} = dialog;
  const {
    value,
    currentValue,
    setValue,
    draftHistoryRef,
    historyIndex,
    setStartupSend,
    liveFileKey,
    fileKey,
    attachmentsRef,
    setAttachments,
  } = sessionEditor;
  const {
    slash,
    mention,
    slashOpen,
    mentionOpen,
    slashMatches,
    mentionItems,
    setSlashSelection,
    setMentionSelection,
    setDismissedSlashStart,
    setDismissedMentionStart,
  } = completions;
  const extension = state.dialog;
  const sessionId = state.state?.sessionId;
  const [highlight, setHighlight] = useState<Range>();
  const [modalHighlight, setModalHighlight] = useState<Range>();
  const modalDragRef = useRef<
    {origin: Point; screenOrigin: Point; moved: boolean; lines: string[]; pressHitId?: string} | undefined
  >(undefined);
  const dialogPressRef = useRef<{hitId: string} | undefined>(undefined);
  const clearDialogPress = useCallback(() => {
    dialogPressRef.current = undefined;
  }, []);
  const clearModalSelection = useCallback(() => {
    modalDragRef.current = undefined;
    setModalHighlight(undefined);
  }, []);
  // A selection belongs to the visible page, not the same coordinates on a new page.
  useResetOnChange([dialog.selection, modal?.splitPreview?.top, panel?.codeOffset], clearModalSelection);
  useLayoutEffect(() => {
    const active = modalDragRef.current;
    if (!active) return;
    const lines = modal && panel ? modalDragSurface(modal, panel)?.lines : undefined;
    if (!lines || lines.length !== active.lines.length || lines.some((line, i) => line !== active.lines[i]))
      clearModalSelection();
  }, [modal, panel, clearModalSelection]);
  const lastClick = useRef<{
    area: string;
    x: number;
    y: number;
    at: number;
    count: number;
    timer?: ReturnType<typeof setTimeout>;
  }>(undefined);
  const resetClicks = useCallback(() => {
    clearTimeout(lastClick.current?.timer);
    lastClick.current = undefined;
    dialogPressRef.current = undefined;
  }, []);
  useEffect(() => resetClicks, [resetClicks]);
  useResetOnChange(
    [
      sessionId,
      columns,
      height,
      menu,
      extension,
      nativeSelect,
      preview,
      find,
      value.text,
      top,
      layout.chatY,
      layout.chatRows,
      slashOpen,
      mentionOpen,
    ],
    resetClicks,
  );
  function stickyAt(y: number) {
    return (
      y === layout.chatY &&
      !panel &&
      !highlight &&
      !viewport.currentMatch &&
      stickyPromptFor(content, state.items, top, layout.chatRows)
    );
  }
  function sameClickRow(
    previous: ChatRow | undefined,
    previousId: string | undefined,
    current: ChatRow | undefined,
    currentId: string | undefined,
  ) {
    if (!previous || !current) return false;
    // A growing code block changes the remaining line count, not the fold target.
    // A split closing fence can temporarily leave 1-2 trailing backticks in code.text.
    const trimClosingFence = (source: string) => source.replace(/\n`{1,2}$/, '');
    const sameFold =
      previous.foldSource !== undefined &&
      current.foldSource !== undefined &&
      (current.foldSource.startsWith(previous.foldSource) ||
        (previous.foldSource !== trimClosingFence(previous.foldSource) &&
          current.foldSource === trimClosingFence(previous.foldSource))) &&
      previous.marker === current.marker;
    const sameCode =
      previous.code === current.code ||
      (previous.code?.id === current.code?.id &&
        previous.code?.language === current.code?.language &&
        previous.code?.source === current.code?.source);
    return (
      previousId === currentId &&
      (previous.foldSource !== undefined ? Boolean(sameFold) : previous.text === current.text) &&
      previous.tool === current.tool &&
      previous.anchor === current.anchor &&
      sameCode &&
      previous.copy === current.copy &&
      previous.errorAction === current.errorAction &&
      previous.picture === current.picture &&
      previous.turnFiles === current.turnFiles &&
      previous.supervisor?.requestId === current.supervisor?.requestId &&
      Boolean(previous.bubble) === Boolean(current.bubble) &&
      previous.bubble?.edge === current.bubble?.edge &&
      previous.bubble?.turn === current.bubble?.turn
    );
  }
  const dispatchClick = useEffectEvent((point: Point, previous: ChatRow, id?: string) => {
    const row = content[point.y];
    if (
      !row ||
      !sameClickRow(previous, id, row, state.items[row.anchor ?? -1]?.id) ||
      stickyAt(layout.chatY + point.y - top)
    )
      return;
    options.onRowAction(row, row.bubble ? 'info' : 'press', point.x);
  });
  function clickCount(area: string, x: number, y: number) {
    const old = lastClick.current;
    const at = performance.now();
    const count =
      old && old.area === area && old.x === x && old.y === y && at - old.at <= 320 && old.count < 3
        ? old.count + 1
        : 1;
    resetClicks();
    lastClick.current = {area, x, y, at, count};
    return count;
  }
  const drag = useRef<
    | {
        pointer: Point;
        origin: Point;
        screenOrigin: Point;
        moved: boolean;
        rows: ChatRow[];
        originId?: string;
      }
    | undefined
  >(undefined);
  const draftDrag = useRef<
    | {
        view: ReturnType<typeof editorView>;
        anchor: number;
        text: string;
        origin: Point;
        top: number;
        moved: boolean;
        pointer: Point;
        timer?: ReturnType<typeof setInterval>;
      }
    | undefined
  >(undefined);
  useResetOnChange(
    [sessionId, columns, height, layout.chatRows, menu, extension, nativeSelect, preview, find],
    () => {
      endDraftDrag();
      clearSelection();
      clearModalSelection();
      clearDialogPress();
    },
  );
  function copyDraftSelection({start, end} = selectionRange(value)) {
    if (end > start)
      copyText(value.text.slice(start, end), () =>
        showFeedback(tr('已复制选中内容', 'Selection copied'), 'success'),
      );
  }

  function cutDraftSelection() {
    const {start, end} = selectionRange(value);
    if (start === end) return;
    setStartupSend(undefined);
    copyText(value.text.slice(start, end), () => {
      // Clipboard writes may finish after the selection or session changed.
      const current = currentValue.current;
      const range = selectionRange(current);
      if (
        current.text !== value.text ||
        range.start !== start ||
        range.end !== end ||
        liveFileKey() !== fileKey
      ) {
        showFeedback(tr('选区已变化，仅复制原选区', 'Selection changed. Original text copied only'));
        return;
      }
      const next = insert(current, '');
      historyIndex.current = -1;
      draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, current, next, 'other');
      setValue((old) => (old === current ? next : old));
      showFeedback(tr('已剪切选中内容', 'Selection cut'), 'success');
    });
  }

  function endDraftDrag() {
    clearInterval(draftDrag.current?.timer);
    draftDrag.current = undefined;
  }

  usePaste((text) => {
    resetClicks();
    endDraftDrag();
    clearSelection();
    if (small || preview) return;
    if (!extension && menu?.btwPaste) return menu.btwPaste(text);
    if (panel?.field) {
      const singleLine =
        extension?.method === 'input' ||
        menu?.kind === 'rename' ||
        menu?.kind === 'peerName' ||
        menu?.kind === 'worktreeAdd';
      setField((old) => insert(old, singleLine ? oneLine(text).slice(0, 200) : text));
    } else if (panel?.search && dialog.viewer) {
      dialog.setViewer({
        ...dialog.viewer,
        query: insert(dialog.viewer.query, oneLine(text).slice(0, 512)),
        index: 0,
      });
    } else if (panel?.search) {
      setQuery((old) => insert(old, oneLine(text).slice(0, 512)));
      setSelection(0);
    } else if (!panel && find) {
      setFind(insert(find, oneLine(text).slice(0, 512)));
      setMatchIndex(0);
    } else if (!panel && focus === 'draft') {
      const inShellMode = currentValue.current.text.trimStart().startsWith('!');
      if (inShellMode || !parseDraggedPaths(text)) {
        historyIndex.current = -1;
        setValue((old) => {
          const next = pasteDraft(old, text);
          draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, old, next, 'other');
          return next;
        });
        return;
      }
      const pasteSession = liveFileKey();
      resolvingPastes.current++;
      setStartupSend(undefined);
      void resolvePastedPaths(text, chat.options.cwd)
        .then(async (resolved) => {
          if (liveFileKey() !== pasteSession) return;
          if (!resolved) {
            historyIndex.current = -1;
            setValue((old) => pasteDraft(old, text));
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
                  const nextMap = setBoundedMap(
                    attachmentsRef.current,
                    pasteSession,
                    merged.files,
                    MAX_ATTACHMENT_SESSIONS,
                  );
                  attachmentsRef.current = nextMap;
                  setAttachments(nextMap);
                  notes.push(
                    tr(
                      `已挂载 ${added.length} 张图片 (${added.map((f) => f.name).join(', ')})`,
                      `Attached ${added.length} images (${added.map((f) => f.name).join(', ')})`,
                    ),
                  );
                }
              }
            } catch (error) {
              if (liveFileKey() !== pasteSession) return;
              showFeedback(tr('挂载图片失败 · ', 'Image failed · ') + errorText(error), 'warning');
            }
          }
          const mentionTokens = resolved.mentions.map(
            (rel) => '@' + (/\s/.test(rel) ? JSON.stringify(rel) : rel),
          );
          const inlineParts = [...mentionTokens, ...resolved.passthrough];
          if (inlineParts.length > 0) {
            if (liveFileKey() !== pasteSession) return;
            const joined = inlineParts.join(' ');
            historyIndex.current = -1;
            setValue((old) => {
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
              notes.push(
                tr('已转为引用 ', 'Referenced ') +
                  `${mentionTokens.slice(0, 3).join(' ')}${mentionTokens.length > 3 ? ` +${mentionTokens.length - 3}` : ''}`,
              );
            }
          }
          if (notes.length > 0) showFeedback(notes.join(' · '), 'success');
        })
        .catch(() => {
          if (liveFileKey() !== pasteSession) return;
          historyIndex.current = -1;
          setValue((old) => pasteDraft(old, text));
        })
        .finally(() => {
          resolvingPastes.current--;
        });
    }
  });

  useResetOnChange([draftWidth, layout.inputY, layout.inputRows, panel, find, value.text], endDraftDrag);
  useEffect(() => () => clearInterval(draftDrag.current?.timer), []);

  const updateDraftDrag = useEffectEvent((phase: 'drag' | 'release' | 'scroll') => {
    const active = draftDrag.current;
    if (!active) return;
    const {
      view,
      origin,
      pointer: {x, y},
      anchor,
      text,
    } = active;
    if (panel || find || text !== currentValue.current.text) return endDraftDrag();
    active.moved ||= x !== origin.x || y !== origin.y;
    if (phase === 'release') {
      endDraftDrag();
      if (!active.moved) {
        const next = view.clicked(x, y);
        const count = clickCount('draft', x, y + view.top);
        if (allFolds(next).length !== allFolds(value).length) {
          resetClicks();
          draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, value, next);
        } else if (count > 1) {
          const {start, end} = wordBounds(text, next.cursor, count === 3);
          if (start < end) {
            copyDraftSelection({start, end});
            const folds = allFolds(next).filter((f) => f.end <= start || f.start >= end);
            setValue({
              ...next,
              anchor: start,
              cursor: end,
              selectionTop: view.top,
              fold: folds[0],
              folds: folds.length > 1 ? folds : undefined,
            });
            return;
          }
        }
        setValue({...next, selectionTop: view.top});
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

  const wheelRegion = useEffectEvent((x: number, y: number) => {
    const rect = modal?.splitPreview?.rect;
    if (rect && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height)
      return 'preview';
    if (panel || slashOpen || mentionOpen) return 'menu';
    const local = x - layout.laneLeft;
    if (local < 0 || local >= layout.lane) return 'chat';
    if (
      !find &&
      y >= layout.inputY &&
      y < layout.inputY + layout.inputRows &&
      editor.lineCount > layout.inputRows
    )
      return 'draft';
    if (agentPanel.activeSubagentRun && y >= layout.dockY && y < layout.dockY + subagentDockHeight) {
      const {multiPhase, twoCol, leftWidth} = subagentPanelLayout(
        agentPanel.activeSubagentRun,
        layout.lane,
        subagentDockHeight,
      );
      if (!multiPhase) return 'right';
      return twoCol ? (local < leftWidth + 3 ? 'left' : 'right') : agentPanel.subagentCol;
    }
    return 'chat';
  });
  const dragTick = useEffectEvent(() => {
    const active = drag.current;
    if (!active?.moved || panel || preview) return;
    const {x, y} = active.pointer;
    const delta = chatDragDirection(layout, active.screenOrigin.y, y);
    const next = clamp(top + delta, 0, bottom);
    if (next === top) return;
    scroll(delta);
    setHighlight(range(active.origin, clampDragPoint(x, y, layout, next)));
  });
  const dragging = Boolean(highlight);
  useEffect(() => {
    if (!dragging) return;
    const timer = setInterval(dragTick, 80);
    return () => clearInterval(timer);
  }, [dragging]);

  const terminalEvent = useEffectEvent((event: TerminalEvent) => {
    if (event.kind !== 'click' && event.kind !== 'release') resetClicks();
    if (event.kind === 'scheme') {
      setPalette(applyScheme(event.scheme));
      return;
    }
    if (event.kind === 'focus') {
      resetClicks();
      endDraftDrag();
      clearSelection();
      clearModalSelection();
      clearDialogPress();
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
      const inChat =
        !panel &&
        !slashOpen &&
        !mentionOpen &&
        (state.items.length > 0 || Boolean(state.pending)) &&
        x >= 2 &&
        x < layout.lane - 2 &&
        event.y >= layout.chatY &&
        event.y < layout.chatY + layout.chatRows;
      if (expandedReply && event.kind === 'click' && !inChat) setExpandedReply(undefined);
      const inDraft = !panel && !find && x >= 1 && x < layout.lane - 1 && y >= 0 && y < layout.inputRows;
      if (event.kind === 'context') {
        clearSelection();
        endDraftDrag();
        if (inChat && stickyAt(event.y)) return;
        if (inChat) return options.onChatContext(clampDragPoint(event.x, event.y, layout, top).y);
        if (inDraft && value.text) {
          setFocus('draft');
          showOptions('draft', [
            {
              label: tr('复制', 'Copy'),
              tone: value.anchor === undefined ? 'muted' : 'text',
              action: value.anchor === undefined ? undefined : copyDraftSelection,
            },
            {
              label: tr('剪切', 'Cut'),
              detail: '⌘X',
              tone: value.anchor === undefined ? 'muted' : 'text',
              action: value.anchor === undefined ? undefined : cutDraftSelection,
            },
            {label: tr('全选', 'Select all'), action: () => setValue(selectAll(value))},
          ]);
          if (value.anchor === undefined) setSelection(2);
        }
        return;
      }
      if (event.kind === 'click') {
        endDraftDrag();
        if (inDraft) {
          clearSelection();
          setFocus('draft');
          const origin = {x: Math.max(0, x - 4), y};
          const hit = editor.clicked(origin.x, y, 'drag');
          draftDrag.current = {
            view: editor,
            anchor: hit.cursor,
            text: value.text,
            origin,
            pointer: origin,
            top: editor.top,
            moved: false,
          };
          setValue({...hit, selectionTop: editor.top});
          return;
        }
        if (!panel && value.anchor !== undefined)
          setValue({...value, anchor: undefined, selectionTop: undefined});
      } else if (draftDrag.current) {
        draftDrag.current.pointer = {x: Math.max(0, x - 4), y};
        updateDraftDrag(event.kind);
        return;
      }
      if (modal && panel) {
        if (event.kind === 'release' && dialogPressRef.current) {
          const pending = dialogPressRef.current;
          dialogPressRef.current = undefined;
          const released = pointer.hit?.(event, 'dialog');
          if (released?.target.hitId === pending.hitId) released.target.press(released.local);
          return;
        }
        const surface = modalDragSurface(modal, panel);
        if (event.kind === 'click') {
          clearModalSelection();
          const origin = surface
            ? modalTextEndpoint(surface.lines, surface.rect, surface.scroll, event.x, event.y, false)
            : undefined;
          if (origin && surface) {
            modalDragRef.current = {
              origin,
              screenOrigin: {x: event.x, y: event.y},
              moved: false,
              lines: surface.lines,
              pressHitId: pointer.hit?.(event, 'dialog')?.target.hitId,
            };
            return;
          }
        } else if (modalDragRef.current) {
          if (!surface) return clearModalSelection();
          const {origin, screenOrigin, pressHitId} = modalDragRef.current;
          const wasMoved = modalDragRef.current.moved;
          modalDragRef.current.moved ||= event.x !== screenOrigin.x || event.y !== screenOrigin.y;
          if (
            modalDragRef.current.moved &&
            !wasMoved &&
            !extension &&
            menu?.kind === 'taskLog' &&
            menu.jobFollow !== false
          ) {
            const anchorId = panel.options?.[dialog.selection]?.logLineId;
            dialog.setMenu((cur) =>
              cur?.id === menu.id
                ? {...cur, jobFollow: false, jobAnchorId: anchorId, jobAnchorEvicted: false}
                : cur,
            );
          }
          const head =
            modalTextEndpoint(surface.lines, surface.rect, surface.scroll, event.x, event.y, true) ?? origin;
          const span = range(origin, head);
          if (modalDragRef.current.moved) setModalHighlight(span);
          if (event.kind === 'release') {
            const moved = modalDragRef.current.moved;
            clearModalSelection();
            if (!moved) {
              if (pressHitId) {
                const released = pointer.hit?.(event, 'dialog');
                if (released?.target.hitId === pressHitId) released.target.press(released.local);
              } else {
                pointer.press(event, 'dialog');
              }
            } else {
              const text = modalSelectedText(surface.lines, span);
              if (text)
                copyText(text, () =>
                  setFeedback({text: tr('已复制选中内容', 'Selection copied'), kind: 'success'}),
                );
            }
          }
          return;
        }
      }
      const point = clampDragPoint(event.x, event.y, layout, top);
      if (event.kind === 'click') {
        clearSelection();
        if (inChat) {
          if (stickyAt(event.y)) {
            resetClicks();
            pointer.press(event, 'main');
            return;
          }
          drag.current = {
            pointer: {x: event.x, y: event.y},
            origin: point,
            screenOrigin: {x: event.x, y: event.y},
            moved: false,
            rows: content,
            originId: state.items[content[point.y]?.anchor ?? -1]?.id,
          };
          return;
        }
      } else if (drag.current) {
        const active = drag.current;
        const wasMoved = active.moved;
        active.pointer = {x: event.x, y: event.y};
        active.moved ||= event.x !== active.screenOrigin.x || event.y !== active.screenOrigin.y;
        if (active.moved && !wasMoved) {
          if (active.rows !== content) {
            active.rows = content;
            active.origin = clampDragPoint(active.screenOrigin.x, active.screenOrigin.y, layout, top);
          }
          if (event.kind !== 'release') viewport.setDragRows(active.rows);
        }
        const span = range(active.origin, point);
        if (active.moved && event.kind !== 'release') setHighlight(span);
        if (event.kind === 'release') {
          const moved = active.moved;
          const rows = active.rows;
          clearSelection();
          if (!moved) {
            // Only collapsed replies register a stats button. Dispatch can open a different reply.
            if (expandedReply) setExpandedReply(undefined);
            const originalRow = rows[active.origin.y];
            const row = content[point.y];
            const rowId = state.items[row?.anchor ?? -1]?.id;
            if (
              !row ||
              stickyAt(event.y) ||
              active.origin.y !== point.y ||
              !sameClickRow(originalRow, active.originId, row, rowId)
            ) {
              resetClicks();
              return;
            }
            if (
              row.code ||
              row.copy ||
              row.errorAction ||
              row.picture ||
              row.bubble?.edge ||
              row.turnFiles ||
              row.supervisor
            ) {
              resetClicks();
              pointer.press(event, 'main');
              return;
            }
            const count = clickCount('chat', point.x, point.y);
            if (count > 1) {
              const text = clickText(row, layout.lane - 4, point.x, count === 3);
              if (text.trim())
                copyText(text, () =>
                  setFeedback({text: tr('已复制选中内容', 'Selection copied'), kind: 'success', quote: text}),
                );
              return;
            }
            if (
              row.tool ||
              row.bubble ||
              (row.codeLine === undefined && targetAt(row.text, point.x - (row.marker ? 3 : 0)))
            ) {
              lastClick.current!.timer = setTimeout(() => dispatchClick(point, row, rowId), 320);
            } else pointer.press(event, 'main');
          } else {
            const text = selectedText(rows, layout.lane - 4, span);
            if (text) {
              copyText(text, () =>
                setFeedback({text: tr('已复制选中内容', 'Selection copied'), kind: 'success', quote: text}),
              );
            }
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
        clearDialogPress();
        if (wheelRegion(event.x, event.y) === 'preview') {
          clearModalSelection();
          scrollPreview(event.delta);
          return;
        }
        const maxSel = modal?.maxSelect ?? Math.max(0, (panel.options?.length ?? 0) - 1);
        const next = clamp(clamp(dialog.selection, 0, maxSel) + event.delta, 0, maxSel);
        if (next !== dialog.selection) dialog.setActionFocus(0);
        setSelection(next);
        if (!extension && menu?.kind === 'taskLog') {
          const anchorId = panel.options?.[next]?.logLineId;
          dialog.setMenu((cur) =>
            cur?.id === menu.id
              ? {...cur, jobFollow: false, jobAnchorId: anchorId, jobAnchorEvicted: false}
              : cur,
          );
        }
      } else {
        clearSelection();
        endDraftDrag();
        if (slashOpen) {
          setSlashSelection((old) =>
            clamp(clamp(old, 0, slashMatches.length - 1) + event.delta, 0, slashMatches.length - 1),
          );
        } else if (mentionOpen) {
          setMentionSelection((old) =>
            clamp(clamp(old, 0, mentionItems.length - 1) + event.delta, 0, mentionItems.length - 1),
          );
        } else {
          const region = wheelRegion(event.x, event.y);
          if (region === 'draft')
            viewport.setDraftTop((old) =>
              clamp((old ?? editor.top) + event.delta, 0, editor.lineCount - layout.inputRows),
            );
          else if (region === 'left' || region === 'right') agentPanel.scrollColumn(region, event.delta);
          else scroll(event.delta);
        }
      }
    } else if (event.kind === 'click') {
      if (panel) {
        dialogPressRef.current = undefined;
        if (typeof pointer.hit === 'function') {
          const found = pointer.hit(event, 'dialog');
          if (!found) {
            if (!extension) closeMenu();
          } else if (found.target.hitId) {
            dialogPressRef.current = {hitId: found.target.hitId};
          } else {
            found.target.press(found.local);
          }
        } else {
          const hit = pointer.press(event, 'dialog');
          if (!hit && !extension) closeMenu();
        }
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

  useEffect(() => {
    const unsubscribe = terminal.listen(terminalEvent, wheelRegion);
    if (process.stdout.isTTY) process.stdout.write(schemeOn + focusOn);
    return () => {
      if (process.stdout.isTTY) process.stdout.write(focusOff + schemeOff);
      unsubscribe();
    };
  }, [terminal]);
  function clearSelection() {
    viewport.setDragRows(undefined);
    setHighlight(undefined);
    drag.current = undefined;
  }
  return {
    resetClicks,
    highlight,
    modalHighlight,
    endDraftDrag,
    clearSelection,
    cutDraftSelection,
    copyDraftSelection,
  };
}
