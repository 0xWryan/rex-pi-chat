import {useEffect, useEffectEvent, useRef, useState} from 'react';
import {tr} from './locale.js';
import {type Menu, type MenuKind} from './app-helpers.js';
import {draft, type Draft} from './editor.js';
import {type Choice} from './panels.js';
import {type Session} from './sessions.js';
import {type ActionContext} from './action-context.js';

type SessionOptions = {
  historySearch: boolean;
  safeSelection: number;
  changeArchive: (id: string, archived: boolean) => void;
  closeMenu: () => void;
  newSession: () => void;
  restoreList: (menu: Menu, query: Draft, index: number) => void;
  openMenu: (kind: MenuKind) => void;
};
export function useSessionActions(context: ActionContext, options: SessionOptions) {
  const {chat, state, dialog, guardReady, setFocus} = context;
  const {historySearch, safeSelection, changeArchive, closeMenu, newSession, restoreList, openMenu} = options;
  const {menu, query, setMenu, setField, setSelection, setQuery, serial} = dialog;
  const sessionId = state.state?.sessionId;
  const {editorSessionId} = context.sessionEditor;
  const extension = state.dialog;
  const branching = useRef(false);
  // Load checkpoints only after the previous session's dialogs have been cleared.
  const [forkTarget, setForkTarget] = useState<string>();
  const openFork = useEffectEvent(() => openMenu('fork'));
  useEffect(() => {
    if (!forkTarget || editorSessionId !== sessionId) return;
    setForkTarget(undefined);
    if (forkTarget === sessionId && !extension && !menu && state.phase === 'ready') openFork();
  }, [forkTarget, sessionId, editorSessionId, extension, menu, state.phase]);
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
    setMenu({
      id: ++serial.current,
      kind: 'message',
      description: session.title,
      back,
      options: [
        {label: tr('取消', 'Cancel'), keepOpen: true, action: back},
        {
          label: tr('确认归档', 'Archive session'),
          keepOpen: true,
          action: () => {
            back();
            void changeArchive(session.id, true);
          },
        },
      ],
    });
    setSelection(0);
    setQuery(draft());
  }

  function storedSession(session: Session) {
    return Boolean(
      session.path && state.sessions.some((s) => s.id === session.id && s.path === session.path),
    );
  }

  function sessionMore(session: Session) {
    if (!menu || !historySearch || extension) return;
    const back = () => restoreList(menu, query, safeSelection);
    const current = session.id === sessionId;
    const stored = storedSession(session);
    const branch = async (copy: boolean) => {
      if (branching.current || !guardReady(tr('切换会话', 'Switch session'))) return;
      branching.current = true;
      serial.current++;
      setMenu(undefined);
      setFocus('draft');
      try {
        if (!current && !(await chat.switchSession(session.path))) return;
        if (chat.snapshot().state?.sessionId !== session.id) return;
        if (copy) await chat.cloneSession();
        else if (current) openMenu('fork');
        else setForkTarget(session.id);
      } finally {
        branching.current = false;
      }
    };
    const options: Choice[] = [];
    if (current || stored)
      options.push({
        label: tr('重命名', 'Rename'),
        keepOpen: true,
        action: () => {
          if (!guardReady(tr('重命名', 'Rename'))) return;
          setMenu({id: ++serial.current, kind: 'rename', renameTarget: session, back});
          setField(draft(session.title));
        },
      });
    if (stored && !session.archived)
      options.push({
        label: session.pinned ? tr('取消置顶', 'Unpin') : tr('置顶', 'Pin'),
        detail: 'Ctrl+P',
        keepOpen: true,
        action: () => {
          back();
          void chat.setPinned(session, !session.pinned);
        },
      });
    if (current || stored)
      options.push(
        {
          label: current
            ? tr('分叉会话', 'Fork session')
            : tr('打开并选择分叉点', 'Open and choose a fork point'),
          keepOpen: true,
          action: () => void branch(false),
        },
        {
          label: current ? tr('复制会话', 'Clone session') : tr('打开并复制会话', 'Open and clone session'),
          keepOpen: true,
          action: () => void branch(true),
        },
      );
    if (stored)
      options.push({
        label: session.archived ? tr('恢复归档', 'Restore session') : tr('归档', 'Archive'),
        detail: 'Ctrl+D',
        keepOpen: !session.archived,
        action: () => confirmArchive(session, back),
      });
    setMenu({id: ++serial.current, kind: 'actions', description: session.title, options, back});
    setSelection(0);
    setQuery(draft());
  }
  return {newFromHub, sessionMore, storedSession, confirmArchive};
}
