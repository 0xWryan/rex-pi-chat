import type {Point} from './pointer.js';
import type {ChatRow} from './views.js';
import {cleanText, clip, fastCharWidth, widthOf} from './text.js';

const segments = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

export type Range = {start: Point; end: Point};
type Slice = {before: string; selected: string; after: string};

export function range(a: Point, b: Point): Range {
  return a.y < b.y || (a.y === b.y && a.x <= b.x) ? {start: a, end: b} : {start: b, end: a};
}

function rowDisplayGeometry(row: ChatRow, width: number) {
  const prefix = row.bubble ? 4 : row.codeLine !== undefined ? 1 : row.marker ? 3 : 0;
  const suffix = row.codeLine !== undefined ? 1 : row.status ? widthOf(row.status.text) + 4 : 0;
  const budget = row.bubble?.textWidth ?? Math.max(1, width - prefix - suffix);
  const shift = row.codeLine !== undefined ? 2 : row.indent ?? 0;
  return {prefix, budget, shift};
}

// Both endpoints are terminal cells. Include a whole grapheme even on its trailing cell.
export function lineSelection(row: ChatRow, index: number, width: number, span?: Range): Slice | undefined {
  if (!span || index < span.start.y || index > span.end.y || !row.text || row.copy || row.code || row.errorAction || row.skipSelection) return;
  const {prefix, budget, shift} = rowDisplayGeometry(row, width);
  const line = cleanText(clip(row.text, budget)).replace(/\u00a0/g, ' ');
  const body = row.codeLine !== undefined
    ? cleanText(clip(row.codeLine, Math.max(1, budget - 2))).replace(/\u00a0/g, ' ')
    : line.slice(shift);
  let column = prefix + shift;
  const from = index === span.start.y ? span.start.x : 0;
  const to = index === span.end.y ? span.end.x : width;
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
  return {before: line.slice(0, shift + start), selected: body.slice(start, end), after: line.slice(shift + end)};
}

export function selectedText(rows: ChatRow[], width: number, span: Range): string {
  const fragments: string[] = [];
  for (let i = Math.max(0, span.start.y); i <= Math.min(span.end.y, rows.length - 1); i++) {
    const row = rows[i]!;
    const part = lineSelection(row, i, width, span);
    if (part && row.continued && fragments.length) fragments[fragments.length - 1] += (row.joiner ?? '') + part.selected;
    else if (part) fragments.push(part.selected);
    else if (!row.skipSelection && (row.codeLine === '' || !row.text)) fragments.push('');
  }
  return fragments.join('\n').replace(/^\n+|\n+$/g, '');
}

type SearchRowCache = {width: number; prefix: number; shift: number; body: string; lower: string; fast: boolean};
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
  const body = row.codeLine !== undefined
    ? cleanText(clip(row.codeLine, Math.max(1, budget - 2))).replace(/\u00a0/g, ' ')
    : cleanText(clip(row.text, budget)).slice(shift).replace(/\u00a0/g, ' ');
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
  const isSearchable = (row?: ChatRow) => Boolean(row && row.text && !row.copy && !row.code && !row.skipSelection && !row.errorAction);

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
    for (let pos = paraLower.indexOf(needle); pos >= 0; pos = paraLower.indexOf(needle, pos + needle.length)) {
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
        for (let pos = haystack.indexOf(needle); pos >= 0; pos = haystack.indexOf(needle, pos + needle.length)) {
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
