import {tr} from './locale.js';
import type {Key} from 'ink';

import {cleanText, fastCharWidth, widthOf} from './text.js';

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const wordSegmenter = new Intl.Segmenter(undefined, {granularity: 'word'});

export type Fold = {start: number; end: number};
export type CursorAffinity = 'before' | 'after';
export type Draft = {
  anchor?: number;
  selectionTop?: number;
  text: string;
  cursor: number;
  affinity?: CursorAffinity;
  fold?: Fold;
  folds?: Fold[];
};
type VisualLine = {text: string; start: number; end: number; softWrap: boolean};

export function draft(text = ''): Draft {
  const clean = cleanText(text);
  return {text: clean, cursor: clean.length};
}

export function allFolds(value: Pick<Draft, 'fold' | 'folds'>): Fold[] {
  if (value.folds?.length) return value.folds;
  return value.fold ? [value.fold] : [];
}

function withFolds(base: {text: string; cursor: number; affinity?: CursorAffinity}, folds: Fold[]): Draft {
  const valid = folds.filter((f) => f.end > f.start).sort((a, b) => a.start - b.start);
  const out: Draft = {text: base.text, cursor: base.cursor};
  if (base.affinity) out.affinity = base.affinity;
  if (valid.length === 1) {
    out.fold = valid[0];
  } else if (valid.length > 1) {
    out.fold = valid[0];
    out.folds = valid;
  }
  return out;
}

function adjustFolds(folds: Fold[], editStart: number, editEnd: number, insertLen: number): Fold[] {
  if (!folds.length) return [];
  const delta = insertLen - (editEnd - editStart);
  const next: Fold[] = [];
  for (const fold of folds) {
    if (editEnd <= fold.start) next.push({start: fold.start + delta, end: fold.end + delta});
    else if (editStart >= fold.end) next.push(fold);
    // Any edit strictly overlapping a fold expands (removes) only that fold.
  }
  return next;
}

function foldLabel(text: string, fold: Fold): string {
  let count = 1;
  for (
    let pos = text.indexOf('\n', fold.start);
    pos >= 0 && pos < fold.end;
    pos = text.indexOf('\n', pos + 1)
  )
    count++;
  return tr('[已粘贴 · ' + count + ' 行]', '[Pasted · ' + count + (count === 1 ? ' line]' : ' lines]'));
}

export function adjacentFold(value: Draft) {
  return allFolds(value).find((f) => f.end === value.cursor || f.start === value.cursor);
}
export function expandFold(value: Draft) {
  const target = adjacentFold(value);
  if (!target) return value;
  return withFolds(
    {text: value.text, cursor: target.start},
    allFolds(value).filter((f) => f !== target),
  );
}

type FoldedChip = {origStart: number; origEnd: number; viewStart: number; viewEnd: number; label: string};

function toFoldedView(value: Draft): {text: string; cursor: number; chips: FoldedChip[]} {
  const folds = allFolds(value);
  let text = '';
  let origPos = 0;
  let cursor = value.cursor;
  let cursorMapped = false;
  const chips: FoldedChip[] = [];

  for (const fold of folds) {
    if (fold.start < origPos || fold.end > value.text.length) continue;
    const before = value.text.slice(origPos, fold.start);
    if (!cursorMapped && value.cursor <= fold.start) {
      cursor = text.length + (value.cursor - origPos);
      cursorMapped = true;
    }
    text += before;
    const viewStart = text.length;
    const label = foldLabel(value.text, fold);
    text += label;
    const viewEnd = text.length;
    chips.push({origStart: fold.start, origEnd: fold.end, viewStart, viewEnd, label});
    if (!cursorMapped && value.cursor < fold.end) {
      cursor = viewStart;
      cursorMapped = true;
    }
    origPos = fold.end;
  }
  if (!cursorMapped) cursor = text.length + (value.cursor - origPos);
  text += value.text.slice(origPos);
  return {text, cursor, chips};
}

