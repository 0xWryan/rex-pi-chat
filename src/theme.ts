import {tr} from './locale.js';
const dark = {
  canvas: '#191918',
  surface: '#202327',
  backdrop: '#51565C',
  surfaceAlt: '#292D31',
  field: '#242423',
  tool: '#1E2226',
  bubble: '#23272C',
  pill: '#393939',
  inlineCode: '#8AB8D8',
  selected: '#30353A',
  errorBg: '#201819',
  diffAddBg: '#142219',
  diffDelBg: '#241618',

  line: '#282826',
  border: '#343432',
  borderActive: '#51565C',
  text: '#E2E1DE',
  secondary: '#A7A6A2',
  muted: '#8E8D88',
  sessionInfo: '#8FAFC4',
  faint: '#73726F',
  accent: '#EDECE8',
  brand: '#D1CFC8',
  send: '#E6E5E1',
  success: '#87B99A',
  error: '#D98787',
  warning: '#D6B77A',

  codeKeyword: '#B89AD9',
  codeString: '#95C79B',
  codeNumber: '#D9A97E',
  codeComment: '#909090',
  codeType: '#8AB8D8',
};

const light: typeof dark = {
  canvas: '#FAFAF9',
  surface: '#F3F4F6',
  backdrop: '#B4B9C0',
  surfaceAlt: '#E7E9ED',
  field: '#F6F7F9',
  tool: '#F4F5F7',
  bubble: '#EEEFF2',
  pill: '#E1E4E9',
  inlineCode: '#1D5F92',
  selected: '#E1E5EB',
  errorBg: '#FCF0EF',
  diffAddBg: '#E7F6EC',
  diffDelBg: '#FDECEB',

  line: '#E1E3E7',
  border: '#C5CBD3',
  borderActive: '#9EA7B3',
  text: '#24262B',
  secondary: '#515761',
  muted: '#686F7A',
  sessionInfo: '#416682',
  faint: '#787F89',
  accent: '#181B20',
  brand: '#363D48',
  send: '#30353C',
  success: '#187348',
  error: '#AB342F',
  warning: '#885A0D',

  codeKeyword: '#824093',
  codeString: '#226C4A',
  codeNumber: '#924F17',
  codeComment: '#666F7B',
  codeType: '#1D5F92',
};

const grok: typeof dark = {
  canvas: '#101114',
  surface: '#17191E',
  backdrop: '#4B5260',
  surfaceAlt: '#20242B',
  field: '#16181D',
  tool: '#14171C',
  bubble: '#1C2027',
  pill: '#2B313C',
  inlineCode: '#7CC4FA',
  selected: '#262D38',
  errorBg: '#231618',
  diffAddBg: '#12261C',
  diffDelBg: '#2A1519',

  line: '#242933',
  border: '#2F3642',
  borderActive: '#5B677A',
  text: '#ECEEF2',
  secondary: '#B2B8C4',
  muted: '#858D9C',
  sessionInfo: '#90B4CE',
  faint: '#626A78',
  accent: '#F7F8FA',
  brand: '#7CC4FA',
  send: '#ECEEF2',
  success: '#6BCB9B',
  error: '#EC7C82',
  warning: '#E5B567',

  codeKeyword: '#C59BFF',
  codeString: '#80D4A8',
  codeNumber: '#F0B67F',
  codeComment: '#7A8394',
  codeType: '#7CC4FA',
};

const tokyo: typeof dark = {
  canvas: '#1A1B26',
  surface: '#1F2335',
  backdrop: '#565F89',
  surfaceAlt: '#292E42',
  field: '#1F2335',
  tool: '#1C1F2E',
  bubble: '#24283B',
  pill: '#333952',
  inlineCode: '#7DCFFF',
  selected: '#2E344D',
  errorBg: '#2A1B24',
  diffAddBg: '#1B2E2B',
  diffDelBg: '#311D27',

  line: '#292E42',
  border: '#3B4261',
  borderActive: '#7AA2F7',
  text: '#C0CAF5',
  secondary: '#A9B1D6',
  muted: '#787C99',
  sessionInfo: '#91AADB',
  faint: '#565F89',
  accent: '#E0E8FF',
  brand: '#7AA2F7',
  send: '#C0CAF5',
  success: '#73DACA',
  error: '#F7768E',
  warning: '#E0AF68',

  codeKeyword: '#BB9AF7',
  codeString: '#9ECE6A',
  codeNumber: '#FF9E64',
  codeComment: '#565F89',
  codeType: '#7DCFFF',
};

