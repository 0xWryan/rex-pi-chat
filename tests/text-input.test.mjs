import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {attachment, attachmentPayload, readAttachments, recoverPrompt} from '../dist/attachments.js';
import {createEditorLayout, draft, edit, editorView, insert, pasteDraft} from '../dist/editor.js';
import {highlightCodeLine, renderDiffLines, renderHistoryMarkdown, renderMarkdown} from '../dist/markdown.js';
import {
  hasTarget,
  matchPaths,
  openProjectFile,
  projectEntries,
  projectFiles,
  targetAt,
} from '../dist/references.js';
import {MAX_OSC52_BYTES, osc52Sequence, TerminalInput} from '../dist/terminal.js';
import * as textMod from '../dist/text.js';

test('scrolling draft lines preserves the insertion point and maps clicks to visible rows', () => {
  const value = draft('aa\nbb\ncc\ndd\nee\nff');
  const view = editorView(value, 20, 3, undefined, 1);
  assert.deepEqual(view.rows, ['bb', 'cc', 'dd']);
  assert.equal(view.clicked(0, 1).cursor, 6);
  assert.equal(value.cursor, value.text.length);
  assert.equal(editorView(value, 20, 3).top, 3);
});

test('numeric prefixes do not expose a keyword or type suffix to highlighting', () => {
  const code = 'const x = 123return + 123Foo + 0XFF;';
  const styled = highlightCodeLine(code, 'ts');
  assert.equal(textMod.cleanText(styled), code);
  assert.ok(styled.endsWith(' x = 123return + 123Foo + 0XFF;'));
  for (const token of ['const', 'Foo', '123']) assert.notEqual(highlightCodeLine(token, 'ts'), token);
});

test('clip emits styles only when they affect retained text', () => {
  assert.equal(textMod.clip('abc\x1b[31mdef', 4), 'abc…');
  assert.equal(textMod.clip('abc\x1b[31m中文', 5), 'abc…');
  assert.equal(textMod.clip('a\x1b[31mbcdef', 4), 'a\x1b[31mbc\x1b[0m…');
});

test('plain and styled text use identical breaks for mixed-width paths and punctuation', () => {
  const plain = '中文（路径） src/editor.ts …… café—测试。';
  const styled = plain.replace('路径） src/editor.ts', '\x1b[31m路径） src/editor.ts\x1b[0m');
  for (let width = 3; width < 40; width++) {
    const rows = textMod.wrapRows(styled, width).map((row) => ({...row, text: textMod.cleanText(row.text)}));
    assert.deepEqual(rows, textMod.wrapRows(plain, width));
  }
});

test('incremental typing, deletion, folds and resizing match fresh grapheme layout', () => {
  const layout = createEditorLayout();
  const check = (value, width) => {
    const {clicked, ...actual} = layout(value, width, 5);
    const {clicked: freshClick, ...expected} = editorView(value, width, 5);
    assert.deepEqual(actual, expected);
    for (let y = 0; y < actual.rows.length; y++) assert.deepEqual(clicked(2, y), freshClick(2, y));
  };
  let value = draft('多行草稿\nabcdef1234567890\n中文输入框');
  for (const char of '文本👩‍💻abcdef\ne\u0301中文') {
    value = insert(value, char);
    check(value, 5);
  }
  for (let i = 0; i < 9; i++) {
    value = edit(value, '', {backspace: true}, 5);
    check(value, 5);
  }
  check(insert({...value, cursor: 1}, '开头'), 5);
  check(value, 11);
  check(pasteDraft(value, 'long\n'.repeat(80)), 11);
  check(value, 11);
});

test('cached history and streaming markdown agree on wide tables and wrapped code', () => {
  const message = {
    id: 'history',
    text:
      '| 名称 | 说明 |\n|---|---|\n| 中文 | **测试** |\n\n~~~ts\n' +
      'const x = "👩‍💻"; // 一行代码\n'.repeat(70) +
      '~~~',
  };
  for (const width of [10, 40, 88, 16]) {
    for (const expanded of [new Set(), new Set(['search:code'])]) {
      assert.deepEqual(
        renderHistoryMarkdown(message, width, expanded),
        renderMarkdown(message.text, width, message.id, expanded),
      );
    }
  }
});
import {cleanText, clip, formatDuration, parseError, widthOf, wrap} from '../dist/text.js';
import {applyScheme} from '../dist/theme.js';
import {Transcript} from '../dist/transcript.js';

test('clip handles bare ESC and non-SGR escape sequences without hanging', () => {
  assert.equal(clip('\x1b]8;;https://example.com\x07hello world\x1b]8;;\x07', 6), 'hello…');
  assert.equal(clip('\x1b[2Khello world', 6), 'hello…');
  assert.equal(clip('\x1bhello world', 6), 'hello…');
  assert.equal(clip('\x1b[31mhello world\x1b[0m', 1), '…');
  assert.equal(clip('\x1b[38;2;255;0;0m你好世界\x1b[39m', 5), '\x1b[38;2;255;0;0m你好\x1b[0m…');
});