function fromFoldedCursor(pos: number, chips: FoldedChip[], preferEnd = false): number {
  let delta = 0;
  for (const chip of chips) {
    if (pos <= chip.viewStart) return pos + delta;
    if (pos < chip.viewEnd) return preferEnd ? chip.origEnd : chip.origStart;
    delta += chip.origEnd - chip.origStart - (chip.viewEnd - chip.viewStart);
  }
  return pos + delta;
}

function isInsideAnyFold(folds: Fold[], index: number): boolean {
  for (const fold of folds) {
    if (index >= fold.start && index < fold.end) return true;
  }
  return false;
}

// A slash may follow Chinese prose directly. Keep shell input, URLs and path
// components such as src/app and @docs/说明 out of command completion.
export function slashAtCursor(value: Draft) {
  if (value.anchor !== undefined) return;
  const {text, cursor} = value;
  if (!cursor || text.trimStart().startsWith('!')) return;
  const start = text.lastIndexOf('/', cursor - 1);
  if (start < 0 || isInsideAnyFold(allFolds(value), start)) return;
  const query = text.slice(start, cursor);
  if (/\s/.test(query)) return;
  if (start > 0 && !/\s/.test(text[start - 1]!)) {
    const before = text.slice(0, start);
    if (!/[\p{Script=Han}，。！？、；：（）]$/u.test(before)) return;
    if (/[/\\@][^\s/\\@]*$/u.test(before)) return;
  }
  return {start, prefix: query.toLowerCase()};
}

// Inline @file mention trigger: active after start-of-input, whitespace, or Chinese prose/punctuation.
// Ignores email-like tokens such as user@example.com and shell commands starting with '!'.
export function mentionAtCursor(value: Draft): {start: number; query: string} | undefined {
  if (value.anchor !== undefined) return;
  const {text, cursor} = value;
  if (!cursor || text.trimStart().startsWith('!')) return;
  const start = text.lastIndexOf('@', cursor - 1);
  if (start < 0 || isInsideAnyFold(allFolds(value), start)) return;
  const query = text.slice(start + 1, cursor);
  if (/\s/.test(query)) return;
  if (start > 0 && !/\s/.test(text[start - 1]!)) {
    const before = text.slice(0, start);
    if (!/[\p{Script=Han}，。！？、；：（）]$/u.test(before)) return;
  }
  return {start, query};
}

// Only replace the trigger through the cursor. Preserve the rest of the draft
// and shift any collapsed pastes sitting after the edit.
export function replaceSlash(value: Draft, start: number, replacement: string): Draft {
  const {text, cursor} = value;
  const delta = replacement.length - (cursor - start);
  return withFolds(
    {text: text.slice(0, start) + replacement + text.slice(cursor), cursor: cursor + delta},
    adjustFolds(allFolds(value), start, cursor, replacement.length),
  );
}

export function pasteDraft(value: Draft, incoming: string): Draft {
  const start = Math.min(value.cursor, value.anchor ?? value.cursor);
  const next = insert(value, incoming);
  const pasted = next.text.slice(start, next.cursor);
  if (pasted.length > 1200 || pasted.split('\n').length > 12) {
    const folds = [...allFolds(next), {start, end: next.cursor}];
    return withFolds({text: next.text, cursor: next.cursor}, folds);
  }
  return next;
}

export function insert(value: Draft, incoming: string): Draft {
  const text = cleanText(incoming);
  const {start, end} = selectionRange(value);
  return withFolds(
    {text: value.text.slice(0, start) + text + value.text.slice(end), cursor: start + text.length},
    adjustFolds(allFolds(value), start, end, text.length),
  );
}

export function selectionRange({cursor, anchor = cursor}: Draft) {
  return {start: Math.min(anchor, cursor), end: Math.max(anchor, cursor)};
}

export function selectAll(value: Draft): Draft {
  return value.text ? {...moveCursor(value, value.text.length), anchor: 0} : value;
}

export function prependDraft(value: Draft, prefix: string): Draft {
  return insert(moveCursor(value, 0), prefix);
}

