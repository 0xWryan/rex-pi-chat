import type {Key} from 'ink';

import {cleanText, widthOf} from './text.js';

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
export type Draft = {text: string; cursor: number; fold?: {start: number; end: number}};
type VisualLine = {text: string; start: number; end: number};

export function draft(text = ''): Draft {
  const clean = cleanText(text);
  return {text: clean, cursor: clean.length};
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

// Only replace the trigger through the cursor. Preserve the rest of the draft
// and shift a collapsed paste if it sits after the edit.
export function replaceSlash(value: Draft, start: number, replacement: string): Draft {
  const {text, cursor, fold} = value;
  const delta = replacement.length - (cursor - start);
  return {
    text: text.slice(0, start) + replacement + text.slice(cursor),
    cursor: cursor + delta,
    fold: fold && cursor <= fold.start ? {start: fold.start + delta, end: fold.end + delta} : fold,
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
    fold: value.fold && value.cursor <= value.fold.start
      ? {start: value.fold.start + text.length, end: value.fold.end + text.length} : value.fold,
  };
}

function lines(text: string, width: number): VisualLine[] {
  const result: VisualLine[] = [];
  let start = 0;
  let used = 0;
  for (const {segment, index} of segmenter.segment(text)) {
    if (segment === '\n') {
      result.push({start, end: index, text: text.slice(start, index)});
      start = index + 1;
      used = 0;
      continue;
    }
    const cells = widthOf(segment);
    if (used + cells > width && index > start) {
      result.push({start, end: index, text: text.slice(start, index)});
      start = index;
      used = 0;
    }
    used += cells;
  }
  result.push({start, end: text.length, text: text.slice(start)});
  return result;
}

function columnIndex(line: VisualLine, column: number): number {
  let used = 0;
  for (const {segment, index} of segmenter.segment(line.text)) {
    used += widthOf(segment);
    if (used > column) return line.start + index;
  }
  return line.end;
}

export function editorView(value: Draft, width: number, height: number): {
  lineCount: number; rows: string[]; cursor: {x: number; y: number}; clicked(x: number, y: number): Draft;
} {
  if (value.fold) {
    const {start, end} = value.fold;
    const count = value.text.slice(start, end).split('\n').length;
    const label = '[Pasted · ' + count + ' lines]';
    const view = editorView({
      text: value.text.slice(0, start) + label + value.text.slice(end),
      cursor: value.cursor <= start ? value.cursor : value.cursor - end + start + label.length,
    }, width, height);
    return {...view, clicked(x: number, y: number) {
      const pos = view.clicked(x,y).cursor;
      if (pos >= start && pos < start + label.length) return {text: value.text, cursor: start};
      return {...value, cursor: pos < start ? pos : pos - label.length + end - start};
    }};
  }
  const visual = lines(value.text, width);
  const active = Math.max(0, visual.findLastIndex(line => line.start <= value.cursor));
  const line = visual[active]!;
  const top = Math.max(0, active - height + 1);
  const column = Math.min(width - 1, widthOf(value.text.slice(line.start, value.cursor)));
  return {
    lineCount: visual.length,
    rows: visual.slice(top, top + height).map(line => line.text),
    cursor: {x: column, y: active - top},
    clicked(x: number, y: number): Draft {
      const target = visual[top + y] ?? visual.at(-1)!;
      return {...value, cursor: columnIndex(target, x)};
    },
  };
}

export function edit(value: Draft, input: string, key: Key, width: number): Draft {
  const {text, cursor} = value;
  if (key.return) return key.shift || key.meta ? insert(value, '\n') : value;
  const fold = value.fold;
  if (fold && cursor === fold.end && key.leftArrow) return {...value, cursor: fold.start};
  if (fold && cursor === fold.start && key.rightArrow) return {...value, cursor: fold.end};
  if (fold && ((cursor === fold.end && key.backspace) || (cursor === fold.start && key.delete))) {
    return {text: text.slice(0, fold.start) + text.slice(fold.end), cursor: fold.start};
  }
  const before = segmenter.segment(text).containing(cursor - 1)?.index ?? 0;
  const after = segmenter.segment(text).containing(cursor);
  const next = after ? after.index + after.segment.length : text.length;
  if (key.leftArrow) return {...value, cursor: before};
  if (key.rightArrow) return {...value, cursor: next};
  if (key.backspace) return {text: text.slice(0, before) + text.slice(cursor), cursor: before};
  if (key.delete) return {text: text.slice(0, cursor) + text.slice(next), cursor};
  if (key.home || key.end || key.upArrow || key.downArrow || key.ctrl) {
    if (fold) return edit({text, cursor}, input, key, width);
    const visual = lines(text, width);
    const index = Math.max(0, visual.findLastIndex(line => line.start <= cursor));
    const line = visual[index]!;
    if (key.home || (key.ctrl && input === 'a')) return {...value, cursor: line.start};
    if (key.end || (key.ctrl && input === 'e')) return {...value, cursor: line.end};
    if (key.ctrl && input === 'u') return {text: text.slice(0, line.start) + text.slice(cursor), cursor: line.start};
    if (key.upArrow || key.downArrow) {
      const target = visual[index + (key.upArrow ? -1 : 1)];
      if (target) return {...value, cursor: columnIndex(target, widthOf(text.slice(line.start, cursor)))};
    }
    return value;
  }
  if (!input || key.meta || key.super || key.tab || key.escape || key.pageUp || key.pageDown) return value;
  return insert(value, input);
}
