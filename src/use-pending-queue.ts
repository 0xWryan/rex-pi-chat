import {useEffect, useEffectEvent, useMemo, useRef, useState} from 'react';
import type {Chat} from './chat.js';
import {type Attachment, maxBytes} from './attachments.js';
import {draft} from './editor.js';
import {tr} from './locale.js';
import type {Choice} from './panels.js';
import {oneLine} from './text.js';
import type {ShowFeedback, useSessionEditor} from './use-session-editor.js';

export function usePendingQueue(
  chat: Chat,
  state: ReturnType<Chat['snapshot']>,
  editor: ReturnType<typeof useSessionEditor>,
  blocked: boolean,
  showFeedback: ShowFeedback,
  showOptions: (kind: 'queue', options: Choice[], description?: string) => void,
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
  type Pending = {session: string; text: string; files: Attachment[]};
  const [pending, setPending] = useState<Pending[]>([]);
  const sending = useRef(new WeakSet<Pending>());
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

  function leaveSession(old: string) {
    if (pending.some((p) => p.session === old)) setPaused(true, old);
  }

  function enqueue() {
    if (!sessionId || state.phase !== 'working') return;
    if (!state.canGuide)
      return showFeedback(
        tr('当前任务不支持跟进，草稿已保留', 'Cannot queue during this task. Draft kept'),
        'warning',
      );
    if (
      pending.length >= 32 ||
      [...pending.flatMap((p) => p.files), ...files].reduce((n, f) => n + f.size, 0) > maxBytes
    )
      return showFeedback(tr('队列已满', 'Queue full'), 'warning');
    setPending((old) => [...old, {session: sessionId, text: value.text, files}]);
    setAttachments((old) => {
      const next = new Map(old);
      next.delete(fileKey);
      return next;
    });
    clearDraftOrRestoreStash();
    showFeedback(tr('已排队 · /queue 管理', 'Queued · /queue'));
  }

  function canSendPending(p: Pending) {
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
  function queueActions(p: Pending) {
    const remove = () => setPending((old) => old.filter((x) => x !== p));
    const move = (delta: number) =>
      setPending((old) => {
        const other = localQueue[localQueue.indexOf(p) + delta];
        return other ? old.map((x) => (x === p ? other : x === other ? p : x)) : old;
      });
    showOptions(
      'queue',
      [
        {
          label: tr('取回编辑', 'Edit'),
          action: () => {
            if (sending.current.has(p) || chat.snapshot().state?.sessionId !== p.session) return;
            if (attachmentsRef.current.get(fileKey)?.length || currentValue.current.text)
              return showFeedback(tr('请先清空输入框', 'Clear the draft first'), 'warning');
            sending.current.add(p);
            remove();
            setValue(draft(p.text));
            setAttachments((old) => new Map(old).set(fileKey, p.files));
          },
        },
        {label: tr('上移', 'Move up'), action: () => move(-1)},
        {label: tr('下移', 'Move down'), action: () => move(1)},
        {
          label: tr('立即发送', 'Send now'),
          action: () => {
            if (sending.current.has(p) || !canSendPending(p)) return;
            sending.current.add(p);
            setPaused(true);
            remove();
            const live = chat.snapshot();
            const seq = live.draft?.sequence;
            void (live.phase === 'working' ? chat.steer(p.text, p.files) : chat.prompt(p.text, p.files)).then(
              (ok) => {
                sending.current.delete(p);
                if (!ok && chat.snapshot().draft?.sequence === seq) setPending((old) => [p, ...old]);
              },
            );
          },
        },
        {label: tr('删除', 'Delete'), action: remove},
      ],
      oneLine(p.text),
    );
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
    setPending((old) => old.filter((p) => p.session !== sessionId));
  }

  const dispatch = useEffectEvent((p: Pending, interruptedTurn?: number) => {
    if (paused || blocked || localQueue[0] !== p) return;
    const live = chat.snapshot();
    if (
      live.phase !== 'ready' ||
      live.queuedCount ||
      live.interruptedTurn !== interruptedTurn ||
      !canSendPending(p)
    )
      return;
    setPending((old) => old.filter((x) => x !== p));
    const seq = live.draft?.sequence;
    void chat.prompt(p.text, p.files).then((ok) => {
      if (!ok) setPending((old) => [p, ...old]);
      if (!ok || chat.snapshot().draft?.sequence !== seq) setPaused(true, p.session);
    });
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
    queueActions,
    leaveSession,
    clearLocalQueue,
    hasPending: pending.length > 0,
  };
}