function isFastEditorSlice(text: string, offset: number): boolean {
  for (let i = offset; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) continue;
    if (fastCharWidth(code) < 0) return false;
  }
  return true;
}

function lines(text: string, width: number, prefix: VisualLine[] = []): VisualLine[] {
  const limit = Math.max(1, width);
  const result = prefix;
  const last = prefix.at(-1);
  const offset = last ? last.end + Number(!last.softWrap) : 0;
  let start = offset;
  let used = 0;
  if (isFastEditorSlice(text, offset)) {
    const len = text.length;
    for (let index = offset; index < len; index++) {
      const code = text.charCodeAt(index);
      if (code === 0x0a) {
        result.push({start, end: index, text: text.slice(start, index), softWrap: false});
        start = index + 1;
        used = 0;
        continue;
      }
      const cells = fastCharWidth(code);
      if (used + cells > limit && index > start) {
        result.push({start, end: index, text: text.slice(start, index), softWrap: true});
        start = index;
        used = 0;
      }
      used += cells;
    }
    result.push({start, end: len, text: text.slice(start), softWrap: false});
    return result;
  }
  for (const {segment, index: local} of segmenter.segment(text.slice(offset))) {
    const index = offset + local;
    if (segment === '\n') {
      result.push({start, end: index, text: text.slice(start, index), softWrap: false});
      start = index + 1;
      used = 0;
      continue;
    }
    const cells = widthOf(segment);
    if (used + cells > limit && index > start) {
      result.push({start, end: index, text: text.slice(start, index), softWrap: true});
      start = index;
      used = 0;
    }
    used += cells;
  }
  result.push({start, end: text.length, text: text.slice(start), softWrap: false});
  return result;
}

type LinesCacheEntry = {text: string; width: number; visual: VisualLine[]};
const recentLinesCache: LinesCacheEntry[] = [];

function cachedLines(text: string, width: number): VisualLine[] {
  for (let i = recentLinesCache.length - 1; i >= 0; i--) {
    const entry = recentLinesCache[i]!;
    if (entry.width === width && entry.text === text) return entry.visual;
  }
  const visual = lines(text, width);
  if (recentLinesCache.length >= 2) recentLinesCache.shift();
  recentLinesCache.push({text, width, visual});
  return visual;
}

function storeLinesCache(text: string, width: number, visual: VisualLine[]): void {
  for (let i = recentLinesCache.length - 1; i >= 0; i--) {
    const entry = recentLinesCache[i]!;
    if (entry.width === width && entry.text === text) {
      entry.visual = visual;
      return;
    }
  }
  if (recentLinesCache.length >= 2) recentLinesCache.shift();
  recentLinesCache.push({text, width, visual});
}

function activeLineIndex(visual: VisualLine[], cursor: number, affinity?: CursorAffinity): number {
  let active = Math.max(
    0,
    visual.findLastIndex((line) => line.start <= cursor),
  );
  if (
    affinity === 'before' &&
    active > 0 &&
    visual[active]!.start === cursor &&
    visual[active - 1]!.softWrap
  ) {
    active -= 1;
  }
  return active;
}

function lineEndTarget(line: VisualLine): {cursor: number; affinity?: CursorAffinity} {
  return line.softWrap ? {cursor: line.end, affinity: 'before'} : {cursor: line.end};
}

function columnTarget(line: VisualLine, column: number): {cursor: number; affinity?: CursorAffinity} {
  let used = 0;
  for (const {segment, index} of segmenter.segment(line.text)) {
    const pos = line.start + index;
    used += widthOf(segment);
    if (used > column) return {cursor: pos};
  }
  return lineEndTarget(line);
}

const MAX_WORD_SCAN = 2048;

