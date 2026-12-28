import {tr} from './locale.js';
import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import wrapAnsi from 'wrap-ansi';

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
let widthCache = new Map<string, number>();
let prevWidthCache = new Map<string, number>();
const MAX_WIDTH_CACHE = 2048;

function lookupWidthCache(value: string): number | undefined {
  const hit = widthCache.get(value);
  if (hit !== undefined) return hit;
  const prev = prevWidthCache.get(value);
  if (prev !== undefined) {
    if (widthCache.size >= MAX_WIDTH_CACHE) {
      prevWidthCache = widthCache;
      widthCache = new Map();
    }
    widthCache.set(value, prev);
    return prev;
  }
  return undefined;
}

function storeWidthCache(value: string, measured: number): void {
  if (widthCache.size >= MAX_WIDTH_CACHE) {
    prevWidthCache = widthCache;
    widthCache = new Map();
  }
  widthCache.set(value, measured);
}

// -1 means the caller must fall back to grapheme segmentation.
export function fastCharWidth(code: number): number {
  if (code >= 0x20 && code <= 0x7e) return 1;
  if (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3000 && code <= 0x3029) ||
    (code >= 0x3041 && code <= 0x3096) ||
    (code >= 0x309b && code <= 0x30ff) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff)
  )
    return 2;
  if (
    (code >= 0x00a0 && code <= 0x02ff && code !== 0x00ad) ||
    (code >= 0x2010 && code <= 0x2027) ||
    (code >= 0x2030 && code <= 0x205f) ||
    (code >= 0x2190 && code <= 0x21ff) ||
    (code >= 0x2500 && code <= 0x259f) ||
    (code >= 0x2800 && code <= 0x28ff) ||
    code === 0x2713 ||
    code === 0x2717 ||
    code === 0x276f
  )
    return 1;
  return -1;
}

// Returns the index right after a valid SGR sequence `\x1b[...m`, or -1 if not SGR.
function scanSgrEnd(value: string, escIdx: number): number {
  const len = value.length;
  if (escIdx + 2 >= len || value.charCodeAt(escIdx + 1) !== 0x5b) return -1; // '['
  let j = escIdx + 2;
  while (j < len) {
    const c = value.charCodeAt(j);
    if (c === 0x6d) return j + 1; // 'm'
    if ((c >= 0x30 && c <= 0x39) || c === 0x3b) {
      // '0'-'9' or ';'
      j++;
      continue;
    }
    return -1;
  }
  return -1;
}

// Returns the index right after an OSC 8 hyperlink sequence `\x1b]8;...(\x07|\x1b\\)`, or -1.
function scanOsc8End(value: string, escIdx: number): number {
  const len = value.length;
  if (
    escIdx + 4 >= len ||
    value.charCodeAt(escIdx + 1) !== 0x5d ||
    value.charCodeAt(escIdx + 2) !== 0x38 ||
    value.charCodeAt(escIdx + 3) !== 0x3b
  ) {
    return -1;
  }
  let j = escIdx + 4;
  while (j < len) {
    const c = value.charCodeAt(j);
    if (c === 0x07) return j + 1;
    if (c === 0x1b && j + 1 < len && value.charCodeAt(j + 1) === 0x5c) return j + 2; // ST `ESC \`
    if (c === 0x1b) return -1;
    j++;
  }
  return -1;
}

function scanAnsiEnd(value: string, escIdx: number): number {
  const sgr = scanSgrEnd(value, escIdx);
  return sgr >= 0 ? sgr : scanOsc8End(value, escIdx);
}

// Exact terminal cell width for BMP printable + CJK + SGR + OSC 8 strings; returns -1 to defer to string-width.
function fastWidth(value: string): number {
  const len = value.length;
  let width = 0;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      width++;
      continue;
    }
    if (code === 0x1b) {
      const end = scanAnsiEnd(value, i);
      if (end < 0) return -1;
      i = end - 1;
      continue;
    }
    const cw = fastCharWidth(code);
    if (cw < 0) return -1;
    width += cw;
  }
  return width;
}

