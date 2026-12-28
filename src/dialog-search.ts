import type {Choice} from './panels.js';
import {widthOf} from './text.js';

export type Hit = {start: number; end: number};
export function fuzzyMatch(text: string, query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return;
  const value = text.toLowerCase();
  const start = value.indexOf(q);
  if (start >= 0) {
    const exact = value.replace(/^\//, '') === q || value === q;
    const prefix = start === 0 || (start === 1 && value.startsWith('/'));
    return {
      score: (exact ? 0 : prefix ? 10 : 20) + start / (value.length + 1),
      ranges: [{start, end: start + q.length}],
    };
  }
  const ranges: Hit[] = [];
  let cursor = 0,
    boundaries = 0;
  for (const ch of q) {
    if (ch.trim() === '') continue;
    const pos = value.indexOf(ch, cursor);
    if (pos < 0) return;
    if (!pos || /[\s/_.-]/.test(value[pos - 1]!)) boundaries++;
    cursor = pos + ch.length;
    const prev = ranges.at(-1);
    if (prev?.end === pos) prev.end = cursor;
    else ranges.push({start: pos, end: cursor});
  }
  const span = cursor - ranges[0]!.start;
  return {score: 30 + span / (span + 1) + ranges.length - boundaries * 0.5, ranges};
}
export function rankChoices(rows: Choice[], query: string, history?: Set<string>) {
  const ranked: {row: Choice; score: number}[] = [];
  for (const row of rows) {
    const label = fuzzyMatch(row.label, query);
    const detail = row.detail && fuzzyMatch(row.detail, query);
    const extra =
      row.search &&
      (row.session ? row.search.toLowerCase().includes(query.toLowerCase()) : fuzzyMatch(row.search, query));
    const body = row.session && history?.has(row.session.id);
    const score = Math.min(
      label?.score ?? Infinity,
      detail ? detail.score + 12 : Infinity,
      body ? 28 : Infinity,
      extra ? 60 : Infinity,
    );
    if (Number.isFinite(score)) ranked.push({row, score});
  }
  return ranked.sort((a, b) => a.score - b.score).map((r) => r.row);
}

export function revealHit(offset: number, width: number, hit: {column: number; end: number}) {
  if (hit.column < offset || hit.end - hit.column > width) return hit.column;
  return Math.max(offset, hit.end - width);
}

export function viewerMatches(rows: Choice[], query: string) {
  const hits: {row: number; column: number; end: number}[] = [];
  if (!query) return hits;
  const needle = query.toLowerCase();
  rows.forEach(({label}, row) => {
    const text = label.toLowerCase();
    let previous = 0,
      column = 0;
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
      column += widthOf(label.slice(previous, i));
      previous = i;
      hits.push({row, column, end: column + widthOf(label.slice(i, i + needle.length))});
    }
  });
  return hits;
}
