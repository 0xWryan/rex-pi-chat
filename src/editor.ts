import type {Key} from 'ink';

import {cleanText, widthOf} from './text.js';

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const wordSegmenter = new Intl.Segmenter(undefined, {granularity: 'word'});
export type Draft = {text: string; cursor: number; fold?: {start: number; end: number}};
type VisualLine = {text: string; start: number; end: number; softWrap: boolean};

export function draft(text = ''): Draft {
  const clean = cleanText(text);
  return {text: clean, cursor: clean.length};
}

function adjustFold(fold: Draft['fold'], editStart: number, editEnd: number, insertLen: number): Draft['fold'] {
  if (!fold) return undefined;
  const delta = insertLen - (editEnd - editStart);
  if (editEnd <= fold.start) return {start: fold.start + delta, end: fold.end + delta};
  if (editStart >= fold.end) return fold;
  return undefined;
}

function foldLabel(text: string, fold: NonNullable<Draft['fold']>): string {
  const count = text.slice(fold.start, fold.end).split('\n').length;
  return '[Pasted · ' + count + ' lines]';
}

function toFoldedView(value: Draft): {
  text: string; cursor: number; start: number; end: number; label: string;
} {
  const fold = value.fold!;
  const {start, end} = fold;
  const label = foldLabel(value.text, fold);
  const cursor = value.cursor <= start
    ? value.cursor
    : value.cursor >= end
      ? value.cursor - (end - start) + label.length
      : start;
  return {
    text: value.text.slice(0, start) + label + value.text.slice(end),
    cursor,
    start,
    end,
    label,
  };
}

function fromFoldedCursor(pos: number, fold: NonNullable<Draft['fold']>, labelLen: number, preferEnd = false): number {
  if (pos <= fold.start) return pos;
  if (pos >= fold.start + labelLen) return pos - labelLen + (fold.end - fold.start);
  return preferEnd ? fold.end : fold.start;
}

