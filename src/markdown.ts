import {hash} from 'node:crypto';
import {tr} from './locale.js';
import {marked, type Token, type Tokens} from 'marked';

import {cleanText, clip, oneLine, widthOf, wrap, wrapRows} from './text.js';
import {ansi, color} from './theme.js';
import {createDiffClassifier} from './turn-changes.js';

export type TableRowMeta = {
  id: string;
  rowIndex: number;
  lineInRow: number;
  colStarts: number[];
  colWidths: number[];
  cells: string[];
  joiners: string[];
};

export type RenderedRow = {
  text: string;
  tone?: string;
  bold?: boolean;
  italic?: boolean;
  surface?: string;
  marker?: string;
  markerTone?: string;
  code?: {source: string; language: string; id: string; lines: number};
  codeLine?: string;
  codeEnd?: boolean;
  foldSource?: string;
  continued?: boolean;
  joiner?: string;
  indent?: number;
  skipSelection?: boolean;
  tool?: string;
  heading?: number;
  table?: TableRowMeta;
};

type InlineStyle = {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
};

type RenderContext = {
  messageId: string;
  expanded?: ReadonlySet<string>;
  block: number;
  folds?: Map<string, number>;
};

const KEYWORDS = new Set([
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'defer',
  'def',
  'del',
  'do',
  'elif',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'fn',
  'for',
  'from',
  'func',
  'function',
  'go',
  'if',
  'impl',
  'import',
  'in',
  'interface',
  'is',
  'lambda',
  'let',
  'match',
  'mut',
  'new',
  'nil',
  'none',
  'None',
  'not',
  'null',
  'of',
  'or',
  'package',
  'pass',
  'priv',
  'pub',
  'raise',
  'readonly',
  'return',
  'self',
  'Self',
  'static',
  'struct',
  'super',
  'switch',
  'this',
  'throw',
  'trait',
  'true',
  'True',
  'False',
  'try',
  'type',
  'typeof',
  'undefined',
  'use',
  'var',
  'void',
  'where',
  'while',
  'with',
  'yield',
]);

const HASH_COMMENT_LANGS = new Set([
  'py',
  'python',
  'sh',
  'bash',
  'zsh',
  'shell',
  'yaml',
  'yml',
  'toml',
  'ruby',
  'rb',
  'dockerfile',
  'perl',
  'pl',
  'r',
  'makefile',
  'make',
  'ini',
  'conf',
  'env',
  'fish',
  'nix',
  'elixir',
  'ex',
  'php',
]);

const DASH_COMMENT_LANGS = new Set(['sql', 'lua', 'haskell', 'hs', 'elm', 'ada', 'vhdl']);

const SLASH_COMMENT_LANGS = new Set([
  '',
  'js',
  'javascript',
  'ts',
  'typescript',
  'tsx',
  'jsx',
  'mjs',
  'cjs',
  'java',
  'c',
  'cpp',
  'cc',
  'cxx',
  'h',
  'hpp',
  'cs',
  'csharp',
  'go',
  'rust',
  'rs',
  'swift',
  'kotlin',
  'kt',
  'scala',
  'dart',
  'php',
  'zig',
  'css',
  'scss',
  'less',
  'jsonc',
  'proto',
  'objc',
]);

const REGEX_LITERAL_LANGS = new Set(['', 'js', 'javascript', 'ts', 'typescript', 'tsx', 'jsx', 'mjs', 'cjs']);

const NON_ASCII = /[^\x00-\x7f]/;
const REGEX_BEFORE_CODES = new Set([...'=,:(!&|?{};[]'].map((c) => c.charCodeAt(0)));
const REGEX_FLAGS_CODES = new Set([...'dgimsuvy'].map((c) => c.charCodeAt(0)));

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95; // A-Z a-z _
}

function isIdentPart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function scanRegexLiteralEnd(line: string, start: number): number {
  const len = line.length;
  let i = start + 1;
  if (i >= len) return -1;
  const first = line.charCodeAt(i);
  if (first === 47 || first === 42 || first === 10) return -1; // '/' or '*' or '\n'
  let inClass = false;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 10) return -1;
    if (c === 92) {
      // '\'
      i += 2;
      continue;
    }
    if (c === 91) {
      // '['
      inClass = true;
      i++;
      continue;
    }
    if (c === 93) {
      // ']'
      inClass = false;
      i++;
      continue;
    }
    if (c === 47 && !inClass) {
      // closing '/'
      i++;
      while (i < len && REGEX_FLAGS_CODES.has(line.charCodeAt(i))) i++;
      return i;
    }
    i++;
  }
  return -1;
}

export type CodeHighlightState = 'normal' | 'blockComment' | 'template' | 'tripleDouble' | 'tripleSingle';

const PYTHON_LANGS = new Set(['py', 'python']);