test('cleanText normalizes standalone CR and preserves newlines in bracketed paste', () => {
  assert.equal(cleanText('line1\rline2\rline3'), 'line1\nline2\nline3');
  assert.equal(cleanText('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  const crPaste = 'row\r'.repeat(15);
  const pasted = pasteDraft(draft(''), crPaste);
  assert.equal(pasted.text, 'row\n'.repeat(15));
  assert.deepEqual(pasted.fold, {start: 0, end: pasted.text.length});
});

test('wrap tracks 16-color/dim SGR across soft wraps and keeps Unicode words intact', () => {
  const red = wrap('\x1b[31mred\x1b[39m plain text that wraps onto next line', 15);
  assert.ok(red.length >= 2);
  assert.ok(!red[1].includes('\x1b[31m'), red[1]);

  const dim = wrap('\x1b[2mdim\x1b[22m plain text that wraps onto next line', 15);
  assert.ok(dim.length >= 2);
  assert.ok(!dim[1].includes('\x1b[2m'), dim[1]);

  const combined = wrap('\x1b[1;31mbold red words wrapping across lines\x1b[0m', 16);
  assert.ok(combined.length >= 2);
  assert.ok(combined[1].includes('\x1b[1m') && combined[1].includes('\x1b[31m'), combined[1]);

  const accented = wrap('check résumé café', 10);
  assert.deepEqual(accented, ['check', 'résumé', 'café']);

  assert.equal(widthOf('hello world'), 11);
  assert.equal(widthOf('中文👩‍💻'), 6);
});

test('parseError unwraps JSON array errors, formatDuration carries rounding, and dead export is removed', () => {
  const geminiErr = JSON.stringify([
    {error: {code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED'}},
  ]);
  const parsed = parseError(geminiErr);
  assert.equal(parsed.title, '请求失败 · 429 RESOURCE_EXHAUSTED');
  assert.equal(parsed.message, 'Resource exhausted');

  assert.equal(formatDuration(59_600), '1m0s');
  assert.equal(formatDuration(119_600), '2m0s');
  assert.equal(formatDuration(9_950), '10s');
  assert.equal(formatDuration(1_500), '1.5s');
  assert.equal('shortRelativeTime' in textMod, false);
});

test('editor handles soft-wrapped End, UpArrow, click, and exposes activeLine', () => {
  const ascii = draft('abcdefgh');
  assert.equal(editorView(ascii, 4, 5).activeLine, 1);
  const upAscii = edit(ascii, '', {upArrow: true}, 4);
  assert.equal(editorView(upAscii, 4, 5).activeLine, 0);
  assert.equal(editorView(upAscii, 4, 5).cursor.y, 0);

  const row0 = {text: 'abcdefgh', cursor: 1};
  const endRow0 = edit(row0, '', {end: true}, 4);
  assert.equal(editorView(endRow0, 4, 5).activeLine, 0);
  assert.equal(endRow0.cursor, 4);
  assert.equal(endRow0.affinity, 'before');
  assert.deepEqual(editorView(endRow0, 4, 5).cursor, {x: 4, y: 0});

  const ctrlERow0 = edit(row0, 'e', {ctrl: true}, 4);
  assert.equal(editorView(ctrlERow0, 4, 5).activeLine, 0);
  assert.equal(ctrlERow0.cursor, 4);

  const cjk = draft('a中文文');
  assert.deepEqual(editorView(cjk, 4, 5).rows, ['a中', '文文']);
  const upCjk = edit(cjk, '', {upArrow: true}, 4);
  assert.equal(editorView(upCjk, 4, 5).activeLine, 0);
  assert.equal(upCjk.cursor, 2);
  assert.equal(upCjk.affinity, 'before');
  assert.deepEqual(editorView(upCjk, 4, 5).cursor, {x: 3, y: 0});

  const clickedCjk = editorView(cjk, 4, 5).clicked(3, 0);
  assert.equal(editorView(clickedCjk, 4, 5).activeLine, 0);
  assert.equal(clickedCjk.cursor, 2);
  assert.equal(clickedCjk.affinity, 'before');

  const hardBreak = {text: 'ab\ncd', cursor: 0};
  assert.equal(edit(hardBreak, '', {end: true}, 4).cursor, 2);

  // Full-line end cursor sits at column `width` (after the last char) instead of clamping onto `width - 1`,
  // and continuing to type wraps cleanly onto the next row in both fresh and incremental layouts.
  const fullLine =
    '目前的诉求是降低转人工率，下面这些场景都是转人工的场景，包括让你核实的怎么将触发追问后，工单照样触发AI';
  assert.equal(widthOf(fullLine), 102);
  const incLayout = createEditorLayout();
  const atEnd = draft(fullLine);
  assert.deepEqual(editorView(atEnd, 102, 5).cursor, {x: 102, y: 0});
  assert.deepEqual(incLayout(atEnd, 102, 5).cursor, {x: 102, y: 0});
  assert.deepEqual(editorView({text: fullLine + '\n', cursor: fullLine.length}, 102, 5).cursor, {
    x: 102,
    y: 0,
  });
  const afterAscii = insert(atEnd, '!');
  assert.deepEqual(editorView(afterAscii, 102, 5).cursor, {x: 1, y: 1});
  assert.deepEqual(incLayout(afterAscii, 102, 5).cursor, {x: 1, y: 1});
  assert.deepEqual(editorView(afterAscii, 102, 5).rows, [fullLine, '!']);
  const afterCjk = insert(atEnd, '中');
  assert.deepEqual(editorView(afterCjk, 102, 5).cursor, {x: 2, y: 1});
  assert.deepEqual(editorView(draft('中文'), 4, 5).cursor, {x: 4, y: 0});

  // activeLine stays accurate when viewport height is 1 (short pane)
  const multi = draft('line1\nline2\nline3');
  const shortView = editorView(multi, 20, 1);
  assert.equal(shortView.lineCount, 3);
  assert.equal(shortView.activeLine, 2);
  assert.equal(shortView.cursor.y, 0);
});

test('editor preserves folds across unrelated edits/nav and supports word motions/deletions', () => {
  const long = 'line\n'.repeat(15);
  let value = insert(pasteDraft(draft('ab '), long), ' cd');
  const origFold = {...value.fold};
  assert.equal(editorView(value, 60, 5).activeLine, 0);

  // Backspace after fold preserves fold
  value = edit(value, '', {backspace: true}, 60);
  assert.deepEqual(value.fold, origFold);

  // Unhandled Ctrl+D and Home/End preserve fold
  value = edit(value, 'd', {ctrl: true}, 60);
  assert.deepEqual(value.fold, origFold);
  value = edit(value, '', {home: true}, 60);
  assert.equal(value.cursor, 0);
  assert.deepEqual(value.fold, origFold);

  // Delete before fold shifts fold
  value = edit(value, '', {delete: true}, 60);
  assert.deepEqual(value.fold, {start: origFold.start - 1, end: origFold.end - 1});

  // Word nav and word deletion
  let words = draft('hello world foo/bar');
  words = edit(words, '', {leftArrow: true, meta: true}, 40);
  assert.equal(words.cursor, 16);
  words = edit(words, '', {leftArrow: true, ctrl: true}, 40);
  assert.equal(words.cursor, 12);
  words = edit(words, '', {rightArrow: true, meta: true}, 40);
  assert.equal(words.cursor, 15);
  words = edit(words, 'w', {ctrl: true}, 40);
  assert.equal(words.text, 'hello world /bar');
  assert.equal(words.cursor, 12);
  words = edit(words, '', {backspace: true, meta: true}, 40);
  assert.equal(words.text, 'hello /bar');

  // Ctrl+K kills to newline, then joins next line
  let lines = {text: 'first line\nsecond', cursor: 5};
  lines = edit(lines, 'k', {ctrl: true}, 40);
  assert.equal(lines.text, 'first\nsecond');
  lines = edit(lines, 'k', {ctrl: true}, 40);
  assert.equal(lines.text, 'firstsecond');

  // Chinese word navigation via Intl.Segmenter
  let zh = draft('中文测试 hello');
  zh = edit(zh, '', {leftArrow: true, meta: true}, 40);
  assert.equal(zh.cursor, 5);
  zh = edit(zh, '', {leftArrow: true, meta: true}, 40);
  assert.ok(zh.cursor < 5);

  // Ctrl+U after fold deletes only text after fold, preserving fold
  const afterFold = insert(pasteDraft(draft('pre '), long), 'tail');
  const clearedAfter = edit(afterFold, 'u', {ctrl: true}, 60);
  assert.deepEqual(clearedAfter.fold, afterFold.fold);
  assert.equal(clearedAfter.text, 'pre ' + long);
});

test('markdown renders block children in lists/blockquotes, preserves outer styles, decodes entities, and respects width', () => {
  // Code block + nested list inside list item keep order and code frame
  const listWithCode = '- item 1\n  - nested\n  ```js\n  const x = 1;\n  ```\n- item 2';
  const listRows = renderMarkdown(listWithCode, 60);
  const plainList = listRows.map((r) => cleanText(r.text));
  const itemIdx = plainList.findIndex((l) => l.includes('• item 1'));
  const nestedIdx = plainList.findIndex((l) => l.includes('◦ nested'));
  const codeHeaderIdx = listRows.findIndex((r) => r.code?.language === 'js');
  const codeLineIdx = listRows.findIndex((r) => r.codeLine === 'const x = 1;');
  assert.ok(itemIdx >= 0 && nestedIdx > itemIdx && codeHeaderIdx > nestedIdx && codeLineIdx > codeHeaderIdx);
  assert.ok(!plainList[itemIdx].includes('const x'));

  // Blockquote containing fenced code, nested list, and nested blockquote
  const quoteMd = '> intro\n>\n> - bullet\n>\n> > deeper\n>\n> ```ts\n> const n = 2;\n> ```';
  const quoteRows = renderMarkdown(quoteMd, 60);
  assert.ok(quoteRows.some((r) => r.marker === '│' && cleanText(r.text).includes('bullet')));
  assert.ok(quoteRows.some((r) => r.marker === '│' && cleanText(r.text).includes('│ deeper')));
  assert.ok(quoteRows.some((r) => r.code?.language === 'ts'));
  assert.ok(quoteRows.some((r) => r.codeLine === 'const n = 2;'));

  // List item containing a blockquote and a table
  const listBlocks = '- Item\n  > Quoted text\n\n  | A | B |\n  | - | - |\n  | 1 | 2 |';
  const lbPlain = renderMarkdown(listBlocks, 60).map((r) => cleanText(r.text));
  assert.ok(lbPlain.some((l) => l === '• Item'));
  assert.ok(lbPlain.some((l) => l.includes('Quoted text')));
  assert.ok(lbPlain.some((l) => /├─+┼─+┤/.test(l)));

  // Deeply nested list never overflows narrow width
  const deep =
    '- a\n  - b\n    - c\n      - d\n        - e\n          - f\n            - g\n              - hhhhhhhh';
  const deepRows = renderMarkdown(deep, 20);
  assert.ok(deepRows.every((r) => widthOf(r.text) <= 20));

  // Ordered list starting at 0
  const zeroList = renderMarkdown('0. zero\n1. one', 40).map((r) => cleanText(r.text));
  assert.deepEqual(zeroList, ['0. zero', '1. one']);

  // Entities decoded in prose/tables, preserved in code; <br> splits table cell
  const entityMd =
    'A &amp; B &lt;C&gt; &quot;D&quot; &nbsp;E and `&amp;`.\n\n| H1 | H2 |\n| --- | --- |\n| r1<br>r2 | x &amp; y |';
  const entityRows = renderMarkdown(entityMd, 60).map((r) => cleanText(r.text));
  assert.ok(entityRows[0].includes('A & B <C> "D"  E and &amp;.'));
  assert.ok(entityRows.some((r) => r.includes('r1') && r.includes('x & y')));
  assert.ok(entityRows.some((r) => r.includes('r2') && !r.includes('<br>')));

  // Nested inline style restoration
  const headingRow = renderMarkdown('## Heading **bold** rest', 60)[0];
  assert.ok(!headingRow.text.includes('\x1b[22m'), headingRow.text);

  const quoteStyleRow = renderMarkdown('> Quote *em* and **bold** rest', 60)[0];
  assert.ok(!quoteStyleRow.text.includes('\x1b[23m'), quoteStyleRow.text);
  assert.ok(!quoteStyleRow.text.includes('\x1b[39m'), quoteStyleRow.text);

  const nestedBold = renderMarkdown('**bold *italic* still bold**', 60)[0];
  assert.ok(!nestedBold.text.slice(0, -10).includes('\x1b[39m'), nestedBold.text);

  // Grok-style box table keeps short CJK columns intact alongside long path/prose columns within maxWidth.
  const wideTableMd = [
    '| 追问轮落库 | 是否算触达 | 本次结果 |',
    '| --- | --- | --- |',
    '| `failed`（无知识兜底 / `MarkFailedOnly`，IM 引导分支最常见的路径，`eino/node_summary.go:545` `markIMNoKnowledgeIfNeeded` + `service/ai_chat_bot/v3_failure_semantics.go:90`） | 否 | 同 `failed`，**再次触发 AI** |',
    '| `success` 且输出不含指路话术（IM 分支：Console 判 `need_guidance` 但精排有弱相关知识，`hasKBResults=true` 不打 `failed` 标，`node_summary.go:459`） | 是 | **直接转人工**，`manual_reason_code=user_ai_assistant_interacted`，文案「N 小时内玩家已在AI客服咨询过，转人工处理」 |',
  ].join('\n');
  const tableRows = renderMarkdown(wideTableMd, 104).map((r) => cleanText(r.text));
  assert.ok(tableRows[0].startsWith('┌') && tableRows[0].endsWith('┐'));
  assert.ok(tableRows.at(-1).startsWith('└') && tableRows.at(-1).endsWith('┘'));
  assert.ok(
    tableRows.some((l) => l.includes('│ 是否算触达 │')),
    tableRows.join('\n'),
  );
  const expectedW = widthOf(tableRows[0]);
  assert.ok(expectedW <= 104, `expected <= 104, got ${expectedW}`);
  assert.ok(
    tableRows.every((l) => widthOf(l) === expectedW),
    tableRows.map((l) => `${widthOf(l)}: ${l}`).join('\n'),
  );

  // Table alignments (left/center/right), row dividers only between body rows, and header-only tables.
  const alignedMd = [
    '| Left | Center | Right |',
    '| :--- | :----: | ----: |',
    '| a | bb | 1 |',
    '| c | d | 22 |',
  ].join('\n');
  const alignedRows = renderMarkdown(alignedMd, 60);
  const alignedPlain = alignedRows.map((r) => cleanText(r.text));
  const dividerCount = alignedPlain.filter((l) => /^├─+┼─+┼─+┤$/.test(l)).length;
  assert.equal(dividerCount, 2); // 1 after header + 1 between 2 body rows, none after last row
  assert.ok(
    alignedPlain.some((l) => l.includes('│ a    │   bb   │     1 │')),
    alignedPlain.join('\n'),
  );
  assert.ok(
    alignedRows.filter((r) => /^[┌├└]/.test(cleanText(r.text))).every((r) => r.skipSelection === true),
  );

  const headerOnlyMd = '| H1 | H2 |\n| --- | --- |';
  const headerOnlyPlain = renderMarkdown(headerOnlyMd, 40).map((r) => cleanText(r.text));
  assert.equal(headerOnlyPlain.length, 3);
  assert.ok(headerOnlyPlain[0].startsWith('┌') && headerOnlyPlain[2].startsWith('└'));
  assert.ok(!headerOnlyPlain.some((l) => l.startsWith('├')));

  // Stage-2 hard-floor allocation (minTotal > contentBudget >= hardTotal) stays aligned and within maxWidth.
  const hardFloorMd = [
    '| Supercalifragilistic | Antidisestablishmentarianism | Pneumonoultramicroscopicsilicovolcanoconiosis |',
    '| --- | --- | --- |',
    '| alpha_long_identifier | beta_long_identifier | gamma_long_identifier |',
  ].join('\n');
  const hardFloorPlain = renderMarkdown(hardFloorMd, 36).map((r) => cleanText(r.text));
  assert.ok(hardFloorPlain[0].startsWith('┌') && hardFloorPlain.at(-1).startsWith('└'));
  const hfWidth = widthOf(hardFloorPlain[0]);
  assert.ok(hfWidth <= 36, `expected <= 36, got ${hfWidth}`);
  assert.ok(
    hardFloorPlain.every((l) => widthOf(l) === hfWidth),
    hardFloorPlain.join('\n'),
  );

  // Ultra-narrow fallback (contentBudget < hardTotal) switches to stacked cards without overflowing.
  const cardPlain = renderMarkdown(hardFloorMd, 12).map((r) => cleanText(r.text));
  assert.ok(
    cardPlain.every((l) => !/[┌├└│]/.test(l)),
    cardPlain.join('\n'),
  );
  assert.ok(
    cardPlain.every((l) => widthOf(l) <= 12),
    cardPlain.map((l) => `${widthOf(l)}: ${l}`).join('\n'),
  );
  assert.ok(cardPlain.join('').includes('alpha_long_identifier'));

  // Leading/trailing non-breaking spaces from codespans or &nbsp; are measured accurately and never spuriously clipped.
  const nbspMd = '| Key | Value |\n| --- | --- |\n| ` foo ` | &nbsp;bar&nbsp; |';
  const nbspPlain = renderMarkdown(nbspMd, 60).map((r) => cleanText(r.text));
  assert.ok(
    nbspPlain.every((l) => !l.includes('…')),
    nbspPlain.join('\n'),
  );
  assert.ok(
    nbspPlain.some((l) => l.includes('foo') && l.includes('bar')),
    nbspPlain.join('\n'),
  );
  const nbspW = widthOf(nbspPlain[0]);
  assert.ok(
    nbspPlain.every((l) => widthOf(l) === nbspW),
    nbspPlain.join('\n'),
  );
});

test('highlightCodeLine scopes comment syntax per language and handles JS regex literals', () => {
  const tsDec = highlightCodeLine('for (let i = 10; i--; ) return true;', 'ts');
  assert.ok(tsDec.includes('\x1b[38;2;') && tsDec.indexOf('return') > tsDec.indexOf('--'));
  const returnIdx = tsDec.indexOf('return');
  assert.ok(tsDec.slice(returnIdx - 20, returnIdx).includes('\x1b[38;2;'));

  const rustAttr = highlightCodeLine('#[derive(Debug)] pub struct Foo {}', 'rust');
  assert.ok(rustAttr.includes('pub') && rustAttr.includes('\x1b[38;2;'));

  const jsRegex = highlightCodeLine('const re = /foo\\/\\/bar/; return 1;', 'ts');
  const retPos = jsRegex.indexOf('return');
  assert.ok(jsRegex.slice(retPos - 20, retPos).includes('\x1b[38;2;'));

  const pyComment = highlightCodeLine('x = 1 # comment', 'py');
  assert.ok(pyComment.includes('# comment\x1b[39m'));

  const sqlComment = highlightCodeLine('SELECT 1 -- note', 'sql');
  assert.ok(sqlComment.includes('-- note\x1b[39m'));
});

test('markdown streaming block cache matches fresh render across increments and theme switches', (t) => {
  t.after(() => applyScheme('dark'));
  const doc = [
    '# Overview',
    '',
    'First paragraph with **bold** and `src/app.tsx`.',
    '',
    '```ts',
    'const x = 1;',
    'const y = 2;',
    '```',
    '',
    '- Item one',
    '- Item two',
    '',
    '| A | B |',
    '| - | - |',
    '| 1 | 2 |',
    '',
    '> Final quote with *emphasis*.',
  ].join('\n');

  const id = 'stream-cache-test';
  const expanded = new Set();
  for (let cut = 10; cut <= doc.length; cut += 17) {
    const prefix = doc.slice(0, cut);
    const streamed = renderMarkdown(prefix, 48, id, expanded);
    const fresh = renderMarkdown(prefix, 48, 'fresh-' + cut, expanded).map((r) =>
      r.code ? {...r, code: {...r.code, id: r.code.id.replace('fresh-' + cut, id)}} : r,
    );
    assert.deepEqual(streamed, fresh, 'mismatch at cut ' + cut);
  }
  const darkRows = renderMarkdown(doc, 48, id, expanded);
  applyScheme('light');
  const lightRows = renderMarkdown(doc, 48, id, expanded);
  assert.notDeepEqual(lightRows, darkRows);

  // renderDiffLines optional maxLines cap
  const bigDiff = Array.from({length: 20}, (_, i) => '+ line ' + i).join('\n');
  const capped = renderDiffLines(bigDiff, 40, 5);
  assert.equal(capped.length, 6);
  assert.match(capped.at(-1).text, /已省略其余 15 行变更/);
  assert.equal(renderDiffLines(bigDiff, 40).length, 20);
});

test('transcript handles pi-ai toolcall_start ordering, empty user turns, CRLF deltas, and output capping', () => {
  const transcript = new Transcript();
  transcript.message({role: 'user', content: '   '});
  transcript.message({role: 'user', content: 'real question'});

  transcript.update({
    type: 'message_update',
    assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: 'plan\r'},
  });
  transcript.update({
    type: 'message_update',
    assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: '\nstep'},
  });
  transcript.update({
    type: 'message_update',
    assistantMessageEvent: {type: 'text_delta', contentIndex: 1, delta: 'calling tool'},
  });
  transcript.update({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 2,
      partial: {content: [{}, {}, {type: 'toolCall', id: 'tc-1', name: 'read', arguments: {path: 'a.ts'}}]},
    },
  });

  const live = transcript.snapshot();
  assert.deepEqual(
    live.map((i) => [i.kind, i.id]),
    [
      ['user', 'message-1'],
      ['thinking', 'thinking-2'],
      ['assistant', 'message-3'],
      ['tool', 'tc-1'],
    ],
  );
  assert.equal(live[1].text, 'plan\nstep');
  assert.equal(live[2].streamIndex, 0);

  transcript.message({
    role: 'assistant',
    content: [
      {type: 'thinking', thinking: 'plan\nstep'},
      {type: 'text', text: 'calling tool'},
      {type: 'toolCall', id: 'tc-1', name: 'read', arguments: {path: 'a.ts'}},
    ],
    stopReason: 'stop',
  });
  const done = transcript.snapshot();
  assert.deepEqual(
    done.map((i) => i.kind),
    ['user', 'thinking', 'assistant', 'tool'],
  );
  assert.equal(done[2].reply.turnIndex, 0);
  assert.equal(done[2].id, live[2].id);
  assert.equal(done[2].streamIndex, undefined);

  // Tool output capping and preserving args when undefined is passed
  transcript.tool('tc-1', {args: undefined, output: 'x'.repeat(200 * 1024), status: 'done'});
  const updatedTool = transcript.snapshot().find((i) => i.id === 'tc-1');
  assert.deepEqual(updatedTool.args, {path: 'a.ts'});
  assert.ok(updatedTool.output.length < 135 * 1024);
  assert.match(updatedTool.output, /输出已截断/);
});

test('TerminalInput handles fragmented Kitty F1, rejects F1 release and mouse back button, preserves order, and cleans up on throw', () => {
  const makeTerm = (throwOnDisable = false) => {
    const raw = new EventEmitter();
    raw.setRawMode = (enabled) => {
      if (!enabled && throwOnDisable) throw new Error('EIO');
      return raw;
    };
    raw.ref = raw.unref = raw.pause = () => raw;
    const input = new TerminalInput(raw);
    const log = [];
    input.listen((e) => log.push(e));
    input.on('data', (d) => log.push(d.toString()));
    input.setRawMode(true);
    return {raw, input, log};
  };

  // Function keys in SS3, xterm and Kitty formats, fragmented at every byte.
  {
    const {raw, input, log} = makeTerm();
    for (const char of '\x1bOR\x1bOS\x1b[15~\x1b[17~\x1b[18~\x1b[19~\x1b[20~\x1b[21~\x1b[57366;1:1u\x1b[57366;1:3u\x1b[57373u') {
      raw.emit('data', Buffer.from(char));
    }
    input.setRawMode(false);
    assert.deepEqual(
      log,
      [3, 4, 5, 6, 7, 8, 9, 10, 3, 10].map((number) => ({kind: 'functionKey', number})),
    );
  }

  // Split Kitty F1 across arbitrary digit boundaries
  {
    const {raw, input, log} = makeTerm();
    raw.emit('data', Buffer.from('\x1b[5'));
    raw.emit('data', Buffer.from('73'));
    raw.emit('data', Buffer.from('64;1:1u'));
    raw.emit('data', Buffer.from('\x1b[57364;1:3u')); // release: ignored
    raw.emit('data', Buffer.from('\x1b[57364;5u')); // Ctrl+F1: not help
    input.setRawMode(false);
    assert.deepEqual(
      log.filter((x) => typeof x === 'object'),
      [{kind: 'help'}],
    );
    assert.ok(log.includes('\x1b[57364;5u'));
  }

  // SGR mouse back button (128) is ignored
  {
    const {raw, input, log} = makeTerm();
    raw.emit('data', Buffer.from('\x1b[<128;10;5M\x1b[<128;10;5m'));
    input.setRawMode(false);
    assert.deepEqual(log, []);
  }

  // Same-chunk ordering: keys before click arrive before click
  {
    const {raw, input, log} = makeTerm();
    raw.emit('data', Buffer.from('abc\x1b[<0;5;5M'));
    input.setRawMode(false);
    assert.deepEqual(log, ['abc', {kind: 'click', x: 4, y: 4}]);
  }

  // Multi-chunk bracketed paste reassembly
  {
    const {raw, input, log} = makeTerm();
    const payload = 'x'.repeat(20_000);
    raw.emit('data', Buffer.from('\x1b[200~' + payload.slice(0, 10_000)));
    raw.emit('data', Buffer.from(payload.slice(10_000) + '\x1b[20'));
    raw.emit('data', Buffer.from('1~done'));
    input.setRawMode(false);
    assert.equal(log.join(''), '\x1b[200~' + payload + '\x1b[201~done');
  }

  // setRawMode(false) cleans up listeners even if terminal.setRawMode throws
  {
    const {raw, input} = makeTerm(true);
    assert.throws(() => input.setRawMode(false), /EIO/);
    assert.equal(raw.listenerCount('data'), 0);
  }

  // OSC 52 helper: standard, tmux DCS passthrough, and size cap
  assert.equal(osc52Sequence('hi', {}), '\x1b]52;c;aGk=\x1b\\');
  assert.equal(
    osc52Sequence('hi', {TMUX: '/tmp/tmux-1000/default,1,0'}),
    '\x1bPtmux;\x1b\x1b]52;c;aGk=\x07\x1b\\',
  );
  assert.equal(osc52Sequence('a'.repeat(MAX_OSC52_BYTES + 1), {}), undefined);
});

test('TerminalInput flushes bare ESC at 25ms, holds split CSIs briefly, and flushes multi-byte partials after safety timeout', async () => {
  const raw = new EventEmitter();
  raw.setRawMode = raw.ref = raw.unref = raw.pause = () => raw;
  const input = new TerminalInput(raw);
  const out = [];
  const events = [];
  input.on('data', (d) => out.push(d.toString()));
  input.listen((e) => events.push(e));
  input.setRawMode(true);

  raw.emit('data', Buffer.from('\x1b'));
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(out, ['\x1b']);

  raw.emit('data', Buffer.from('\x1b[<0;2;'));
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(out, ['\x1b']); // Did not prematurely leak 45ms split CSI
  raw.emit('data', Buffer.from('3M'));
  assert.deepEqual(events, [{kind: 'click', x: 1, y: 2}]);

  // Alt+[ or Shift+Alt+O flushes after safety timeout and does not merge into subsequent keys
  raw.emit('data', Buffer.from('\x1bO'));
  await new Promise((resolve) => setTimeout(resolve, 180));
  raw.emit('data', Buffer.from('P'));
  assert.deepEqual(events, [{kind: 'click', x: 1, y: 2}]); // Did NOT trigger F1 (\x1bOP)
  assert.deepEqual(out, ['\x1b', '\x1bO', 'P']);
  input.setRawMode(false);
});

test('attachments recover trailing text blocks, handle BOM-only files, and reject FIFOs without blocking', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-attach-'));
  t.after(() => rm(root, {recursive: true, force: true}));

  // BOM-only file rejected by attachment()
  assert.throws(() => attachment('bom.txt', Buffer.from([0xef, 0xbb, 0xbf])), /空文件/);

  // recoverPrompt parses JSON line and preserves trailing text block
  const file = attachment('note.txt', Buffer.from('hello world'));
  const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
  const img = attachment('pic.png', png);
  const {message, images} = attachmentPayload('prompt body', [file, img]);
  const recovered = recoverPrompt([
    {type: 'text', text: message},
    ...images,
    {type: 'text', text: 'trailing note'},
  ]);
  assert.equal(recovered.text, 'prompt body\n\ntrailing note');
  assert.equal(recovered.files.length, 2);
  assert.equal(recovered.files[0].image.mimeType, 'image/png');
  assert.equal(recovered.files[0].size, png.length);
  assert.equal(recovered.files[1].text, 'hello world');

  // recoverPrompt handles legacy empty-text doc without throwing
  const emptyDoc = '[Pi Chat · 文件附件]\n' + JSON.stringify([{name: 'bom.txt', content: ''}]);
  const recEmpty = recoverPrompt('hi\n\n' + emptyDoc);
  assert.equal(recEmpty.text, 'hi');
  assert.equal(recEmpty.files[0].name, 'bom.txt');
  assert.equal(recEmpty.files[0].size, 0);

  // Oversized non-image rejected before full read
  const bigTxt = join(root, 'big.txt');
  await writeFile(bigTxt, 'a'.repeat(128 * 1024 + 10));
  await assert.rejects(readAttachments([bigTxt]), /128 KiB/);

  // FIFO rejected without blocking (POSIX)
  if (process.platform !== 'win32') {
    const fifo = join(root, 'pipe.fifo');
    execFileSync('mkfifo', [fifo]);
    await assert.rejects(readAttachments([fifo]), /常规文件/);
  }
});