// Prefer code identifiers and path-like tokens, then use locale word boundaries.
export function wordBounds(text: string, index: number, line = false): Fold {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  const stop = text.indexOf('\n', index);
  const lineEnd = stop < 0 ? text.length : stop;
  if (line || index >= lineEnd) return {start: line ? lineStart : index, end: lineEnd};
  // Bound scanning on huge single-line pastes while preserving token boundaries near the cursor.
  let start = lineStart;
  let end = lineEnd;
  if (lineEnd - lineStart > MAX_WORD_SCAN * 2) {
    start = Math.max(lineStart, index - MAX_WORD_SCAN);
    end = Math.min(lineEnd, index + MAX_WORD_SCAN);
    if (start > lineStart) {
      const ws = text.indexOf(' ', start);
      if (ws >= 0 && ws < index) start = ws + 1;
    }
    if (end < lineEnd) {
      const ws = text.lastIndexOf(' ', end);
      if (ws > index) end = ws;
    }
  }
  const body = text.slice(start, end);
  for (const m of body.matchAll(
    /https?:\/\/[^\s<>"'，。；！？]+|(?:[~.]{0,2}\/|@)?[\w$-]+(?:[./-][\w$-]+)*(?::\d+(?:[-:]\d+)?)?/gu,
  )) {
    const left = start + m.index;
    const right = left + m[0].replace(/[.,;)]+$/, '').length;
    if (left <= index && index < right) return {start: left, end: right};
  }
  const token = wordSegmenter.segment(body).containing(index - start);
  return token
    ? {start: start + token.index, end: start + token.index + token.segment.length}
    : {start: index, end: index};
}

function wordBefore(text: string, cursor: number): number {
  if (cursor <= 0) return 0;
  let end = cursor;
  while (end > 0 && /\s/u.test(text[end - 1]!)) end--;
  if (end <= 0) return 0;
  const nl = text.lastIndexOf('\n', end - 1);
  const winStart = Math.max(nl >= 0 ? nl + 1 : 0, end - MAX_WORD_SCAN);
  const slice = text.slice(winStart, end);
  const segs = [...wordSegmenter.segment(slice)];
  let i = segs.length - 1;
  while (i >= 0 && /^\s+$/u.test(segs[i]!.segment)) i--;
  if (i < 0) return winStart;
  if (segs[i]!.isWordLike) return winStart + segs[i]!.index;
  const punctEnd = i;
  while (i >= 0 && !segs[i]!.isWordLike && !/^\s+$/u.test(segs[i]!.segment)) i--;
  if (i >= 0 && segs[i]!.isWordLike) return winStart + segs[i]!.index;
  return winStart + (segs[Math.max(0, i + 1)]?.index ?? segs[punctEnd]!.index);
}

function wordAfter(text: string, cursor: number): number {
  const len = text.length;
  if (cursor >= len) return len;
  let start = cursor;
  while (start < len && /\s/u.test(text[start]!)) start++;
  if (start >= len) return len;
  const nl = text.indexOf('\n', start);
  const winEnd = Math.min(nl >= 0 ? nl : len, start + MAX_WORD_SCAN);
  const slice = text.slice(start, winEnd);
  const segs = [...wordSegmenter.segment(slice)];
  let i = 0;
  while (i < segs.length && /^\s+$/u.test(segs[i]!.segment)) i++;
  if (i >= segs.length) return winEnd;
  if (segs[i]!.isWordLike) return start + segs[i]!.index + segs[i]!.segment.length;
  while (i < segs.length && !segs[i]!.isWordLike && !/^\s+$/u.test(segs[i]!.segment)) i++;
  if (i < segs.length && segs[i]!.isWordLike) return start + segs[i]!.index + segs[i]!.segment.length;
  const prev = segs[i - 1]!;
  return start + prev.index + prev.segment.length;
}

