import {matchingSlashItems, slashItems} from './command-palette.js';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {buildMentionCandidates, clamp, isPeerOnlyMentionContext} from './app-helpers.js';
import {type Chat, type Snapshot} from './chat.js';
import {insert, mentionAtCursor, replaceSlash, slashAtCursor} from './editor.js';
import {type SlashItem} from './panels.js';
import {type createPeerReader, type PeerInfo} from './peer-bus.js';
import {matchPaths, searchPaths, projectFiles} from './references.js';
import {type useSessionEditor} from './use-session-editor.js';
import {type rexContext} from './workspace.js';
import {useResetOnChange} from './use-reset-on-change.js';

const noPaths: string[] = [];
export function usePathMatches(paths: string[], query: string | undefined, priority: string[]) {
  const request = useMemo(
    () => (query === undefined || paths.length < 12000 ? undefined : {paths, query, priority}),
    [paths, query, priority],
  );
  const [result, setResult] = useState<{request: typeof request; paths: string[]}>();
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    void searchPaths(request.paths, request.query, request.priority, controller.signal).then((matches) => {
      if (!controller.signal.aborted) setResult({request, paths: matches});
    });
    return () => controller.abort();
  }, [request]);
  return useMemo(() => {
    if (query === undefined) return noPaths;
    if (request) return result?.request === request ? result.paths : noPaths;
    return matchPaths(paths, query, priority);
  }, [paths, query, priority, request, result]);
}