test('references keep special-space filenames, match empty needles, parse rich targets, and guard traversal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-refs-'));
  t.after(() => rm(root, {recursive: true, force: true}));

  const macShot = 'Screenshot 2026-12-14 at 10.00.00\u202fAM.png';
  const twoSpaces = 'my  file.ts';
  await writeFile(join(root, macShot), 'img');
  await writeFile(join(root, twoSpaces), 'code');
  await writeFile(join(root, '.hidden'), 'secret');
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist', 'bundle.js'), 'gen');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'app.tsx'), 'ok');
  await symlink(join(root, 'src', 'app.tsx'), join(root, 'link.tsx'));

  const entries = await projectEntries(root, '');
  const names = entries.map((e) => e.name);
  assert.ok(names.includes(macShot));
  assert.ok(names.includes(twoSpaces));
  assert.ok(!names.includes('.hidden'));
  assert.ok(!names.includes('link.tsx'));

  // Non-git BFS skips dist/
  const bfsFiles = await projectFiles(root, '', new AbortController().signal);
  assert.ok(bfsFiles.includes(join('src', 'app.tsx')));
  assert.ok(!bfsFiles.some((p) => p.startsWith('dist')));

  // matchPaths with empty needle and line suffix
  assert.deepEqual(matchPaths(['src/app.tsx', 'src/text.ts'], ':10'), ['src/app.tsx:10', 'src/text.ts:10']);
  assert.deepEqual(matchPaths(['src/app.tsx'], ':10-20'), ['src/app.tsx:10-20']);

  // targetAt: Unicode, Next.js brackets/groups, line ranges, balanced parens, trailing bracket
  assert.equal(targetAt('看 docs/说明.md 文件', 6), 'docs/说明.md');
  assert.equal(targetAt('edit app/[id]/page.tsx', 10), 'app/[id]/page.tsx');
  assert.equal(targetAt('edit app/(marketing)/page.tsx', 10), 'app/(marketing)/page.tsx');
  assert.equal(targetAt('see src/app.tsx:10-20 here', 19), 'src/app.tsx:10-20');
  assert.equal(
    targetAt('see (https://en.wikipedia.org/wiki/Foo_(bar))', 10),
    'https://en.wikipedia.org/wiki/Foo_(bar)',
  );
  assert.equal(targetAt('[https://example.com/a]', 5), 'https://example.com/a');

  // Git repo projectFiles uses git ls-files and respects .gitignore
  const repo = await mkdtemp(join(tmpdir(), 'pi-refs-git-'));
  t.after(() => rm(repo, {recursive: true, force: true}));
  execFileSync('git', ['init', '-q'], {cwd: repo});
  await writeFile(join(repo, '.gitignore'), 'ignored.log\n');
  await writeFile(join(repo, 'ignored.log'), 'skip');
  await writeFile(join(repo, 'tracked.ts'), 'ok');
  execFileSync('git', ['add', 'tracked.ts'], {cwd: repo});
  await writeFile(join(repo, 'untracked.ts'), 'ok');
  const gitFiles = await projectFiles(repo, '', new AbortController().signal);
  assert.ok(gitFiles.includes('tracked.ts'));
  assert.ok(gitFiles.includes('untracked.ts'));
  assert.ok(!gitFiles.includes('ignored.log'));
  assert.ok(!gitFiles.includes('.gitignore'));

  // openProjectFile blocks real parent traversal and directories
  const outer = await mkdtemp(join(tmpdir(), 'pi-refs-outer-'));
  t.after(() => rm(outer, {recursive: true, force: true}));
  const proj = join(outer, 'proj');
  await mkdir(proj);
  await writeFile(join(outer, 'outside.txt'), 'secret');
  await assert.rejects(openProjectFile(proj, '../outside.txt'), /仅可打开项目内的文件/);
  await assert.rejects(openProjectFile(root, 'src'), /仅可打开项目内的文件/);
});