const paper: typeof dark = {
  canvas: '#FBF9F5',
  surface: '#F4F0E8',
  backdrop: '#B7B0A4',
  surfaceAlt: '#EBE5DA',
  field: '#F7F4ED',
  tool: '#F3EFE6',
  bubble: '#EFEAE0',
  pill: '#E2DCD0',
  inlineCode: '#2563EB',
  selected: '#E4DFD4',
  errorBg: '#FDECEC',
  diffAddBg: '#E6F5EC',
  diffDelBg: '#FCE8E8',

  line: '#E2DCD0',
  border: '#CFC8BA',
  borderActive: '#8C8476',
  text: '#1F2328',
  secondary: '#4B525B',
  muted: '#6B7280',
  sessionInfo: '#426685',
  faint: '#8C929C',
  accent: '#111827',
  brand: '#2563EB',
  send: '#1F2328',
  success: '#15803D',
  error: '#B91C1C',
  warning: '#B45309',

  codeKeyword: '#7C3AED',
  codeString: '#15803D',
  codeNumber: '#C2410C',
  codeComment: '#7A818B',
  codeType: '#1D4ED8',
};

export type Scheme = 'light' | 'dark';
export type ThemePreset = 'default' | 'grok' | 'tokyo' | 'paper';
export const THEME_PRESETS: ReadonlyArray<{id: ThemePreset; label: string; description: string}> = [
  {
    id: 'default',
    label: 'Default',
    description: tr('跟随终端深/浅色（中性灰）', 'Match terminal light or dark mode'),
  },
  {id: 'grok', label: 'Grok Carbon', description: tr('深邃碳黑 + 冰蓝强调', 'Carbon with ice blue')},
  {id: 'tokyo', label: 'Tokyo Night', description: tr('经典靛蓝紫夜色', 'Indigo night')},
  {id: 'paper', label: 'Paper Light', description: tr('暖白纸感浅色主题', 'Warm light theme')},
];

let activePreset: ThemePreset = 'default';
let activeScheme: Scheme = 'dark';
export let color = dark;

export function fgHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `\x1b[38;2;${r};${g};${b}m`;
}

export function bgHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `\x1b[48;2;${r};${g};${b}m`;
}

const makeAnsi = (color: typeof dark) => ({
  reset: '\x1b[0m',
  boldOn: '\x1b[1m',
  boldOff: '\x1b[22m',
  dimOn: '\x1b[2m',
  dimOff: '\x1b[22m',
  italicOn: '\x1b[3m',
  italicOff: '\x1b[23m',
  underlineOn: '\x1b[4m',
  underlineOff: '\x1b[24m',
  strikeOn: '\x1b[9m',
  strikeOff: '\x1b[29m',
  fgReset: '\x1b[39m',
  bgReset: '\x1b[49m',
  fgAccent: fgHex(color.accent),
  fgBrand: fgHex(color.brand),
  fgMuted: fgHex(color.muted),
  fgBorder: fgHex(color.border),
  fgSecondary: fgHex(color.secondary),
  fgText: fgHex(color.text),
  fgSuccess: fgHex(color.success),
  fgError: fgHex(color.error),
  fgKeyword: fgHex(color.codeKeyword),
  fgString: fgHex(color.codeString),
  fgNumber: fgHex(color.codeNumber),
  fgComment: fgHex(color.codeComment),
  fgType: fgHex(color.codeType),
  fgInlineCode: fgHex(color.inlineCode),
});

// A TUI process owns one terminal. Keep Ink styles and inline Markdown in sync.
export let ansi = makeAnsi(color);

function paletteFor(preset: ThemePreset, scheme: Scheme): typeof dark {
  if (preset === 'grok') return grok;
  if (preset === 'tokyo') return tokyo;
  if (preset === 'paper') return paper;
  return scheme === 'light' ? light : dark;
}

export function applyThemePreset(preset: ThemePreset, scheme: Scheme = activeScheme) {
  activePreset = preset;
  activeScheme = scheme;
  const next = paletteFor(preset, scheme);
  if (next !== color) {
    color = next;
    ansi = makeAnsi(color);
  }
  return color;
}

export function applyScheme(scheme: Scheme) {
  activeScheme = scheme;
  const next = paletteFor(activePreset, scheme);
  if (next !== color) {
    color = next;
    ansi = makeAnsi(color);
  }
  return color;
}

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