// Retain only this composer's previous draft. Reflow the preceding row as
// well: a combining mark or deletion can change the last soft break.
export function createEditorLayout() {
  let previous: {text: string; width: number; visual: VisualLine[]} | undefined;
  return (value: Draft, width: number, height: number) => {
    if (allFolds(value).length > 0) {
      previous = undefined;
      return editorView(value, width, height);
    }
    const old = previous?.width === width ? previous : undefined;
    if (old?.text === value.text) return editorView(value, width, height, old.visual);
    const unchanged = old?.visual.at(-1)?.start ?? 0;
    const prefix =
      old && old.visual.length > 2 && value.text.startsWith(old.text.slice(0, unchanged))
        ? old.visual.slice(0, -2)
        : [];
    const visual = lines(value.text, width, prefix);
    previous = {text: value.text, width, visual};
    storeLinesCache(value.text, width, visual);
    return editorView(value, width, height, visual);
  };
}

export function editorView(
  value: Draft,
  width: number,
  height: number,
  cached?: VisualLine[],
  scrollTop?: number,
): {
  top: number;
  chipRanges?: Fold[][];
  canExpand?: boolean;
  highlights?: Array<{start: number; end: number} | undefined>;
  lineCount: number;
  activeLine: number;
  rows: string[];
  cursor: {x: number; y: number};
  clicked(x: number, y: number, mode?: 'click' | 'drag'): Draft;
} {
  const folds = allFolds(value);
  if (folds.length > 0) {
    const {text, cursor, chips} = toFoldedView(value);
    const anchor =
      value.anchor === undefined ? undefined : toFoldedView({...value, cursor: value.anchor}).cursor;
    const view = editorView(
      {text, cursor, anchor, selectionTop: value.selectionTop, affinity: value.affinity},
      width,
      height,
      undefined,
      scrollTop,
    );
    return {
      ...view,
      canExpand: !!adjacentFold(value),
      chipRanges: cachedLines(text, width)
        .slice(view.top, view.top + height)
        .map((row) =>
          chips
            .filter((c) => c.viewEnd > row.start && c.viewStart < row.end)
            .map((c) => ({
              start: Math.max(0, c.viewStart - row.start),
              end: Math.min(row.end, c.viewEnd) - row.start,
            })),
        ),
      clicked(x, y, mode) {
        const hit = view.clicked(x, y);
        const pos = hit.cursor;
        const clickedChip = chips.find((chip) => pos >= chip.viewStart && pos < chip.viewEnd);
        if (clickedChip) {
          if (mode === 'drag') {
            const right =
              widthOf(clickedChip.label.slice(0, pos - clickedChip.viewStart)) * 2 >=
              widthOf(clickedChip.label);
            return moveCursor(value, right ? clickedChip.origEnd : clickedChip.origStart);
          }
          // Clicking inside a folded chip expands only that chip while keeping other folds intact.
          const remaining = folds.filter(
            (f) => f.start !== clickedChip.origStart || f.end !== clickedChip.origEnd,
          );
          return withFolds({text: value.text, cursor: clickedChip.origStart}, remaining);
        }
        return withFolds(
          {text: value.text, cursor: fromFoldedCursor(pos, chips, false), affinity: hit.affinity},
          folds,
        );
      },
    };
  }
  const visual = cached ?? cachedLines(value.text, width);
  const active = activeLineIndex(visual, value.cursor, value.affinity);
  const line = visual[active]!;
  const top =
    scrollTop === undefined
      ? Math.min(active, Math.max(0, active - height + 1, value.selectionTop ?? 0))
      : Math.max(0, Math.min(scrollTop, visual.length - height));
  const visible = visual.slice(top, top + height);
  const range = selectionRange(value);
  // Allow the cursor at column `width` when a full line ends cleanly (all callers reserve right padding).
  const column = Math.min(Math.max(0, width), widthOf(value.text.slice(line.start, value.cursor)));
  return {
    lineCount: visual.length,
    activeLine: active,
    top,
    rows: visible.map((line) => line.text),
    highlights:
      value.anchor === undefined
        ? undefined
        : visible.map((row) => {
            const start = Math.max(range.start, row.start);
            // Reserve one display cell for a selected explicit line break.
            const end = Math.min(range.end, row.end + Number(!row.softWrap));
            return start < end ? {start: start - row.start, end: end - row.start} : undefined;
          }),
    cursor: {x: column, y: active - top},
    clicked(x: number, y: number): Draft {
      const target = visual[top + y] ?? visual.at(-1)!;
      const next = columnTarget(target, x);
      return withFolds({text: value.text, cursor: next.cursor, affinity: next.affinity}, folds);
    },
  };
}