test('typography: full lane width, heading hierarchy, kinsoku and ordered list alignment', () => {
  const plain = (rows) => rows.map((r) => textMod.cleanText(r.text));

  // Prose and code blocks share the full lane width.
  const long = '中文'.repeat(80);
  const proseRows = renderMarkdown(long + '\n\n```txt\n' + 'x'.repeat(100) + '\n```', 108);
  assert.ok(
    proseRows.some(
      (r) => r.codeLine === undefined && textMod.widthOf(r.text) > 84 && textMod.widthOf(r.text) <= 108,
    ),
  );
  assert.ok(proseRows.some((r) => r.codeLine !== undefined && textMod.widthOf(r.text) > 84));

  // h1 gets a rule; headings bind to the next block; h1/h2 open with an extra blank line.
  const doc = plain(renderMarkdown('Intro\n\n# Title\n\nBody\n\n## Section\n\nMore\n\n### Sub\n\nEnd', 60));
  assert.deepEqual(doc, [
    'Intro',
    '',
    '',
    'Title',
    '─────',
    'Body',
    '',
    '',
    'Section',
    'More',
    '',
    'Sub',
    'End',
  ]);
  const h2 = renderMarkdown('## A', 60)[0];
  const h4 = renderMarkdown('#### A', 60)[0];
  assert.notEqual(h2.tone, h4.tone);

  // No line may begin with closing punctuation, ASCII or full-width; ellipses never split.
  for (const width of [6, 7, 8, 9, 10, 11]) {
    for (const source of [
      'abcde, fghij; klmno!',
      '中文中文中文，中文。',
      '这是50%的数据',
      '等等……然后',
      '前——后面的字',
    ]) {
      const lines = textMod.wrap(source, width);
      assert.ok(
        lines.slice(1).every((l) => !/^[,;!，。%]/.test(l)),
        JSON.stringify(lines),
      );
      assert.ok(!/…\n…|—\n—/.test(lines.join('\n')), JSON.stringify(lines));
    }
  }
  assert.deepEqual(textMod.wrap('see .env file', 5), ['see', '.env', 'file']);

  // Ordered list numbers are right-aligned so bodies share one column.
  const items = Array.from({length: 10}, (_, i) => `${i + 1}. item`).join('\n');
  const listRows = plain(renderMarkdown(items, 40));
  assert.equal(listRows[0], ' 1. item');
  assert.equal(listRows.at(-1), '10. item');
});