export function widthOf(value: string): number {
  const len = value.length;
  if (len === 0) return 0;
  if (len === 1) {
    const code = value.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
    const cw = fastCharWidth(code);
    if (cw >= 0) return cw;
  }
  const fast = fastWidth(value);
  if (fast >= 0) return fast;
  if (len <= 512) {
    const cached = lookupWidthCache(value);
    if (cached !== undefined) return cached;
    const measured = stringWidth(value);
    storeWidthCache(value, measured);
    return measured;
  }
  return stringWidth(value);
}

// Horizontal code scrolling needs stable cell offsets, including across double-width glyphs.
export function cellWindow(value: string, offset: number, width: number): string {
  let column = 0;
  let text = '';
  for (const {segment} of segmenter.segment(value)) {
    const start = column;
    column += widthOf(segment);
    if (column <= offset) continue;
    if (column > offset + width) break;
    text += start < offset ? ' ' : segment;
  }
  return text;
}

const DIRTY_TEXT = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

export function cleanText(value: string): string {
  if (!DIRTY_TEXT.test(value)) return value;
  return stripAnsi(value.replace(/\r\n?/g, '\n').replace(/\t/g, '    ')).replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\x9f]/g,
    '',
  );
}

export function oneLine(value: string): string {
  return cleanText(value).replace(/\s+/gu, ' ').trim();
}

export function promptTitle(value: string): string {
  const line = oneLine(value.split('\n').find((line) => line.trim()) ?? '');
  if (!line) return tr('新会话', 'New session');
  const subject = line
    .replace(/^(?:你好[，,！! ]+|请问|(?:请|麻烦)你?|帮我|帮忙|能否|可以帮我)+\s*/, '')
    .replace(/^.{1,18}[，,]\s*(?=(?:怎么|如何|能否).{4})/, '')
    .replace(/^(?:应该)?(?:怎么|如何)(?=.{4})/, '')
    .replace(/[。？！?!]+$/, '');
  return widthOf(subject) >= 6 ? subject : line;
}

const sgrPattern = /\x1b\[[0-9;]*m/y;
const nonSgrEscapePattern =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])/y;

function isPrintableAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function clip(value: string, width: number): string {
  if (width < 1) return '';
  const fast = fastWidth(value);
  if (fast >= 0) {
    if (fast <= width) return value;
    if (!value.includes('\x1b]8;')) {
      const target = width - 1;
      if (target === 0) return '…';
      let used = 0;
      let firstAnsi = -1;
      let cut = 0;
      const len = value.length;
      for (let i = 0; i < len; i++) {
        const code = value.charCodeAt(i);
        if (code === 0x1b) {
          const end = scanSgrEnd(value, i);
          if (firstAnsi < 0) firstAnsi = i;
          i = end - 1;
          continue;
        }
        const size = code >= 0x20 && code <= 0x7e ? 1 : fastCharWidth(code);
        if (used + size > target) break;
        used += size;
        cut = i + 1;
      }
      return value.slice(0, cut) + (firstAnsi >= 0 && firstAnsi < cut ? '\x1b[0m' : '') + '…';
    }
  }
  const fullWidth =
    value.length <= 512
      ? (lookupWidthCache(value) ??
        (() => {
          const m = stringWidth(value);
          storeWidthCache(value, m);
          return m;
        })())
      : stringWidth(value);
  if (fullWidth <= width) return value;
  const target = Math.max(0, width - 1);
  if (target === 0) return '…';
  let result = '';
  let used = 0;
  let hasAnsi = false;
  let index = 0;
  while (index < value.length) {
    if (value[index] === '\x1b') {
      sgrPattern.lastIndex = index;
      const sgr = sgrPattern.exec(value);
      if (sgr) {
        result += sgr[0];
        index += sgr[0].length;
        hasAnsi = true;
        continue;
      }
      nonSgrEscapePattern.lastIndex = index;
      const other = nonSgrEscapePattern.exec(value);
      index += other ? other[0].length : 1;
      continue;
    }
    const nextEsc = value.indexOf('\x1b', index);
    const chunk = nextEsc < 0 ? value.slice(index) : value.slice(index, nextEsc);
    let stopped = false;
    for (const {segment} of segmenter.segment(chunk)) {
      const size = widthOf(segment);
      if (used + size > target) {
        stopped = true;
        break;
      }
      result += segment;
      used += size;
    }
    if (stopped) break;
    index = nextEsc < 0 ? value.length : nextEsc;
  }
  return result + (hasAnsi ? '\x1b[0m' : '') + '…';
}

