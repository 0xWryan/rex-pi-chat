import {tr} from './locale.js';
import {marked, type Token, type Tokens} from 'marked';

import {cleanText, clip, oneLine, widthOf, wrap, wrapRows} from './text.js';
import {ansi, color} from './theme.js';
import {createDiffClassifier} from './turn-changes.js';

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
  continued?: boolean;
  joiner?: string;
  indent?: number;
  skipSelection?: boolean;
  tool?: string;
  heading?: number;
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
};

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'defer',
  'def', 'del', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn',
  'for', 'from', 'func', 'function', 'go', 'if', 'impl', 'import', 'in', 'interface', 'is',
  'lambda', 'let', 'match', 'mut', 'new', 'nil', 'none', 'None', 'not', 'null', 'of', 'or',
  'package', 'pass', 'priv', 'pub', 'raise', 'readonly', 'return', 'self', 'Self', 'static',
  'struct', 'super', 'switch', 'this', 'throw', 'trait', 'true', 'True', 'False', 'try', 'type',
  'typeof', 'undefined', 'use', 'var', 'void', 'where', 'while', 'with', 'yield',
]);

const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml', 'toml', 'ruby', 'rb',
  'dockerfile', 'perl', 'pl', 'r', 'makefile', 'make', 'ini', 'conf', 'env', 'fish',
  'nix', 'elixir', 'ex', 'php',
]);

const DASH_COMMENT_LANGS = new Set(['sql', 'lua', 'haskell', 'hs', 'elm', 'ada', 'vhdl']);

const SLASH_COMMENT_LANGS = new Set([
  '', 'js', 'javascript', 'ts', 'typescript', 'tsx', 'jsx', 'mjs', 'cjs', 'java', 'c',
  'cpp', 'cc', 'cxx', 'h', 'hpp', 'cs', 'csharp', 'go', 'rust', 'rs', 'swift', 'kotlin',
  'kt', 'scala', 'dart', 'php', 'zig', 'css', 'scss', 'less', 'jsonc', 'proto', 'objc',
]);

const REGEX_LITERAL_LANGS = new Set(['', 'js', 'javascript', 'ts', 'typescript', 'tsx', 'jsx', 'mjs', 'cjs']);

const NON_ASCII = /[^\x00-\x7f]/;
const REGEX_BEFORE_CODES = new Set([...'=,:(!&|?{};[]'].map(c => c.charCodeAt(0)));
const REGEX_FLAGS_CODES = new Set([...'dgimsuvy'].map(c => c.charCodeAt(0)));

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
    if (c === 92) { // '\'
      i += 2;
      continue;
    }
    if (c === 91) { // '['
      inClass = true;
      i++;
      continue;
    }
    if (c === 93) { // ']'
      inClass = false;
      i++;
      continue;
    }
    if (c === 47 && !inClass) { // closing '/'
      i++;
      while (i < len && REGEX_FLAGS_CODES.has(line.charCodeAt(i))) i++;
      return i;
    }
    i++;
  }
  return -1;
}

export function highlightCodeLine(line: string, lang = ''): string {
  const len = line.length;
  if (len === 0) return line;
  let firstNonWs = 0;
  while (firstNonWs < len && (line.charCodeAt(firstNonWs) === 32 || line.charCodeAt(firstNonWs) === 9)) firstNonWs++;
  if (firstNonWs === len) return line;
  const lower = lang.toLowerCase();
  if (lower === 'diff' || lower === 'patch') {
    if (line.startsWith('+') && !line.startsWith('+++')) return ansi.fgSuccess + line + ansi.fgReset;
    if (line.startsWith('-') && !line.startsWith('---')) return ansi.fgError + line + ansi.fgReset;
    if (line.startsWith('@@')) return ansi.fgBrand + line + ansi.fgReset;
    return line;
  }
  if (lower === 'text' || lower === 'txt' || lower === 'plain') return line;

  const allowHash = HASH_COMMENT_LANGS.has(lower);
  const allowDash = DASH_COMMENT_LANGS.has(lower);
  const allowSlash = SLASH_COMMENT_LANGS.has(lower) || (!allowHash && !allowDash);
  const allowRegex = REGEX_LITERAL_LANGS.has(lower);

  const fgComment = ansi.fgComment;
  const fgString = ansi.fgString;
  const fgNumber = ansi.fgNumber;
  const fgKeyword = ansi.fgKeyword;
  const fgType = ansi.fgType;
  const fgReset = ansi.fgReset;

  let out = '';
  let plainStart = 0;
  let i = firstNonWs;
  let canStartRegex = true;

  const emitStyled = (start: number, end: number, colorSeq: string) => {
    if (start > plainStart) out += line.slice(plainStart, start);
    out += colorSeq + line.slice(start, end) + fgReset;
    plainStart = end;
  };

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
    // String literals: ", ', `
    if (c === 34 || c === 39 || c === 96) {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const sc = line.charCodeAt(j);
        if (sc === 92) { j += 2; continue; }
        if (sc === c) { j++; closed = true; break; }
        j++;
      }
      if (closed) {
        emitStyled(i, j, fgString);
        i = j;
        canStartRegex = false;
        continue;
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
      if (j + 1 < len && line.charCodeAt(j) === 46 && line.charCodeAt(j + 1) >= 48 && line.charCodeAt(j + 1) <= 57) {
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

  if (plainStart === 0) return line;
  if (plainStart < len) out += line.slice(plainStart);
  return out;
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
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex?: string, dec?: string, named?: string) => {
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
  });
}

