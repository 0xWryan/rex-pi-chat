import {wordBounds} from './editor.js';
import type {Point} from './pointer.js';
import type {ChatRow} from './views.js';
import {cleanText, clip, fastCharWidth, widthOf} from './text.js';

const segments = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

export type Range = {start: Point; end: Point};
type Slice = {
  before: string;
  selected: string;
  after: string;
  parts?: {text: string; tone: 'active' | 'match' | 'plain'}[];
};

// Matches are ordered by their document position. Skip off-screen results.
export function searchSelection(
  row: ChatRow,
  index: number,
  width: number,
  matches: Range[],
  current?: Range,
): Slice | undefined {
  let lo = 0,
    hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (matches[mid]!.end.y < index) lo = mid + 1;
    else hi = mid;
  }
  if (!matches[lo] || matches[lo]!.start.y > index) return;
  const info = rowSearchInfo(row, width);
  const {body, shift, prefix} = info;
  // Convert inclusive terminal columns to UTF-16 boundaries once per immutable row.
  if (!info.cells) {
    const cells: number[] = [];
    if (info.fast) {
      for (let i = 0; i < body.length; i++) {
        cells.push(i);
        if (fastCharWidth(body.charCodeAt(i)) === 2) cells.push(i);
      }
    } else {
      for (const {segment, index: offset} of segments.segment(body)) {
        for (let n = widthOf(segment); n > 0; n--) cells.push(offset);
      }
    }
    info.cells = cells;
  }
  const cells = info.cells;
  const base = prefix + shift;
  const line = shift
    ? cleanText(clip(row.text, rowDisplayGeometry(row, width).budget)).replace(/\u00a0/g, ' ')
    : body;
  const parts: NonNullable<Slice['parts']> = [];
  let first: Slice | undefined;
  let offset = 0;
  for (let i = lo; i < matches.length && matches[i]!.start.y <= index; i++) {
    const span = matches[i]!;
    const from = span.start.y === index ? Math.max(0, span.start.x - base) : 0;
    const to = span.end.y === index ? span.end.x - base : cells.length - 1;
    if (from >= cells.length || to < from) continue;
    let next = to + 1;
    while (next < cells.length && cells[next] === cells[to]) next++;
    const start = cells[from]!;
    const end = cells[next] ?? body.length;
    if (offset > shift + start) continue;
    const selected = body.slice(start, end);
    first ??= {before: line.slice(0, shift + start), selected, after: line.slice(shift + end)};
    if (shift + start > offset) parts.push({text: line.slice(offset, shift + start), tone: 'plain'});
    parts.push({text: selected, tone: span === current ? 'active' : 'match'});
    offset = shift + end;
  }
  if (offset < line.length) parts.push({text: line.slice(offset), tone: 'plain'});
  return first && {...first, parts};
}

export function range(a: Point, b: Point): Range {
  return a.y < b.y || (a.y === b.y && a.x <= b.x) ? {start: a, end: b} : {start: b, end: a};
}

function rowDisplayGeometry(row: ChatRow, width: number) {
  const prefix = row.bubble ? 4 : row.codeLine !== undefined ? 1 : row.marker ? 3 : 0;
  const suffix = row.codeLine !== undefined ? 1 : row.status ? widthOf(row.status.text) + 4 : 0;
  const budget = row.bubble?.textWidth ?? Math.max(1, width - prefix - suffix);
  const shift = row.codeLine !== undefined ? 2 : (row.indent ?? 0);
  return {prefix, budget, shift};
}

export function clickText(row: ChatRow, width: number, x: number, line: boolean) {
  if (row.skipSelection || row.code || row.copy || row.errorAction) return '';
  const {body, prefix, shift} = rowSearchInfo(row, width);
  if (line) return body;
  if (row.table) return row.table.cells[tableColAt(row.table, x, prefix)]?.trim() ?? '';
  let column = prefix + shift;
  if (x < column) return '';
  for (const {segment, index} of segments.segment(body)) {
    column += widthOf(segment);
    if (column > x) {
      const bounds = wordBounds(body, index);
      return body.slice(bounds.start, bounds.end);
    }
  }
  return '';
}

function tableColAt(meta: NonNullable<ChatRow['table']>, x: number, prefix: number): number {
  const local = x - prefix;
  for (let c = 0; c < meta.colStarts.length; c++) {
    const end = meta.colStarts[c]! + meta.colWidths[c]! + 1;
    if (local <= end) return c;
  }
  return Math.max(0, meta.colStarts.length - 1);
}