function wrapPreformattedLine(line: string, limit: number): string[] {
  const fast = fastWidth(line);
  if (fast >= 0) {
    if (fast <= limit) return [line];
    const hasAnsi = line.includes('\x1b');
    if (!hasAnsi) {
      const out: string[] = [];
      let start = 0;
      let used = 0;
      for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i);
        const size = code >= 0x20 && code <= 0x7e ? 1 : fastCharWidth(code);
        if (used + size > limit && i > start) {
          out.push(line.slice(start, i));
          start = i;
          used = 0;
        }
        used += size;
      }
      if (start < line.length) out.push(line.slice(start));
      return out;
    }
    const out: string[] = [];
    const styles = new Map<SgrSlot, string>();
    let current = '';
    let hasLineAnsi = false;
    let used = 0;
    let i = 0;
    const len = line.length;
    while (i < len) {
      const code = line.charCodeAt(i);
      if (code === 0x1b) {
        const end = scanAnsiEnd(line, i);
        const seq = line.slice(i, end);
        applyAnsi(styles, seq);
        current += seq;
        hasLineAnsi = true;
        i = end;
        continue;
      }
      const size = code >= 0x20 && code <= 0x7e ? 1 : fastCharWidth(code);
      if (used + size > limit && used > 0) {
        out.push(closeLineAnsi(current, hasLineAnsi, styles.has('osc8')));
        const prefix = styles.size ? [...styles.values()].join('') : '';
        current = prefix;
        hasLineAnsi = prefix.length > 0;
        used = 0;
      }
      current += line[i]!;
      used += size;
      i++;
    }
    if (used > 0 || !out.length) {
      out.push(closeLineAnsi(current, hasLineAnsi && styles.size > 0, styles.has('osc8')));
    }
    return out;
  }
  return wrapAnsi(line, limit, {hard: true, trim: false, wordWrap: false}).split('\n');
}

export function wrap(value: string, width: number, preformatted = false): string[] {
  const limit = Math.max(width, 2);
  if (preformatted) {
    if (!value.includes('\n')) return wrapPreformattedLine(value, limit);
    const out: string[] = [];
    for (const line of value.split('\n')) {
      for (const wrapped of wrapPreformattedLine(line, limit)) out.push(wrapped);
    }
    return out;
  }
  return wrapRows(value, limit).map((row) => row.text);
}

// Keep the original whitespace at a soft break for selection and search.
export type WrappedRow = {text: string; continued: boolean; joiner?: string};

export function wrapRows(value: string, width: number): WrappedRow[] {
  return value.split('\n').flatMap((line) => wrapParagraph(line, Math.max(width, 2)));
}

type SgrSlot = 'bold' | 'dim' | 'italic' | 'underline' | 'strike' | 'fg' | 'bg' | 'osc8';

const OSC8_CLOSE = '\x1b]8;;\x1b\\';

function closeLineAnsi(line: string, closeSgr: boolean, closeOsc8: boolean): string {
  return line + (closeOsc8 ? OSC8_CLOSE : '') + (closeSgr ? '\x1b[0m' : '');
}

function applyOsc8(styles: Map<SgrSlot, string>, sequence: string): void {
  // `\x1b]8;params;url(\x07|\x1b\\)` — empty url closes the hyperlink.
  const end = sequence.endsWith('\x07') ? sequence.length - 1 : sequence.length - 2;
  const semi = sequence.indexOf(';', 4);
  if (semi < 0 || semi + 1 >= end) styles.delete('osc8');
  else styles.set('osc8', sequence);
}

function applyAnsi(styles: Map<SgrSlot, string>, sequence: string): void {
  if (sequence.startsWith('\x1b]8;')) applyOsc8(styles, sequence);
  else applySgr(styles, sequence);
}

// Map visible UTF-16 offsets back to raw runs, excluding styled text and OSC 8 labels.
export function* unstyledRuns(text: string) {
  const styles = new Map<SgrSlot, string>();
  let visible = 0,
    raw = 0;
  while (raw < text.length) {
    const esc = text.indexOf('\x1b', raw);
    const end = esc < 0 ? text.length : esc;
    if (end > raw && !styles.size) yield {raw, visible, end: visible + end - raw};
    visible += end - raw;
    if (esc < 0) return;
    raw = scanAnsiEnd(text, esc);
    if (raw <= esc) return;
    applyAnsi(styles, text.slice(esc, raw));
  }
}