// A slash may follow Chinese prose directly. Keep shell input, URLs and path
// components such as src/app and @docs/说明 out of command completion.
export function slashAtCursor({text, cursor, fold}: Draft) {
  if (!cursor || text.trimStart().startsWith('!')) return;
  const start = text.lastIndexOf('/', cursor - 1);
  if (start < 0 || (fold && start >= fold.start && start < fold.end)) return;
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
export function mentionAtCursor({text, cursor, fold}: Draft): {start: number; query: string} | undefined {
  if (!cursor || text.trimStart().startsWith('!')) return;
  const start = text.lastIndexOf('@', cursor - 1);
  if (start < 0 || (fold && start >= fold.start && start < fold.end)) return;
  const query = text.slice(start + 1, cursor);
  if (/\s/.test(query)) return;
  if (start > 0 && !/\s/.test(text[start - 1]!)) {
    const before = text.slice(0, start);
    if (!/[\p{Script=Han}，。！？、；：（）]$/u.test(before)) return;
  }
  return {start, query};
}

// Only replace the trigger through the cursor. Preserve the rest of the draft
// and shift a collapsed paste if it sits after the edit.
export function replaceSlash(value: Draft, start: number, replacement: string): Draft {
  const {text, cursor, fold} = value;
  const delta = replacement.length - (cursor - start);
  return {
    text: text.slice(0, start) + replacement + text.slice(cursor),
    cursor: cursor + delta,
    fold: adjustFold(fold, start, cursor, replacement.length),
  };
}

export function pasteDraft(value: Draft, incoming: string): Draft {
  const next = insert(value, incoming);
  const pasted = next.text.slice(value.cursor, next.cursor);
  if (pasted.length > 1200 || pasted.split('\n').length > 12) next.fold = {start: value.cursor, end: next.cursor};
  return next;
}

export function insert(value: Draft, incoming: string): Draft {
  const text = cleanText(incoming);
  return {
    text: value.text.slice(0, value.cursor) + text + value.text.slice(value.cursor),
    cursor: value.cursor + text.length,
    fold: adjustFold(value.fold, value.cursor, value.cursor, text.length),
  };
}

function lines(text: string, width: number, prefix: VisualLine[] = []): VisualLine[] {
  const limit = Math.max(1, width);
  const result = prefix;
  const last = prefix.at(-1);
  const offset = last ? last.end + Number(!last.softWrap) : 0;
  let start = offset;
  let used = 0;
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

function lastGraphemeStart(line: VisualLine): number {
  let last = line.start;
  for (const {index} of segmenter.segment(line.text)) last = line.start + index;
  return last;
}

function lineEndCursor(line: VisualLine): number {
  return line.softWrap ? lastGraphemeStart(line) : line.end;
}

function columnIndex(line: VisualLine, column: number): number {
  let used = 0;
  let last = line.start;
  for (const {segment, index} of segmenter.segment(line.text)) {
    last = line.start + index;
    used += widthOf(segment);
    if (used > column) return last;
  }
  return line.softWrap ? last : line.end;
}

function wordBefore(text: string, cursor: number): number {
  if (cursor <= 0) return 0;
  const before = text.slice(0, cursor);
  const segs = [...wordSegmenter.segment(before)];
  let i = segs.length - 1;
  while (i >= 0 && /^\s+$/u.test(segs[i]!.segment)) i--;
  if (i < 0) return 0;
  if (segs[i]!.isWordLike) return segs[i]!.index;
  const punctEnd = i;
  while (i >= 0 && !segs[i]!.isWordLike && !/^\s+$/u.test(segs[i]!.segment)) i--;
  if (i >= 0 && segs[i]!.isWordLike) return segs[i]!.index;
  return segs[Math.max(0, i + 1)]?.index ?? segs[punctEnd]!.index;
}

function wordAfter(text: string, cursor: number): number {
  if (cursor >= text.length) return text.length;
  const after = text.slice(cursor);
  const segs = [...wordSegmenter.segment(after)];
  let i = 0;
  while (i < segs.length && /^\s+$/u.test(segs[i]!.segment)) i++;
  if (i >= segs.length) return text.length;
  if (segs[i]!.isWordLike) return cursor + segs[i]!.index + segs[i]!.segment.length;
  while (i < segs.length && !segs[i]!.isWordLike && !/^\s+$/u.test(segs[i]!.segment)) i++;
  if (i < segs.length && segs[i]!.isWordLike) return cursor + segs[i]!.index + segs[i]!.segment.length;
  const prev = segs[i - 1]!;
  return cursor + prev.index + prev.segment.length;
}

// Retain only this composer's previous draft. Reflow the preceding row as
// well: a combining mark or deletion can change the last soft break.
export function createEditorLayout() {
  let previous: {text: string; width: number; visual: VisualLine[]} | undefined;
  return (value: Draft, width: number, height: number) => {
    if (value.fold) {
      previous = undefined;
      return editorView(value, width, height);
    }
    const old = previous?.width === width ? previous : undefined;
    if (old?.text === value.text) return editorView(value, width, height, old.visual);
    const unchanged = old?.visual.at(-1)?.start ?? 0;
    const prefix = old && old.visual.length > 2 && value.text.startsWith(old.text.slice(0, unchanged))
      ? old.visual.slice(0, -2) : [];
    previous = {text: value.text, width, visual: lines(value.text, width, prefix)};
    return editorView(value, width, height, previous.visual);
  };
}

export function editorView(value: Draft, width: number, height: number, cached?: VisualLine[]): {
  lineCount: number; activeLine: number; rows: string[]; cursor: {x: number; y: number}; clicked(x: number, y: number): Draft;
} {
  if (value.fold) {
    const {text, cursor, start, end, label} = toFoldedView(value);
    const view = editorView({text, cursor}, width, height);
    return {...view, clicked(x: number, y: number) {
      const pos = view.clicked(x, y).cursor;
      if (pos >= start && pos < start + label.length) return {text: value.text, cursor: start};
      return {...value, cursor: pos < start ? pos : pos - label.length + end - start};
    }};
  }
  const visual = cached ?? lines(value.text, width);
  const active = Math.max(0, visual.findLastIndex(line => line.start <= value.cursor));
  const line = visual[active]!;
  const top = Math.max(0, active - height + 1);
  const column = Math.min(Math.max(0, width - 1), widthOf(value.text.slice(line.start, value.cursor)));
  return {
    lineCount: visual.length,
    activeLine: active,
    rows: visual.slice(top, top + height).map(line => line.text),
    cursor: {x: column, y: active - top},
    clicked(x: number, y: number): Draft {
      const target = visual[top + y] ?? visual.at(-1)!;
      return {...value, cursor: columnIndex(target, x)};
    },
  };
}

function deleteRange(value: Draft, start: number, end: number): Draft {
  if (start >= end) return value;
  return {
    text: value.text.slice(0, start) + value.text.slice(end),
    cursor: start,
    fold: adjustFold(value.fold, start, end, 0),
  };
}

export function edit(value: Draft, input: string, key: Key, width: number): Draft {
  const {text, cursor, fold} = value;
  if (key.return) return key.shift || key.meta ? insert(value, '\n') : value;
  const lower = input.toLowerCase();

  // Word navigation: Alt+Left/Right or Ctrl+Left/Right
  if ((key.meta || key.ctrl) && key.leftArrow) {
    if (fold && cursor === fold.end) return {...value, cursor: fold.start};
    let target = wordBefore(text, cursor);
    if (fold && cursor > fold.end && target < fold.end) target = fold.end;
    return {...value, cursor: target};
  }
  if ((key.meta || key.ctrl) && key.rightArrow) {
    if (fold && cursor === fold.start) return {...value, cursor: fold.end};
    let target = wordAfter(text, cursor);
    if (fold && cursor < fold.start && target > fold.start) target = fold.start;
    return {...value, cursor: target};
  }

  // Word deletion: Ctrl+W / Alt+Backspace (backward) and Alt/Ctrl+Delete (forward)
  if ((key.ctrl && lower === 'w') || (key.meta && key.backspace)) {
    if (fold && cursor === fold.end) return deleteRange(value, fold.start, fold.end);
    let from = wordBefore(text, cursor);
    if (fold && cursor > fold.end && from < fold.end) from = fold.end;
    return deleteRange(value, from, cursor);
  }
  if ((key.meta || key.ctrl) && key.delete) {
    if (fold && cursor === fold.start) return deleteRange(value, fold.start, fold.end);
    let to = wordAfter(text, cursor);
    if (fold && cursor < fold.start && to > fold.start) to = fold.start;
    return deleteRange(value, cursor, to);
  }

  // Fold atomic boundary traversal and deletion
  if (fold && cursor === fold.end && key.leftArrow) return {...value, cursor: fold.start};
  if (fold && cursor === fold.start && key.rightArrow) return {...value, cursor: fold.end};
  if (fold && ((cursor === fold.end && key.backspace) || (cursor === fold.start && key.delete))) {
    return deleteRange(value, fold.start, fold.end);
  }

  if (key.leftArrow || key.backspace) {
    const before = segmenter.segment(text).containing(cursor - 1)?.index ?? 0;
    return key.leftArrow ? {...value, cursor: before} : deleteRange(value, before, cursor);
  }
  if (key.rightArrow || key.delete) {
    const after = segmenter.segment(text).containing(cursor);
    const next = after ? after.index + after.segment.length : text.length;
    return key.rightArrow ? {...value, cursor: next} : deleteRange(value, cursor, next);
  }

  if (key.home || key.end || key.upArrow || key.downArrow || key.ctrl) {
    if (key.ctrl && lower === 'k') {
      if (cursor >= text.length) return value;
      if (fold && cursor === fold.start) return deleteRange(value, fold.start, fold.end);
      const nl = text.indexOf('\n', cursor);
      let end = nl === cursor ? cursor + 1 : nl < 0 ? text.length : nl;
      if (fold && cursor < fold.start && end > fold.start) end = fold.start;
      return deleteRange(value, cursor, end);
    }
    if (fold) {
      const folded = toFoldedView(value);
      const visual = lines(folded.text, width);
      const index = Math.max(0, visual.findLastIndex(line => line.start <= folded.cursor));
      const line = visual[index]!;
      if (key.home || (key.ctrl && lower === 'a')) {
        return {...value, cursor: fromFoldedCursor(line.start, fold, folded.label.length, false)};
      }
      if (key.end || (key.ctrl && lower === 'e')) {
        return {...value, cursor: fromFoldedCursor(lineEndCursor(line), fold, folded.label.length, true)};
      }
      if (key.ctrl && lower === 'u') {
        let from = fromFoldedCursor(line.start, fold, folded.label.length, cursor >= fold.end);
        if (cursor > fold.end && from < fold.end) from = fold.end;
        return deleteRange(value, from, cursor);
      }
      if (key.upArrow || key.downArrow) {
        const target = visual[index + (key.upArrow ? -1 : 1)];
        if (target) {
          const col = widthOf(folded.text.slice(line.start, folded.cursor));
          const pos = columnIndex(target, col);
          return {...value, cursor: fromFoldedCursor(pos, fold, folded.label.length, pos >= folded.start + folded.label.length / 2)};
        }
      }
      return value;
    }
    const visual = lines(text, width);
    const index = Math.max(0, visual.findLastIndex(line => line.start <= cursor));
    const line = visual[index]!;
    if (key.home || (key.ctrl && lower === 'a')) return {...value, cursor: line.start};
    if (key.end || (key.ctrl && lower === 'e')) return {...value, cursor: lineEndCursor(line)};
    if (key.ctrl && lower === 'u') return deleteRange(value, line.start, cursor);
    if (key.upArrow || key.downArrow) {
      const target = visual[index + (key.upArrow ? -1 : 1)];
      if (target) return {...value, cursor: columnIndex(target, widthOf(text.slice(line.start, cursor)))};
    }
    return value;
  }
  if (!input || key.meta || key.super || key.tab || key.escape || key.pageUp || key.pageDown) return value;
  return insert(value, input);
}
