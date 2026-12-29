import {useEffect, useEffectEvent, useMemo, useRef, useState} from 'react';
import type {Chat} from './chat.js';
import {type Attachment, maxBytes} from './attachments.js';
import {draft} from './editor.js';
import {tr} from './locale.js';
import type {ShowFeedback, useSessionEditor} from './use-session-editor.js';

export type PendingItem = {
  id: number;
  session: string;
  text: string;
  files: Attachment[];
};

export function usePendingQueue(
  chat: Chat,
  state: ReturnType<Chat['snapshot']>,
  editor: ReturnType<typeof useSessionEditor>,
  blocked: boolean,
  showFeedback: ShowFeedback,
) {
  const {
    value,
    files,
    fileKey,
    currentValue,
    attachmentsRef,
    setValue,
    setAttachments,
    clearDraftOrRestoreStash,
  } = editor;
  const sessionId = state.state?.sessionId;
  const nextId = useRef(0);
  const [pending, setPending] = useState<PendingItem[]>([]);
  const pendingRef = useRef<PendingItem[]>(pending);
  pendingRef.current = pending;
  const sending = useRef(new Set<number>());
  const [pausedSessions, setPausedSessions] = useState(() => new Set<string>());
  const paused = Boolean(sessionId && pausedSessions.has(sessionId));
  function setPaused(on: boolean, id = sessionId) {
    if (!id) return;
    setPausedSessions((old) => {
      if (old.has(id) === on) return old;
      const next = new Set(old);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  const localQueue = useMemo(() => pending.filter((p) => p.session === sessionId), [pending, sessionId]);

  function updatePending(updater: (old: PendingItem[]) => PendingItem[]) {
    const next = updater(pendingRef.current);
    pendingRef.current = next;
    setPending(next);
  }

  function leaveSession(old: string) {
    if (pendingRef.current.some((p) => p.session === old)) setPaused(true, old);
  }

  function enqueue() {
    if (!sessionId || state.phase !== 'working') return;
    if (!state.canGuide)
      return showFeedback(
        tr('当前任务不支持跟进，草稿已保留', 'Cannot queue during this task. Draft kept'),
        'warning',
      );
    if (
      pendingRef.current.length >= 32 ||
      [...pendingRef.current.flatMap((p) => p.files), ...files].reduce((n, f) => n + f.size, 0) > maxBytes
    )
      return showFeedback(tr('队列已满', 'Queue full'), 'warning');
    const item: PendingItem = {id: ++nextId.current, session: sessionId, text: value.text, files};
    updatePending((old) => [...old, item]);
    setAttachments((old) => {
      const next = new Map(old);
      next.delete(fileKey);
      return next;
    });
    clearDraftOrRestoreStash();
    showFeedback(tr('已排队 · /queue 管理', 'Queued · /queue'));
  }

  function canSendPending(p: PendingItem) {
    const live = chat.snapshot();
    if (chat.planning || live.state?.sessionId !== p.session) return false;
    const input = live.state?.model?.input;
    if (input && !input.includes('image') && p.files.some((f) => 'image' in f)) {
      setPaused(true, p.session);
      showFeedback(
        tr('模型不支持图片，队列已暂停', 'Queue paused. Model does not support images'),
        'warning',
      );
      return false;
    }
    return true;
  }

  function findOwned(id: number): PendingItem | undefined {
    const liveSession = chat.snapshot().state?.sessionId;
    if (!liveSession || sending.current.has(id)) return undefined;
    return pendingRef.current.find((x) => x.id === id && x.session === liveSession);
  }

  function editPending(id: number): boolean {
    const p = findOwned(id);
    if (!p) return false;
    if (attachmentsRef.current.get(fileKey)?.length || currentValue.current.text) {
      showFeedback(tr('请先清空输入框', 'Clear the draft first'), 'warning');
      return false;
    }
    sending.current.add(p.id);
    updatePending((old) => old.filter((x) => x.id !== p.id));
    setValue(draft(p.text));
    setAttachments((old) => new Map(old).set(fileKey, p.files));
    sending.current.delete(p.id);
    return true;
  }

  function movePending(id: number, delta: -1 | 1): boolean {
    const p = findOwned(id);
    if (!p) return false;
    const scoped = pendingRef.current.filter((x) => x.session === p.session);
    const pos = scoped.findIndex((x) => x.id === p.id);
    const other = scoped[pos + delta];
    if (!other || sending.current.has(other.id)) return false;
    updatePending((old) => old.map((x) => (x.id === p.id ? other : x.id === other.id ? p : x)));
    return true;
  }

  function deletePending(id: number): boolean {
    const p = findOwned(id);
    if (!p) return false;
    updatePending((old) => old.filter((x) => x.id !== p.id));
    return true;
  }

  function sendPendingNow(id: number): boolean {
    const p = findOwned(id);
    if (!p || !canSendPending(p)) return false;
    sending.current.add(p.id);
    setPaused(true, p.session);
    updatePending((old) => old.filter((x) => x.id !== p.id));
    const live = chat.snapshot();
    const seq = live.draft?.sequence;
    void (live.phase === 'working' ? chat.steer(p.text, p.files) : chat.prompt(p.text, p.files)).then(
      (ok) => {
        sending.current.delete(p.id);
        if (!ok && chat.snapshot().draft?.sequence === seq) updatePending((old) => [p, ...old]);
      },
      () => {
        sending.current.delete(p.id);
        if (chat.snapshot().draft?.sequence === seq) updatePending((old) => [p, ...old]);
      },
    );
    return true;
  }

  // Only pause on a new interruption or failure. Resuming while the notice is
  // still visible must not immediately pause the queue again.
  const pauseIfQueued = useEffectEvent(() => {
    if (localQueue.length) setPaused(true);
  });
  useEffect(() => {
    if (state.phase === 'offline' || state.phase === 'stopping' || state.notice?.error) pauseIfQueued();
  }, [state.phase, state.notice]);
  useEffect(() => {
    if (state.interruptedTurn) pauseIfQueued();
  }, [state.interruptedTurn]);

  function clearLocalQueue() {
    updatePending((old) => old.filter((p) => p.session !== sessionId || sending.current.has(p.id)));
  }

  const dispatch = useEffectEvent((p: PendingItem, interruptedTurn?: number) => {
    if (paused || blocked || sending.current.has(p.id) || localQueue[0]?.id !== p.id) return;
    const live = chat.snapshot();
    if (
      live.phase !== 'ready' ||
      live.queuedCount ||
      live.interruptedTurn !== interruptedTurn ||
      !canSendPending(p)
    )
      return;
    sending.current.add(p.id);
    updatePending((old) => old.filter((x) => x.id !== p.id));
    const seq = live.draft?.sequence;
    void chat.prompt(p.text, p.files).then(
      (ok) => {
        sending.current.delete(p.id);
        if (!ok && chat.snapshot().draft?.sequence === seq) updatePending((old) => [p, ...old]);
        if (!ok || chat.snapshot().draft?.sequence !== seq) setPaused(true, p.session);
      },
      () => {
        sending.current.delete(p.id);
        if (chat.snapshot().draft?.sequence === seq) updatePending((old) => [p, ...old]);
        setPaused(true, p.session);
      },
    );
  });
  const head = localQueue[0];
  useEffect(() => {
    if (!head || paused || blocked || state.phase !== 'ready' || state.queuedCount) return;
    const timer = setTimeout(() => dispatch(head, state.interruptedTurn), 150);
    return () => clearTimeout(timer);
  }, [head, paused, blocked, state.queuedCount, state.phase, state.interruptedTurn]);

  return {
    localQueue,
    paused,
    setPaused,
    enqueue,
    editPending,
    movePending,
    deletePending,
    sendPendingNow,
    leaveSession,
    clearLocalQueue,
    hasPending: pending.length > 0,
  };
}