const SGR_DIRECT = new Map<number, [SgrSlot, string]>([
  [1, ['bold', '\x1b[1m']],
  [2, ['dim', '\x1b[2m']],
  [3, ['italic', '\x1b[3m']],
  [4, ['underline', '\x1b[4m']],
  [9, ['strike', '\x1b[9m']],
]);

const SGR_RESETS = new Map<number, readonly SgrSlot[]>([
  [22, ['bold', 'dim']],
  [23, ['italic']],
  [24, ['underline']],
  [29, ['strike']],
  [39, ['fg']],
  [49, ['bg']],
]);

function applySgr(styles: Map<SgrSlot, string>, sequence: string): void {
  const body = sequence.slice(2, -1);
  const parts = body ? body.split(';') : ['0'];
  for (let i = 0; i < parts.length; i++) {
    const code = parseInt(parts[i] ?? '0', 10) || 0;
    if (code === 0) {
      const link = styles.get('osc8');
      styles.clear();
      if (link) styles.set('osc8', link);
      continue;
    }
    const direct = SGR_DIRECT.get(code);
    if (direct) {
      styles.set(direct[0], direct[1]);
      continue;
    }
    const resets = SGR_RESETS.get(code);
    if (resets) {
      for (const slot of resets) styles.delete(slot);
      continue;
    }
    if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      styles.set('fg', `\x1b[${code}m`);
      continue;
    }
    if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      styles.set('bg', `\x1b[${code}m`);
      continue;
    }
    if (code === 38 || code === 48) {
      const slot: SgrSlot = code === 38 ? 'fg' : 'bg';
      const mode = parseInt(parts[i + 1] ?? '', 10);
      if (mode === 5 && i + 2 < parts.length) {
        styles.set(slot, `\x1b[${code};5;${parts[i + 2]}m`);
        i += 2;
      } else if (mode === 2 && i + 4 < parts.length) {
        styles.set(slot, `\x1b[${code};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}m`);
        i += 4;
      }
    }
  }
}