export function highlightCodeLineStateful(
  line: string,
  lang = '',
  initialState: CodeHighlightState = 'normal',
): {text: string; state: CodeHighlightState} {
  const len = line.length;
  if (len === 0) return {text: line, state: initialState};
  const lower = lang.toLowerCase();
  if (lower === 'diff' || lower === 'patch') {
    if (line.startsWith('+') && !line.startsWith('+++'))
      return {text: ansi.fgSuccess + line + ansi.fgReset, state: 'normal'};
    if (line.startsWith('-') && !line.startsWith('---'))
      return {text: ansi.fgError + line + ansi.fgReset, state: 'normal'};
    if (line.startsWith('@@')) return {text: ansi.fgBrand + line + ansi.fgReset, state: 'normal'};
    return {text: line, state: 'normal'};
  }
  if (lower === 'text' || lower === 'txt' || lower === 'plain') return {text: line, state: 'normal'};

  const allowHash = HASH_COMMENT_LANGS.has(lower);
  const allowDash = DASH_COMMENT_LANGS.has(lower);
  const allowSlash = SLASH_COMMENT_LANGS.has(lower) || (!allowHash && !allowDash);
  const allowRegex = REGEX_LITERAL_LANGS.has(lower);
  const isPython = PYTHON_LANGS.has(lower);

  const fgComment = ansi.fgComment;
  const fgString = ansi.fgString;
  const fgNumber = ansi.fgNumber;
  const fgKeyword = ansi.fgKeyword;
  const fgType = ansi.fgType;
  const fgReset = ansi.fgReset;

  let out = '';
  let plainStart = 0;
  let i = 0;
  let state: CodeHighlightState = initialState;
  let canStartRegex = true;

  const emitStyled = (start: number, end: number, colorSeq: string) => {
    if (start > plainStart) out += line.slice(plainStart, start);
    out += colorSeq + line.slice(start, end) + fgReset;
    plainStart = end;
  };

  if (state === 'blockComment') {
    const closeIdx = line.indexOf('*/');
    if (closeIdx < 0) return {text: fgComment + line + fgReset, state: 'blockComment'};
    emitStyled(0, closeIdx + 2, fgComment);
    i = closeIdx + 2;
    state = 'normal';
  } else if (state === 'template') {
    let j = 0;
    let closed = false;
    while (j < len) {
      const sc = line.charCodeAt(j);
      if (sc === 92) {
        j += 2;
        continue;
      }
      if (sc === 96) {
        j++;
        closed = true;
        break;
      }
      j++;
    }
    if (!closed) return {text: fgString + line + fgReset, state: 'template'};
    emitStyled(0, j, fgString);
    i = j;
    state = 'normal';
    canStartRegex = false;
  } else if (state === 'tripleDouble' || state === 'tripleSingle') {
    const delim = state === 'tripleDouble' ? '"""' : "'''";
    let j = 0;
    let closed = false;
    while (j < len) {
      if (line.charCodeAt(j) === 92) {
        j += 2;
        continue;
      }
      if (line.startsWith(delim, j)) {
        j += 3;
        closed = true;
        break;
      }
      j++;
    }
    if (!closed) return {text: fgString + line + fgReset, state};
    emitStyled(0, j, fgString);
    i = j;
    state = 'normal';
    canStartRegex = false;
  } else {
    let firstNonWs = 0;
    while (firstNonWs < len && (line.charCodeAt(firstNonWs) === 32 || line.charCodeAt(firstNonWs) === 9))
      firstNonWs++;
    if (firstNonWs === len) return {text: line, state: 'normal'};
    i = firstNonWs;
  }

  while (i < len) {
    const c = line.charCodeAt(i);
    // Whitespace preserves canStartRegex
    if (c === 32 || c === 9) {
      i++;
      continue;
    }
    // Line comments: //, #, --
    if (c === 47 && allowSlash && i + 1 < len && line.charCodeAt(i + 1) === 47) {
      emitStyled(i, len, fgComment);
      break;
    }
    // Block comments: /* ... */
    if (c === 47 && allowSlash && i + 1 < len && line.charCodeAt(i + 1) === 42) {
      const closeIdx = line.indexOf('*/', i + 2);
      if (closeIdx >= 0) {
        emitStyled(i, closeIdx + 2, fgComment);
        i = closeIdx + 2;
        continue;
      }
      emitStyled(i, len, fgComment);
      state = 'blockComment';
      break;
    }
    if (c === 35 && allowHash) {
      emitStyled(i, len, fgComment);
      break;
    }
    if (c === 45 && allowDash && i + 1 < len && line.charCodeAt(i + 1) === 45) {
      emitStyled(i, len, fgComment);
      break;
    }
    // Regex literal
    if (c === 47 && allowRegex && canStartRegex) {
      const end = scanRegexLiteralEnd(line, i);
      if (end > 0) {
        emitStyled(i, end, fgString);
        i = end;
        canStartRegex = false;
        continue;
      }
    }
    // Python triple-quoted strings
    if (isPython && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const delim = line.slice(i, i + 3);
      let j = i + 3;
      let closed = false;
      while (j < len) {
        if (line.charCodeAt(j) === 92) {
          j += 2;
          continue;
        }
        if (line.startsWith(delim, j)) {
          j += 3;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        emitStyled(i, j, fgString);
        i = j;
        canStartRegex = false;
        continue;
      }
      emitStyled(i, len, fgString);
      state = delim === '"""' ? 'tripleDouble' : 'tripleSingle';
      break;
    }
    // String literals: ", ', `
    if (c === 34 || c === 39 || c === 96) {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const sc = line.charCodeAt(j);
        if (sc === 92) {
          j += 2;
          continue;
        }
        if (sc === c) {
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        emitStyled(i, j, fgString);
        i = j;
        canStartRegex = false;
        continue;
      }
      if (c === 96 && allowRegex) {
        emitStyled(i, len, fgString);
        state = 'template';
        break;
      }
      i++;
      canStartRegex = false;
      continue;
    }
    // Numbers (word-boundary: not preceded by ident part)
    if (c >= 48 && c <= 57 && (i === 0 || !isIdentPart(line.charCodeAt(i - 1)))) {
      let j = i + 1;
      while (j < len) {
        const dc = line.charCodeAt(j);
        if (dc >= 48 && dc <= 57) j++;
        else break;
      }
      if (
        j + 1 < len &&
        line.charCodeAt(j) === 46 &&
        line.charCodeAt(j + 1) >= 48 &&
        line.charCodeAt(j + 1) <= 57
      ) {
        j += 2;
        while (j < len && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57) j++;
      }
      if (j >= len || !isIdentPart(line.charCodeAt(j))) {
        emitStyled(i, j, fgNumber);
      } else {
        // Keep numeric-prefixed tokens like 0XFF intact and unstyled.
        while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      }
      i = j;
      canStartRegex = false;
      continue;
    }
    // Identifiers / Keywords / PascalCase types
    if (isIdentStart(c) && (i === 0 || !isIdentPart(line.charCodeAt(i - 1)))) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      const word = line.slice(i, j);
      if (KEYWORDS.has(word)) {
        emitStyled(i, j, fgKeyword);
        canStartRegex = word === 'return' || word === 'case';
      } else if (c >= 65 && c <= 90 && j - i > 1) {
        emitStyled(i, j, fgType);
        canStartRegex = false;
      } else {
        canStartRegex = false;
      }
      i = j;
      continue;
    }
    canStartRegex = REGEX_BEFORE_CODES.has(c);
    i++;
  }

  if (plainStart === 0) return {text: line, state};
  if (plainStart < len) out += line.slice(plainStart);
  return {text: out, state};
}

export function highlightCodeLine(line: string, lang = ''): string {
  return highlightCodeLineStateful(line, lang, 'normal').text;
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  rarr: '→',
  larr: '←',
};

function decodeEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
    (full, hex?: string, dec?: string, named?: string) => {
      if (hex || dec) {
        const code = parseInt((hex ?? dec)!, hex ? 16 : 10);
        if (code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      if (named) {
        const mapped = HTML_ENTITIES[named.toLowerCase()];
        if (mapped !== undefined) return mapped;
      }
      return full;
    },
  );
}

function wrapStyle(
  outer: InlineStyle,
  delta: InlineStyle,
  renderBody: (inner: InlineStyle) => string,
): string {
  const inner: InlineStyle = {...outer, ...delta};
  let open = '';
  if (!outer.bold && inner.bold) open += ansi.boldOn;
  if (!outer.italic && inner.italic) open += ansi.italicOn;
  if (!outer.underline && inner.underline) open += ansi.underlineOn;
  if (!outer.strike && inner.strike) open += ansi.strikeOn;
  if (inner.bg && inner.bg !== outer.bg) open += inner.bg;
  if (inner.fg && inner.fg !== outer.fg) open += inner.fg;

  const body = renderBody(inner);

  let close = '';
  if (inner.fg !== outer.fg) close += outer.fg ?? ansi.fgReset;
  if (inner.bg !== outer.bg) close += outer.bg ?? ansi.bgReset;
  if (!outer.strike && inner.strike) close += ansi.strikeOff;
  if (!outer.underline && inner.underline) close += ansi.underlineOff;
  if (!outer.italic && inner.italic) close += ansi.italicOff;
  if (!outer.bold && inner.bold) close += ansi.boldOff;
  return open + body + close;
}

const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function sameAddress(label: string, href: string): boolean {
  const bare = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/^(?:https?:\/\/|mailto:)/, '')
      .replace(/^www\./, '')
      .replace(/\/+$/, '');
  return bare(label) === bare(href);
}

const OSC8_TERM_PROGRAMS = new Set([
  'iTerm.app',
  'WezTerm',
  'ghostty',
  'vscode',
  'Hyper',
  'WarpTerminal',
  'rio',
  'Alacritty',
  'Contour',
]);

export function resolveOsc8Support(
  env: NodeJS.ProcessEnv = process.env,
  isTTY = Boolean(process.stdout.isTTY),
): {enabled: boolean; idParam: boolean} {
  if (env.PI_CHAT_OSC8 === '0' || env.NO_HYPERLINKS === '1') return {enabled: false, idParam: false};
  if (env.PI_CHAT_OSC8 === '1') return {enabled: true, idParam: true};
  if (!isTTY) return {enabled: false, idParam: false};
  if (env.TMUX || env.STY) return {enabled: false, idParam: false};
  if (env.TERM_PROGRAM === 'Apple_Terminal') return {enabled: false, idParam: false};
  if (
    env.REX_BLOCK ||
    env.REX_SESSION ||
    env.KITTY_WINDOW_ID ||
    env.WT_SESSION ||
    env.WEZTERM_EXECUTABLE ||
    env.WEZTERM_PANE ||
    env.GHOSTTY_RESOURCES_DIR ||
    (env.TERM_PROGRAM && OSC8_TERM_PROGRAMS.has(env.TERM_PROGRAM))
  ) {
    return {enabled: true, idParam: true};
  }
  return {enabled: false, idParam: false};
}

let osc8Override: boolean | undefined;
let osc8LinkSeq = 0;

export function setOsc8Override(enabled: boolean | undefined): void {
  osc8Override = enabled;
}

function isOsc8Enabled(): boolean {
  return osc8Override !== undefined ? osc8Override : resolveOsc8Support().enabled;
}

function wrapOsc8(label: string, href: string): string {
  if (!/^(?:https?:\/\/|mailto:)/i.test(href) || /[\x00-\x1f\x7f]/.test(href)) return label;
  const id = 'pi-' + ++osc8LinkSeq;
  return `\x1b]8;id=${id};${href}\x1b\\${label}\x1b]8;;\x1b\\`;
}

