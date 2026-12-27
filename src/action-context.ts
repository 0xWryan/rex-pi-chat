import {type Chat, type Snapshot} from './chat.js';
import {type usePendingQueue} from './use-pending-queue.js';
import {type useDialogState} from './use-dialog.js';
import {type UiSettings} from './settings.js';
import {type Item} from './transcript.js';
import {type useSessionEditor, type ShowFeedback} from './use-session-editor.js';
import {type rexContext} from './workspace.js';
import {type useChatLayout} from './use-chat-layout.js';
import {type useCompletions} from './use-completions.js';

export type ActionContext = {
  chat: Chat;
  state: Snapshot;
  items: Item[];
  sessionEditor: ReturnType<typeof useSessionEditor>;
  dialog: ReturnType<typeof useDialogState>;
  queue: ReturnType<typeof usePendingQueue>;
  viewport: ReturnType<typeof useChatLayout>;
  completions: ReturnType<typeof useCompletions>;
  workspace: ReturnType<typeof rexContext>;
  uiSettings: UiSettings;
  peerName: () => string;
  guardReady: (action: string) => boolean;
  showFeedback: ShowFeedback;
  setFocus: (focus: 'draft') => void;
  setOffset: (offset?: number) => void;
  switchModelWithRecent: (provider: string, id: string, label?: string) => void;
};