const WORD_CHAR = /^(?:[\w./:@-]|(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])/u;
const ASCII_WORD = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  if (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 46 ||
    c === 47 ||
    c === 58 ||
    c === 64 ||
    c === 45
  ) {
    ASCII_WORD[c] = 1;
  }
}
// Lines must not start with closing punctuation, nor end with opening punctuation.
const KINSOKU_LEAD_CODES = new Set(
  [...'，。、！？；：）】》」』〕’”…%,.;:!?)]}'].map((c) => c.charCodeAt(0)),
);
const KINSOKU_TRAIL_CODES = new Set([...'（【《「『〔‘“([{'].map((c) => c.charCodeAt(0)));
// Doubled ellipsis and em dash are a single mark and must not split.
const CODE_ELLIPSIS = 0x2026; // '…'
const CODE_EMDASH = 0x2014; // '—'
const SGR_SPLIT = /(\x1b\[[0-9;]*m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/;

function isWordCode(code: number, text: string): boolean {
  if (code < 128) return ASCII_WORD[code] === 1;
  if (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3041 && code <= 0x30ff)
  ) {
    return false;
  }
  return WORD_CHAR.test(text);
}

function isWordSegment(seg: string): boolean {
  if (!seg) return false;
  return seg.length === 1 ? isWordCode(seg.charCodeAt(0), seg) : WORD_CHAR.test(seg);
}

function isKinsokuLeadSeg(seg: string): boolean {
  return seg.length === 1 && KINSOKU_LEAD_CODES.has(seg.charCodeAt(0));
}

function isKinsokuTrailSeg(seg: string): boolean {
  return seg.length === 1 && KINSOKU_TRAIL_CODES.has(seg.charCodeAt(0));
}

function isInseparableCode(code: number): boolean {
  return code === CODE_ELLIPSIS || code === CODE_EMDASH;
}

// Both fast paths use the same break rules. Styled text maps visible indices
// back to the original string so escape sequences never count as cells.
function fastLineEnd(input: string, start: number, width: number, pos?: number[]): number {
  const len = pos?.length ?? input.length;
  let end = start;
  let used = 0;
  let normal = start;
  let slash = start;
  while (end < len) {
    const index = pos ? pos[end]! : end;
    const code = input.charCodeAt(index);
    used += fastCharWidth(code);
    if (used > width) break;
    end++;
    const nextIndex = pos ? pos[end] : end;
    const next = end < len ? input.charCodeAt(nextIndex!) : 0;
    if ((code !== 0x20 && KINSOKU_LEAD_CODES.has(next)) || KINSOKU_TRAIL_CODES.has(code)) continue;
    if (code === next && isInseparableCode(code)) continue;
    if (!next || !isWordCode(code, input[index]!) || !isWordCode(next, input[nextIndex!]!)) normal = end;
    if (code === 0x2f) slash = end;
  }
  if (end < len) {
    if (normal > start) end = normal;
    else if (slash > start) end = slash;
  }
  if (end <= start) return start + 1;
  while (end > start + 1 && input.charCodeAt(pos ? pos[end - 1]! : end - 1) === 0x20) end--;
  return end;
}

function wrapFastPlainParagraph(input: string, width: number): WrappedRow[] {
  const len = input.length;
  const output: WrappedRow[] = [];
  let start = 0;
  let previousEnd = 0;
  while (start < len) {
    while (start < len && input.charCodeAt(start) === 0x20) start++;
    if (start >= len) break;
    const end = fastLineEnd(input, start, width);
    output.push({
      text: input.slice(start, end),
      continued: output.length > 0,
      joiner: previousEnd ? input.slice(previousEnd, start) : '',
    });
    previousEnd = start = end;
  }
  return output.length ? output : [{text: '', continued: false}];
}

// Flat-index fast wrapper for ANSI-styled BMP paragraphs without per-character object allocations.
function wrapFastAnsiParagraph(input: string, width: number): WrappedRow[] {
  const len = input.length;
  const pos: number[] = [];
  const styleAt: string[] = [];
  const prefixAt: string[] = [];
  const osc8At: boolean[] = [];
  const styles = new Map<SgrSlot, string>();
  let activeStyle = '';
  let pendingPrefix = '';
  let i = 0;
  while (i < len) {
    const code = input.charCodeAt(i);
    if (code === 0x1b) {
      const end = scanAnsiEnd(input, i);
      const seq = input.slice(i, end);
      applyAnsi(styles, seq);
      activeStyle = styles.size ? [...styles.values()].join('') : '';
      pendingPrefix += seq;
      i = end;
      continue;
    }
    pos.push(i);
    styleAt.push(activeStyle);
    prefixAt.push(pendingPrefix);
    osc8At.push(styles.has('osc8'));
    pendingPrefix = '';
    i++;
  }
  const n = pos.length;
  const output: WrappedRow[] = [];
  let start = 0;
  let previousEnd = 0;
  while (start < n) {
    while (start < n && input.charCodeAt(pos[start]!) === 0x20) start++;
    if (start >= n) break;
    const end = fastLineEnd(input, start, width, pos);
    // Slice contiguous non-SGR runs directly from `input`.
    let line = styleAt[start]!;
    let hasEsc = line.length > 0;
    let spanStart = pos[start]!;
    for (let k = start + 1; k < end; k++) {
      const pref = prefixAt[k]!;
      if (pref) {
        line += input.slice(spanStart, pos[k - 1]! + 1) + pref;
        hasEsc = true;
        spanStart = pos[k]!;
      }
    }
    line += input.slice(spanStart, pos[end - 1]! + 1);
    let joiner = '';
    if (previousEnd) {
      for (let k = previousEnd; k < start; k++) joiner += input[pos[k]!]!;
    }
    output.push({
      text: closeLineAnsi(line, hasEsc, Boolean(osc8At[end - 1])),
      continued: output.length > 0,
      joiner,
    });
    previousEnd = start = end;
  }
  return output.length ? output : [{text: '', continued: false}];
}

// Measure grapheme cells once. Prefer keeping identifiers intact and split long paths at a slash.
// Reapply only the active SGR attributes on a soft break, since each row is rendered separately.
function wrapParagraph(input: string, width: number): WrappedRow[] {
  const fast = fastWidth(input);
  if (fast >= 0) {
    if (fast <= width) return [{text: input.trim(), continued: false}];
    if (!input.includes('\x1b')) return wrapFastPlainParagraph(input, width);
    return wrapFastAnsiParagraph(input, width);
  }
  if (widthOf(input) <= width) {
    return [{text: input.trim(), continued: false}];
  }
  const cells: {text: string; size: number; prefix: string; style: string; inOsc8: boolean}[] = [];
  const styles = new Map<SgrSlot, string>();
  let prefix = '';
  const pieces = input.includes('\x1b') ? input.split(SGR_SPLIT) : [input];
  for (const piece of pieces) {
    if (!piece) continue;
    if (piece.startsWith('\x1b[') || piece.startsWith('\x1b]8;')) {
      applyAnsi(styles, piece);
      prefix += piece;
      continue;
    }
    const style = styles.size ? [...styles.values()].join('') : '';
    const inOsc8 = styles.has('osc8');
    if (isPrintableAscii(piece)) {
      for (let i = 0; i < piece.length; i++) {
        cells.push({text: piece[i]!, size: 1, prefix, style, inOsc8});
        prefix = '';
      }
    } else {
      for (const {segment} of segmenter.segment(piece)) {
        cells.push({text: segment, size: widthOf(segment), prefix, style, inOsc8});
        prefix = '';
      }
    }
  }
  const output: WrappedRow[] = [];
  let start = 0,
    previousEnd = 0;
  while (start < cells.length) {
    if (cells[start]!.text === ' ') {
      start++;
      continue;
    }
    let end = start,
      used = 0,
      normal = start,
      slash = start;
    while (end < cells.length && used + cells[end]!.size <= width) {
      const c = cells[end]!.text;
      used += cells[end]!.size;
      end++;
      const next = cells[end]?.text ?? '';
      // After a space, a leading '.' or ')' starts a new token (e.g. `.env`), so allow the break.
      if ((c !== ' ' && isKinsokuLeadSeg(next)) || isKinsokuTrailSeg(c)) continue;
      if (c === next && c.length === 1 && isInseparableCode(c.charCodeAt(0))) continue;
      if (!isWordSegment(c) || !isWordSegment(next)) normal = end;
      if (c === '/') slash = end;
    }
    if (end < cells.length) {
      if (normal > start) end = normal;
      else if (slash > start) end = slash;
    }
    end = Math.max(start + 1, end);
    while (end > start + 1 && cells[end - 1]!.text === ' ') end--;
    let line = cells[start]!.style + cells[start]!.text;
    for (let i = start + 1; i < end; i++) line += cells[i]!.prefix + cells[i]!.text;
    let joiner = '';
    if (previousEnd) {
      for (let i = previousEnd; i < start; i++) joiner += cells[i]!.text;
    }
    output.push({
      text: closeLineAnsi(line, line.includes('\x1b'), Boolean(cells[end - 1]?.inOsc8)),
      continued: output.length > 0,
      joiner,
    });
    previousEnd = start = end;
  }
  return output.length ? output : [{text: '', continued: false}];
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return cleanText(content);
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block: unknown) => {
      if (!block || typeof block !== 'object') return [];
      if ('type' in block && block.type === 'image') return ['[图片]'];
      return 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
        ? [cleanText(block.text)]
        : [];
    })
    .join('\n\n');
}