function wrapStyle(outer: InlineStyle, delta: InlineStyle, renderBody: (inner: InlineStyle) => string): string {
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
  const bare = (value: string) => value.trim().toLowerCase()
    .replace(/^(?:https?:\/\/|mailto:)/, '').replace(/^www\./, '').replace(/\/+$/, '');
  return bare(label) === bare(href);
}

function inline(tokens?: Token[], style: InlineStyle = {}): string {
  if (!tokens) return '';
  return tokens.map(token => {
    switch (token.type) {
      case 'br':
        return '\n';
      case 'html': {
        const raw = token.raw.trim();
        if (/^<br\s*\/?>$/i.test(raw)) return '\n';
        return cleanText(token.raw);
      }
      case 'strong':
        return wrapStyle(style, {bold: true, fg: ansi.fgAccent}, inner => inline((token as Tokens.Strong).tokens, inner));
      case 'em': {
        // Terminal fonts rarely slant CJK glyphs, so add an underline there to keep the emphasis visible.
        const em = token as Tokens.Em;
        const delta: InlineStyle = {italic: true, fg: ansi.fgText, ...(CJK_TEXT.test(em.text) ? {underline: true} : {})};
        return wrapStyle(style, delta, inner => inline(em.tokens, inner));
      }
      case 'del':
        return wrapStyle(style, {strike: true, fg: ansi.fgMuted}, inner => inline((token as Tokens.Del).tokens, inner));
      case 'codespan': {
        const code = cleanText((token as Tokens.Codespan).text).replace(/ /g, '\u00a0');
        return wrapStyle(style, {fg: ansi.fgInlineCode}, () => code);
      }
      case 'link': {
        const link = token as Tokens.Link;
        const label = wrapStyle(style, {underline: true, fg: ansi.fgText}, inner =>
          inline(link.tokens, inner) || decodeEntities(cleanText(link.text)));
        const plainLabel = cleanText(label);
        const target = cleanText(link.href);
        if (!target || plainLabel === target) return label;
        // A label that only restates the URL is shown once. Keep the full URL visible so clicks can open it.
        if (sameAddress(plainLabel, target)) {
          return /^https?:\/\//i.test(target)
            ? wrapStyle(style, {underline: true, fg: ansi.fgText}, () => target)
            : label;
        }
        return label + wrapStyle(style, {fg: ansi.fgMuted}, () => ' (' + target + ')');
      }
      case 'image':
        return wrapStyle(style, {fg: ansi.fgMuted}, () => tr('[图片] ', '[Image] ') + decodeEntities(cleanText((token as Tokens.Image).text ?? '')));
      case 'escape':
        return cleanText((token as Tokens.Escape).text);
      default:
        if ('tokens' in token && Array.isArray(token.tokens)) return inline(token.tokens as Token[], style);
        return decodeEntities(cleanText('text' in token && typeof token.text === 'string' ? token.text : token.raw));
    }
  }).join('');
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
        const shouldBreak = isAlpha || (isDigit && digitBeforeBreak && lastBreak !== ',' && lastBreak !== '.');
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

function formatTableBorder(widths: number[], padding: number, left: string, mid: string, right: string): string {
  return left + widths.map(w => '─'.repeat(w + padding * 2)).join(mid) + right;
}

function renderTable(table: Tokens.Table, maxWidth: number): RenderedRow[] {
  const cols = table.header.length;
  if (!cols) return [];
  const padding = 1;
  const headerStyle: InlineStyle = {bold: true, fg: ansi.fgText};
  const headers = table.header.map(cell =>
    wrapStyle({}, headerStyle, inner => inline(cell.tokens, inner) || decodeEntities(cleanText(cell.text))),
  );
  const body = table.rows.map(row => row.map(cell => inline(cell.tokens) || decodeEntities(cleanText(cell.text))));

  // Grok Build CLI Box Table overhead: `│` + cols * (padding + col + padding + `│`)
  const overhead = cols * (2 * padding + 1) + 1;
  const contentBudget = maxWidth - overhead;

  const natural = Array.from({length: cols}, (_, c) => {
    let w = Math.max(...(headers[c] ?? '').split('\n').map(line => widthOf(line)), 0);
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
    const plainHeaders = headers.map(cell => cleanText(cell));
    const plainBody = body.map(row => row.map(cell => cleanText(cell)));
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
      const fallbackHeaders = table.header.map(cell => inline(cell.tokens) || decodeEntities(cleanText(cell.text)));
      if (!body.length) return [
        ...fallbackHeaders.flatMap(h => wrap(h, maxWidth).map(text => ({text, bold: true}))),
      ];
      return body.flatMap((row, rowIndex) => [
        ...row.flatMap((cell, c) => wrap((fallbackHeaders[c] ?? '') + '  ' + cell, maxWidth).map(text => ({text}))),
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
        const order = Array.from({length: cols}, (_, i) => i)
          .sort((a, b) => (targetWidths[b]! - widths[b]!) - (targetWidths[a]! - widths[a]!));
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

  const vBar = ansi.fgBorder + '│' + ansi.fgReset;
  const padStr = ' '.repeat(padding);
  const formatRow = (cells: string[]): RenderedRow[] => {
    const wrapped = widths.map((colWidth, c) => {
      const cell = cells[c] ?? '';
      const rawLines = !cell.includes('\n') && widthOf(cell) <= colWidth
        ? [cell]
        : wrap(cell, colWidth);
      return rawLines.map(line => widthOf(line) > colWidth ? clip(line, colWidth) : line);
    });
    const height = Math.max(1, ...wrapped.map(lines => lines.length));
    const out: RenderedRow[] = [];
    for (let r = 0; r < height; r++) {
      const parts = widths.map((w, c) => padCell(wrapped[c]?.[r] ?? '', w, table.align[c]));
      out.push({
        text: vBar + padStr + parts.join(padStr + vBar + padStr) + padStr + vBar,
      });
    }
    return out;
  };

  const rows: RenderedRow[] = [];
  rows.push({text: formatTableBorder(widths, padding, '┌', '┬', '┐'), tone: color.border, skipSelection: true});
  rows.push(...formatRow(headers));
  if (body.length > 0) {
    const divider = formatTableBorder(widths, padding, '├', '┼', '┤');
    rows.push({text: divider, tone: color.border, skipSelection: true});
    for (let i = 0; i < body.length; i++) {
      rows.push(...formatRow(body[i]!));
      if (i < body.length - 1) {
        rows.push({text: divider, tone: color.border, skipSelection: true});
      }
    }
  }
  rows.push({text: formatTableBorder(widths, padding, '└', '┴', '┘'), tone: color.border, skipSelection: true});
  return rows;
}

type CodeLineCache = {
  lang: string;
  innerWidth: number;
  palette: typeof color;
  lines: string[];
  rendered: RenderedRow[][];
};

const codeLineCache = new Map<string, CodeLineCache>();
const MAX_CODE_CACHE = 128;

function renderCodeLine(rawLine: string, rawLang: string, innerWidth: number): RenderedRow[] {
  const highlighted = highlightCodeLine(rawLine, rawLang);
  const parts = widthOf(rawLine) <= innerWidth
    ? [NON_ASCII.test(highlighted) ? highlighted.normalize() : highlighted]
    : wrap(highlighted, innerWidth, true);
  return parts.map((wrapped, index) => ({
    // Mark soft-wrapped continuations so they are not mistaken for new source lines.
    text: (index > 0 ? ansi.fgMuted + '↪' + ansi.fgReset + ' ' : '  ') + wrapped,
    codeLine: cleanText(wrapped), continued: index > 0,
  }));
}

function renderCodeBlock(code: Tokens.Code, width: number, ctx: RenderContext): RenderedRow[] {
  const output: RenderedRow[] = [];
  const explicitLang = oneLine(code.lang ?? '').split(' ')[0] || '';
  const rawLang = explicitLang || 'text';
  const id = 'code:' + ctx.messageId + ':' + ctx.block++;
  const lines = code.text.split('\n');
  const innerWidth = Math.max(2, width - 6);
  output.push({
    text: explicitLang, skipSelection: true,
    code: {source: code.text, language: explicitLang, id, lines: lines.length},
  });
  const long = lines.length > 14;
  const open = ctx.expanded?.has(id) || ctx.expanded?.has('search:code');
  const visible = long && !open ? lines.slice(0, 6) : lines;
  const prev = ctx.messageId ? codeLineCache.get(id) : undefined;
  const reuse = prev && prev.lang === rawLang && prev.innerWidth === innerWidth && prev.palette === color ? prev : undefined;
  const rendered: RenderedRow[][] = [];
  for (let i = 0; i < visible.length; i++) {
    const rawLine = visible[i]!;
    const rows = reuse && i < reuse.lines.length && reuse.lines[i] === rawLine
      ? reuse.rendered[i]!
      : renderCodeLine(rawLine, rawLang, innerWidth);
    rendered.push(rows);
    for (const row of rows) output.push(row);
  }
  if (ctx.messageId) {
    if (codeLineCache.has(id)) codeLineCache.delete(id);
    else if (codeLineCache.size >= MAX_CODE_CACHE) {
      const oldest = codeLineCache.keys().next().value;
      if (oldest !== undefined) codeLineCache.delete(oldest);
    }
    codeLineCache.set(id, {lang: rawLang, innerWidth, palette: color, lines: visible, rendered});
  }
  if (long && !ctx.expanded?.has('search:code')) output.push({
    text: open ? tr('收起代码', 'Collapse code') : tr('展开其余 ', 'Show remaining ') + (lines.length - 6) + tr(' 行', ' lines'),
    tool: id, marker: open ? '▾' : '▸', codeEnd: true, skipSelection: true,
  });
  else output.push({text: '', codeEnd: true, skipSelection: true});
  return output;
}

function renderList(list: Tokens.List, width: number, ctx: RenderContext, depth = 0, baseStyle: InlineStyle = {}): RenderedRow[] {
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
      bullet = wrapStyle(baseStyle, {fg: ansi.fgMuted}, () => String(startNum + index).padStart(numberWidth) + '. ');
    } else {
      bullet = wrapStyle(baseStyle, {fg: ansi.fgMuted}, () => (depth === 0 ? '• ' : '◦ '));
    }
    const bulletWidth = widthOf(bullet);
    const maxIndent = Math.max(0, width - bulletWidth - 4);
    const indent = ' '.repeat(Math.min(depth * 2, maxIndent));
    const prefixWidth = indent.length + bulletWidth;
    const bodyWidth = Math.max(2, width - prefixWidth);
    const pad = ' '.repeat(prefixWidth);

    const children = (item.tokens ?? []).filter(child => child.type !== 'checkbox');
    const itemRows: RenderedRow[] = [];
    let usedBullet = false;

    const pushParagraphText = (rawText: string) => {
      const cleaned = item.task && !usedBullet ? rawText.replace(/^\[[ xX]\]\s*/, '') : rawText;
      const wrapped = wrapRows(cleaned, bodyWidth);
      if (usedBullet && itemRows.length > 0 && (itemRows.at(-1)?.text !== '' || itemRows.at(-1)?.codeEnd)) itemRows.push({text: ''});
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
            const subTokens = 'tokens' in child && Array.isArray(child.tokens) ? (child.tokens as Token[]) : undefined;
            const body = subTokens ? inline(subTokens, baseStyle) : decodeEntities(cleanText('text' in child && typeof child.text === 'string' ? child.text : child.raw));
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
                itemRows.push({...sub, text: sub.text ? pad + sub.text : '', indent: sub.continued ? prefixWidth : 0});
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
  const innerTokens = token.tokens?.length
    ? token.tokens
    : marked.lexer(token.text.trim());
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

function renderBlockToken(token: Token, width: number, ctx: RenderContext, baseStyle: InlineStyle = {}): RenderedRow[] {
  const add = (value: string, tone?: string, bold?: boolean, italic?: boolean): RenderedRow[] =>
    wrapRows(value, width).map(row => ({...row, tone, bold, italic}));

  switch (token.type) {
    case 'code':
      return renderCodeBlock(token as Tokens.Code, width, ctx);
    case 'heading': {
      const heading = token as Tokens.Heading;
      const level = heading.depth;
      const fg = level <= 2 ? ansi.fgAccent : level === 3 ? ansi.fgText : ansi.fgSecondary;
      const tone = level <= 2 ? color.accent : level === 3 ? color.text : color.secondary;
      const headingStyle: InlineStyle = {...baseStyle, bold: true, fg};
      const rows: RenderedRow[] = add(inline(heading.tokens, headingStyle), tone, true)
        .map(row => ({...row, heading: level}));
      if (level === 1) {
        const ruleWidth = Math.min(width, Math.max(...rows.map(row => widthOf(row.text)), 1));
        rows.push({text: '─'.repeat(ruleWidth), tone: color.borderActive, skipSelection: true, heading: level});
      }
      return rows;
    }
    case 'paragraph':
      return add(inline((token as Tokens.Paragraph).tokens, baseStyle));
    case 'list':
      return renderList(token as Tokens.List, width, ctx, 0, baseStyle);
    case 'table':
      return renderTable(token as Tokens.Table, width);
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
      if (isSpacer(last) && beforeLast && !beforeLast.heading && !isSpacer(beforeLast)) output.push({text: ''});
    }
    output.push(...renderBlockToken(token, width, ctx, baseStyle));
  }
  return output;
}

type StreamCache = {
  width: number;
  palette: typeof color;
  expandedKey: string;
  stablePrefix: string;
  stableRows: RenderedRow[];
  stableBlocks: number;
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
export function renderHistoryMarkdown(message: {text: string; id: string}, width: number, expanded: ReadonlySet<string>) {
  let tokens = parsedMessages.get(message);
  if (!tokens) {
    tokens = marked.lexer(cleanText(message.text));
    if (message.text.length <= 32_768) parsedMessages.set(message, tokens);
  }
  return renderTokens(tokens, width, {messageId: message.id, expanded, block: 0});
}

export function renderMarkdown(source: string, width: number, messageId = '', expanded?: ReadonlySet<string>): RenderedRow[] {
  const clean = cleanText(source);
  const expKey = expandedSignature(messageId, expanded);
  const cached = messageId ? streamCache.get(messageId) : undefined;

  if (cached && cached.width === width && cached.palette === color && cached.expandedKey === expKey) {
    if (cached.lastSource === clean) return cached.lastRows;
    if (cached.stablePrefix && clean.startsWith(cached.stablePrefix)) {
      const tailSource = clean.slice(cached.stablePrefix.length);
      const tailTokens = marked.lexer(tailSource);
      if (!tailTokens.some(t => t.type === 'def')) {
        const ctx: RenderContext = {messageId, expanded, block: cached.stableBlocks};
        const freezeCount = canFreezePrefix(tailTokens);
        if (freezeCount > 0) {
          const frozenTokens = tailTokens.slice(0, freezeCount);
          const frozenRaw = frozenTokens.map(t => t.raw).join('');
          if (tailSource.startsWith(frozenRaw)) {
            const frozenRows = renderTokens(frozenTokens, width, ctx, {}, cached.stableRows);
            const frozenBlocks = ctx.block;
            const liveTokens = tailTokens.slice(freezeCount);
            const allRows = renderTokens(liveTokens, width, ctx, {}, frozenRows);
            cached.stablePrefix += frozenRaw;
            cached.stableRows = frozenRows;
            cached.stableBlocks = frozenBlocks;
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
  const hasDef = tokens.some(t => t.type === 'def');
  const freezeCount = messageId && !hasDef ? canFreezePrefix(tokens) : 0;

  let stablePrefix = '';
  let stableRows: RenderedRow[] = [];
  let stableBlocks = 0;
  let allRows: RenderedRow[];

  if (freezeCount > 0) {
    const frozenTokens = tokens.slice(0, freezeCount);
    const frozenRaw = frozenTokens.map(t => t.raw).join('');
    if (clean.startsWith(frozenRaw)) {
      stablePrefix = frozenRaw;
      stableRows = renderTokens(frozenTokens, width, ctx);
      stableBlocks = ctx.block;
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
      width, palette: color, expandedKey: expKey,
      stablePrefix, stableRows, stableBlocks,
      lastSource: clean, lastRows: allRows,
    });
  }
  return allRows;
}

export function renderDiffLines(text: string, width: number, maxLines?: number, classify = createDiffClassifier()): RenderedRow[] {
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
      text: tr(`… 已省略其余 ${allLines.length - maxLines} 行变更`, `… ${allLines.length - maxLines} more lines omitted`),
      tone: color.muted,
      surface: color.tool,
      marker: '│',
      markerTone: color.border,
    });
  }
  return rows;
}