function deleteRange(value: Draft, start: number, end: number): Draft {
  if (start >= end) return value;
  return withFolds(
    {text: value.text.slice(0, start) + value.text.slice(end), cursor: start},
    adjustFolds(allFolds(value), start, end, 0),
  );
}

function moveCursor(value: Draft, cursor: number, affinity?: CursorAffinity): Draft {
  return withFolds({text: value.text, cursor, affinity}, allFolds(value));
}

export function edit(value: Draft, input: string, key: Key, width: number): Draft {
  if (value.anchor !== undefined && (key.backspace || key.delete)) return insert(value, '');
  const {text, cursor} = value;
  const folds = allFolds(value);
  if (key.meta && !key.ctrl && input.toLowerCase() === 'e' && folds.length) return expandFold(value);
  if (key.return) return key.shift || key.meta ? insert(value, '\n') : value;
  const lower = input.toLowerCase();

  // Jump to either end of a multiline draft without crossing a folded block halfway.
  if (key.meta && (key.home || key.end)) return moveCursor(value, key.home ? 0 : text.length);

  const foldEndingAt = (pos: number) => folds.find((f) => f.end === pos);
  const foldStartingAt = (pos: number) => folds.find((f) => f.start === pos);

  // Word navigation: Alt+Left/Right or Ctrl+Left/Right
  if ((key.meta || key.ctrl) && key.leftArrow) {
    const ending = foldEndingAt(cursor);
    if (ending) return moveCursor(value, ending.start);
    let target = wordBefore(text, cursor);
    for (const f of folds) {
      if (cursor > f.end && target < f.end) target = Math.max(target, f.end);
    }
    return moveCursor(value, target);
  }
  if ((key.meta || key.ctrl) && key.rightArrow) {
    const starting = foldStartingAt(cursor);
    if (starting) return moveCursor(value, starting.end);
    let target = wordAfter(text, cursor);
    for (const f of folds) {
      if (cursor < f.start && target > f.start) target = Math.min(target, f.start);
    }
    return moveCursor(value, target);
  }

  // Word deletion: Ctrl+W / Alt+Backspace (backward) and Alt/Ctrl+Delete (forward)
  if ((key.ctrl && lower === 'w') || (key.meta && key.backspace)) {
    const ending = foldEndingAt(cursor);
    if (ending) return deleteRange(value, ending.start, ending.end);
    let from = wordBefore(text, cursor);
    for (const f of folds) {
      if (cursor > f.end && from < f.end) from = Math.max(from, f.end);
    }
    return deleteRange(value, from, cursor);
  }
  if ((key.meta || key.ctrl) && key.delete) {
    const starting = foldStartingAt(cursor);
    if (starting) return deleteRange(value, starting.start, starting.end);
    let to = wordAfter(text, cursor);
    for (const f of folds) {
      if (cursor < f.start && to > f.start) to = Math.min(to, f.start);
    }
    return deleteRange(value, cursor, to);
  }

  // Fold atomic boundary traversal and deletion
  if (key.leftArrow) {
    const ending = foldEndingAt(cursor);
    if (ending) return moveCursor(value, ending.start);
  }
  if (key.rightArrow) {
    const starting = foldStartingAt(cursor);
    if (starting) return moveCursor(value, starting.end);
  }
  if (key.backspace) {
    const ending = foldEndingAt(cursor);
    if (ending) return deleteRange(value, ending.start, ending.end);
  }
  if (key.delete) {
    const starting = foldStartingAt(cursor);
    if (starting) return deleteRange(value, starting.start, starting.end);
  }

  if (key.leftArrow || key.backspace) {
    if (cursor <= 0) return value;
    const prevCode = text.charCodeAt(cursor - 1);
    const nextCode = cursor < text.length ? text.charCodeAt(cursor) : 0x20;
    const fastPrev =
      (prevCode === 0x0a || (prevCode >= 0x20 && prevCode <= 0x7e)) &&
      (nextCode === 0x0a || (nextCode >= 0x20 && nextCode <= 0x7e));
    const before = fastPrev ? cursor - 1 : (segmenter.segment(text).containing(cursor - 1)?.index ?? 0);
    return key.leftArrow ? moveCursor(value, before) : deleteRange(value, before, cursor);
  }
  if (key.rightArrow || key.delete) {
    if (cursor >= text.length) return value;
    const curCode = text.charCodeAt(cursor);
    const afterCode = cursor + 1 < text.length ? text.charCodeAt(cursor + 1) : 0x20;
    const fastNext =
      (curCode === 0x0a || (curCode >= 0x20 && curCode <= 0x7e)) &&
      (afterCode === 0x0a || (afterCode >= 0x20 && afterCode <= 0x7e));
    const next = fastNext
      ? cursor + 1
      : (() => {
          const after = segmenter.segment(text).containing(cursor);
          return after ? after.index + after.segment.length : text.length;
        })();
    return key.rightArrow ? moveCursor(value, next) : deleteRange(value, cursor, next);
  }

  if (key.home || key.end || key.upArrow || key.downArrow || key.ctrl) {
    if (key.ctrl && lower === 'k') {
      if (cursor >= text.length) return value;
      const starting = foldStartingAt(cursor);
      if (starting) return deleteRange(value, starting.start, starting.end);
      const nl = text.indexOf('\n', cursor);
      let end = nl === cursor ? cursor + 1 : nl < 0 ? text.length : nl;
      for (const f of folds) {
        if (cursor < f.start && end > f.start) end = Math.min(end, f.start);
      }
      return deleteRange(value, cursor, end);
    }
    if (folds.length > 0) {
      const folded = toFoldedView(value);
      const visual = cachedLines(folded.text, width);
      const index = activeLineIndex(visual, folded.cursor, value.affinity);
      const line = visual[index]!;
      if (key.home || (key.ctrl && lower === 'a')) {
        return moveCursor(value, fromFoldedCursor(line.start, folded.chips, false));
      }
      if (key.end || (key.ctrl && lower === 'e')) {
        const endPos = lineEndTarget(line);
        return moveCursor(value, fromFoldedCursor(endPos.cursor, folded.chips, true), endPos.affinity);
      }
      if (key.ctrl && lower === 'u') {
        let from = fromFoldedCursor(line.start, folded.chips, false);
        for (const f of folds) {
          if (cursor > f.end && from < f.end) from = Math.max(from, f.end);
        }
        return deleteRange(value, from, cursor);
      }
      if (key.upArrow || key.downArrow) {
        const target = visual[index + (key.upArrow ? -1 : 1)];
        if (target) {
          const col = widthOf(folded.text.slice(line.start, folded.cursor));
          const hit = columnTarget(target, col);
          const inside = folded.chips.find((c) => hit.cursor >= c.viewStart && hit.cursor < c.viewEnd);
          const preferEnd = inside ? hit.cursor >= inside.viewStart + inside.label.length / 2 : false;
          return moveCursor(
            value,
            fromFoldedCursor(hit.cursor, folded.chips, preferEnd),
            inside ? undefined : hit.affinity,
          );
        }
      }
      return value;
    }
    const visual = cachedLines(text, width);
    const index = activeLineIndex(visual, cursor, value.affinity);
    const line = visual[index]!;
    if (key.home || (key.ctrl && lower === 'a')) return moveCursor(value, line.start);
    if (key.end || (key.ctrl && lower === 'e')) {
      const endPos = lineEndTarget(line);
      return moveCursor(value, endPos.cursor, endPos.affinity);
    }
    if (key.ctrl && lower === 'u') return deleteRange(value, line.start, cursor);
    if (key.upArrow || key.downArrow) {
      const target = visual[index + (key.upArrow ? -1 : 1)];
      if (target) {
        const hit = columnTarget(target, widthOf(text.slice(line.start, cursor)));
        return moveCursor(value, hit.cursor, hit.affinity);
      }
    }
    return value;
  }
  if (!input || key.meta || key.super || key.tab || key.escape || key.pageUp || key.pageDown) return value;
  return insert(value, input);
}