function tableSelectionRange(
  rows: readonly ChatRow[],
  span: Range,
): {id: string; anchor?: number; minCol: number; maxCol: number} | undefined {
  let tableId: string | undefined;
  let tableAnchor: number | undefined;
  let firstMeta: NonNullable<ChatRow['table']> | undefined;
  let firstPrefix = 0;
  let lastMeta: NonNullable<ChatRow['table']> | undefined;
  let lastPrefix = 0;
  const lo = Math.max(0, span.start.y);
  const hi = Math.min(span.end.y, rows.length - 1);
  for (let i = lo; i <= hi; i++) {
    const row = rows[i];
    if (!row || row.skipSelection) continue;
    if (!row.table) return undefined;
    if (tableId === undefined) {
      tableId = row.table.id;
      tableAnchor = row.anchor;
      firstMeta = row.table;
      firstPrefix = row.marker ? 3 : 0;
    } else if (row.table.id !== tableId || row.anchor !== tableAnchor) {
      return undefined;
    }
    lastMeta = row.table;
    lastPrefix = row.marker ? 3 : 0;
  }
  if (!tableId || !firstMeta || !lastMeta) return undefined;
  const c1 = tableColAt(firstMeta, span.start.x, firstPrefix);
  const c2 = tableColAt(lastMeta, span.end.x, lastPrefix);
  return {id: tableId, anchor: tableAnchor, minCol: Math.min(c1, c2), maxCol: Math.max(c1, c2)};
}

// Both endpoints are terminal cells. Include a whole grapheme even on its trailing cell.
export function lineSelection(
  row: ChatRow,
  index: number,
  width: number,
  span?: Range,
  rows?: readonly ChatRow[],
): Slice | undefined {
  if (
    !span ||
    index < span.start.y ||
    index > span.end.y ||
    !row.text ||
    row.copy ||
    row.code ||
    row.errorAction ||
    row.skipSelection
  )
    return;
  const {prefix, budget, shift} = rowDisplayGeometry(row, width);
  const line = cleanText(clip(row.text, budget)).replace(/\u00a0/g, ' ');
  const body =
    row.codeLine !== undefined
      ? cleanText(clip(row.codeLine, Math.max(1, budget - 2))).replace(/\u00a0/g, ' ')
      : line.slice(shift);
  let column = prefix + shift;
  let from = index === span.start.y ? span.start.x : 0;
  let to = index === span.end.y ? span.end.x : width;
  const tbl = rows && row.table ? tableSelectionRange(rows, span) : undefined;
  if (tbl && row.table && tbl.id === row.table.id && span.start.y !== span.end.y) {
    const colStart = row.table.colStarts[tbl.minCol]!;
    const colEnd = row.table.colStarts[tbl.maxCol]! + row.table.colWidths[tbl.maxCol]! - 1;
    from = prefix + colStart;
    to = prefix + colEnd;
  }
  let start = body.length;
  let end = 0;
  for (const {segment, index: offset} of segments.segment(body)) {
    if (column > to) break;
    column += widthOf(segment);
    if (column <= from) continue;
    start = Math.min(start, offset);
    end = offset + segment.length;
  }
  if (start >= end) return;
  return {
    before: line.slice(0, shift + start),
    selected: body.slice(start, end),
    after: line.slice(shift + end),
  };
}

