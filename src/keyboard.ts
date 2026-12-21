import type {MenuKind} from './app-helpers.js';

type ShortcutActions = {
  openMenu: (kind: MenuKind) => void;
  toggleAgents: () => void;
  toggleSidebar: () => void;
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
      actions.toggleSidebar();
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
