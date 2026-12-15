import type {Point} from './pointer.js';
import type {ChatRow} from './views.js';
import {cleanText, clip, widthOf} from './text.js';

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

// Search displayed characters, never style sequences, borders, or action captions.
export function findMatches(rows: ChatRow[], width: number, query: string): Range[] {
  const matches: Range[] = [];
  if (!query.trim()) return matches;
  const needle = query.trim().toLowerCase();
  const cells: Point[] = [];
  let haystack = '';
  let anchor: number | undefined;
  function flush() {
    for (let pos = haystack.indexOf(needle); pos >= 0; pos = haystack.indexOf(needle, pos + needle.length)) {
      matches.push({start: cells[pos]!, end: cells[pos + needle.length - 1]!});
    }
    haystack = '';
    cells.length = 0;
  }
  const isSearchable = (row?: ChatRow) => Boolean(row && row.text && !row.copy && !row.code && !row.skipSelection && !row.errorAction);
  rows.forEach((row, y) => {
    if (row.anchor !== anchor || row.continued === false || !isSearchable(row)) {
      flush();
      anchor = row.anchor;
    }
    if (!isSearchable(row)) return;
    const {prefix, budget, shift} = rowDisplayGeometry(row, width);
    const body = row.codeLine !== undefined
      ? cleanText(clip(row.codeLine, Math.max(1, budget - 2))).replace(/\u00a0/g, ' ')
      : cleanText(clip(row.text, budget)).slice(shift).replace(/\u00a0/g, ' ');
    // Skip grapheme segmentation on standalone single-row paragraphs that cannot match.
    const next = rows[y + 1];
    const standalone = !haystack && (!isSearchable(next) || next?.anchor !== anchor || next?.continued === false);
    if (standalone && !body.toLowerCase().includes(needle)) return;
    let x = prefix + shift;
    if (row.joiner && haystack) {
      haystack += row.joiner;
      for (let i = 0; i < row.joiner.length; i++) cells.push({x,y});
    }
    for (const {segment} of segments.segment(body)) {
      const token = segment.toLowerCase();
      haystack += token;
      for (let i = 0; i < token.length; i++) cells.push({x,y});
      x += widthOf(segment);
    }
  });
  flush();
  return matches;
}