export function selectedText(rows: ChatRow[], width: number, span: Range): string {
  const tbl = tableSelectionRange(rows, span);
  if (tbl) {
    const lo = Math.max(0, span.start.y);
    const hi = Math.min(span.end.y, rows.length - 1);
    // Single visual line inside one cell: preserve exact character-level drag bounds without `│` borders.
    if (lo === hi && tbl.minCol === tbl.maxCol) {
      const row = rows[lo]!;
      if (row.table) {
        const prefix = row.marker ? 3 : 0;
        const c = tbl.minCol;
        const clampedSpan: Range = {
          start: {x: Math.max(span.start.x, prefix + row.table.colStarts[c]!), y: lo},
          end: {
            x: Math.min(span.end.x, prefix + row.table.colStarts[c]! + row.table.colWidths[c]! - 1),
            y: lo,
          },
        };
        const part = lineSelection(row, lo, width, clampedSpan);
        return (part?.selected ?? '').trim();
      }
    }
    // Cell-aware rectangular copy: strip box borders and reassemble soft-wrapped cell lines.
    const byLogicalRow = new Map<number, string[]>();
    const rowOrder: number[] = [];
    for (let i = lo; i <= hi; i++) {
      const row = rows[i];
      if (!row?.table || row.skipSelection) continue;
      let acc = byLogicalRow.get(row.table.rowIndex);
      if (!acc) {
        acc = Array.from({length: tbl.maxCol - tbl.minCol + 1}, () => '');
        byLogicalRow.set(row.table.rowIndex, acc);
        rowOrder.push(row.table.rowIndex);
      }
      for (let c = tbl.minCol; c <= tbl.maxCol; c++) {
        const piece = (row.table.cells[c] ?? '').trim();
        if (!piece) continue;
        const slot = c - tbl.minCol;
        if (!acc[slot]) {
          acc[slot] = piece;
        } else {
          const joiner = row.table.joiners[c] ?? '';
          acc[slot] +=
            (joiner || (/[A-Za-z0-9]$/.test(acc[slot]!) && /^[A-Za-z0-9]/.test(piece) ? ' ' : '')) + piece;
        }
      }
    }
    return rowOrder
      .map((r) => byLogicalRow.get(r)!.join('\t'))
      .join('\n')
      .replace(/^\n+|\n+$/g, '');
  }
  const fragments: string[] = [];
  for (let i = Math.max(0, span.start.y); i <= Math.min(span.end.y, rows.length - 1); i++) {
    const row = rows[i]!;
    const part = lineSelection(row, i, width, span);
    if (part && row.continued && fragments.length)
      fragments[fragments.length - 1] += (row.joiner ?? '') + part.selected;
    else if (part) fragments.push(part.selected);
    else if (!row.skipSelection && (row.codeLine === '' || !row.text)) fragments.push('');
  }
  return fragments.join('\n').replace(/^\n+|\n+$/g, '');
}

type SearchRowCache = {
  cells?: number[];
  width: number;
  prefix: number;
  shift: number;
  body: string;
  lower: string;
  fast: boolean;
};
const searchRowCache = new WeakMap<ChatRow, SearchRowCache>();

function isFastSearchText(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (fastCharWidth(value.charCodeAt(i)) < 0) return false;
  }
  return true;
}

function rowSearchInfo(row: ChatRow, width: number): SearchRowCache {
  const cached = searchRowCache.get(row);
  if (cached && cached.width === width) return cached;
  const {prefix, budget, shift} = rowDisplayGeometry(row, width);
  const body =
    row.codeLine !== undefined
      ? cleanText(clip(row.codeLine, Math.max(1, budget - 2))).replace(/\u00a0/g, ' ')
      : cleanText(clip(row.text, budget))
          .slice(shift)
          .replace(/\u00a0/g, ' ');
  const lower = body.toLowerCase();
  const fast = lower.length === body.length && isFastSearchText(body);
  const info: SearchRowCache = {width, prefix, shift, body, lower, fast};
  searchRowCache.set(row, info);
  return info;
}

