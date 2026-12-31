import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {Key} from 'ink';
import {basename} from 'node:path';
import {clamp, type Menu, type MenuKind} from './app-helpers.js';
import type {Chat} from './chat.js';
import {diffChoices} from './chat-viewport.js';
import {draft, edit, type Draft} from './editor.js';
import {addWorktree, diffPage} from './git.js';
import {environmentDetail} from './inspector.js';
import {tr} from './locale.js';
import type {Choice, ChoicePanel, InlineAction, measurePanel} from './panels.js';
import {callPeer, type PeerInfo} from './peer-bus.js';
import {openProjectFile} from './references.js';
import {readLocal, writeLocal, renameStoredSession, type Session} from './sessions.js';
import type {SubagentAgent} from './subagents.js';
import {errorText, oneLine, cleanText} from './text.js';
import type {ShowFeedback} from './use-session-editor.js';
import {diffLabels, diffTabs, resolveRowIndex, rowIdentity, toolDetail} from './workbench.js';
import {splitWorkspace, type rexContext} from './workspace.js';

export function resolveActionFocus(actions: readonly InlineAction[] | undefined, current: number): number {
  if (!actions?.length) return 0;
  if (current >= 0 && current < actions.length && !actions[current]!.disabled) return current;
  const first = actions.findIndex((a) => !a.disabled);
  return first >= 0 ? first : 0;
}

export function useDialogState() {
  const [menu, setMenu] = useState<Menu>();
  const [selection, setSelection] = useState(0);
  const [actionFocus, setActionFocus] = useState(0);
  const [codeOffset, setCodeOffset] = useState(0);
  const [viewer, setViewer] = useState<{id: number; query: Draft; index: number; jump?: number}>();
  const [previewOffset, setPreviewOffset] = useState(0);
  const [query, setQuery] = useState<Draft>(() => draft());
  const [field, setField] = useState<Draft>(() => draft());
  const serial = useRef(0);
  const outlineRestoreRef = useRef<
    {saved: number | undefined; initialIndex: number; moved: boolean} | undefined
  >(undefined);
  function showOptions(kind: MenuKind, options: Choice[], description?: string) {
    setMenu({id: ++serial.current, kind, options, description});
    setSelection(0);
    setActionFocus(0);
    setQuery(draft());
  }
  function menuError(error: unknown, id: number, kind: MenuKind) {
    if (serial.current === id) setMenu({id, kind, options: [], description: errorText(error)});
  }
  return {
    menu,
    setMenu,
    selection,
    setSelection,
    actionFocus,
    setActionFocus,
    codeOffset,
    setCodeOffset,
    previewOffset,
    setPreviewOffset,
    viewer: viewer?.id === menu?.id ? viewer : undefined,
    setViewer,
    query,
    setQuery,
    field,
    setField,
    serial,
    outlineRestoreRef,
    showOptions,
    menuError,
  };
}

type DialogContext = {
  chat: Chat;
  extension: ReturnType<Chat['snapshot']>['dialog'];
  panel?: ChoicePanel;
  safeSelection: number;
  tab: number;
  filter: string;
  subagentPanelOpen: boolean;
  setFocus: (focus: 'draft' | 'subagents') => void;
  setOffset: (offset?: number) => void;
  inspectSubagent: (agent: SubagentAgent, back: () => void) => void;
  openTaskLog: (jobId: number, back?: () => void) => void;
  taskLogSourceText?: string;
};