type CompletionOptions = {
  chat: Chat;
  state: Snapshot;
  workspace: ReturnType<typeof rexContext>;
  sessionEditor: ReturnType<typeof useSessionEditor>;
  readPeers: ReturnType<typeof createPeerReader>;
  enabled: boolean;
  small: boolean;
};
export function useCompletions({
  chat,
  state,
  workspace,
  sessionEditor,
  readPeers,
  enabled,
  small,
}: CompletionOptions) {
  const {value, historyIndex, setValue} = sessionEditor;
  const [slashSelection, setSlashSelection] = useState(0);
  const [dismissedSlashStart, setDismissedSlashStart] = useState<number>();
  const [mentionSelection, setMentionSelection] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number>();
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionPeers, setMentionPeers] = useState<PeerInfo[]>([]);
  const mentionFilesLoadedAt = useRef(0);
  // Built-in + Pi dynamic slash commands for autocomplete
  const allSlashItems = useMemo(
    () => slashItems(state.commands, Boolean(workspace), state.commandsReady),
    [state.commands, workspace, state.commandsReady],
  );

  const slash = useMemo(() => slashAtCursor(value), [value]);
  const slashDismissed = slash !== undefined && dismissedSlashStart === slash.start;
  const slashPrefix = enabled && !slashDismissed ? slash?.prefix : undefined;
  const slashMatches = useMemo(() => {
    if (!slashPrefix) return [];
    return matchingSlashItems(allSlashItems, slashPrefix);
  }, [slashPrefix, allSlashItems]);
  const slashOpen = slashMatches.length > 0 && !small;
  const safeSlashSelection = slashMatches.length ? clamp(slashSelection, 0, slashMatches.length - 1) : 0;

  // Only clear dismissed state when cursor leaves the dismissed `/` token.
  useEffect(() => {
    if (dismissedSlashStart !== undefined && (!slash || slash.start !== dismissedSlashStart)) {
      setDismissedSlashStart(undefined);
    }
  }, [slash, dismissedSlashStart]);

  useResetOnChange([slashPrefix], () => setSlashSelection(0));

  // Inline @peer & @file fuzzy completion popup
  const mention = useMemo(() => mentionAtCursor(value), [value]);
  const mentionDismissed = mention !== undefined && dismissedMentionStart === mention.start;
  const mentionActive = Boolean(mention && enabled && !mentionDismissed && !slashOpen);
  const mentionPeerOnly = Boolean(mention && isPeerOnlyMentionContext(value.text, mention.start));
  useEffect(() => {
    if (dismissedMentionStart !== undefined && (!mention || mention.start !== dismissedMentionStart)) {
      setDismissedMentionStart(undefined);
    }
  }, [mention, dismissedMentionStart]);
  useEffect(() => {
    if (!mentionActive || mentionPeerOnly) return;
    if (mentionFiles.length > 0 && Date.now() - mentionFilesLoadedAt.current < 15_000) return;
    const controller = new AbortController();
    void projectFiles(chat.options.cwd, '', controller.signal).then((results) => {
      if (!controller.signal.aborted) {
        mentionFilesLoadedAt.current = Date.now();
        setMentionFiles(results);
      }
    });
    return () => controller.abort();
  }, [mentionActive, mentionPeerOnly, chat.options.cwd, mentionFiles.length]);
  useEffect(() => {
    if (!mentionActive) return;
    let active = true;
    void readPeers()
      .then((peers) => {
        if (active) setMentionPeers(peers);
      })
      .catch(() => {
        if (active) setMentionPeers([]);
      });
    return () => {
      active = false;
    };
  }, [mentionActive, readPeers]);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const preferredFiles = useMemo(
    () => [...recentFiles, ...(state.git?.files ?? []).map((f) => f.slice(3))],
    [recentFiles, state.git],
  );
  const rememberFile = useCallback((path: string) => {
    const base = path.replace(/(:\d+(-\d+)?|#[^/]+)$/, '');
    setRecentFiles((old) => [base, ...old.filter((f) => f !== base)].slice(0, 10));
  }, []);
  const addReference = useCallback(
    (path: string) => {
      rememberFile(path);
      historyIndex.current = -1;
      setValue((old) => {
        const space = /\S$/.test(old.text.slice(0, old.cursor)) ? ' ' : '';
        return insert(old, space + '@' + (/\s/.test(path) ? JSON.stringify(path) : path) + ' ');
      });
    },
    [historyIndex, rememberFile, setValue],
  );
  const mentionMatches = usePathMatches(
    mentionFiles,
    mentionActive && !mentionPeerOnly ? mention?.query : undefined,
    preferredFiles,
  );
  const mentionPaths = useMemo(() => mentionMatches.slice(0, 30), [mentionMatches]);
  const mentionCandidates = useMemo(
    () =>
      mentionActive && mention
        ? buildMentionCandidates(mentionPeers, mentionPaths, mention.query, mentionPeerOnly)
        : [],
    [mentionActive, mentionPeers, mentionPaths, mention, mentionPeerOnly],
  );
  const mentionItems = useMemo<SlashItem[]>(() => mentionCandidates.map((c) => c.item), [mentionCandidates]);
  const mentionOpen = mentionItems.length > 0 && !small;
  const safeMentionSelection = mentionItems.length ? clamp(mentionSelection, 0, mentionItems.length - 1) : 0;
  useResetOnChange([mention?.query, mentionActive, mentionPeerOnly], () => setMentionSelection(0));
  function chooseMention(index: number) {
    const candidate = mentionCandidates[clamp(index, 0, Math.max(0, mentionCandidates.length - 1))];
    if (!candidate || !mention) return;
    if (candidate.kind === 'file') rememberFile(candidate.value);
    const trailingSpace = value.text[value.cursor] === ' ' ? '' : ' ';
    const formatted =
      candidate.kind === 'peer' || candidate.kind === 'worker'
        ? '@' + candidate.value + trailingSpace
        : '@' +
          (/\s/.test(candidate.value) ? JSON.stringify(candidate.value) : candidate.value) +
          trailingSpace;
    historyIndex.current = -1;
    setValue(replaceSlash(value, mention.start, formatted));
  }
  return {
    allSlashItems,
    slash,
    slashMatches,
    slashOpen,
    safeSlashSelection,
    setSlashSelection,
    setDismissedSlashStart,
    mention,
    mentionItems,
    mentionOpen,
    safeMentionSelection,
    setMentionSelection,
    setDismissedMentionStart,
    chooseMention,
    preferredFiles,
    addReference,
  };
}
