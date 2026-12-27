import type {Key} from 'ink';
import type {MenuKind} from './app-helpers.js';

type KeyboardState = {
  preview: boolean;
  small: boolean;
  dialog: boolean;
  searching: boolean;
  drafting: boolean;
  selected: boolean;
  armed: boolean;
  offline: boolean;
};

// Resolve exclusive layers before command shortcuts or text editing.
export function routeKey(input: string, key: Key, state: KeyboardState) {
  const name = input.toLowerCase();
  const cancel = key.escape || (key.ctrl && input === 'c');
  const composer = state.drafting && !state.small && !state.dialog && !state.searching;
  if (key.super) {
    if (key.ctrl || key.meta || state.preview || !composer) return 'ignore';
    if (name === 'z') return 'undo';
    if (key.shift) return 'ignore';
    if (name === 'x') return 'cut';
    if (name === 'a') return 'selectAll';
    if (name === 'c') return 'copy';
    return 'ignore';
  }
  if (state.preview) {
    if (cancel || (key.ctrl && input === 'q')) return 'closePreview';
    return !key.ctrl && name === 'o' ? 'openPreview' : 'ignore';
  }
  if (state.armed && cancel) return 'cancelStartup';
  if (!state.dialog && state.offline && key.ctrl && name === 'r') return 'retry';
  if (composer && key.escape && state.selected) return 'clearSelection';
  if (key.ctrl && name === 'q') return 'quit';
  if (state.small) return 'ignore';
  if (key.ctrl && name === 'y') return 'toggleMouse';
  if (state.dialog) return 'dialog';
  return state.searching ? 'find' : 'workspace';
}

export function dispatchCompletion(
  key: Key,
  count: number,
  actions: {
    dismiss: () => void;
    select: (update: (previous: number) => number) => void;
    choose: (completeOnly: boolean) => void;
  },
) {
  if (!count) return false;
  if (key.escape) actions.dismiss();
  else if (key.upArrow || key.downArrow) {
    actions.select((old) => (Math.max(0, Math.min(old, count - 1)) + (key.upArrow ? -1 : 1) + count) % count);
  } else if (key.tab || (key.return && !key.shift && !key.meta)) actions.choose(Boolean(key.tab));
  else return false;
  return true;
}

type ShortcutActions = {
  openMenu: (kind: MenuKind) => void;
  toggleAgents: () => void;
  externalEditor: () => void;
  pasteImage: () => void;
  attachments: () => void;
  newSession: () => void;
  cycleModel: () => void;
  expand: () => void;
  latest: () => void;
};

// Modal and completion layers consume keys first. Unhandled keys reach the editor.
export function dispatchControl(input: string, end: boolean, editing: boolean, actions: ShortcutActions) {
  switch (input.toLowerCase()) {
    case 'a':
      if (editing) return false;
      actions.toggleAgents();
      break;
    case 'x':
      actions.externalEditor();
      break;
    case ',':
      actions.openMenu('settings');
      break;
    case 'v':
      actions.pasteImage();
      break;
    case 'g':
      actions.attachments();
      break;
    case 'b':
      actions.openMenu('sessions');
      break;
    case 'k':
      actions.openMenu('commands');
      break;
    case 'l':
      actions.openMenu('models');
      break;
    case 'n':
      actions.newSession();
      break;
    case 'r':
      actions.openMenu('sessions');
      break;
    case 'p':
      actions.cycleModel();
      break;
    case 't':
      actions.openMenu('levels');
      break;
    case 'o':
      actions.expand();
      break;
    default:
      if (!end) return false;
      actions.latest();
  }
  return true;
}