export const attachmentMarker = '[Pi Chat · 文件附件]\n';

export function userText(content: unknown): string {
  const hasImage = Array.isArray(content) && content.some((block) => block?.type === 'image');
  const raw = contentText(content);
  const text = hasImage
    ? raw
        .replace(
          /(?:^|\n+)\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.\]/g,
          '',
        )
        .trim()
    : raw;
  const start = text.lastIndexOf(attachmentMarker);
  if (start < 0) return text;
  const payload = text.slice(start + attachmentMarker.length);
  const [line, ...rest] = payload.split('\n');
  try {
    const files: unknown = JSON.parse(line!);
    if (
      !Array.isArray(files) ||
      !files.length ||
      !files.every((file) => typeof file?.name === 'string' && typeof file?.content === 'string')
    )
      return text;
    return [
      text.slice(0, start).trimEnd(),
      ...files.map((file) => '[附件 · ' + oneLine(file.name) + ']'),
      ...rest,
    ]
      .filter(Boolean)
      .join('\n');
  } catch {
    return text;
  }
}

export function errorText(error: unknown): string {
  return redactError(cleanText(error instanceof Error ? error.message : String(error))).trim();
}

export function redactError(raw: string): string {
  return raw
    .replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer ***')
    .replace(
      /((?:api[_-]?key|access_token|token|password|authorization|key)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi,
      '$1***',
    )
    .replace(/\b(?:sk-|AIza)[\w-]{8,}/g, '***');
}

export type ParsedError = {
  title: string;
  message: string;
  hint?: string;
};

function unwrapErrorPayload(
  raw: string,
  depth = 0,
): {code?: string | number; status?: string; reason?: string; message: string} {
  const trimmed = raw.trim();
  if (depth < 4 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
      if (candidate && typeof candidate === 'object') {
        const obj = candidate as Record<string, unknown>;
        const root = (obj.error && typeof obj.error === 'object' ? obj.error : obj) as Record<
          string,
          unknown
        >;
        const code = typeof root.code === 'number' || typeof root.code === 'string' ? root.code : undefined;
        const status = typeof root.status === 'string' ? root.status : undefined;
        let reason: string | undefined;
        if (Array.isArray(root.details)) {
          for (const item of root.details) {
            if (item && typeof item === 'object' && 'reason' in item && typeof item.reason === 'string') {
              reason = item.reason;
              break;
            }
          }
        }
        const msg = typeof root.message === 'string' ? root.message : '';
        if (msg) {
          const inner = unwrapErrorPayload(msg, depth + 1);
          return {
            code: inner.code ?? code,
            status: inner.status ?? status,
            reason: inner.reason ?? reason,
            message: inner.message,
          };
        }
      }
    } catch {
      // Not valid JSON; keep raw text.
    }
  }
  return {message: trimmed};
}

