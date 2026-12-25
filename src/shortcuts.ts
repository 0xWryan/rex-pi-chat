import {tr} from './locale.js';
export const shortcutNames = {
  sessions: tr('会话中心', 'Sessions'),
  collab: tr('协作中心', 'Collaboration'),
  tools: tr('工具记录', 'Tool log'),
  history: tr('输入历史', 'Prompt history'),
  diff: tr('工作区 Diff', 'Workspace diff'),
  commands: tr('命令面板', 'Commands'),
  models: tr('模型', 'Models'),
  attachments: tr('附件', 'Attachments'),
  none: tr('禁用', 'Disabled'),
};
export type Shortcut = keyof typeof shortcutNames;
export const defaultKeys: Shortcut[] = [
  'sessions',
  'collab',
  'tools',
  'history',
  'diff',
  'commands',
  'models',
  'attachments',
];
function binding(value: unknown, fallback: Shortcut): Shortcut {
  if (value === 'sidebar') return 'sessions';
  return typeof value === 'string' && Object.hasOwn(shortcutNames, value) ? (value as Shortcut) : fallback;
}
export function parseKeys(value: unknown): Shortcut[] {
  return defaultKeys.map((fallback, i) => binding(Array.isArray(value) ? value[i] : undefined, fallback));
}
export function functionKey(seq: string) {
  const named = ['OR', 'OS', '[R', '[S'];
  const index = named.indexOf(seq);
  if (index >= 0) return 3 + (index % 2);
  if (seq.endsWith('u')) return Number(seq.slice(1, 6)) - 57363;
  return [13, 14, 15, 17, 18, 19, 20, 21].indexOf(Number(seq.slice(1, -1))) + 3;
}

export const controlLetters = ['k', 'r', 'g', 'b', 'l'];
export const defaultControls: Shortcut[] = ['commands', 'sessions', 'attachments', 'sessions', 'models'];
export function parseControls(value: unknown) {
  return defaultControls.map((fallback, i) => binding(Array.isArray(value) ? value[i] : undefined, fallback));
}