export function useDialogController(dialog: ReturnType<typeof useDialogState>, context: DialogContext) {
  const {
    menu,
    setMenu,
    selection,
    setSelection,
    actionFocus,
    setActionFocus,
    setCodeOffset,
    query,
    setQuery,
    field,
    setField,
    serial,
    outlineRestoreRef,
  } = dialog;
  const {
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
    taskLogSourceText,
  } = context;
  const copyingDiff = useRef<number | undefined>(undefined);
  const diffLoad = useRef<{id: number; controller: AbortController} | undefined>(undefined);
  useEffect(() => {
    const active = diffLoad.current;
    if (active && active.id !== menu?.id) active.controller.abort();
    return () => active?.controller.abort();
  }, [menu?.id]);
  // Follow sessions and delegations across live reordering, including a return from detail.
  const initialSelection = useRef<{menu: number; tab: number; index: number}>(undefined);
  const previousRow = useRef<{menu: number; tab: number; filter: string; index: number; id: string}>(
    undefined,
  );
  useLayoutEffect(() => {
    const old = previousRow.current;
    const rows = panel?.options;
    if (!extension && menu?.kind === 'taskLog' && rows?.length) {
      if (menu.jobFollow !== false) {
        const tail = rows.length - 1;
        if (selection !== tail) setSelection(tail);
      } else if (menu.jobAnchorId !== undefined) {
        const idx = rows.findIndex((row) => row.logLineId === menu.jobAnchorId);
        if (idx >= 0) {
          if (selection !== idx) setSelection(idx);
          if (menu.jobAnchorEvicted)
            setMenu((cur) => (cur?.id === menu.id ? {...cur, jobAnchorEvicted: false} : cur));
        } else {
          if (selection !== 0) setSelection(0);
          if (!menu.jobAnchorEvicted)
            setMenu((cur) => (cur?.id === menu.id ? {...cur, jobAnchorEvicted: true} : cur));
        }
      }
      return;
    }
    if (menu && panel?.search && panel.codeOffset === undefined && !filter && rows?.length) {
      const saved = initialSelection.current;
      if (saved?.menu === menu.id && saved.tab === tab && old?.filter) {
        const restored = Math.min(saved.index, rows.length - 1);
        setSelection(restored);
        previousRow.current = undefined;
        return;
      }
      initialSelection.current = {menu: menu.id, tab, index: safeSelection};
    }
    if (
      !menu ||
      panel?.codeOffset !== undefined ||
      (!panel?.sessionHub &&
        menu.kind !== 'collab' &&
        menu.kind !== 'queue' &&
        menu.kind !== 'tasks' &&
        !panel?.search) ||
      !rows?.length
    ) {
      if (!menu || (!panel?.search && menu.kind !== 'queue')) previousRow.current = undefined;
      return;
    }
    const follow =
      old && old.menu === menu.id && old.tab === tab && old.filter === filter && old.index === selection;
    const index = follow ? resolveRowIndex(rows, safeSelection, old.id) : safeSelection;
    if (selection !== index) setSelection(index);
    const id = rowIdentity(rows[index]);
    previousRow.current = id ? {menu: menu.id, tab, filter, index, id} : undefined;
    const inlineActs = rows[index]?.inlineActions;
    if (inlineActs?.length) {
      // A replacement at the same index must not inherit Send or Delete.
      const sameItem = old?.menu === menu.id && old.id === id;
      const safe = resolveActionFocus(inlineActs, sameItem ? actionFocus : 0);
      if (safe !== actionFocus) setActionFocus(safe);
    }
  }, [
    menu,
    panel,
    tab,
    filter,
    safeSelection,
    selection,
    setSelection,
    actionFocus,
    setActionFocus,
    extension,
    setMenu,
  ]);
  function restoreList(previous: Menu, search: Draft, index: number) {
    const menuId = ++serial.current;
    if (previous.kind === 'collab' || previous.kind === 'tasks') {
      const id = rowIdentity(panel?.options?.[index]);
      if (id) previousRow.current = {menu: menuId, tab, filter, index, id};
    }
    setMenu({...previous, id: menuId, restoreTop: index === safeSelection ? dialog.previewOffset : 0});
    setQuery(search);
    setSelection(index);
    setActionFocus(0);
    setCodeOffset(0);
  }

  function dismissMenu() {
    if (!extension && menu?.kind === 'outline' && outlineRestoreRef.current) {
      setOffset(outlineRestoreRef.current.saved);
      outlineRestoreRef.current = undefined;
    }
    const returnToSubagents = !extension && menu?.kind === 'subagent' && subagentPanelOpen;
    if (extension) chat.reply({cancelled: true}, extension.id);
    else {
      serial.current++;
      setMenu(undefined);
    }
    setFocus(returnToSubagents ? 'subagents' : 'draft');
  }

  function closeMenu() {
    if (!extension && menu && menu.id !== serial.current) return;
    if (!extension && menu?.kind === 'outline' && outlineRestoreRef.current) {
      setOffset(outlineRestoreRef.current.saved);
      outlineRestoreRef.current = undefined;
    }
    if (!extension && menu?.back) {
      menu.back();
      return;
    }
    dismissMenu();
  }

  function choose(index: number) {
    if (!extension && menu && menu.id !== serial.current) return;
    if (panel?.readonly) {
      if (!panel.footerActions?.length) closeMenu();
      return;
    }
    const option = panel?.options?.[index];
    if (!extension && menu?.kind === 'taskLog') {
      if (menu.jobAnchorEvicted) {
        if (option?.logLineId !== undefined && index !== safeSelection) {
          setMenu((cur) =>
            cur?.id === menu.id
              ? {...cur, jobFollow: false, jobAnchorId: option.logLineId, jobAnchorEvicted: false}
              : cur,
          );
          option.action?.();
        } else {
          panel?.footerActions?.find((a) => a.id === 'quote-line')?.action();
        }
        return;
      }
      option?.action?.();
      return;
    }
    if (!extension && menu?.kind === 'collab') {
      const back = () => restoreList(menu, query, index);
      if (option?.collabAgent) return inspectSubagent(option.collabAgent, back);
      if (option?.collabRunId) {
        setMenu({id: ++serial.current, kind: 'collab', collabRunId: option.collabRunId, back});
        setSelection(0);
        setQuery(draft());
      }
      return;
    }
    if (!extension && menu?.kind === 'inspectList' && option?.inspectEntry) {
      const id = ++serial.current;
      const entry = option.inspectEntry;
      setSelection(0);
      setMenu({
        id,
        kind: 'inspectDetail',
        inspectTitle: entry.label,
        back: () => restoreList(menu, query, index),
      });
      void environmentDetail(entry).then((inspectText) => {
        setMenu((current) => (current?.id === id ? {...current, inspectText} : current));
      });
      return;
    }
    if (!extension && menu?.kind === 'tasks' && option?.jobId !== undefined) {
      openTaskLog(option.jobId, () => restoreList(menu, query, index));
      return;
    }
    if (!extension && option?.inlineActions?.length) {
      const focusIdx = resolveActionFocus(option.inlineActions, actionFocus);
      const act = option.inlineActions[focusIdx];
      if (act && !act.disabled) act.action();
      return;
    }
    if (menu?.kind === 'tools' && option?.toolItem && !extension) {
      const t = option.toolItem;
      setCodeOffset(0);
      setSelection(0);
      setMenu({
        id: ++serial.current,
        kind: 'code',
        description: oneLine(t.name) + ' · Esc ' + tr('返回', 'Back'),
        options: toolDetail(t, Date.now()).map((label) => ({label})),
        back: () => restoreList(menu, query, index),
      });
      return;
    }
    if (!extension && menu?.kind === 'diff' && option?.diffFile && panel?.options) {
      const list = panel.options;
      const review = (position: number, pages = [0]) => {
        const file = list[position]?.diffFile;
        if (!file) return;
        const id = ++serial.current;
        const skip = pages.at(-1)!;
        const sectionLabel = diffLabels[diffTabs.indexOf(file.section)] ?? file.section;
        setCodeOffset(0);
        setSelection(0);
        setMenu({
          id,
          kind: 'code',
          description:
            position +
            1 +
            '/' +
            list.length +
            ' · ' +
            oneLine(file.path) +
            ' · ' +
            sectionLabel +
            '\n' +
            tr('Tab 下一项 · Shift+Tab 上一项 · Esc 返回', 'Tab Next · Shift+Tab Prev · Esc Back'),
          step: (delta) => review((position + delta + list.length) % list.length),
          back: () => restoreList(menu, query, position),
          loading: true,
          options: undefined,
        });
        diffLoad.current?.controller.abort();
        const controller = new AbortController();
        diffLoad.current = {id, controller};
        void diffPage(chat.options.cwd, file, skip, 1500, controller.signal)
          .then(({lines, more, first}) => {
            setMenu((old) =>
              old?.id !== id
                ? old
                : {
                    ...old,
                    loading: false,
                    fullDiff: async () =>
                      (
                        await diffPage(chat.options.cwd, file, 0, Infinity, controller.signal, true)
                      ).lines.join('\n'),
                    options: diffChoices(lines.length ? lines : ['(empty)']),
                    patch: {
                      path: file.path,
                      lines,
                      first,
                      page: (delta) => {
                        if (delta > 0 && more) review(position, [...pages, skip + lines.length]);
                        if (delta < 0 && skip) review(position, pages.slice(0, -1));
                      },
                    },
                  },
            );
          })
          .catch((err) =>
            setMenu((old) =>
              old?.id === id ? {...old, loading: false, options: [{label: oneLine(errorText(err))}]} : old,
            ),
          );
      };
      return review(index);
    }
    if (!option?.action) return;
    if (!extension && !option.keepOpen) dismissMenu();
    option.action();
    if (!extension && option.keepOpen && menu && (menu.kind === 'peers' || menu.kind === 'actions')) {
      setMenu((next) =>
        next &&
        next !== menu &&
        ['peerName', 'peerMessage', 'peerPolicy', 'actions', 'handoff'].includes(next.kind)
          ? {...next, back: () => restoreList(menu, query, index)}
          : next,
      );
    }
  }

  function handleDialogKey(input: string, key: Key, actions: DialogActions) {
    const {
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
      insertAt,
    } = actions;
    if (!panel) return;
    if (!extension && menu && menu.id !== serial.current) return;
    if (!extension && menu?.reviewKey?.(input, key, panel.options?.[safeSelection], modal?.bodyWidth ?? 1))
      return;
    if (menu && !extension && panel.codeOffset !== undefined && modal) {
      const {viewer, setViewer} = dialog;
      if (key.ctrl && input.toLowerCase() === 'f') {
        if (!viewer && menu.kind === 'taskLog' && menu.jobFollow !== false) {
          const anchorId = panel.options?.[safeSelection]?.logLineId;
          setMenu((cur) =>
            cur?.id === menu.id
              ? {...cur, jobFollow: false, jobAnchorId: anchorId, jobAnchorEvicted: false}
              : cur,
          );
        }
        setViewer(viewer ? undefined : {id: menu.id, query: draft(), index: 0});
        return;
      }
      if (viewer) {
        if (key.escape || (key.ctrl && input === 'c')) return setViewer(undefined);
        if (key.return) {
          const n = panel.viewerCount || 1;
          return setViewer({
            ...viewer,
            index: (viewer.index + (key.shift ? n - 1 : 1)) % n,
            jump: (viewer.jump ?? 0) + 1,
          });
        }
        if (!key.upArrow && !key.downArrow && !key.pageUp && !key.pageDown) {
          const next = edit(viewer.query, input, key, modal.bodyWidth - 2);
          return setViewer({
            ...viewer,
            query: next,
            index: next.text === viewer.query.text ? viewer.index : 0,
          });
        }
      } else if (
        panel.footerActions?.length &&
        !key.return &&
        !key.escape &&
        !key.tab &&
        !key.ctrl &&
        !key.meta &&
        !key.super &&
        key.eventType !== 'repeat' &&
        input.length === 1
      ) {
        const matched = panel.footerActions.find(
          (act) => act.key && act.key.toLowerCase() === input.toLowerCase(),
        );
        if (matched) {
          matched.action();
          return;
        }
      }
      if (!viewer && !key.ctrl && !key.meta && !key.super && input === 'c') {
        if (menu.loading || !panel.options?.length || key.eventType === 'repeat') return;
        const copied = () => showFeedback(tr('已复制全文', 'Copied full text'), 'success');
        if (menu.fullDiff) {
          if (copyingDiff.current === menu.id) return;
          copyingDiff.current = menu.id;
          void menu
            .fullDiff()
            .then((text) => {
              if (serial.current === menu.id) copyText(text, copied);
            })
            .catch((err) => {
              if (serial.current === menu.id) showFeedback(errorText(err), 'warning');
            })
            .finally(() => {
              if (copyingDiff.current === menu.id) copyingDiff.current = undefined;
            });
        } else {
          const text =
            menu.kind === 'taskLog'
              ? (taskLogSourceText ?? '')
              : (menu.sourceText ?? panel.options.map((row) => cleanText(row.label)).join('\n'));
          copyText(text, copied);
        }
        return;
      }
    }
    if (
      key.return &&
      (key.ctrl || key.shift || key.meta || key.eventType === 'repeat') &&
      (menu?.kind === 'plan' || extension)
    )
      return;
    if (key.escape || (key.ctrl && input === 'c')) {
      closeMenu();
    } else if (
      !extension &&
      menu?.patch &&
      !key.ctrl &&
      !key.meta &&
      ['[', ']', '<', '>', 'r', 'R', 'o', 'O'].includes(input)
    ) {
      const {path, lines, page, first} = menu.patch;
      if (input.toLowerCase() === 'o')
        return void openProjectFile(chat.options.cwd, path).catch((err) =>
          showFeedback(errorText(err), 'warning'),
        );
      if (input === '<' || input === '>') return page(input === '<' ? -1 : 1);
      if (input === '[' || input === ']') {
        const hunks = lines.flatMap((line, i) => (line.startsWith('@@') ? [i] : []));
        return setSelection(
          input === '['
            ? (hunks.findLast((i) => i < safeSelection) ?? 0)
            : (hunks.find((i) => i > safeSelection) ?? safeSelection),
        );
      }
      let lineNo = first;
      for (const line of lines.slice(0, safeSelection)) {
        const hunk = /^@@ .*?\+(\d+)/.exec(line);
        if (hunk) lineNo = Number(hunk[1]);
        else if (lineNo && /^[ +]/.test(line)) lineNo++;
      }
      serial.current++;
      setMenu(undefined);
      setFocus('draft');
      insertQuote(
        path +
          (lineNo ? ':' + lineNo : '') +
          '\n' +
          lines.slice(Math.max(0, safeSelection - 2), safeSelection + 3).join('\n'),
      );
    } else if (!extension && menu?.kind === 'collab' && !menu.collabRunId && key.tab) {
      openMenu('peers', () => restoreList(menu, query, safeSelection));
    } else if (!extension && menu?.step && key.tab) {
      menu.step(key.shift ? -1 : 1);
    } else if (!extension && menu && key.tab && tabLabels) {
      setMenu({...menu, tab: (tab + (key.shift ? -1 : 1) + tabLabels.length) % tabLabels.length});
      setSelection(0);
    } else if (!extension && historySearch && key.ctrl && input.toLowerCase() === 'n') {
      newFromHub();
    } else if (!extension && historySearch && key.ctrl && input.toLowerCase() === 'o') {
      const session = panel.options?.[safeSelection]?.session;
      if (session) sessionMore(session);
    } else if (!extension && historySearch && key.ctrl && input.toLowerCase() === 'd') {
      const session = panel.options?.[safeSelection]?.session;
      if (session && menu && storedSession(session))
        confirmArchive(session, () => restoreList(menu, query, safeSelection));
    } else if (!extension && menu?.kind === 'commands' && key.ctrl && input.toLowerCase() === 'p') {
      const label = panel.options?.[safeSelection]?.label;
      if (!label) return;
      const favorites = new Set(readLocal('commands:favorites').split('\n').filter(Boolean));
      if (!favorites.delete(label)) favorites.add(label);
      writeLocal('commands:favorites', [...favorites].join('\n'));
      openMenu('commands');
    } else if (!extension && historySearch && key.ctrl && input.toLowerCase() === 'p') {
      const session = panel.options?.[safeSelection]?.session;
      if (session && !session.archived && storedSession(session))
        void Promise.resolve(chat.setPinned(session, !session.pinned)).catch((e) =>
          showFeedback(errorText(e), 'warning'),
        );
    } else if (menu?.turnReview && !extension && !key.ctrl && !key.meta && input.toLowerCase() === 'o') {
      panel.options?.[safeSelection]?.openFile?.();
    } else if (panel.codeOffset !== undefined && modal && (key.leftArrow || key.rightArrow)) {
      setCodeOffset((old) =>
        clamp(old + (key.leftArrow ? -8 : 8), 0, Math.max(0, longestCodeWidth - modal.bodyWidth)),
      );
    } else if (
      !extension &&
      !panel.search &&
      !panel.field &&
      panel.options?.[safeSelection]?.inlineActions?.length &&
      (key.leftArrow || key.rightArrow)
    ) {
      const acts = panel.options[safeSelection]!.inlineActions!;
      const enabled = acts.flatMap((a, i) => (a.disabled ? [] : [i]));
      if (enabled.length) {
        const cur = resolveActionFocus(acts, actionFocus);
        const pos = Math.max(0, enabled.indexOf(cur));
        const nextIdx = enabled[(pos + (key.leftArrow ? -1 : 1) + enabled.length) % enabled.length]!;
        setActionFocus(nextIdx);
      }
    } else if (
      !extension &&
      !panel.search &&
      !panel.field &&
      panel.codeOffset === undefined &&
      panel.footerActions?.length &&
      !key.return &&
      !key.escape &&
      !key.tab &&
      !key.ctrl &&
      !key.meta &&
      !key.super &&
      key.eventType !== 'repeat' &&
      input.length === 1 &&
      panel.footerActions.some((act) => act.key && act.key.toLowerCase() === input.toLowerCase())
    ) {
      const matched = panel.footerActions.find(
        (act) => act.key && act.key.toLowerCase() === input.toLowerCase(),
      );
      matched?.action();
    } else if (panel.field && modal) {
      if (menu?.kind === 'peerName' && !extension) {
        if (!key.return) setField((old) => edit(old, input, key, modal.bodyWidth));
        else if (oneLine(field.text).replace(/^@+/, '').trim()) {
          renamePeer(field.text);
          if (menu.back) openMenu('peers');
          else closeMenu();
        }
      } else if (menu?.kind === 'rename' && !extension) {
        if (!key.return) setField((old) => edit(old, input, key, modal.bodyWidth));
        else if (oneLine(field.text)) {
          const target = menu.renameTarget;
          const title = oneLine(field.text);
          const rename =
            target && target.id !== chat.snapshot().state?.sessionId
              ? renameStoredSession(target, title).then(() => true)
              : chat.renameSession(title);
          const request = ++serial.current;
          setMenu(undefined);
          void rename
            .then((ok) => {
              if (ok) showFeedback(tr('会话已重命名', 'Session renamed'));
            })
            .catch((error) => showFeedback(errorText(error), 'warning'))
            .finally(() => {
              if (request === serial.current) menu.back?.();
            });
        }
      } else if (menu?.kind === 'peerMessage' && !extension) {
        if (!key.return) setField((old) => edit(old, input, key, modal.bodyWidth));
        else if (oneLine(field.text)) {
          const msg = field.text.trim();
          const target = peerTargetRef.current;
          serial.current++;
          setMenu(undefined);
          setFocus('draft');
          if (!target) return;
          const selfName = peerName();
          showFeedback(tr(`正在投递指令给 @${target.name}…`, `Sending to @${target.name}…`));
          void callPeer(
            target.socketPath,
            {
              type: 'prompt',
              message: msg,
              from: selfName,
              wait: false,
              steerIfBusy: true,
            },
            30_000,
          )
            .then((res) => {
              if (res.ok)
                showFeedback(tr(`已投递给 @${target.name}`, `Delivered to @${target.name}`), 'success');
              else
                showFeedback(
                  tr('投递失败 · ', 'Delivery failed · ') + (res.error ?? tr('未知错误', 'Unknown error')),
                  'warning',
                );
            })
            .catch((err) =>
              showFeedback(tr('投递失败 · ', 'Delivery failed · ') + errorText(err), 'warning'),
            );
        }
      } else if (menu?.kind === 'worktreeAdd' && !extension) {
        if (!key.return) setField((old) => edit(old, input, key, modal.bodyWidth));
        else if (oneLine(field.text)) {
          const name = oneLine(field.text);
          dismissMenu();
          showFeedback(tr('正在创建 Worktree · ', 'Creating worktree · ') + name + '…');
          void addWorktree(chat.options.cwd, name)
            .then((target) => {
              if (workspace) {
                void splitWorkspace(workspace, target, 'right')
                  .then(() =>
                    showFeedback(tr('已创建并在分屏打开 ', 'Opened in split ') + basename(target), 'success'),
                  )
                  .catch(() =>
                    copyText(target, () =>
                      showFeedback(tr('已创建 Worktree · ', 'Worktree created · ') + target, 'success'),
                    ),
                  );
              } else {
                copyText(target, () =>
                  showFeedback(tr('已创建 Worktree · ', 'Worktree created · ') + target, 'success'),
                );
              }
            })
            .catch((error) =>
              showFeedback(tr('创建 Worktree 失败 · ', 'Worktree failed · ') + errorText(error), 'warning'),
            );
        }
      } else if (key.return && !key.shift && !key.meta) chat.reply({value: field.text}, extension?.id);
      else if (extension?.method !== 'input' || !key.return)
        setField((old) => edit(old, input, key, modal.bodyWidth));
    } else if (key.return) {
      if ((menu?.kind === 'queue' || menu?.kind === 'btw') && key.eventType === 'repeat') return;
      choose(safeSelection);
    } else if (
      key.upArrow ||
      key.downArrow ||
      key.pageUp ||
      key.pageDown ||
      (!panel.search && (key.home || key.end))
    ) {
      const maxSel = modal?.maxSelect ?? Math.max(0, (panel.options?.length ?? 0) - 1);
      const page = modal && panel.codeOffset !== undefined ? Math.max(5, modal.count - 1) : 5;
      const delta = key.upArrow
        ? -1
        : key.downArrow
          ? 1
          : key.pageUp
            ? -page
            : key.pageDown
              ? page
              : key.home
                ? -maxSel
                : maxSel;
      const next = clamp(clamp(selection, 0, maxSel) + delta, 0, maxSel);
      if (next !== selection) setActionFocus(0);
      setSelection(next);
      if (!extension && menu?.kind === 'taskLog') {
        if (key.end) {
          setMenu((cur) =>
            cur?.id === menu.id
              ? {...cur, jobFollow: true, jobAnchorId: undefined, jobAnchorEvicted: false}
              : cur,
          );
        } else {
          const anchorId = panel.options?.[next]?.logLineId;
          setMenu((cur) =>
            cur?.id === menu.id
              ? {...cur, jobFollow: false, jobAnchorId: anchorId, jobAnchorEvicted: false}
              : cur,
          );
        }
      }
    } else if (panel.search && modal) {
      // Typing '@' again at the empty root of the file picker inserts a literal '@' and closes the picker.
      if (menu?.kind === 'files' && !query.text && !menu.folder && input === '@' && !key.ctrl && !key.meta) {
        closeMenu();
        insertAt();
        return;
      }
      const next = edit(query, input, key, modal.bodyWidth - 2);
      setQuery(next);
      if (next.text !== query.text) setSelection(0);
    }
  }

  return {choose, closeMenu, restoreList, handleDialogKey};
}

type DialogActions = {
  showFeedback: ShowFeedback;
  insertQuote: (text: string) => void;
  openMenu: (kind: MenuKind, back?: () => void) => void;
  tabLabels?: readonly string[];
  historySearch: boolean;
  newFromHub: () => void;
  sessionMore: (session: Session) => void;
  storedSession: (session: Session) => boolean;
  confirmArchive: (session: Session, back: () => void) => void;
  modal?: ReturnType<typeof measurePanel>;
  longestCodeWidth: number;
  renamePeer: (name: string) => void;
  peerTargetRef: {current?: PeerInfo};
  peerName: () => string;
  workspace: ReturnType<typeof rexContext>;
  copyText: (text: string, success: () => void) => void;
  insertAt: () => void;
};
