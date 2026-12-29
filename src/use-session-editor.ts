import {useCallback, useEffect, useEffectEvent, useMemo, useRef, useState} from 'react';
import type {Key} from 'ink';
import {
  MAX_ATTACHMENT_SESSIONS,
  MAX_CACHED_SESSIONS,
  mergeAttachments,
  setBounded,
  setBoundedMap,
} from './app-helpers.js';
import {maxBytes, recoverDraftFiles, type Attachment} from './attachments.js';
import type {Chat} from './chat.js';
import {
  allFolds,
  createDraftHistory,
  draft,
  edit,
  recordDraftChange,
  redoDraft,
  stashDraft,
  undoDraft,
  type Draft,
  type DraftHistory,
} from './editor.js';
import {tr} from './locale.js';
import {claimScratch, readLocal, readLocalAsync, writeLocal} from './sessions.js';
import {useDraftPersistence, writeLocalAsync} from './use-drafts.js';
import type {Feedback} from './views.js';

type SessionEditor = {value: Draft; history?: DraftHistory; stashed?: Draft};
export type ShowFeedback = (text: string, kind?: Feedback['kind']) => void;

export function useSessionEditor(
  chat: Chat,
  state: ReturnType<Chat['snapshot']>,
  showFeedback: ShowFeedback,
  onSwitch: (id: string, old?: string) => void,
) {
  const [scratchKey] = useState(() => claimScratch(chat.options.cwd));
  const [value, setValue] = useState<Draft>(() => draft(chat.options.session ? '' : readLocal(scratchKey)));
  const initialScratch = useRef(chat.options.session ? undefined : value);
  const draftHistoryRef = useRef<DraftHistory>(createDraftHistory());
  const stashedDraftRef = useRef<Draft | undefined>(undefined);
  const [attachments, setAttachments] = useState(() => new Map<string, Attachment[]>());
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [startupSend, setStartupSend] = useState<{text: string; files: Attachment[]; plan: boolean}>();
  const appliedDraft = useRef(0);
  const inactiveEditors = useRef(new Map<string, SessionEditor>());
  const previousSession = useRef<string>(undefined);
  const [editorSessionId, setEditorSessionId] = useState<string>();
  const currentValue = useRef(value);
  currentValue.current = value;
  const historyRef = useRef<string[]>([]);
  const historyIndex = useRef(-1);
  const savedDraft = useRef<Draft>(draft());
  const sessionId = state.state?.sessionId;
  // The initial editor exists before Pi assigns a session ID. Keep the same
  // attachment bucket through that transition, even for an in-flight picker.
  const firstSession = useRef<string>(undefined);
  firstSession.current ??= sessionId;
  const attachmentKey = useCallback((id?: string) => (id === firstSession.current ? '' : (id ?? '')), []);
  const fileKey = attachmentKey(sessionId);
  const liveFileKey = useCallback(
    () => attachmentKey(chat.snapshot().state?.sessionId),
    [attachmentKey, chat],
  );
  const firstQuestion = state.items.find((item) => item.kind === 'user');
  const hasConversation = Boolean(firstQuestion);
  const draftKey = hasConversation ? 'draft:' + chat.options.cwd + ':' + sessionId : scratchKey;
  const files = useMemo(() => attachments.get(fileKey) ?? [], [attachments, fileKey]);
  const saveFiles =
    process.env.PI_CHAT_SAVE_ATTACHMENTS === '1' && Boolean(sessionId || !chat.options.session);
  const armedSend = useRef(startupSend);
  armedSend.current = startupSend;
  const previousFilesKey = useRef<string | undefined>(undefined);
  const pendingFilesKey = useRef(draftKey);
  pendingFilesKey.current = draftKey;
  // Assigning the initial ID alone must not abort a pending scratch read.
  const promotedScratch = hasConversation && sessionId === firstSession.current;
  useEffect(() => {
    if (!saveFiles) return;
    const key = 'files:' + draftKey;
    const switching = previousFilesKey.current !== key;
    if (switching) {
      if (previousFilesKey.current === 'files:' + scratchKey && promotedScratch) {
        void writeLocalAsync(previousFilesKey.current, '');
      }
      previousFilesKey.current = key;
    }
    if (switching && !attachmentsRef.current.has(fileKey) && !armedSend.current && !files.length) {
      const controller = new AbortController();
      const {signal} = controller;
      void Promise.all([readLocalAsync(key, signal), readLocalAsync(draftKey, signal)]).then(
        ([raw, text]) => {
          if (
            !raw ||
            signal.aborted ||
            armedSend.current ||
            pendingFilesKey.current !== draftKey ||
            attachmentsRef.current.has(fileKey)
          )
            return;
          if (currentValue.current.text && currentValue.current.text !== text) return;
          const recovered = recoverDraftFiles(raw);
          if (recovered.length)
            setAttachments((old) => (old.has(fileKey) ? old : new Map(old).set(fileKey, recovered)));
        },
      );
      return () => controller.abort();
    }
    if (!files.length) {
      void writeLocalAsync(key, '');
      return;
    }
    let saved = false;
    const save = () => {
      saved = true;
      void writeLocalAsync(key, JSON.stringify(files));
    };
    const timer = setTimeout(save, 450);
    return () => {
      clearTimeout(timer);
      if (!saved && pendingFilesKey.current !== draftKey) save();
    };
  }, [draftKey, files, saveFiles, fileKey, scratchKey, promotedScratch]);

  const switchEditor = useEffectEvent((sessionId: string) => {
    const old = previousSession.current;
    if (!sessionId || old === sessionId) return;
    // Take the destination out before storing the old editor, even at the cache limit.
    const cached = inactiveEditors.current.get(sessionId);
    inactiveEditors.current.delete(sessionId);
    if (old) {
      setBounded(
        inactiveEditors.current,
        old,
        {
          value: currentValue.current,
          history: draftHistoryRef.current,
          stashed: stashedDraftRef.current,
        },
        MAX_CACHED_SESSIONS,
      );
      draftHistoryRef.current = cached?.history ?? createDraftHistory();
      stashedDraftRef.current = cached?.stashed;
    }
    const scratch = !old && draftKey === scratchKey ? initialScratch.current : undefined;
    initialScratch.current = undefined;
    const saved = cached?.value ?? scratch ?? draft(!old || hasConversation ? readLocal(draftKey) : '');
    if (old || (!currentValue.current.text && !startupSend && !files.length)) {
      currentValue.current = saved;
      setValue(saved);
    }
    // Do not mix an older saved draft into the message submitted at startup.
    if (!old && saved.text && saved.text !== currentValue.current.text && !stashedDraftRef.current) {
      stashedDraftRef.current = saved;
    }
    previousSession.current = sessionId;
    historyIndex.current = -1;
    onSwitch(sessionId, old);
    setEditorSessionId(sessionId);
  });
  useEffect(() => {
    if (sessionId) switchEditor(sessionId);
  }, [sessionId]);

  useDraftPersistence({
    sessionId,
    draftKey,
    scratchKey,
    value,
    currentValue,
    onSaveError: () => showFeedback(tr('无法保存草稿', 'Draft save failed'), 'warning'),
  });

  useEffect(() => {
    if (!state.draft || state.draft.sequence <= appliedDraft.current) return;
    const update = state.draft;
    appliedDraft.current = update.sequence;
    if (update.files?.length) {
      const targetId = update.sessionId ?? sessionId;
      if (targetId) {
        const restored = update.files;
        setAttachments((old) => {
          const {files: merged} = mergeAttachments(
            old.get(attachmentKey(targetId)) ?? [],
            restored,
            update.mode,
            maxBytes,
          );
          return setBoundedMap(old, attachmentKey(targetId), merged, MAX_ATTACHMENT_SESSIONS);
        });
      }
    }
    if (!update.sessionId || sessionId === update.sessionId) {
      setValue((old) =>
        update.mode === 'replace'
          ? draft(update.text)
          : !update.text
            ? old
            : draft(update.text + (old.text ? '\n' + old.text : '')),
      );
    } else {
      // Preserve draft updates belonging to a session the user already navigated away from.
      const targetKey = 'draft:' + chat.options.cwd + ':' + update.sessionId;
      const cached = inactiveEditors.current.get(update.sessionId);
      const existing = cached?.value ?? draft(readLocal(targetKey));
      const merged =
        update.mode === 'replace'
          ? draft(update.text)
          : !update.text
            ? existing
            : draft(update.text + (existing.text ? '\n' + existing.text : ''));
      setBounded(inactiveEditors.current, update.sessionId, {...cached, value: merged}, MAX_CACHED_SESSIONS);
      void writeLocalAsync(targetKey, merged.text);
    }
  }, [state.draft, sessionId, chat.options.cwd, attachmentKey]);

  function restoreRejected(
    prevDraft: Draft,
    prevFiles: Attachment[],
    targetSession: string | undefined,
    prevDraftSeq: number,
  ) {
    if ((chat.snapshot().draft?.sequence ?? 0) !== prevDraftSeq) return;
    if (prevDraft.text) {
      if (!targetSession || chat.snapshot().state?.sessionId === targetSession) {
        setValue((old) => (old.text ? draft(prevDraft.text + '\n' + old.text) : prevDraft));
      } else {
        const targetKey = 'draft:' + chat.options.cwd + ':' + targetSession;
        const cached = inactiveEditors.current.get(targetSession);
        const existing = cached?.value ?? draft(readLocal(targetKey));
        const merged = existing.text ? draft(prevDraft.text + '\n' + existing.text) : prevDraft;
        setBounded(inactiveEditors.current, targetSession, {...cached, value: merged}, MAX_CACHED_SESSIONS);
        void writeLocalAsync(targetKey, merged.text);
      }
    }
    if (prevFiles.length && targetSession) {
      setAttachments((old) => {
        const {files: merged} = mergeAttachments(
          old.get(attachmentKey(targetSession)) ?? [],
          prevFiles,
          'prepend',
          maxBytes,
        );
        return setBoundedMap(old, attachmentKey(targetSession), merged, MAX_ATTACHMENT_SESSIONS);
      });
    }
  }
  function clearDraftOrRestoreStash() {
    draftHistoryRef.current = createDraftHistory();
    const stashed = stashedDraftRef.current;
    if (stashed && stashed.text.length > 0) {
      stashedDraftRef.current = undefined;
      setValue(stashed);
      showFeedback(tr('已自动恢复暂存草稿', 'Restored stashed draft'), 'info');
    } else {
      setValue(draft());
    }
  }

  function hasUnsavedContent() {
    return Boolean(
      stashedDraftRef.current?.text ||
        [...attachments.values()].some((a) => a.length) ||
        [...inactiveEditors.current.values()].some((editor) => editor.stashed?.text),
    );
  }

  function saveBeforeQuit(saved: Draft) {
    if (saveFiles && (sessionId || files.length))
      writeLocal('files:' + draftKey, files.length ? JSON.stringify(files) : '');
    currentValue.current = saved;
    if (!saved.text && stashedDraftRef.current?.text) currentValue.current = stashedDraftRef.current;
    if (sessionId || currentValue.current.text) writeLocal(draftKey, currentValue.current.text);
  }

  function browseHistory(key: Key, editor: {activeLine: number; lineCount: number}) {
    if (key.upArrow && editor.activeLine === 0 && historyRef.current.length > 0) {
      if (historyIndex.current === -1) {
        savedDraft.current = value;
        historyIndex.current = historyRef.current.length - 1;
        setValue(draft(historyRef.current[historyIndex.current] ?? ''));
      } else if (historyIndex.current > 0) {
        historyIndex.current--;
        setValue(draft(historyRef.current[historyIndex.current] ?? ''));
      }
      return true;
    }
    if (key.downArrow && historyIndex.current >= 0 && editor.activeLine >= editor.lineCount - 1) {
      if (historyIndex.current < historyRef.current.length - 1) {
        historyIndex.current++;
        setValue(draft(historyRef.current[historyIndex.current] ?? ''));
      } else {
        historyIndex.current = -1;
        setValue(savedDraft.current);
      }
      return true;
    }
    return false;
  }

  function toggleStash() {
    const res = stashDraft(value, stashedDraftRef.current);
    if (res.action === 'empty') return;
    draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, value, res.current, 'other');
    stashedDraftRef.current = res.stashed;
    setValue(res.current);
    showFeedback(
      res.action === 'stashed'
        ? tr('草稿已暂存 · 发送后自动恢复或再按 Ctrl+S 取回', 'Draft stashed · Press Ctrl+S to restore')
        : res.action === 'swapped'
          ? tr('已切换暂存草稿', 'Swapped with stashed draft')
          : tr('已恢复暂存草稿', 'Restored stashed draft'),
      'info',
    );
  }
  function editDraft(input: string, key: Key, draftWidth: number) {
    const lower = input.toLowerCase();
    if (key.ctrl && !key.shift && lower === 'z') {
      const undone = undoDraft(draftHistoryRef.current, value);
      if (undone) {
        draftHistoryRef.current = undone.history;
        setValue(undone.draft);
      }
      return;
    }
    if ((key.meta && lower === 'z') || (key.ctrl && key.shift && lower === 'z')) {
      const redone = redoDraft(draftHistoryRef.current, value);
      if (redone) {
        draftHistoryRef.current = redone.history;
        setValue(redone.draft);
      }
      return;
    }
    if (key.ctrl && lower === 's') return toggleStash();
    const next = edit(value, input, key, draftWidth);
    if (next.text === value.text && allFolds(next).length !== allFolds(value).length)
      draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, value, next);
    if (next.text !== value.text) {
      historyIndex.current = -1;
      const kind =
        key.backspace || key.delete || (key.ctrl && (lower === 'w' || lower === 'u' || lower === 'k'))
          ? 'delete'
          : input && !key.ctrl && !key.meta
            ? 'insert'
            : 'other';
      draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, value, next, kind);
    }
    setValue(next);
  }

  return {
    editorSessionId,
    hasStash: Boolean(stashedDraftRef.current),
    toggleStash,
    value,
    setValue,
    currentValue,
    draftHistoryRef,
    historyRef,
    historyIndex,
    browseHistory,
    editDraft,
    setAttachments,
    attachmentsRef,
    attachmentKey,
    liveFileKey,
    fileKey,
    files,
    firstQuestion,
    hasConversation,
    startupSend,
    setStartupSend,
    restoreRejected,
    clearDraftOrRestoreStash,
    saveBeforeQuit,
    hasUnsavedContent,
  };
}