export type DraftEditKind = 'insert' | 'delete' | 'other';
export type DraftHistory = {
  undo: Draft[];
  redo: Draft[];
  lastEditAt: number;
  lastKind?: DraftEditKind;
};

const MAX_DRAFT_HISTORY = 60;
const MAX_DRAFT_HISTORY_CHARS = 4_000_000;
const COALESCE_WINDOW_MS = 800;

function trimDraftStack(stack: Draft[]): Draft[] {
  let trimmed = stack.length > MAX_DRAFT_HISTORY ? stack.slice(stack.length - MAX_DRAFT_HISTORY) : stack;
  let total = 0;
  for (const item of trimmed) total += item.text.length;
  let drop = 0;
  while (trimmed.length - drop > 1 && total > MAX_DRAFT_HISTORY_CHARS) {
    total -= trimmed[drop]!.text.length;
    drop++;
  }
  return drop ? trimmed.slice(drop) : trimmed;
}

export function createDraftHistory(): DraftHistory {
  return {undo: [], redo: [], lastEditAt: 0};
}

export function recordDraftChange(
  history: DraftHistory,
  before: Draft,
  after: Draft,
  kind: DraftEditKind = 'other',
  now = Date.now(),
): DraftHistory {
  if (before.text === after.text && allFolds(before).length === allFolds(after).length) return history;
  const coalescable =
    (kind === 'insert' || kind === 'delete') &&
    history.lastKind === kind &&
    history.undo.length > 0 &&
    now - history.lastEditAt <= COALESCE_WINDOW_MS &&
    Math.abs(after.text.length - before.text.length) <= 2;
  if (coalescable) {
    return {undo: history.undo, redo: [], lastEditAt: now, lastKind: kind};
  }
  const nextUndo = trimDraftStack([...history.undo, before]);
  return {undo: nextUndo, redo: [], lastEditAt: now, lastKind: kind};
}

