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

export type Scheme = 'light' | 'dark';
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

export function applyScheme(scheme: Scheme) {
  const next = scheme === 'light' ? light : dark;
  if (next !== color) {
    color = next;
    ansi = makeAnsi(color);
  }
  return color;
}

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