const LATEX_SYMBOLS: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
  times: '×',
  cdot: '·',
  pm: '±',
  mp: '∓',
  div: '÷',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  equiv: '≡',
  sim: '∼',
  propto: '∝',
  infty: '∞',
  sum: '∑',
  prod: '∏',
  int: '∫',
  partial: '∂',
  nabla: '∇',
  in: '∈',
  notin: '∉',
  subset: '⊂',
  subseteq: '⊆',
  supset: '⊃',
  cup: '∪',
  cap: '∩',
  forall: '∀',
  exists: '∃',
  empty: '∅',
  varnothing: '∅',
  rightarrow: '→',
  to: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  mapsto: '↦',
  dots: '…',
  cdots: '⋯',
  ldots: '…',
  quad: '  ',
  qquad: '    ',
};

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  h: 'ₕ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  l: 'ₗ',
  m: 'ₘ',
  n: 'ₙ',
  o: 'ₒ',
  p: 'ₚ',
  r: 'ᵣ',
  s: 'ₛ',
  t: 'ₜ',
  u: 'ᵤ',
  v: 'ᵥ',
  x: 'ₓ',
};

function mapScript(raw: string, table: Record<string, string>, fallbackPrefix: string): string {
  let mapped = '';
  for (const ch of raw) {
    const sub = table[ch];
    if (!sub) return fallbackPrefix + (raw.length > 1 ? '(' + raw + ')' : raw);
    mapped += sub;
  }
  return mapped;
}

export function formatLatexMath(expr: string): string {
  let out = expr.trim();
  // Unwrap simple \text{...} / \mathrm{...} / \mathbf{...}
  out = out.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]+)\}/g, '$1');
  // Simplify \frac{a}{b} and \sqrt{x}
  for (let pass = 0; pass < 3 && out.includes('\\frac{'); pass++) {
    out = out.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, (_, a: string, b: string) => {
      const left = /^[\wα-ωΑ-Ω]+$/.test(a.trim()) ? a.trim() : `(${a.trim()})`;
      const right = /^[\wα-ωΑ-Ω]+$/.test(b.trim()) ? b.trim() : `(${b.trim()})`;
      return `${left}/${right}`;
    });
  }
  out = out.replace(/\\sqrt\{([^{}]+)\}/g, (_, inner: string) =>
    inner.trim().length <= 1 ? `√${inner.trim()}` : `√(${inner.trim()})`,
  );
  // Replace known LaTeX symbol commands
  out = out.replace(/\\([a-zA-Z]+)/g, (full, name: string) => LATEX_SYMBOLS[name] ?? full);
  // Convert superscripts and subscripts to Unicode where possible
  out = out.replace(/\^\{([^{}]+)\}/g, (_, s: string) => mapScript(s.trim(), SUPERSCRIPTS, '^'));
  out = out.replace(/\^([0-9ni+-])/g, (_, s: string) => mapScript(s, SUPERSCRIPTS, '^'));
  out = out.replace(/_\{([^{}]+)\}/g, (_, s: string) => mapScript(s.trim(), SUBSCRIPTS, '_'));
  out = out.replace(/_([0-9aehijklmnoprstuvx+-])/g, (_, s: string) => mapScript(s, SUBSCRIPTS, '_'));
  // Clean leftover LaTeX spacing escapes like `\,`, `\;`, `\ `
  out = out.replace(/\\[,;:! ]/g, ' ');
  return out;
}

function normalizeLatexText(text: string): string {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) return text;
  let out = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr: string) => formatLatexMath(expr));
  out = out.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr: string) => formatLatexMath(expr));
  out = out.replace(/\\\((.+?)\\\)/g, (_, expr: string) => formatLatexMath(expr));
  // Inline $...$: require LaTeX syntax (\, ^, _) and guard against currency (`$100`) or shell vars (`$HOME/$PATH`).
  out = out.replace(
    /(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![0-9A-Za-z_])/g,
    (full, pre: string, expr: string) => {
      if (!/[\\^_]/.test(expr)) return full;
      if (/^\d+(?:[.,]\d+)?$/.test(expr.trim())) return full;
      return pre + formatLatexMath(expr);
    },
  );
  return out;
}

function inline(tokens?: Token[], style: InlineStyle = {}): string {
  if (!tokens) return '';
  const osc8 = isOsc8Enabled();
  return tokens
    .map((token) => {
      switch (token.type) {
        case 'br':
          return '\n';
        case 'html': {
          const raw = token.raw.trim();
          if (/^<br\s*\/?>$/i.test(raw)) return '\n';
          return cleanText(token.raw);
        }
        case 'strong':
          return wrapStyle(style, {bold: true, fg: ansi.fgAccent}, (inner) =>
            inline((token as Tokens.Strong).tokens, inner),
          );
        case 'em': {
          // Terminal fonts rarely slant CJK glyphs, so add an underline there to keep the emphasis visible.
          const em = token as Tokens.Em;
          const delta: InlineStyle = {
            italic: true,
            fg: ansi.fgText,
            ...(CJK_TEXT.test(em.text) ? {underline: true} : {}),
          };
          return wrapStyle(style, delta, (inner) => inline(em.tokens, inner));
        }
        case 'del':
          return wrapStyle(style, {strike: true, fg: ansi.fgMuted}, (inner) =>
            inline((token as Tokens.Del).tokens, inner),
          );
        case 'codespan': {
          const code = cleanText((token as Tokens.Codespan).text).replace(/ /g, '\u00a0');
          return wrapStyle(style, {fg: ansi.fgInlineCode}, () => code);
        }
        case 'link': {
          const link = token as Tokens.Link;
          const label = wrapStyle(
            style,
            {underline: true, fg: ansi.fgText},
            (inner) => inline(link.tokens, inner) || decodeEntities(cleanText(link.text)),
          );
          const plainLabel = cleanText(label);
          const target = cleanText(link.href);
          if (!target) return label;
          if (osc8 && /^(?:https?:\/\/|mailto:)/i.test(target)) {
            return wrapOsc8(label, target);
          }
          if (plainLabel === target) return label;
          // A label that only restates the URL is shown once. Keep the full URL visible so clicks can open it.
          if (sameAddress(plainLabel, target)) {
            return /^https?:\/\//i.test(target)
              ? wrapStyle(style, {underline: true, fg: ansi.fgText}, () => target)
              : label;
          }
          return label + wrapStyle(style, {fg: ansi.fgMuted}, () => ' (' + target + ')');
        }
        case 'image': {
          const {href, text} = token as Tokens.Image;
          const label = decodeEntities(cleanText(text ?? ''));
          const path =
            !/^(?:[a-z]+:|\/\/)/i.test(href) && /\.(?:png|jpe?g|webp|gif)$/i.test(href)
              ? cleanText(href)
              : '';
          return wrapStyle(
            style,
            {fg: ansi.fgMuted},
            () => tr('[图片] ', '[Image] ') + [label, path !== label ? path : ''].filter(Boolean).join(' · '),
          );
        }
        case 'escape':
          return cleanText((token as Tokens.Escape).text);
        default:
          if ('tokens' in token && Array.isArray(token.tokens)) return inline(token.tokens as Token[], style);
          return normalizeLatexText(
            decodeEntities(
              cleanText('text' in token && typeof token.text === 'string' ? token.text : token.raw),
            ),
          );
      }
    })
    .join('');
}

function padCell(text: string, width: number, align?: 'left' | 'center' | 'right' | null): string {
  const len = widthOf(text);
  const gap = Math.max(0, width - len);
  if (align === 'right') return ' '.repeat(gap) + text;
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + text + ' '.repeat(gap - left);
  }
  return text + ' '.repeat(gap);
}

const tableGraphemeSegmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// Split cell text into unbreakable word widths (Grok Build CLI style: break at whitespace and
// punctuation-to-letter boundaries, keep formatted numbers like `$145,000` / `3.14` intact,
// and treat body CJK characters as individually breakable so long Chinese prose never starves short columns).
function maxCellWordWidth(plain: string, isHeader: boolean): number {
  let maxW = 0;
  for (const line of plain.split('\n')) {
    const trimmed = line.replace(/^ +| +$/g, '');
    if (!trimmed) continue;
    const lineW = widthOf(trimmed);
    if (isHeader && lineW <= 12) {
      maxW = Math.max(maxW, lineW);
      continue;
    }
    let token = '';
    const flush = () => {
      if (!token) return;
      maxW = Math.max(maxW, widthOf(token));
      token = '';
    };
    let prevIsDigit = false;
    let digitBeforeBreak = false;
    let afterBreak = false;
    let lastBreak = '';
    for (const {segment: ch} of tableGraphemeSegmenter.segment(trimmed)) {
      if (ch === ' ') {
        flush();
        prevIsDigit = false;
        digitBeforeBreak = false;
        afterBreak = false;
        lastBreak = '';
        continue;
      }
      if (CJK_CHAR.test(ch)) {
        flush();
        maxW = Math.max(maxW, widthOf(ch));
        prevIsDigit = false;
        digitBeforeBreak = false;
        afterBreak = false;
        lastBreak = '';
        continue;
      }
      const isDigit = /^[0-9]$/.test(ch);
      const isAlpha = /^\p{L}$/u.test(ch);
      const isAlnum = isDigit || isAlpha;
      const isBreak = !isAlnum;
      if (afterBreak) {
        const shouldBreak =
          isAlpha || (isDigit && digitBeforeBreak && lastBreak !== ',' && lastBreak !== '.');
        if (shouldBreak) flush();
      }
      token += ch;
      if (isBreak) {
        digitBeforeBreak = prevIsDigit;
        afterBreak = true;
        lastBreak = ch;
        prevIsDigit = false;
      } else {
        afterBreak = false;
        prevIsDigit = isDigit;
      }
    }
    flush();
  }
  return maxW;
}

function widestCellGrapheme(plain: string): number {
  let widest = 0;
  for (const {segment} of tableGraphemeSegmenter.segment(plain)) {
    if (segment === '\n') continue;
    widest = Math.max(widest, widthOf(segment));
  }
  return widest;
}

function formatTableBorder(
  widths: number[],
  padding: number,
  left: string,
  mid: string,
  right: string,
): string {
  return left + widths.map((w) => '─'.repeat(w + padding * 2)).join(mid) + right;
}

type TableRowCacheEntry = {
  maxWidth: number;
  palette: typeof color;
  widths: number[];
  align: string;
  headerKey: string;
  topBorder: RenderedRow;
  divider: RenderedRow;
  bottomBorder: RenderedRow;
  headerRows: RenderedRow[];
  bodyKeys: string[];
  bodyRows: RenderedRow[][];
};

const tableRowCache = new Map<string, TableRowCacheEntry>();
const MAX_TABLE_CACHE = 16;

function renderTable(table: Tokens.Table, maxWidth: number, ctx?: RenderContext): RenderedRow[] {
  const cols = table.header.length;
  if (!cols) return [];
  const blockIdx = ctx ? ctx.block++ : 0;
  const tableId = 'table:' + blockIdx;
  const cacheKey = ctx?.messageId ? 'table:' + ctx.messageId + ':' + blockIdx : '';
  const padding = 1;
  const headerStyle: InlineStyle = {bold: true, fg: ansi.fgText};
  const headers = table.header.map((cell) =>
    wrapStyle({}, headerStyle, (inner) => inline(cell.tokens, inner) || decodeEntities(cleanText(cell.text))),
  );
  const body = table.rows.map((row) =>
    row.map((cell) => inline(cell.tokens) || decodeEntities(cleanText(cell.text))),
  );

  // Grok Build CLI Box Table overhead: `│` + cols * (padding + col + padding + `│`)
  const overhead = cols * (2 * padding + 1) + 1;
  const contentBudget = maxWidth - overhead;

  const natural = Array.from({length: cols}, (_, c) => {
    let w = Math.max(...(headers[c] ?? '').split('\n').map((line) => widthOf(line)), 0);
    for (const row of body) {
      const cell = row[c] ?? '';
      if (!cell.includes('\n')) w = Math.max(w, widthOf(cell));
      else for (const line of cell.split('\n')) w = Math.max(w, widthOf(line));
    }
    return Math.max(1, w);
  });

  const totalNatural = natural.reduce((a, b) => a + b, 0);
  let widths = natural;
  if (totalNatural > contentBudget) {
    const plainHeaders = headers.map((cell) => cleanText(cell));
    const plainBody = body.map((row) => row.map((cell) => cleanText(cell)));
    // Per-column word minimums and grapheme hard floors (minimum 2 for wrappable columns to match wrap()).
    const minColWidths = Array.from({length: cols}, () => 1);
    const hardFloors = Array.from({length: cols}, () => 1);
    for (let c = 0; c < cols; c++) {
      const hPlain = plainHeaders[c] ?? '';
      minColWidths[c] = Math.max(minColWidths[c]!, maxCellWordWidth(hPlain, true));
      hardFloors[c] = Math.max(hardFloors[c]!, widestCellGrapheme(hPlain));
      for (const row of plainBody) {
        const cell = row[c] ?? '';
        minColWidths[c] = Math.max(minColWidths[c]!, maxCellWordWidth(cell, false));
        hardFloors[c] = Math.max(hardFloors[c]!, widestCellGrapheme(cell));
      }
      // Keep genuinely short columns (e.g. "状态", "是否算触达") intact whenever budget allows.
      if (natural[c]! <= 10) minColWidths[c] = Math.max(minColWidths[c]!, natural[c]!);
      if (natural[c]! >= 2) {
        hardFloors[c] = Math.max(hardFloors[c]!, 2);
        minColWidths[c] = Math.max(minColWidths[c]!, hardFloors[c]!);
      }
      minColWidths[c] = Math.min(minColWidths[c]!, natural[c]!);
      hardFloors[c] = Math.min(hardFloors[c]!, natural[c]!);
    }

    const hardTotal = hardFloors.reduce((a, b) => a + b, 0);
    if (contentBudget < hardTotal) {
      const fallbackHeaders = table.header.map(
        (cell) => inline(cell.tokens) || decodeEntities(cleanText(cell.text)),
      );
      if (!body.length)
        return [...fallbackHeaders.flatMap((h) => wrap(h, maxWidth).map((text) => ({text, bold: true})))];
      return body.flatMap((row, rowIndex) => [
        ...row.flatMap((cell, c) =>
          wrap((fallbackHeaders[c] ?? '') + '  ' + cell, maxWidth).map((text) => ({text})),
        ),
        ...(rowIndex < body.length - 1 ? [{text: ''}] : []),
      ]);
    }

    const minTotal = minColWidths.reduce((a, b) => a + b, 0);
    // Two-stage Grok allocation: grow from word minimums toward natural widths if they fit,
    // otherwise restart from grapheme hard floors toward word minimums.
    const useHardFloor = minTotal > contentBudget;
    const baseWidths = useHardFloor ? hardFloors : minColWidths;
    const targetWidths = useHardFloor ? minColWidths : natural;
    const baseTotal = baseWidths.reduce((a, b) => a + b, 0);
    const extraBudget = Math.max(0, contentBudget - baseTotal);
    const extraWants = targetWidths.map((target, i) => Math.max(0, target - baseWidths[i]!));
    const totalExtraWant = extraWants.reduce((a, b) => a + b, 0);

    widths = baseWidths.slice();
    if (totalExtraWant > 0 && extraBudget > 0) {
      for (let i = 0; i < cols; i++) {
        widths[i] = widths[i]! + Math.floor((extraWants[i]! * extraBudget) / totalExtraWant);
      }
      let remaining = contentBudget - widths.reduce((a, b) => a + b, 0);
      if (remaining > 0) {
        const order = Array.from({length: cols}, (_, i) => i).sort(
          (a, b) => targetWidths[b]! - widths[b]! - (targetWidths[a]! - widths[a]!),
        );
        for (const idx of order) {
          if (remaining <= 0) break;
          if (widths[idx]! < targetWidths[idx]!) {
            widths[idx] = widths[idx]! + 1;
            remaining--;
          }
        }
      }
    }
  }

  const colStarts: number[] = [];
  let cursorX = 1 + padding;
  for (let c = 0; c < cols; c++) {
    colStarts.push(cursorX);
    cursorX += widths[c]! + 2 * padding + 1;
  }

  const vBar = ansi.fgBorder + '│' + ansi.fgReset;
  const padStr = ' '.repeat(padding);
  const formatRow = (cells: string[], rowIndex: number): RenderedRow[] => {
    const wrapped = widths.map((colWidth, c) => {
      const cell = cells[c] ?? '';
      const rawRows =
        !cell.includes('\n') && widthOf(cell) <= colWidth
          ? [{text: cell, continued: false, joiner: ''}]
          : wrapRows(cell, colWidth);
      return rawRows.map((row) => ({
        text: widthOf(row.text) > colWidth ? clip(row.text, colWidth) : row.text,
        continued: row.continued,
        joiner: row.joiner ?? '',
      }));
    });
    const height = Math.max(1, ...wrapped.map((lines) => lines.length));
    const out: RenderedRow[] = [];
    for (let r = 0; r < height; r++) {
      const cellTexts: string[] = [];
      const joiners: string[] = [];
      const parts = widths.map((w, c) => {
        const entry = wrapped[c]?.[r];
        const raw = entry?.text ?? '';
        cellTexts.push(cleanText(raw).replace(/\u00a0/g, ' '));
        joiners.push(r > 0 && entry?.continued ? entry.joiner : '');
        return padCell(raw, w, table.align[c]);
      });
      out.push({
        text: vBar + padStr + parts.join(padStr + vBar + padStr) + padStr + vBar,
        table: {id: tableId, rowIndex, lineInRow: r, colStarts, colWidths: widths, cells: cellTexts, joiners},
      });
    }
    return out;
  };

  const alignKey = table.align.map((a) => a ?? '').join(',');
  const headerKey = headers.join('\0');
  const prev = cacheKey ? tableRowCache.get(cacheKey) : undefined;
  const reuse =
    prev &&
    prev.maxWidth === maxWidth &&
    prev.palette === color &&
    prev.align === alignKey &&
    prev.widths.length === widths.length &&
    prev.widths.every((w, i) => w === widths[i])
      ? prev
      : undefined;

  const topBorder = reuse?.topBorder ?? {
    text: formatTableBorder(widths, padding, '┌', '┬', '┐'),
    tone: color.border,
    skipSelection: true,
  };
  const divider = reuse?.divider ?? {
    text: formatTableBorder(widths, padding, '├', '┼', '┤'),
    tone: color.border,
    skipSelection: true,
  };
  const bottomBorder = reuse?.bottomBorder ?? {
    text: formatTableBorder(widths, padding, '└', '┴', '┘'),
    tone: color.border,
    skipSelection: true,
  };
  const headerRows = reuse && reuse.headerKey === headerKey ? reuse.headerRows : formatRow(headers, 0);

  const bodyKeys: string[] = [];
  const bodyRows: RenderedRow[][] = [];
  for (let i = 0; i < body.length; i++) {
    const key = body[i]!.join('\0');
    bodyKeys.push(key);
    const rendered =
      reuse && i < reuse.bodyKeys.length && reuse.bodyKeys[i] === key
        ? reuse.bodyRows[i]!
        : formatRow(body[i]!, i + 1);
    bodyRows.push(rendered);
  }

  if (cacheKey) {
    if (tableRowCache.has(cacheKey)) tableRowCache.delete(cacheKey);
    else if (tableRowCache.size >= MAX_TABLE_CACHE) {
      const oldest = tableRowCache.keys().next().value;
      if (oldest !== undefined) tableRowCache.delete(oldest);
    }
    tableRowCache.set(cacheKey, {
      maxWidth,
      palette: color,
      widths: widths.slice(),
      align: alignKey,
      headerKey,
      topBorder,
      divider,
      bottomBorder,
      headerRows,
      bodyKeys,
      bodyRows,
    });
  }

  const rows: RenderedRow[] = [topBorder, ...headerRows];
  if (bodyRows.length > 0) {
    rows.push(divider);
    for (let i = 0; i < bodyRows.length; i++) {
      rows.push(...bodyRows[i]!);
      if (i < bodyRows.length - 1) rows.push(divider);
    }
  }
  rows.push(bottomBorder);
  return rows;
}