test('fast BMP/SGR width/clip/wrap, hasTarget, highlightCodeLine tokenizer, and windowed editor motions preserve exact semantics', () => {
  // hasTarget rejects plain prose with periods while accepting URLs and file paths.
  assert.equal(hasTarget('1. This is a normal sentence. 中文句号。'), false);
  assert.equal(hasTarget('See src/app.tsx:42 for details.'), true);
  assert.equal(hasTarget('Open https://example.com/docs?q=1 now.'), true);

  // Fast BMP+SGR widthOf / clip / hard-wrap match expected widths and preserve SGR across breaks.
  const styled = '\x1b[38;2;138;184;216m中文标题\x1b[39m alpha_beta_gamma';
  assert.equal(textMod.widthOf(styled), 25);
  assert.equal(textMod.cleanText(textMod.clip(styled, 10)), '中文标题 …');
  const hardWrapped = textMod.wrap('\x1b[31m中文测试abcdef\x1b[39m', 6, true);
  assert.deepEqual(hardWrapped.map(textMod.cleanText), ['中文测', '试abcd', 'ef']);
  assert.ok(hardWrapped[1].startsWith('\x1b[31m'));
  assert.ok(hardWrapped[2].startsWith('\x1b[31m'));
  // Astral emoji / combining marks fall back to grapheme-safe paths cleanly.
  assert.equal(textMod.widthOf('👨‍👩‍👧‍👦'), 2);
  assert.equal(textMod.widthOf('e\u0301'), 1);

  // highlightCodeLine disambiguates division vs JS regex literals cleanly.
  const div = highlightCodeLine('const ratio = total / count / 2;', 'ts');
  assert.equal(textMod.cleanText(div), 'const ratio = total / count / 2;');
  assert.ok(div.includes('\x1b[38;2;') && !div.includes('/ count /\x1b[39m'));
  const reAfterReturn = highlightCodeLine('return /foo\\/bar/gi.test(x); // ok', 'ts');
  assert.equal(textMod.cleanText(reAfterReturn), 'return /foo\\/bar/gi.test(x); // ok');
  assert.ok(reAfterReturn.includes('/foo\\/bar/gi\x1b[39m'));
  assert.ok(reAfterReturn.includes('// ok\x1b[39m'));

  // Windowed wordBefore/wordAfter & cached navigation across multi-line drafts.
  let d = draft('first line words\nsecond line 中文测试\nthird_word!');
  d = edit(d, '', {meta: true, leftArrow: true}, 40);
  assert.equal(d.cursor, 'first line words\nsecond line 中文测试\n'.length);
  d = edit(d, '', {meta: true, leftArrow: true}, 40);
  assert.equal(d.text.slice(d.cursor, d.cursor + 2), '测试');
  d = edit(d, '', {meta: true, rightArrow: true}, 40);
  assert.equal(d.text.slice(0, d.cursor), 'first line words\nsecond line 中文测试');
  d = edit(d, '', {meta: true, rightArrow: true}, 40);
  assert.equal(d.text.slice(0, d.cursor), 'first line words\nsecond line 中文测试\nthird_word');
  d = edit(d, '', {meta: true, rightArrow: true}, 40);
  assert.equal(d.cursor, d.text.length);
});