export function parseError(raw: string): ParsedError {
  const cleaned = cleanText(raw).trim();
  const unwrapped = unwrapErrorPayload(cleaned);
  const message = redactError(unwrapped.message || cleaned || tr('发生未知错误', 'Unknown error'));
  const tags = [
    unwrapped.code !== undefined ? String(unwrapped.code) : '',
    unwrapped.reason || unwrapped.status || '',
  ].filter(Boolean);
  const lower = (message + ' ' + tags.join(' ')).toLowerCase();
  let hint: string | undefined;
  if (
    lower.includes('api_key') ||
    lower.includes('api key') ||
    lower.includes('unauthorized') ||
    lower.includes('401') ||
    lower.includes('invalid_api_key')
  ) {
    hint = tr(
      '请检查当前 Provider 的 API Key / 登录状态，或输入 /model 切换可用模型。',
      'Check credentials or switch with /model.',
    );
  } else if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('quota') ||
    lower.includes('resource_exhausted')
  ) {
    hint = tr(
      '请求触发限流或配额不足，可稍后重试或用 /model 切换模型。',
      'Rate limit or quota exceeded. Retry or switch with /model.',
    );
  } else if (
    lower.includes('context') &&
    (lower.includes('length') || lower.includes('limit') || lower.includes('too long'))
  ) {
    hint = tr('上下文已超出限制，可输入 /compact 压缩历史上下文。', 'Context limit reached. Try /compact.');
  } else if (
    lower.includes('econnrefused') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('timeout')
  ) {
    hint = tr('网络连接或代理超时，请检查网络设置后重试。', 'Connection timed out. Check your network.');
  }
  return {
    title: tags.length
      ? tr(`请求失败 · ${tags.join(' ')}`, `Request failed · ${tags.join(' ')}`)
      : tr('执行出错', 'Execution failed'),
    message,
    hint,
  };
}