type MermaidNode = {id: string; label: string; shape: 'rect' | 'round' | 'diamond'};
type MermaidEdge = {from: string; to: string; label: string};

function parseMermaidNode(raw: string): MermaidNode | undefined {
  const s = raw.trim();
  const m = /^([A-Za-z0-9_-]+)(?:\[([^\]]+)\]|\(([^)]+)\)|\{([^}]+)\})?$/.exec(s);
  if (!m) return undefined;
  const id = m[1]!;
  if (m[2] !== undefined) return {id, label: m[2].replace(/^["']|["']$/g, '').trim() || id, shape: 'rect'};
  if (m[3] !== undefined) return {id, label: m[3].replace(/^["']|["']$/g, '').trim() || id, shape: 'round'};
  if (m[4] !== undefined) return {id, label: m[4].replace(/^["']|["']$/g, '').trim() || id, shape: 'diamond'};
  return {id, label: id, shape: 'rect'};
}

// Lightweight terminal box-drawing renderer for simple Mermaid flowcharts (TD/TB/LR).
// Returns undefined for unsupported/complex syntax so renderCodeBlock cleanly falls back to source code.
export function renderMermaidFlowchart(source: string, maxWidth: number): string[] | undefined {
  const rawLines = source
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));
  if (rawLines.length < 2) return undefined;
  const header = /^(?:flowchart|graph)\s+(TD|TB|LR)$/i.exec(rawLines[0]!);
  if (!header) return undefined;
  const dir = header[1]!.toUpperCase();
  const nodes = new Map<string, MermaidNode>();
  const edges: MermaidEdge[] = [];
  const upsert = (node: MermaidNode) => {
    const existing = nodes.get(node.id);
    if (!existing || (existing.label === existing.id && node.label !== node.id)) nodes.set(node.id, node);
  };
  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i]!.replace(/;$/, '').trim();
    if (/^(?:subgraph|end|classDef|class|style|linkStyle|click)\b/i.test(line)) return undefined;
    // Match `A --> |label| B`, `A -- label --> B`, `A --> B`, `A -.-> B`, `A ==> B`
    const edgeMatch = /^(.+?)\s+(?:--\s*([^->]+?)\s*-->|(?:-->|-.->|==>)(?:\s*\|([^|]+)\|)?)\s+(.+)$/.exec(
      line,
    );
    if (!edgeMatch) return undefined;
    const from = parseMermaidNode(edgeMatch[1]!);
    const to = parseMermaidNode(edgeMatch[4]!);
    if (!from || !to) return undefined;
    upsert(from);
    upsert(to);
    edges.push({from: from.id, to: to.id, label: (edgeMatch[2] ?? edgeMatch[3] ?? '').trim()});
  }
  if (!edges.length || nodes.size > 16) return undefined;

  const boxOf = (node: MermaidNode): string[] => {
    const text = node.shape === 'diamond' ? `◇ ${node.label} ◇` : node.label;
    const w = widthOf(text);
    const [tl, trCorner, bl, br] = node.shape === 'round' ? ['╭', '╮', '╰', '╯'] : ['┌', '┐', '└', '┘'];
    return [tl + '─'.repeat(w + 2) + trCorner, '│ ' + text + ' │', bl + '─'.repeat(w + 2) + br];
  };

  // Linear chains render compactly in LR or TD; branching graphs render layered edges clearly.
  const outMap = new Map<string, MermaidEdge[]>();
  const inDeg = new Map<string, number>();
  for (const id of nodes.keys()) {
    outMap.set(id, []);
    inDeg.set(id, 0);
  }
  for (const e of edges) {
    outMap.get(e.from)!.push(e);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const isSimpleChain = [...nodes.keys()].every(
    (id) => (inDeg.get(id) ?? 0) <= 1 && (outMap.get(id)?.length ?? 0) <= 1,
  );
  if (isSimpleChain) {
    const start = [...nodes.keys()].find((id) => (inDeg.get(id) ?? 0) === 0);
    if (!start) return undefined;
    const chain: MermaidNode[] = [];
    const chainEdges: MermaidEdge[] = [];
    const seen = new Set<string>();
    let cur: string | undefined = start;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      chain.push(nodes.get(cur)!);
      const nextEdge: MermaidEdge | undefined = outMap.get(cur)?.[0];
      if (!nextEdge) break;
      chainEdges.push(nextEdge);
      cur = nextEdge.to;
    }
    if (chain.length !== nodes.size) return undefined;
    if (dir === 'LR') {
      const boxes = chain.map(boxOf);
      const topParts: string[] = [];
      const midParts: string[] = [];
      const botParts: string[] = [];
      for (let i = 0; i < boxes.length; i++) {
        topParts.push(boxes[i]![0]!);
        midParts.push(boxes[i]![1]!);
        botParts.push(boxes[i]![2]!);
        if (i < chainEdges.length) {
          const lbl = chainEdges[i]!.label;
          if (lbl) {
            const lw = widthOf(lbl);
            topParts.push(' ' + lbl + '  ');
            midParts.push('─'.repeat(lw + 2) + '▶');
            botParts.push(' '.repeat(lw + 3));
          } else {
            topParts.push('    ');
            midParts.push('───▶');
            botParts.push('    ');
          }
        }
      }
      const lines = [topParts.join(''), midParts.join(''), botParts.join('')];
      if (lines.every((l) => widthOf(l) <= maxWidth)) return lines;
    }
    // Vertical TD/TB (or LR fallback when horizontal exceeds width)
    const boxes = chain.map(boxOf);
    const maxBoxW = Math.max(...boxes.map((b) => widthOf(b[0]!)));
    if (maxBoxW > maxWidth) return undefined;
    const centerX = Math.floor(maxBoxW / 2);
    const lines: string[] = [];
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i]!;
      const bw = widthOf(box[0]!);
      const pad = ' '.repeat(Math.max(0, centerX - Math.floor(bw / 2)));
      for (const bl of box) lines.push(pad + bl);
      if (i < chainEdges.length) {
        const lbl = chainEdges[i]!.label;
        const stem = ' '.repeat(centerX);
        lines.push(lbl ? stem + '│ ' + lbl : stem + '│');
        lines.push(stem + '▼');
      }
    }
    return lines.every((l) => widthOf(l) <= maxWidth) ? lines : undefined;
  }

  // Branching graph: render indented tree/flow edges with boxed labels when every line fits maxWidth.
  const lines: string[] = [];
  for (const e of edges) {
    const f = nodes.get(e.from)!;
    const t = nodes.get(e.to)!;
    const fl = f.shape === 'diamond' ? `◇ ${f.label} ◇` : `[${f.label}]`;
    const tl = t.shape === 'diamond' ? `◇ ${t.label} ◇` : `[${t.label}]`;
    const arrow = e.label ? ` ──(${e.label})──▶ ` : ' ───▶ ';
    const line = fl + arrow + tl;
    if (widthOf(line) > maxWidth) return undefined;
    lines.push(line);
  }
  return lines;
}

type CodeLineCache = {
  lang: string;
  innerWidth: number;
  palette: typeof color;
  lines: string[];
  states: CodeHighlightState[];
  rendered: RenderedRow[][];
};

const codeLineCache = new Map<string, CodeLineCache>();
const MAX_CODE_CACHE = 128;

function renderCodeLine(
  rawLine: string,
  rawLang: string,
  innerWidth: number,
  inState: CodeHighlightState,
): {rows: RenderedRow[]; state: CodeHighlightState} {
  const {text: highlighted, state} = highlightCodeLineStateful(rawLine, rawLang, inState);
  const parts =
    widthOf(rawLine) <= innerWidth
      ? [NON_ASCII.test(highlighted) ? highlighted.normalize() : highlighted]
      : wrap(highlighted, innerWidth, true);
  return {
    state,
    rows: parts.map((wrapped, index) => ({
      // Mark soft-wrapped continuations so they are not mistaken for new source lines.
      text: (index > 0 ? ansi.fgMuted + '↪' + ansi.fgReset + ' ' : '  ') + wrapped,
      codeLine: cleanText(wrapped),
      continued: index > 0,
    })),
  };
}

const CODE_FOLD_THRESHOLD = 14;

function codeBlockId(ctx: RenderContext, language: string, lines: string[]): string {
  const prefix = 'code:' + ctx.messageId + ':';
  const index = ctx.block++;
  if (lines.length <= CODE_FOLD_THRESHOLD) return prefix + index;
  // A fold first appears after these complete lines. Keep the key stable
  // while the tail grows, even if other fences move ahead of this one.
  const key = hash('sha256', language + '\n' + lines.slice(0, CODE_FOLD_THRESHOLD).join('\n'));
  ctx.folds ??= new Map();
  const occurrence = ctx.folds.get(key) ?? 0;
  ctx.folds.set(key, occurrence + 1);
  return prefix + key + ':' + occurrence;
}

function renderCodeBlock(code: Tokens.Code, width: number, ctx: RenderContext): RenderedRow[] {
  const output: RenderedRow[] = [];
  const explicitLang = oneLine(code.lang ?? '').split(' ')[0] || '';
  const rawLang = explicitLang || 'text';
  const lines = code.text.split('\n');
  const id = codeBlockId(ctx, explicitLang, lines);
  const innerWidth = Math.max(2, width - 6);
  output.push({
    text: explicitLang,
    skipSelection: true,
    code: {source: code.text, language: explicitLang, id, lines: lines.length},
  });
  if (rawLang.toLowerCase() === 'mermaid') {
    const diagram = renderMermaidFlowchart(code.text, innerWidth);
    if (diagram) {
      for (const dLine of diagram) {
        output.push({text: '  ' + dLine, codeLine: dLine, continued: false});
      }
      output.push({text: '', codeEnd: true, skipSelection: true});
      return output;
    }
  }
  const long = lines.length > CODE_FOLD_THRESHOLD;
  const open = ctx.expanded?.has(id) || ctx.expanded?.has('search:code');
  const visible = long && !open ? lines.slice(0, 6) : lines;
  const prev = ctx.messageId ? codeLineCache.get(id) : undefined;
  const reuse =
    prev && prev.lang === rawLang && prev.innerWidth === innerWidth && prev.palette === color
      ? prev
      : undefined;
  const rendered: RenderedRow[][] = [];
  const states: CodeHighlightState[] = [];
  let state: CodeHighlightState = 'normal';
  for (let i = 0; i < visible.length; i++) {
    const rawLine = visible[i]!;
    const prevInState: CodeHighlightState = i === 0 ? 'normal' : (reuse?.states[i - 1] ?? 'normal');
    let rows: RenderedRow[];
    if (reuse && i < reuse.lines.length && reuse.lines[i] === rawLine && prevInState === state) {
      rows = reuse.rendered[i]!;
      state = reuse.states[i]!;
    } else {
      const res = renderCodeLine(rawLine, rawLang, innerWidth, state);
      rows = res.rows;
      state = res.state;
    }
    rendered.push(rows);
    states.push(state);
    for (const row of rows) output.push(row);
  }
  if (ctx.messageId) {
    if (codeLineCache.has(id)) codeLineCache.delete(id);
    else if (codeLineCache.size >= MAX_CODE_CACHE) {
      const oldest = codeLineCache.keys().next().value;
      if (oldest !== undefined) codeLineCache.delete(oldest);
    }
    codeLineCache.set(id, {lang: rawLang, innerWidth, palette: color, lines: visible, states, rendered});
  }
  if (long && !ctx.expanded?.has('search:code')) {
    const remaining = lines.length - visible.length;
    const label = open
      ? tr('收起代码', 'Collapse code')
      : tr(`展开其余 ${remaining} 行`, `Show remaining ${remaining} lines`);
    // Reserve the fold marker and both ends of the frame before clipping the count.
    output.push({
      text:
        !open && widthOf(label) > width - 8 ? tr(`展开 ${remaining} 行`, `Show ${remaining} more`) : label,
      tool: id,
      foldSource: code.text,
      marker: open ? '▾' : '▸',
      codeEnd: true,
      skipSelection: true,
    });
  } else output.push({text: '', codeEnd: true, skipSelection: true});
  return output;
}

function renderList(
  list: Tokens.List,
  width: number,
  ctx: RenderContext,
  depth = 0,
  baseStyle: InlineStyle = {},
): RenderedRow[] {
  const output: RenderedRow[] = [];
  const startNum = list.ordered ? (list.start === '' || list.start == null ? 1 : Number(list.start)) : 1;
  // Pad numbers to the widest one so hanging indents stay aligned past item 9.
  const numberWidth = list.ordered ? String(startNum + Math.max(0, list.items.length - 1)).length : 0;
  let previousLong = false;
  list.items.forEach((item, index) => {
    let bullet: string;
    if (item.task) {
      bullet = item.checked
        ? wrapStyle(baseStyle, {fg: ansi.fgSuccess}, () => '☑ ')
        : wrapStyle(baseStyle, {fg: ansi.fgMuted}, () => '☐ ');
    } else if (list.ordered) {
      bullet = wrapStyle(
        baseStyle,
        {fg: ansi.fgMuted},
        () => String(startNum + index).padStart(numberWidth) + '. ',
      );
    } else {
      bullet = wrapStyle(baseStyle, {fg: ansi.fgMuted}, () => (depth === 0 ? '• ' : '◦ '));
    }
    const bulletWidth = widthOf(bullet);
    const maxIndent = Math.max(0, width - bulletWidth - 4);
    const indent = ' '.repeat(Math.min(depth * 2, maxIndent));
    const prefixWidth = indent.length + bulletWidth;
    const bodyWidth = Math.max(2, width - prefixWidth);
    const pad = ' '.repeat(prefixWidth);

    const children = (item.tokens ?? []).filter((child) => child.type !== 'checkbox');
    const itemRows: RenderedRow[] = [];
    let usedBullet = false;

    const pushParagraphText = (rawText: string) => {
      const cleaned = item.task && !usedBullet ? rawText.replace(/^\[[ xX]\]\s*/, '') : rawText;
      const wrapped = wrapRows(cleaned, bodyWidth);
      if (usedBullet && itemRows.length > 0 && (itemRows.at(-1)?.text !== '' || itemRows.at(-1)?.codeEnd))
        itemRows.push({text: ''});
      wrapped.forEach((line, lineIndex) => {
        const isFirst = !usedBullet && lineIndex === 0;
        const lead = isFirst ? indent + bullet : pad;
        itemRows.push({...line, text: lead + line.text, indent: line.continued ? prefixWidth : 0});
      });
      usedBullet = true;
    };

    if (!children.length) {
      pushParagraphText(decodeEntities(cleanText(item.text)));
    } else {
      for (const child of children) {
        switch (child.type) {
          case 'space':
            break;
          case 'text':
          case 'paragraph': {
            const subTokens =
              'tokens' in child && Array.isArray(child.tokens) ? (child.tokens as Token[]) : undefined;
            const body = subTokens
              ? inline(subTokens, baseStyle)
              : decodeEntities(
                  cleanText('text' in child && typeof child.text === 'string' ? child.text : child.raw),
                );
            pushParagraphText(body);
            break;
          }
          case 'list': {
            if (!usedBullet) {
              itemRows.push({text: indent + bullet.trimEnd()});
              usedBullet = true;
            }
            itemRows.push(...renderList(child as Tokens.List, width, ctx, depth + 1, baseStyle));
            break;
          }
          case 'code': {
            if (!usedBullet) {
              itemRows.push({text: indent + bullet.trimEnd()});
              usedBullet = true;
            } else if (itemRows.length > 0 && (itemRows.at(-1)?.text !== '' || itemRows.at(-1)?.codeEnd)) {
              itemRows.push({text: ''});
            }
            itemRows.push(...renderCodeBlock(child as Tokens.Code, width, ctx));
            break;
          }
          default: {
            if (!usedBullet) {
              itemRows.push({text: indent + bullet.trimEnd()});
              usedBullet = true;
            } else if (itemRows.length > 0 && (itemRows.at(-1)?.text !== '' || itemRows.at(-1)?.codeEnd)) {
              itemRows.push({text: ''});
            }
            const subRows = renderBlockToken(child, bodyWidth, ctx, baseStyle);
            for (const sub of subRows) {
              if (sub.marker || sub.code || sub.codeLine !== undefined || sub.codeEnd) {
                itemRows.push(sub);
              } else {
                const table = sub.table
                  ? {...sub.table, colStarts: sub.table.colStarts.map((x) => x + prefixWidth)}
                  : undefined;
                itemRows.push({
                  ...sub,
                  table,
                  text: sub.text ? pad + sub.text : '',
                  indent: sub.continued ? prefixWidth : 0,
                });
              }
            }
            break;
          }
        }
      }
    }

    const long = itemRows.length > 1;
    if (index && (list.loose || long || previousLong)) output.push({text: ''});
    previousLong = long;
    output.push(...itemRows);
  });
  return output;
}

function renderBlockquote(token: Tokens.Blockquote, width: number, ctx: RenderContext): RenderedRow[] {
  const quoteWidth = Math.max(2, width - 3);
  const quoteStyle: InlineStyle = {italic: true, fg: ansi.fgSecondary};
  const innerTokens = token.tokens?.length ? token.tokens : marked.lexer(token.text.trim());
  const rawRows = renderTokens(innerTokens, quoteWidth, ctx, quoteStyle);
  const out: RenderedRow[] = [];
  for (const row of rawRows) {
    if (row.code || row.codeLine !== undefined || row.codeEnd || row.tool) {
      out.push(row);
    } else if (row.marker) {
      out.push({
        ...row,
        text: row.marker + ' ' + row.text,
        marker: '│',
        markerTone: color.muted,
      });
    } else {
      out.push({
        ...row,
        tone: row.tone ?? color.secondary,
        italic: row.italic ?? true,
        marker: '│',
        markerTone: color.muted,
      });
    }
  }
  return out;
}

function renderBlockToken(
  token: Token,
  width: number,
  ctx: RenderContext,
  baseStyle: InlineStyle = {},
): RenderedRow[] {
  const add = (value: string, tone?: string, bold?: boolean, italic?: boolean): RenderedRow[] =>
    wrapRows(value, width).map((row) => ({...row, tone, bold, italic}));

  switch (token.type) {
    case 'code':
      return renderCodeBlock(token as Tokens.Code, width, ctx);
    case 'heading': {
      const heading = token as Tokens.Heading;
      const level = heading.depth;
      const fg = level <= 2 ? ansi.fgAccent : level === 3 ? ansi.fgText : ansi.fgSecondary;
      const tone = level <= 2 ? color.accent : level === 3 ? color.text : color.secondary;
      const headingStyle: InlineStyle = {...baseStyle, bold: true, fg};
      const rows: RenderedRow[] = add(inline(heading.tokens, headingStyle), tone, true).map((row) => ({
        ...row,
        heading: level,
      }));
      if (level === 1) {
        const ruleWidth = Math.min(width, Math.max(...rows.map((row) => widthOf(row.text)), 1));
        rows.push({
          text: '─'.repeat(ruleWidth),
          tone: color.borderActive,
          skipSelection: true,
          heading: level,
        });
      }
      return rows;
    }
    case 'paragraph':
      return add(inline((token as Tokens.Paragraph).tokens, baseStyle));
    case 'list':
      return renderList(token as Tokens.List, width, ctx, 0, baseStyle);
    case 'table':
      return renderTable(token as Tokens.Table, width, ctx);
    case 'hr':
      return [{text: '─'.repeat(width), tone: color.border, skipSelection: true}];
    case 'space':
      return [];
    case 'blockquote':
      return renderBlockquote(token as Tokens.Blockquote, width, ctx);
    case 'def':
      return [];
    default: {
      const fallback = token.raw.trimEnd();
      return fallback ? add(decodeEntities(fallback)) : [];
    }
  }
}

function renderTokens(
  tokens: Token[],
  width: number,
  ctx: RenderContext,
  baseStyle: InlineStyle = {},
  initialRows?: RenderedRow[],
): RenderedRow[] {
  const output: RenderedRow[] = initialRows ? [...initialRows] : [];
  const isSpacer = (row?: RenderedRow) => Boolean(row && row.text === '' && !row.surface && !row.codeEnd);
  // A heading binds to the block below it; derive that from rows so frozen stream prefixes agree.
  const blank = () => {
    const last = output.at(-1);
    if (last && !last.heading && !isSpacer(last)) output.push({text: ''});
  };
  for (const token of tokens) {
    if (token.type === 'def') continue;
    blank();
    if (token.type === 'space') continue;
    // Major headings get an extra blank line before them to open a new section.
    if (token.type === 'heading' && (token as Tokens.Heading).depth <= 2) {
      const last = output.at(-1);
      const beforeLast = output.at(-2);
      if (isSpacer(last) && beforeLast && !beforeLast.heading && !isSpacer(beforeLast))
        output.push({text: ''});
    }
    output.push(...renderBlockToken(token, width, ctx, baseStyle));
  }
  return output;
}

type StreamCache = {
  width: number;
  palette: typeof color;
  osc8: boolean;
  expandedKey: string;
  stablePrefix: string;
  stableRows: RenderedRow[];
  stableBlocks: number;
  stableFolds?: Map<string, number>;
  lastSource: string;
  lastRows: RenderedRow[];
};

const streamCache = new Map<string, StreamCache>();
const MAX_STREAM_CACHE = 12;

function expandedSignature(messageId: string, expanded?: ReadonlySet<string>): string {
  if (!expanded?.size) return '';
  const prefix = 'code:' + messageId + ':';
  const relevant: string[] = [];
  if (expanded.has('search:code')) relevant.push('search:code');
  for (const id of expanded) {
    if (id.startsWith(prefix)) relevant.push(id);
  }
  return relevant.length ? relevant.sort().join('|') : '';
}

function canFreezePrefix(tokens: Token[]): number {
  // Keep the last two non-space tokens unfrozen so appending text, a setext underline,
  // or a list continuation can never retroactively alter a frozen block.
  let nonSpace = 0;
  let freezeEnd = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (tokens[i]!.type === 'def') return 0;
    if (tokens[i]!.type !== 'space') {
      nonSpace++;
      if (nonSpace === 2) {
        freezeEnd = i;
        break;
      }
    }
  }
  if (nonSpace < 2 || freezeEnd <= 0) return 0;
  // Do not split right inside trailing space after a list if another list item could follow.
  while (freezeEnd > 0 && tokens[freezeEnd - 1]!.type === 'space') freezeEnd--;
  return freezeEnd;
}

// Immutable history can be reflowed at another width without lexing it again.
// Weak keys let a closed session release its parse trees.
const parsedMessages = new WeakMap<object, Token[]>();
export function renderHistoryMarkdown(
  message: {text: string; id: string},
  width: number,
  expanded: ReadonlySet<string>,
) {
  let tokens = parsedMessages.get(message);
  if (!tokens) {
    tokens = marked.lexer(cleanText(message.text));
    if (message.text.length <= 32_768) parsedMessages.set(message, tokens);
  }
  return renderTokens(tokens, width, {messageId: message.id, expanded, block: 0});
}

export function renderMarkdown(
  source: string,
  width: number,
  messageId = '',
  expanded?: ReadonlySet<string>,
): RenderedRow[] {
  const clean = cleanText(source);
  const expKey = expandedSignature(messageId, expanded);
  const osc8 = isOsc8Enabled();
  const cached = messageId ? streamCache.get(messageId) : undefined;

  if (
    cached &&
    cached.width === width &&
    cached.palette === color &&
    cached.osc8 === osc8 &&
    cached.expandedKey === expKey
  ) {
    if (cached.lastSource === clean) return cached.lastRows;
    if (cached.stablePrefix && clean.startsWith(cached.stablePrefix)) {
      const tailSource = clean.slice(cached.stablePrefix.length);
      const tailTokens = marked.lexer(tailSource);
      if (!tailTokens.some((t) => t.type === 'def')) {
        const ctx: RenderContext = {
          messageId,
          expanded,
          block: cached.stableBlocks,
          folds: cached.stableFolds && new Map(cached.stableFolds),
        };
        const freezeCount = canFreezePrefix(tailTokens);
        if (freezeCount > 0) {
          const frozenTokens = tailTokens.slice(0, freezeCount);
          const frozenRaw = frozenTokens.map((t) => t.raw).join('');
          if (tailSource.startsWith(frozenRaw)) {
            const frozenRows = renderTokens(frozenTokens, width, ctx, {}, cached.stableRows);
            const frozenBlocks = ctx.block;
            const frozenFolds = ctx.folds && new Map(ctx.folds);
            const liveTokens = tailTokens.slice(freezeCount);
            const allRows = renderTokens(liveTokens, width, ctx, {}, frozenRows);
            cached.stablePrefix += frozenRaw;
            cached.stableRows = frozenRows;
            cached.stableBlocks = frozenBlocks;
            cached.stableFolds = frozenFolds;
            cached.lastSource = clean;
            cached.lastRows = allRows;
            return allRows;
          }
        }
        const allRows = renderTokens(tailTokens, width, ctx, {}, cached.stableRows);
        cached.lastSource = clean;
        cached.lastRows = allRows;
        return allRows;
      }
    }
  }

  const tokens = marked.lexer(clean);
  const ctx: RenderContext = {messageId, expanded, block: 0};
  const hasDef = tokens.some((t) => t.type === 'def');
  const freezeCount = messageId && !hasDef ? canFreezePrefix(tokens) : 0;

  let stablePrefix = '';
  let stableRows: RenderedRow[] = [];
  let stableBlocks = 0;
  let stableFolds: Map<string, number> | undefined;
  let allRows: RenderedRow[];

  if (freezeCount > 0) {
    const frozenTokens = tokens.slice(0, freezeCount);
    const frozenRaw = frozenTokens.map((t) => t.raw).join('');
    if (clean.startsWith(frozenRaw)) {
      stablePrefix = frozenRaw;
      stableRows = renderTokens(frozenTokens, width, ctx);
      stableBlocks = ctx.block;
      stableFolds = ctx.folds && new Map(ctx.folds);
      allRows = renderTokens(tokens.slice(freezeCount), width, ctx, {}, stableRows);
    } else {
      allRows = renderTokens(tokens, width, ctx);
    }
  } else {
    allRows = renderTokens(tokens, width, ctx);
  }

  if (messageId) {
    if (streamCache.size >= MAX_STREAM_CACHE && !streamCache.has(messageId)) {
      const oldest = streamCache.keys().next().value;
      if (oldest !== undefined) streamCache.delete(oldest);
    }
    streamCache.set(messageId, {
      width,
      palette: color,
      osc8,
      expandedKey: expKey,
      stablePrefix,
      stableRows,
      stableBlocks,
      stableFolds,
      lastSource: clean,
      lastRows: allRows,
    });
  }
  return allRows;
}

export function renderDiffLines(
  text: string,
  width: number,
  maxLines?: number,
  classify = createDiffClassifier(),
): RenderedRow[] {
  const rows: RenderedRow[] = [];
  const allLines = text.split('\n');
  const capped = maxLines !== undefined && maxLines > 0 && allLines.length > maxLines;
  const shown = capped ? allLines.slice(0, maxLines) : allLines;
  const lineWidth = Math.max(2, width - 4);
  for (const rawLine of shown) {
    const kind = classify(rawLine);
    const isAdd = kind === 'add';
    const isDel = kind === 'remove';
    const isHunk = rawLine.startsWith('@@');
    const surface = isAdd ? color.diffAddBg : isDel ? color.diffDelBg : color.tool;
    const tone = isAdd ? color.success : isDel ? color.error : isHunk ? color.brand : color.secondary;
    const markerTone = isAdd ? color.success : isDel ? color.error : color.border;
    for (const wrapped of wrap(rawLine, lineWidth, true)) {
      rows.push({text: wrapped, tone, surface, marker: '│', markerTone});
    }
  }
  if (capped) {
    rows.push({
      text: tr(
        `… 已省略其余 ${allLines.length - maxLines} 行变更`,
        `… ${allLines.length - maxLines} more lines omitted`,
      ),
      tone: color.muted,
      surface: color.tool,
      marker: '│',
      markerTone: color.border,
    });
  }
  return rows;
}