export function undoDraft(
  history: DraftHistory,
  current: Draft,
): {history: DraftHistory; draft: Draft} | undefined {
  if (!history.undo.length) return undefined;
  const prev = history.undo.at(-1)!;
  return {
    draft: prev,
    history: {
      undo: history.undo.slice(0, -1),
      redo: trimDraftStack([...history.redo, current]),
      lastEditAt: 0,
      lastKind: undefined,
    },
  };
}

export function redoDraft(
  history: DraftHistory,
  current: Draft,
): {history: DraftHistory; draft: Draft} | undefined {
  if (!history.redo.length) return undefined;
  const next = history.redo.at(-1)!;
  return {
    draft: next,
    history: {
      undo: trimDraftStack([...history.undo, current]),
      redo: history.redo.slice(0, -1),
      lastEditAt: 0,
      lastKind: undefined,
    },
  };
}

export function stashDraft(
  current: Draft,
  stashed: Draft | undefined,
): {current: Draft; stashed: Draft | undefined; action: 'stashed' | 'restored' | 'swapped' | 'empty'} {
  const hasCurrent = current.text.length > 0;
  const hasStashed = Boolean(stashed && stashed.text.length > 0);
  if (!hasCurrent && !hasStashed) return {current, stashed: undefined, action: 'empty'};
  if (hasCurrent && !hasStashed) return {current: draft(), stashed: current, action: 'stashed'};
  if (!hasCurrent && hasStashed) return {current: stashed!, stashed: undefined, action: 'restored'};
  return {current: stashed!, stashed: current, action: 'swapped'};
}