export function relativeTime(timestampMs: number, now = Date.now()): string {
  if (!timestampMs || timestampMs <= 0) return '';
  const diff = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (diff < 60) return tr('刚刚', 'Just now');
  if (diff < 3600) return tr(`${Math.floor(diff / 60)} 分钟前`, `${Math.floor(diff / 60)}m ago`);
  if (diff < 86400) return tr(`${Math.floor(diff / 3600)} 小时前`, `${Math.floor(diff / 3600)}h ago`);
  const days = Math.floor(diff / 86400);
  if (days === 1) return tr('昨天', 'Yesterday');
  if (days < 30) return tr(`${days} 天前`, `${days}d ago`);
  return tr(`${Math.floor(days / 30)} 月前`, `${Math.floor(days / 30)}mo ago`);
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 9.95) return `${sec.toFixed(1)}s`;
  const totalSec = Math.round(sec);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${min}m${rem}s`;
}

export function shortTokens(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(1) + 'M';
  if (value >= 1_000) return (value / 1_000).toFixed(1) + 'k';
  return String(value);
}

export function thinkingName(value: string | undefined): string {
  return (
    (
      {
        off: 'Off',
        minimal: 'Minimal',
        low: 'Low',
        medium: 'Medium',
        high: 'High',
        xhigh: 'XHigh',
        max: 'Max',
      } as Record<string, string>
    )[value ?? ''] ??
    value ??
    '—'
  );
}

export function hasSelectedModel(model: {id: string} | undefined): boolean {
  return !!model?.id && model.id !== 'unknown';
}

export function modelName(model: {id: string; name?: string} | undefined): string {
  return model && hasSelectedModel(model) ? oneLine(model.name || model.id) : tr('选择模型', 'Choose model');
}

export type PromptToken = {text: string; kind: 'plain' | 'command' | 'mention' | 'shell' | 'chip'};

const PROMPT_TOKEN_RE =
  /(?:^|(?<=[\s\p{Script=Han}，。！？、；：（）]))(?:\/[a-zA-Z0-9_-]+(?![/.])|@(?:"[^"\n]+"|[^\s,，。！？；：()（）]+))/gu;
const PROMPT_MENTION_RE =
  /(?:^|(?<=[\s\p{Script=Han}，。！？、；：（）]))@(?:"[^"\n]+"|[^\s,，。！？；：()（）]+)/gu;

// Tokenize a single already-clipped prompt line for inline highlighting without altering cell widths.
export function tokenizePromptLine(
  line: string,
  isFirstLine: boolean,
  chips?: {start: number; end: number}[],
): PromptToken[] {
  if (chips?.length) {
    const parts: PromptToken[] = [];
    let pos = 0;
    for (const {start, end} of chips) {
      parts.push(...tokenizePromptLine(line.slice(pos, start), isFirstLine && pos === 0), {
        text: line.slice(start, end),
        kind: 'chip',
      });
      pos = end;
    }
    return parts.concat(tokenizePromptLine(line.slice(pos), false));
  }
  if (!line) return [];
  const hasSlash = line.includes('/');
  const hasAt = line.includes('@');
  if (!isFirstLine && !hasSlash && !hasAt) return [{text: line, kind: 'plain'}];
  const tokens: PromptToken[] = [];
  let offset = 0;
  let shellMode = false;
  if (isFirstLine) {
    const shell = /^(\s*)(!!?(?:\S+)?)/.exec(line);
    if (shell) {
      if (shell[1]) tokens.push({text: shell[1], kind: 'plain'});
      tokens.push({text: shell[2]!, kind: 'shell'});
      offset = shell[0].length;
      shellMode = true;
    }
  }
  if (!hasSlash && !hasAt) {
    const tail = offset ? line.slice(offset) : line;
    if (tail) tokens.push({text: tail, kind: 'plain'});
    return tokens;
  }
  const tail = line.slice(offset);
  if (!tail) return tokens;
  if (shellMode && !tail.includes('@')) {
    tokens.push({text: tail, kind: 'plain'});
    return tokens;
  }
  let last = 0;
  const pattern = shellMode ? PROMPT_MENTION_RE : PROMPT_TOKEN_RE;
  pattern.lastIndex = 0;
  for (const match of tail.matchAll(pattern)) {
    const idx = match.index ?? 0;
    const text = match[0];
    if (idx > last) tokens.push({text: tail.slice(last, idx), kind: 'plain'});
    tokens.push({text, kind: text.startsWith('/') ? 'command' : 'mention'});
    last = idx + text.length;
  }
  if (last < tail.length) tokens.push({text: tail.slice(last), kind: 'plain'});
  return tokens;
}