// Search displayed characters, never style sequences, borders, or action captions.
export function findMatches(rows: ChatRow[], width: number, query: string): Range[] {
  const matches: Range[] = [];
  if (!query.trim()) return matches;
  const needle = query.trim().toLowerCase();
  const isSearchable = (row?: ChatRow) =>
    Boolean(row && row.text && !row.copy && !row.code && !row.skipSelection && !row.errorAction);

  type ParaEntry = {row: ChatRow; y: number; info: SearchRowCache; startOffset: number; joinerLen: number};
  const para: ParaEntry[] = [];
  let paraLower = '';
  let paraFast = true;
  let anchor: number | undefined;

  // Match endpoints arrive in order. Advance through each row and cell only once.
  function flushFast() {
    let rowIndex = 0;
    let column = 0;
    let cells = 0;
    function pointAt(pos: number): Point {
      while (rowIndex + 1 < para.length && para[rowIndex + 1]!.startOffset <= pos) {
        rowIndex++;
        column = cells = 0;
      }
      const {info, startOffset, joinerLen, y} = para[rowIndex]!;
      const local = pos - startOffset - joinerLen;
      while (column < local) cells += fastCharWidth(info.body.charCodeAt(column++));
      return {x: info.prefix + info.shift + cells, y};
    }
    for (
      let pos = paraLower.indexOf(needle);
      pos >= 0;
      pos = paraLower.indexOf(needle, pos + needle.length)
    ) {
      matches.push({start: pointAt(pos), end: pointAt(pos + needle.length - 1)});
    }
  }

  function flush() {
    if (!para.length) return;
    if (paraLower.includes(needle)) {
      if (paraFast) {
        flushFast();
      } else {
        const cells: Point[] = [];
        let haystack = '';
        for (let idx = 0; idx < para.length; idx++) {
          const {row, y, info} = para[idx]!;
          let x = info.prefix + info.shift;
          if (row.joiner && haystack) {
            haystack += row.joiner;
            for (let i = 0; i < row.joiner.length; i++) cells.push({x, y});
          }
          for (const {segment} of segments.segment(info.body)) {
            const token = segment.toLowerCase();
            haystack += token;
            for (let i = 0; i < token.length; i++) cells.push({x, y});
            x += widthOf(segment);
          }
        }
        for (
          let pos = haystack.indexOf(needle);
          pos >= 0;
          pos = haystack.indexOf(needle, pos + needle.length)
        ) {
          matches.push({start: cells[pos]!, end: cells[pos + needle.length - 1]!});
        }
      }
    }
    para.length = 0;
    paraLower = '';
    paraFast = true;
  }

  for (let y = 0; y < rows.length; y++) {
    const row = rows[y]!;
    if (row.anchor !== anchor || row.continued === false || !isSearchable(row)) {
      flush();
      anchor = row.anchor;
    }
    if (!isSearchable(row)) continue;
    const info = rowSearchInfo(row, width);
    const startOffset = paraLower.length;
    let joinerLen = 0;
    if (row.joiner && paraLower) {
      const lowerJoiner = row.joiner.toLowerCase();
      if (lowerJoiner.length !== row.joiner.length) paraFast = false;
      paraLower += lowerJoiner;
      joinerLen = lowerJoiner.length;
    }
    if (!info.fast) paraFast = false;
    paraLower += info.lower;
    para.push({row, y, info, startOffset, joinerLen});
  }
  flush();
  return matches;
}

export type ModalDragRect = {x: number; y: number; width: number; height: number};

// Map screen coordinates inside a modal text pane into a display-column endpoint.
export function modalTextEndpoint(
  lines: readonly string[],
  rect: ModalDragRect,
  scroll: number,
  screenX: number,
  screenY: number,
  clampOutside = false,
): Point | undefined {
  if (rect.width <= 0 || rect.height <= 0 || !lines.length) return undefined;
  const inside =
    screenX >= rect.x && screenX < rect.x + rect.width && screenY >= rect.y && screenY < rect.y + rect.height;
  if (!inside && !clampOutside) return undefined;
  const cx = Math.max(rect.x, Math.min(screenX, rect.x + rect.width - 1));
  const cy = Math.max(rect.y, Math.min(screenY, rect.y + rect.height - 1));
  const lineIdx = Math.max(0, Math.min(scroll + (cy - rect.y), lines.length - 1));
  const lineW = widthOf(lines[lineIdx] ?? '');
  return {x: Math.min(cx - rect.x, lineW), y: lineIdx};
}

export function modalLineHighlight(line: string, lineIndex: number, span?: Range): Slice | undefined {
  if (!span || lineIndex < span.start.y || lineIndex > span.end.y || !line) return undefined;
  const plain = cleanText(line).replace(/\u00a0/g, ' ');
  const from = lineIndex === span.start.y ? span.start.x : 0;
  const to = lineIndex === span.end.y ? span.end.x : widthOf(plain);
  let column = 0;
  let start = plain.length;
  let end = 0;
  for (const {segment, index: offset} of segments.segment(plain)) {
    if (column > to) break;
    column += widthOf(segment);
    if (column <= from) continue;
    start = Math.min(start, offset);
    end = offset + segment.length;
  }
  if (start >= end) return undefined;
  return {before: plain.slice(0, start), selected: plain.slice(start, end), after: plain.slice(end)};
}

export function modalSelectedText(lines: readonly string[], span: Range): string {
  const parts: string[] = [];
  const lo = Math.max(0, span.start.y);
  const hi = Math.min(span.end.y, lines.length - 1);
  for (let i = lo; i <= hi; i++) {
    const slice = modalLineHighlight(lines[i] ?? '', i, span);
    if (slice) parts.push(slice.selected);
    else if (i > lo && i < hi) parts.push('');
  }
  return parts.join('\n').replace(/^\n+|\n+$/g, '');
}
