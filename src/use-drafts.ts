import {useEffect, useRef} from 'react';

import type {Draft} from './editor.js';
import {writeLocal, writeLocalAsync} from './sessions.js';

export {writeLocalAsync};

export function useDraftPersistence({
  sessionId,
  draftKey,
  scratchKey,
  value,
  currentValue,
  onSaveError,
}: {
  sessionId: string | undefined;
  draftKey: string;
  scratchKey: string;
  value: Draft;
  currentValue: {current: Draft};
  onSaveError: () => void;
}) {
  const mounted = useRef(true);
  const currentSession = useRef(sessionId);
  currentSession.current = sessionId;
  const lastDraft = useRef<{sessionId: string | undefined; key: string} | undefined>(undefined);
  const errorHandler = useRef(onSaveError);
  errorHandler.current = onSaveError;

  // Declared first so on unmount mounted.current flips to false before debounce cleanup runs.
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  useEffect(() => {
    if (!sessionId && !value.text && !lastDraft.current) return;
    if (
      lastDraft.current &&
      lastDraft.current.sessionId === sessionId &&
      lastDraft.current.key === scratchKey &&
      draftKey !== scratchKey
    ) {
      void writeLocalAsync(scratchKey, '');
    }
    lastDraft.current = {sessionId, key: draftKey};
    const timer = setTimeout(() => {
      void writeLocalAsync(draftKey, value.text).then((ok) => {
        if (!ok && mounted.current) errorHandler.current();
      });
    }, 450);
    return () => {
      clearTimeout(timer);
      if (currentValue.current === value) {
        if (!mounted.current || currentSession.current !== sessionId) {
          if (!writeLocal(draftKey, value.text) && mounted.current) errorHandler.current();
        } else {
          void writeLocalAsync(draftKey, value.text).then((ok) => {
            if (!ok && mounted.current) errorHandler.current();
          });
        }
      }
    };
  }, [sessionId, draftKey, scratchKey, value, currentValue]);
}
