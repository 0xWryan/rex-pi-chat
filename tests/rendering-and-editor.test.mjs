import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
import {Box, render, renderToString} from 'ink';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {useChatLayout} from '../dist/use-chat-layout.js';
import {useTerminalInput} from '../dist/use-terminal-input.js';
import {createElement, useState} from 'react';

import {resolveOutlinePreviewOffset} from '../dist/app-helpers.js';
import {ChatViewport, stickyPromptFor} from '../dist/chat-viewport.js';
import {
  allFolds,
  createDraftHistory,
  draft,
  edit,
  editorView,
  insert,
  pasteDraft,
  prependDraft,
  recordDraftChange,
  redoDraft,
  selectAll,
  selectionRange,
  stashDraft,
  undoDraft,
  wordBounds,
} from '../dist/editor.js';
import {
  formatLatexMath,
  highlightCodeLineStateful,
  renderMarkdown,
  renderMermaidFlowchart,
  resolveOsc8Support,
  setOsc8Override,
} from '../dist/markdown.js';
import {DialogPanel, measurePanel, modalDragSurface} from '../dist/panels.js';
import {
  lineSelection,
  modalLineHighlight,
  modalSelectedText,
  modalTextEndpoint,
  range,
  selectedText,
} from '../dist/selection.js';
import {Pointer, PointerContext} from '../dist/pointer.js';
import {cleanText, clip, widthOf, wrap, tokenizePromptLine, unstyledRuns} from '../dist/text.js';
import {ansi, color} from '../dist/theme.js';
import {chatRows, laneWidth, layoutFor, PromptText, TranscriptRow} from '../dist/views.js';

test('table cell-aware selection and clean copy strip borders and reassemble wrapped cells', () => {
  const md = [
    '前置段落',
    '',
    '| 追问轮落库 | 是否算触达 | 本次结果 |',
    '| --- | --- | --- |',
    '| `failed`（无知识兜底，`eino/node_summary.go:545` + `service/ai_chat_bot/v3_failure_semantics.go:90`） | 否 | 同 `failed`，**再次触发 AI** |',
    '| `success`（IM 分支，`node_summary.go:459`） | 是 | **直接转人工** |',
  ].join('\n');
  const rows = chatRows([{kind: 'assistant', id: 'tbl-sel', text: md}], 96, new Set());
  const firstBodyIdx = rows.findIndex((r) => r.table?.rowIndex === 1 && r.table.lineInRow === 0);
  const lastBodyIdx = rows.findLastIndex((r) => r.table?.rowIndex === 1);
  assert.ok(firstBodyIdx >= 0 && lastBodyIdx > firstBodyIdx, 'expected multi-line wrapped row 1');

  const meta = rows[firstBodyIdx].table;
  const col0X = meta.colStarts[0] + 1;
  const col1X = meta.colStarts[1] + 1;

  // Vertical drag within column 0 of row 1 reassembles wrapped lines without `│` or adjacent columns
  const singleColSpan = {start: {x: col0X, y: firstBodyIdx}, end: {x: col0X + 2, y: lastBodyIdx}};
  const copiedCol0 = selectedText(rows, 96, singleColSpan);
  assert.ok(!copiedCol0.includes('│') && !copiedCol0.includes('否') && !copiedCol0.includes('再次触发'));
  assert.ok(
    copiedCol0.includes('eino/node_summary.go:545') &&
      copiedCol0.includes('service/ai_chat_bot/v3_failure_semantics.go:90'),
  );

  // Line selection highlights only column 0 when dragging vertically within column 0
  const slice = lineSelection(rows[firstBodyIdx], firstBodyIdx, 96, singleColSpan, rows);
  assert.ok(slice && !slice.selected.includes('│') && !slice.selected.includes('否'), JSON.stringify(slice));

  // Multi-row, multi-column rectangular drag outputs clean TSV without box borders
  const row2Idx = rows.findIndex((r) => r.table?.rowIndex === 2);
  const rectSpan = {start: {x: col0X, y: firstBodyIdx}, end: {x: col1X, y: row2Idx}};
  const tsv = selectedText(rows, 96, rectSpan);
  const tsvLines = tsv.split('\n');
  assert.equal(tsvLines.length, 2);
  assert.ok(tsvLines[0].endsWith('\t否'), tsvLines[0]);
  assert.ok(tsvLines[1].endsWith('\t是'), tsvLines[1]);
  assert.ok(!tsv.includes('│') && !tsv.includes('├'));

  // Single visual line partial selection inside one cell stays inside the cell without `│`
  const headerIdx = rows.findIndex((r) => r.table?.rowIndex === 0);
  const hMeta = rows[headerIdx].table;
  const partial = selectedText(rows, 96, {
    start: {x: hMeta.colStarts[1] - 1, y: headerIdx},
    end: {x: hMeta.colStarts[1] + hMeta.colWidths[1], y: headerIdx},
  });
  assert.equal(partial, '是否算触达');

  // Mixed prose + table drag falls back cleanly to linear selection and skips horizontal borders
  const mixed = selectedText(rows, 96, {start: {x: 0, y: 0}, end: {x: 20, y: headerIdx}});
  assert.ok(mixed.includes('前置段落') && !mixed.includes('┌'));
});

test('wide-screen lane scales up to 152 cols and fullscreen viewer uses full pane width', () => {
  assert.equal(laneWidth(100), 91);
  assert.equal(laneWidth(160), 145);
  assert.equal(laneWidth(200), 152);
  const layout = layoutFor(180, 40, 1);
  const fullPanel = measurePanel(
    layout,
    {
      title: '回复',
      readonly: true,
      codeOffset: 0,
      options: [{label: 'x'.repeat(160)}],
    },
    0,
  );
  assert.equal(fullPanel.width, Math.max(layout.lane, layout.columns - 2));
  assert.ok(fullPanel.width >= 148);
});

test('streaming table row cache reuses unchanged rows across incremental appends', () => {
  const head = '| Name | Value |\n| --- | --- |\n';
  const r1 = '| alpha | 100 |\n';
  const r2 = '| beta | 200 |\n';
  const r3 = '| gamma | 300 |\n';
  const first = renderMarkdown(head + r1 + r2, 60, 'stream-tbl-1');
  const second = renderMarkdown(head + r1 + r2 + r3, 60, 'stream-tbl-1');
  // Top border, header row, divider, and row 1 are reused by exact reference when widths stay unchanged
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1]);
  assert.equal(second[2], first[2]);
  assert.equal(second[3], first[3]);
  // Output matches fresh uncached render
  const fresh = renderMarkdown(head + r1 + r2 + r3, 60, 'fresh-tbl-1');
  assert.deepEqual(
    second.map((r) => cleanText(r.text)),
    fresh.map((r) => cleanText(r.text)),
  );
  assert.ok(second.every((r) => widthOf(r.text) === widthOf(second[0].text)));
});

test('stateful multiline code highlighting tracks block comments, template strings, and Python docstrings', () => {
  // JS/TS multi-line block comment
  const c1 = highlightCodeLineStateful('/* start comment', 'ts', 'normal');
  assert.equal(c1.state, 'blockComment');
  assert.ok(c1.text.includes(ansi.fgComment));
  const c2 = highlightCodeLineStateful('  still inside const x = 1;', 'ts', c1.state);
  assert.equal(c2.state, 'blockComment');
  assert.ok(c2.text.startsWith(ansi.fgComment) && !c2.text.includes(ansi.fgKeyword));
  const c3 = highlightCodeLineStateful('  end */ const y = 2;', 'ts', c2.state);
  assert.equal(c3.state, 'normal');
  assert.ok(
    c3.text.includes(ansi.fgComment) && c3.text.includes(ansi.fgKeyword) && c3.text.includes(ansi.fgNumber),
  );

  // JS/TS multi-line template literal
  const t1 = highlightCodeLineStateful('const s = `hello', 'ts', 'normal');
  assert.equal(t1.state, 'template');
  const t2 = highlightCodeLineStateful('  world`; return s;', 'ts', t1.state);
  assert.equal(t2.state, 'normal');
  assert.ok(t2.text.includes(ansi.fgString) && t2.text.includes(ansi.fgKeyword));

  // Python triple-quoted docstring
  const p1 = highlightCodeLineStateful('"""Doc header', 'py', 'normal');
  assert.equal(p1.state, 'tripleDouble');
  const p2 = highlightCodeLineStateful('def not_a_keyword():', 'py', p1.state);
  assert.equal(p2.state, 'tripleDouble');
  assert.ok(p2.text.startsWith(ansi.fgString) && !p2.text.includes(ansi.fgKeyword));
  const p3 = highlightCodeLineStateful('end"""', 'py', p2.state);
  assert.equal(p3.state, 'normal');

  // Rendered code block updates cached downstream lines when opening block comment appears
  const openBlock = '```ts\nconst a = 1;\nconst b = 2;\n```';
  const closedBlock = '```ts\n/* const a = 1;\nconst b = 2;\n*/\n```';
  const r1 = renderMarkdown(openBlock, 60, 'stateful-code');
  const r2 = renderMarkdown(closedBlock, 60, 'stateful-code');
  const b1 = r1.find((r) => r.codeLine === 'const b = 2;');
  const b2 = r2.find((r) => r.codeLine === 'const b = 2;');
  assert.ok(
    b1.text.includes(ansi.fgKeyword) && b2.text.includes(ansi.fgComment) && !b2.text.includes(ansi.fgKeyword),
  );
});

async function enableInkColors(t) {
  const {default: chalk} = await import(createRequire(import.meta.resolve('ink')).resolve('chalk'));
  const level = chalk.level;
  t.after(() => {
    chalk.level = level;
  });
  chalk.level = 3;
}

test('clickable transcript preserves OSC 8 URLs, styled paths and repeated visible labels', async (t) => {
  await enableInkColors(t);
  setOsc8Override(true);
  t.after(() => setOsc8Override(undefined));
  const row = renderMarkdown(
    '[GitHub](https://example.com) https://example.com **src/app.tsx** `src/app.tsx` src/app.tsx',
    110,
  )[0];
  const rendered = renderToString(createElement(TranscriptRow, {row, width: 110, onPress() {}}), {
    columns: 110,
  });
  assert.equal(cleanText(rendered), 'GitHub https://example.com src/app.tsx src/app.tsx src/app.tsx');
  const baseline = renderToString(createElement(TranscriptRow, {row, width: 110}), {columns: 110});
  assert.ok(rendered.startsWith(baseline.slice(0, baseline.lastIndexOf('src/app.tsx'))));
  assert.notEqual(rendered, baseline);
  assert.equal(rendered.match(/\x1b\]8;id=pi-\d+;https:\/\/example\.com\x1b\\/g)?.length, 2);
  const runs = [...unstyledRuns(row.text)];
  assert.deepEqual(
    runs.map(({raw, visible, end}) => row.text.slice(raw, raw + end - visible).trim()).filter(Boolean),
    ['src/app.tsx'],
  );
});

test('preview highlights only contiguous hits while the picker keeps fuzzy matching', async (t) => {
  await enableInkColors(t);
  const panel = {
    title: 'Diff',
    variant: 'dashboard',
    search: draft('app'),
    options: [{label: 'a-p-p', preview: ['header', 'a p p', 'apple']}],
  };
  const metrics = measurePanel(layoutFor(100, 30, 1), panel, 0);
  const out = renderToString(
    createElement(Box, {width: 100, height: 30}, createElement(DialogPanel, {panel, metrics, selected: 0})),
    {columns: 100},
  );
  assert.ok(out.includes('a p p'));
  assert.ok(!out.includes('a-p-p'));
  assert.ok(cleanText(out).includes('apple') && !out.includes('apple'));
});

test('paste chips keep command, shell and mention styles', () => {
  for (const [prefix, kind] of [
    ['/plan ', 'command'],
    ['!echo ', 'shell'],
  ]) {
    const value = insert(pasteDraft(draft(prefix), 'x\n'.repeat(14)), ' @src/app.tsx');
    const view = editorView(value, 80, 5);
    const tokens = tokenizePromptLine(view.rows[0], true, view.chipRanges[0]);
    assert.deepEqual(
      tokens.map((t) => t.kind).filter((k) => k !== 'plain'),
      [kind, 'chip', 'mention'],
    );
    assert.equal(tokens.map((t) => t.text).join(''), view.rows[0]);
  }
});

test('OSC 8 hyperlink policy, fast width, cross-line wrap id preservation, and table compactness', (t) => {
  t.after(() => setOsc8Override(undefined));
  assert.equal(resolveOsc8Support({TERM_PROGRAM: 'iTerm.app'}, true).enabled, true);
  assert.equal(resolveOsc8Support({GHOSTTY_RESOURCES_DIR: '/app'}, true).enabled, true);
  assert.equal(resolveOsc8Support({REX_BLOCK: 'b1'}, true).enabled, true);
  assert.equal(resolveOsc8Support({TERM_PROGRAM: 'Apple_Terminal'}, true).enabled, false);
  assert.equal(resolveOsc8Support({TERM_PROGRAM: 'iTerm.app', TMUX: '/tmp/tmux'}, true).enabled, false);
  assert.equal(resolveOsc8Support({TERM_PROGRAM: 'iTerm.app', NO_HYPERLINKS: '1'}, true).enabled, false);
  assert.equal(resolveOsc8Support({TERM_PROGRAM: 'iTerm.app'}, false).enabled, false);

  setOsc8Override(true);
  const rows = renderMarkdown(
    'See [Design Doc](https://example.com/very/long/specification/path/doc.html) now.',
    80,
  );
  assert.ok(rows[0].text.includes('\x1b]8;id=pi-'));
  assert.ok(rows[0].text.includes('https://example.com/very/long/specification/path/doc.html'));
  // Display text stays compact without `(https://...)` suffix
  assert.equal(cleanText(rows[0].text), 'See Design Doc now.');
  assert.equal(widthOf(rows[0].text), widthOf('See Design Doc now.'));
  assert.equal(clip(rows[0].text, 80), rows[0].text);

  // Wrapping an OSC 8 link across two lines closes line 1 and reopens line 2 with the exact same id
  const wrapped = wrap(rows[0].text, 10);
  assert.ok(wrapped.length >= 2);
  const ids = wrapped.map((l) => /\x1b\]8;id=(pi-\d+);/.exec(l)?.[1]).filter(Boolean);
  assert.ok(ids.length >= 2 && ids.every((id) => id === ids[0]), JSON.stringify(wrapped));
  assert.ok(wrapped[0].includes('\x1b]8;;\x1b\\'));
});

test('LaTeX math converts to readable Unicode without touching currency or code, and Mermaid flowcharts render as boxes', () => {
  assert.equal(formatLatexMath('\\frac{a + b}{2} \\le \\infty'), '(a + b)/2 ≤ ∞');
  assert.equal(formatLatexMath('\\alpha_1 + x^2 \\rightarrow \\beta_n'), 'α₁ + x² → βₙ');

  const md =
    '价格 $100 到 $200 与路径 $HOME/$PATH 不变；公式 $x^2 + \\alpha \\le \\beta_1$，代码 `$x^2$` 保持原样。';
  const rows = renderMarkdown(md, 120);
  const plain = cleanText(rows[0].text);
  assert.ok(plain.includes('$100 到 $200'), plain);
  assert.ok(plain.includes('$HOME/$PATH'), plain);
  assert.ok(plain.includes('x² + α ≤ β₁'), plain);
  assert.ok(plain.includes('$x^2$'), plain);

  // Mermaid LR chain renders inline Unicode boxes
  const lr = 'flowchart LR\n  A[请求] --> |鉴权| B(网关)\n  B --> C{路由}';
  const lrLines = renderMermaidFlowchart(lr, 80);
  assert.ok(
    lrLines &&
      lrLines.length === 3 &&
      lrLines[1].includes('请求') &&
      lrLines[1].includes('▶') &&
      lrLines[1].includes('◇ 路由 ◇'),
  );

  // Mermaid TD chain renders vertical boxes with arrows
  const td = 'flowchart TD\n  A[输入] --> B[处理]\n  B --> C[输出]';
  const tdRows = renderMarkdown('```mermaid\n' + td + '\n```', 60);
  const tdPlain = tdRows.map((r) => cleanText(r.text)).join('\n');
  assert.ok(tdPlain.includes('┌──────┐') && tdPlain.includes('▼') && tdPlain.includes('输出'), tdPlain);

  // Unsupported Mermaid (sequenceDiagram / subgraph) cleanly falls back to source code
  const seq = 'sequenceDiagram\n  Alice->>Bob: Hi';
  assert.equal(renderMermaidFlowchart(seq, 80), undefined);
  const seqRows = renderMarkdown('```mermaid\n' + seq + '\n```', 60);
  assert.ok(seqRows.some((r) => r.codeLine === 'sequenceDiagram'));
});

test('soft-wrap cursor affinity distinguishes end-of-line from start-of-next-line', () => {
  const fullRow0 =
    '目前的诉求是降低转人工率，下面这些场景都是转人工的场景，包括让你核实的怎么将触发追问后，工单照样触发AI';
  const wrapped = draft(fullRow0 + '继续输入');
  // Clicking right of `AI` on row 0 lands at cursor === 52 with affinity === 'before', visually after `I` (x: 102, y: 0)
  const clicked = editorView(wrapped, 102, 5).clicked(102, 0);
  assert.equal(clicked.cursor, fullRow0.length);
  assert.equal(clicked.affinity, 'before');
  assert.deepEqual(editorView(clicked, 102, 5).cursor, {x: 102, y: 0});
  assert.equal(editorView(clicked, 102, 5).activeLine, 0);

  // Without affinity, the exact same cursor offset sits at start of row 1 (x: 0, y: 1)
  const atRow1Start = {...clicked, affinity: undefined};
  assert.deepEqual(editorView(atRow1Start, 102, 5).cursor, {x: 0, y: 1});
  assert.equal(editorView(atRow1Start, 102, 5).activeLine, 1);

  // Pressing End on row 0 keeps cursor at end of row 0 (`AI|`), and typing inserts after `AI`
  const fromMiddle = {text: wrapped.text, cursor: 5};
  const atEnd = edit(fromMiddle, '', {end: true}, 102);
  assert.deepEqual(editorView(atEnd, 102, 5).cursor, {x: 102, y: 0});
  const typed = edit(atEnd, '!', {}, 102);
  assert.equal(typed.text, fullRow0 + '!继续输入');
  assert.equal(typed.affinity, undefined);
});

test('multi-fold paste preserves independent chips, undo/redo coalesces typing, and stash swaps cleanly', () => {
  const log1 = 'err1\n'.repeat(15);
  const log2 = 'err2\n'.repeat(18);
  let val = pasteDraft(draft('对比 '), log1);
  val = insert(val, ' 和 ');
  val = pasteDraft(val, log2);
  val = insert(val, ' 结尾');

  const folds = allFolds(val);
  assert.equal(folds.length, 2);
  const view = editorView(val, 80, 5);
  assert.ok(
    view.rows[0].includes('[已粘贴 · 16 行]') && view.rows[0].includes('[已粘贴 · 19 行]'),
    view.rows[0],
  );

  // Clicking first chip expands ONLY the first chip while preserving the second fold
  const chip1Pos = widthOf(view.rows[0].slice(0, view.rows[0].indexOf('[已粘贴 · 16 行]'))) + 2;
  const expandedFirst = view.clicked(chip1Pos, 0);
  assert.equal(allFolds(expandedFirst).length, 1);
  assert.ok(editorView(expandedFirst, 80, 30).rows.join('\n').includes('[已粘贴 · 19 行]'));

  // Atomic Backspace at second chip's end deletes only the second chip, preserving the first
  const atChip2End = {...val, cursor: folds[1].end};
  const delChip2 = edit(atChip2End, '', {backspace: true}, 80);
  assert.equal(allFolds(delChip2).length, 1);
  assert.ok(!delChip2.text.includes('err2') && delChip2.text.includes('err1'));

  // Undo / Redo with typing coalescing
  let hist = createDraftHistory();
  let cur = draft('');
  const step = (next, kind, ts) => {
    hist = recordDraftChange(hist, cur, next, kind, ts);
    cur = next;
  };
  step(insert(cur, 'a'), 'insert', 1000);
  step(insert(cur, 'b'), 'insert', 1100); // coalesced into same typing burst
  step(insert(cur, 'c'), 'insert', 1200);
  step(insert(cur, ' world'), 'other', 1300); // distinct boundary
  assert.equal(cur.text, 'abc world');
  const u1 = undoDraft(hist, cur);
  assert.equal(u1.draft.text, 'abc');
  const u2 = undoDraft(u1.history, u1.draft);
  assert.equal(u2.draft.text, '');
  const r1 = redoDraft(u2.history, u2.draft);
  assert.equal(r1.draft.text, 'abc');
  const r2 = redoDraft(r1.history, r1.draft);
  assert.equal(r2.draft.text, 'abc world');

  // Prompt stash: stash -> restore -> swap
  const s1 = stashDraft(draft('长草稿内容'), undefined);
  assert.equal(s1.action, 'stashed');
  assert.equal(s1.current.text, '');
  assert.equal(s1.stashed.text, '长草稿内容');
  const s2 = stashDraft(draft('临时插队问题'), s1.stashed);
  assert.equal(s2.action, 'swapped');
  assert.equal(s2.current.text, '长草稿内容');
  assert.equal(s2.stashed.text, '临时插队问题');
  const s3 = stashDraft(draft(''), s2.stashed);
  assert.equal(s3.action, 'restored');
  assert.equal(s3.current.text, '临时插队问题');
  assert.equal(s3.stashed, undefined);
});

test('sticky prompt header pins active user prompt when scrolled into a long reply and clears at next turn', () => {
  const items = [
    {kind: 'user', id: 'u1', text: '第一轮问题：如何优化长表格'},
    {kind: 'assistant', id: 'a1', text: Array.from({length: 14}, (_, i) => `回复段落 ${i + 1}`).join('\n\n')},
    {kind: 'user', id: 'u2', text: '第二轮问题：继续检查性能'},
    {kind: 'assistant', id: 'a2', text: '性能良好'},
  ];
  const rows = chatRows(items, 76, new Set());
  // At top = 0 (user bubble visible), no sticky header
  assert.equal(stickyPromptFor(rows, items, 0, 12), undefined);
  // Scrolled into middle of assistant reply 1 -> sticky shows turn 1 prompt
  const midReply1 = rows.findIndex((r) => r.text.includes('回复段落 6'));
  const sticky = stickyPromptFor(rows, items, midReply1, 12);
  assert.ok(sticky);
  assert.equal(sticky.text, '第一轮问题：如何优化长表格');
  assert.equal(sticky.anchor, 0);
  // Rendered ChatViewport shows sticky header at slot 0, and hides it when selecting text
  const out = cleanText(
    renderToString(
      createElement(ChatViewport, {
        width: 80,
        chatY: 1,
        chatRows: 12,
        laneLeft: 0,
        content: rows,
        top: midReply1,
        items,
        ready: true,
        theme: color,
        showWelcome: false,
        setupHint: false,
        hasModal: false,
        onAction() {},
        onModel() {},
        onResume() {},
        onCollab() {},
        onTools() {},
        onChangelog() {},
        onQuit() {},
        project: 'demo',
        recent: [],
        onSelect() {},
      }),
      {columns: 80},
    ),
  );
  assert.ok(out.split('\n')[0].includes('第一轮问题：如何优化长表格'), out.split('\n')[0]);

  // When scrolled to turn 2's user bubble itself, no sticky header
  const u2Start = rows.findIndex((r) => r.anchor === 2 && r.bubble);
  assert.equal(stickyPromptFor(rows, items, u2Start, 12), undefined);
});

test('sticky prompt takes priority over hidden tools and delayed actions use the latest state', async (t) => {
  const pointer = new Pointer(),
    calls = [];
  const stdout = new PassThrough();
  stdout.columns = 80;
  let send, controls;
  const terminal = {
    listen(fn) {
      send = fn;
      return () => {};
    },
  };
  const items = [
    {kind: 'user', id: 'u', text: 'Question'},
    {kind: 'tool', id: 'tool', name: 'read'},
  ];
  const content = [
    {text: 'Question', bubble: {turn: 0}, anchor: 0},
    {text: 'hidden', tool: 'tool', anchor: 1},
    {text: 'visible', tool: 'tool', anchor: 1},
  ];
  const layout = {...layoutFor(80, 20, 1), lane: 80, laneLeft: 0, chatY: 0, chatRows: 8};
  function Harness({version}) {
    controls = useTerminalInput({
      terminal,
      pointer,
      viewport: {content, layout, top: 1, setDragRows() {}},
      sessionEditor: {value: draft(), files: []},
      state: {items},
      dialog: {},
      completions: {},
      onRowAction: (row) => calls.push([row.text, version]),
      onChatContext: () => calls.push('context'),
      copyText: () => calls.push('copy'),
    });
    return createElement(
      PointerContext.Provider,
      {value: pointer},
      createElement(ChatViewport, {
        content,
        items,
        width: 80,
        chatY: 0,
        chatRows: 8,
        top: 1,
        laneLeft: 0,
        theme: color,
        onJumpRow: (i) => calls.push(i),
        onAction() {},
      }),
    );
  }
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const view = render(createElement(Harness, {version: 1}), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  t.after(() => {
    view.unmount();
    view.cleanup();
  });
  await delay(30);
  assert.ok(send, cleanText(stdout.read()?.toString() ?? ''));
  const click = (y) => {
    send({kind: 'click', x: 5, y});
    send({kind: 'release', x: 5, y});
  };
  click(0);
  click(0);
  send({kind: 'context', x: 5, y: 0});
  assert.deepEqual(calls, [0, 0]);
  click(1);
  view.rerender(createElement(Harness, {version: 2}));
  await delay(360);
  assert.deepEqual(calls, [0, 0, ['visible', 2]]);
  click(1);
  controls.resetClicks();
  await delay(360);
  assert.equal(calls.length, 3);
});

test('streaming preserves drag rows and a preview page change cancels stale copies', async (t) => {
  const tick = () => delay(25);
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new PassThrough();
  stdout.columns = 100;
  let send, viewport, modal;
  const terminal = {
    listen(listener) {
      send = listener;
      return () => {};
    },
  };
  const copies = [];
  const contexts = [];
  const value = draft('replace this');
  const sessionEditor = {
    value,
    currentValue: {current: value},
    setValue(next) {
      draftSelection = next;
    },
    files: [],
  };
  let draftSelection;
  const panel = {
    variant: 'dashboard',
    options: [{label: 'test', preview: Array.from({length: 50}, (_, i) => 'preview ' + i)}],
  };
  function Harness({text, page}) {
    const items = [{kind: 'assistant', id: 'live', text}];
    const shared = {sessionEditor, agentPanel: {}, state: {items, widgets: [], phase: 'working'}};
    viewport = useChatLayout({
      ...shared,
      items,
      activity: {},
      columns: 100,
      height: 30,
      expanded: new Set(),
      palette: color,
      matchIndex: 0,
    });
    modal = page === undefined ? undefined : measurePanel(viewport.layout, panel, 0, page);
    useTerminalInput({
      ...shared,
      terminal,
      viewport,
      completions: {},
      dialog: {selection: 0},
      panel: modal ? panel : undefined,
      modal,
      pointer: {press() {}},
      setFocus() {},
      onChatContext: (index) => contexts.push(index),
      copyText: (text) => copies.push(text),
    });
    return null;
  }
  const text = 'original message';
  const live = text + '\n\nnew output'.repeat(45);
  const view = render(createElement(Harness, {text}), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  t.after(() => {
    view.unmount();
    view.cleanup();
  });
  await tick();
  const draftPoint = {x: viewport.layout.laneLeft + 6, y: viewport.layout.inputY};
  for (let i = 0; i < 3; i++) {
    send({kind: 'click', ...draftPoint});
    send({kind: 'release', ...draftPoint});
  }
  assert.deepEqual(copies, ['replace', 'replace this']);
  assert.deepEqual(selectionRange(draftSelection), {start: 0, end: value.text.length});
  copies.length = 0;
  const before = viewport.content;
  const y = viewport.layout.chatY + before.findIndex((r) => r.text?.includes(text));
  const x = viewport.layout.laneLeft + 2;
  for (let i = 0; i < 3; i++) {
    send({kind: 'click', x: x + 3, y});
    send({kind: 'release', x: x + 3, y});
  }
  assert.deepEqual(copies, ['original', 'original message']);
  copies.length = 0;
  send({kind: 'context', x, y});
  assert.deepEqual(contexts, [y - viewport.layout.chatY]);
  send({kind: 'click', x, y});
  send({kind: 'drag', x: x + 30, y});
  await tick();
  view.rerender(createElement(Harness, {text: live}));
  await tick();
  assert.equal(viewport.content, before);
  send({kind: 'release', x: x + 30, y});
  await tick();
  assert.match(copies[0], /original message/);
  assert.ok(viewport.top > 0);
  view.rerender(createElement(Harness, {text: live, page: 0}));
  await tick();
  const pt = modal.splitPreview.rect;
  send({kind: 'click', x: pt.x, y: pt.y});
  send({kind: 'drag', x: pt.x + 5, y: pt.y});
  await tick();
  view.rerender(createElement(Harness, {text: live, page: 10}));
  await tick();
  send({kind: 'release', x: pt.x + 5, y: pt.y});
  assert.equal(copies.length, 1);
});

test('lost mouse release never freezes incoming AI replies and wheel/focus/paste/re-anchor recovery stays accurate', async (t) => {
  const tick = () => delay(25);
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new PassThrough();
  stdout.columns = 100;
  let send, viewport, controls;
  const terminal = {
    listen(listener) {
      send = listener;
      return () => {};
    },
  };
  const copies = [];
  const scrolls = [];
  let draftValue = draft('');
  const currentValue = {current: draftValue};
  const sessionEditor = {
    get value() {
      return draftValue;
    },
    currentValue,
    setValue(next) {
      draftValue = typeof next === 'function' ? next(draftValue) : next;
      currentValue.current = draftValue;
    },
    historyIndex: {current: -1},
    draftHistoryRef: {current: createDraftHistory()},
    liveFileKey: () => 'test-session',
    files: [],
  };
  function Harness({text}) {
    const items = [{kind: 'assistant', id: 'live', text}];
    const shared = {sessionEditor, agentPanel: {}, state: {items, widgets: [], phase: 'working'}};
    viewport = useChatLayout({
      ...shared,
      items,
      activity: {},
      columns: 100,
      height: 30,
      expanded: new Set(),
      palette: color,
      matchIndex: 0,
    });
    controls = useTerminalInput({
      ...shared,
      chat: {options: {cwd: process.cwd()}},
      terminal,
      viewport,
      completions: {},
      dialog: {selection: 0},
      pointer: {press() {}},
      focus: 'draft',
      setFocus() {},
      resolvingPastes: {current: 0},
      scroll: (delta) => scrolls.push(delta),
      copyText: (copied) => copies.push(copied),
    });
    return null;
  }
  const view = render(createElement(Harness, {text: 'first reply line'}), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  t.after(() => {
    view.unmount();
    view.cleanup();
  });
  await tick();
  const rowIndex = viewport.content.findIndex((r) => r.text?.includes('first reply line'));
  const x = viewport.layout.laneLeft + 2;
  const y = viewport.layout.chatY + rowIndex;

  // 1. Bare click with a lost release must NOT freeze the chat viewport.
  send({kind: 'click', x, y});
  await tick();
  const scrolledText = Array.from({length: 60}, (_, i) => `unique line ${String(i).padStart(2, '0')}`).join(
    '\n\n',
  );
  view.rerender(createElement(Harness, {text: scrolledText}));
  await tick();
  assert.ok(viewport.top > 0, 'viewport must scroll so re-anchoring is actually exercised');
  assert.ok(viewport.content.some((r) => r.text?.includes('unique line 59')));

  // 2. Starting a drag after streaming actually scrolled the viewport re-anchors to the live visible row.
  const expectedVisibleRow = viewport.content[viewport.top + rowIndex];
  const expectedLine = cleanText(expectedVisibleRow?.text ?? '').trim();
  assert.match(expectedLine, /^unique line \d{2}$/);
  send({kind: 'drag', x: x + 20, y});
  await tick();
  const frozenDuringDrag = viewport.content;
  view.rerender(createElement(Harness, {text: scrolledText + '\n\nstreamed during drag'}));
  await tick();
  assert.equal(viewport.content, frozenDuringDrag);
  send({kind: 'release', x: x + 20, y});
  await tick();
  assert.equal(copies[0], expectedLine);
  assert.ok(viewport.content.some((r) => r.text?.includes('streamed during drag')));

  // 3. Same-frame click + drag + release copies accurately and never leaves the viewport frozen.
  copies.length = 0;
  const syncExpected = cleanText(viewport.content[viewport.top + rowIndex]?.text ?? '').trim();
  send({kind: 'click', x, y});
  send({kind: 'drag', x: x + 20, y});
  send({kind: 'release', x: x + 20, y});
  await tick();
  assert.equal(copies[0], syncExpected);
  view.rerender(createElement(Harness, {text: scrolledText + '\n\nafter same frame copy'}));
  await tick();
  assert.ok(viewport.content.some((r) => r.text?.includes('after same frame copy')));

  // 4. Lost release after an active drag unfreezes immediately on mouse wheel.
  send({kind: 'click', x, y});
  send({kind: 'drag', x: x + 10, y});
  await tick();
  assert.ok(controls.highlight);
  view.rerender(createElement(Harness, {text: scrolledText + '\n\nfourth reply after lost drag release'}));
  await tick();
  assert.ok(!viewport.content.some((r) => r.text?.includes('fourth reply after lost drag release')));
  send({kind: 'wheel', x, y, delta: 1});
  await tick();
  assert.equal(controls.highlight, undefined);
  assert.ok(viewport.content.some((r) => r.text?.includes('fourth reply after lost drag release')));

  // 5. Lost release while edge auto-scrolling unfreezes and stops dragTick on terminal focus-out.
  scrolls.length = 0;
  const midY = viewport.layout.chatY + 3;
  send({kind: 'click', x, y: midY});
  send({kind: 'drag', x, y: viewport.layout.chatY});
  await tick();
  assert.ok(controls.highlight);
  view.rerender(createElement(Harness, {text: scrolledText + '\n\nfifth reply after focus out'}));
  await tick();
  assert.ok(!viewport.content.some((r) => r.text?.includes('fifth reply after focus out')));
  send({kind: 'focus', focused: false});
  await tick();
  assert.equal(controls.highlight, undefined);
  assert.ok(viewport.content.some((r) => r.text?.includes('fifth reply after focus out')));
  const scrollsAfterBlur = scrolls.length;
  await delay(140);
  assert.equal(scrolls.length, scrollsAfterBlur, 'focus-out must stop edge auto-scroll timer');

  // 6. Lost release after drag unfreezes on real bracketed paste and ignores any stray release later.
  copies.length = 0;
  send({kind: 'click', x, y});
  send({kind: 'drag', x: x + 12, y});
  await tick();
  assert.ok(controls.highlight);
  view.rerender(createElement(Harness, {text: scrolledText + '\n\nsixth reply after paste'}));
  await tick();
  assert.ok(!viewport.content.some((r) => r.text?.includes('sixth reply after paste')));
  stdin.write('\x1b[200~hello\x1b[201~');
  await tick();
  assert.equal(controls.highlight, undefined);
  assert.equal(draftValue.text, 'hello');
  assert.ok(viewport.content.some((r) => r.text?.includes('sixth reply after paste')));
  send({kind: 'release', x: x + 12, y});
  await tick();
  assert.equal(copies.length, 0);
});

test('resizing during a drag reflows from the visible line and drops the stale mouse release', async (t) => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new PassThrough();
  stdout.columns = 100;
  let send, viewport;
  const terminal = {
    listen(listener) {
      send = listener;
      return () => {};
    },
  };
  const copies = [];
  function Harness({columns, count}) {
    const text = Array.from({length: count}, (_, i) => 'line' + i + ' abcde 你好世界 sample-text 25').join(
      '\n',
    );
    const items = [{kind: 'assistant', id: 'm', streamIndex: 0, text}];
    const shared = {
      sessionEditor: {value: draft(''), files: []},
      agentPanel: {},
      state: {items, widgets: [], phase: 'working'},
    };
    const [offset, setOffset] = useState(16);
    viewport = useChatLayout({
      ...shared,
      items,
      columns,
      height: 24,
      activity: {},
      palette: color,
      offset,
      setOffset,
      expanded: new Set(),
      matchIndex: 0,
    });
    useTerminalInput({
      ...shared,
      terminal,
      viewport,
      completions: {},
      dialog: {selection: 0},
      pointer: {press() {}},
      setFocus() {},
      copyText: (value) => copies.push(value),
    });
    return null;
  }
  const frame = (columns, count) => createElement(Harness, {columns, count});
  const view = render(frame(100, 40), {stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false});
  t.after(() => {
    view.unmount();
    view.cleanup();
  });
  await delay(30);
  const current = () => cleanText(viewport.content[viewport.top].text);
  assert.match(current(), /^line16 /);
  send({kind: 'click', x: 12, y: 6});
  send({kind: 'drag', x: 22, y: 7});
  await delay(30);
  const frozen = viewport.content;
  view.rerender(frame(100, 50));
  await delay(30);
  assert.equal(viewport.content, frozen);
  view.rerender(frame(42, 50));
  await delay(40);
  assert.match(current(), /^line16 /);
  assert.ok(viewport.content.some((row) => row.text.includes('line49')));
  send({kind: 'release', x: 22, y: 7});
  await delay(30);
  assert.deepEqual(copies, []);
});

test('streaming changes under the pointer cancel click actions instead of misfiring links or buttons', async (t) => {
  const tick = () => delay(25);
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new PassThrough();
  stdout.columns = 100;
  let send, viewport;
  const terminal = {
    listen(listener) {
      send = listener;
      return () => {};
    },
  };
  const actions = [];
  const presses = [];
  const value = draft('');
  const sessionEditor = {
    value,
    currentValue: {current: value},
    setValue() {},
    files: [],
  };
  function Harness({text}) {
    const items = [{kind: 'assistant', id: 'live', text}];
    const shared = {sessionEditor, agentPanel: {}, state: {items, widgets: [], phase: 'working'}};
    viewport = useChatLayout({
      ...shared,
      items,
      activity: {},
      columns: 100,
      height: 30,
      expanded: new Set(),
      palette: color,
      matchIndex: 0,
    });
    useTerminalInput({
      ...shared,
      terminal,
      viewport,
      completions: {},
      dialog: {selection: 0},
      pointer: {press: (ev, scope) => presses.push([scope, ev.x, ev.y])},
      setFocus() {},
      onRowAction: (row, action) => actions.push([action, cleanText(row.text).trim()]),
      copyText() {},
    });
    return null;
  }
  const view = render(createElement(Harness, {text: 'first reply line'}), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  t.after(() => {
    view.unmount();
    view.cleanup();
  });
  await tick();
  const rowIndex = viewport.content.findIndex((r) => r.text?.includes('first reply line'));
  const x = viewport.layout.laneLeft + 6;
  const y = viewport.layout.chatY + rowIndex;

  // Case A: viewport scrolls during press-hold and a link slides under the cursor.
  send({kind: 'click', x, y});
  await tick();
  const scrolledLinks = Array.from({length: 50}, (_, i) => `https://example.com/target-${i}`).join('\n\n');
  view.rerender(createElement(Harness, {text: scrolledLinks}));
  await tick();
  assert.ok(viewport.top > 0);
  send({kind: 'release', x, y});
  await delay(360);
  assert.deepEqual(actions, []);
  assert.deepEqual(presses, []);

  // Case B: viewport does NOT scroll, but streaming appends a link onto the same row under the cursor.
  view.rerender(createElement(Harness, {text: 'prefix text'}));
  await tick();
  assert.equal(viewport.top, 0);
  const inlineY = viewport.layout.chatY + viewport.content.findIndex((r) => r.text?.includes('prefix text'));
  const inlineX = viewport.layout.laneLeft + 18;
  send({kind: 'click', x: inlineX, y: inlineY});
  await tick();
  view.rerender(createElement(Harness, {text: 'prefix text https://example.com/inline'}));
  await tick();
  send({kind: 'release', x: inlineX, y: inlineY});
  await delay(360);
  assert.deepEqual(actions, []);
  assert.deepEqual(presses, []);

  // Case C: clicking a stable link with no content change still dispatches normally.
  send({kind: 'click', x: inlineX, y: inlineY});
  send({kind: 'release', x: inlineX, y: inlineY});
  await delay(360);
  assert.deepEqual(actions, [['press', 'prefix text https://example.com/inline']]);

  const code = (name) => '```txt\n' + (name + '\n').repeat(16) + '```';
  const show = async (text) => {
    view.rerender(createElement(Harness, {text}));
    await tick();
  };
  await show(code('original'));
  const headerY = viewport.layout.chatY + viewport.content.findIndex((row) => row.code);
  const foldY = viewport.layout.chatY + viewport.content.findIndex((row) => row.codeEnd);
  send({kind: 'click', x, y: headerY});
  await show(code('original') + '\n\nmore text');
  send({kind: 'release', x, y: headerY});
  assert.deepEqual(presses, [['main', x, headerY]]);
  send({kind: 'click', x, y: headerY});
  await show(code('replacement'));
  send({kind: 'release', x, y: headerY});
  assert.equal(presses.length, 1);
  send({kind: 'click', x, y: foldY});
  await show(code('another'));
  send({kind: 'release', x, y: foldY});
  // Even an equal line count and identical first 14 lines can hide a changed target.
  send({kind: 'click', x, y: foldY});
  await show(code('another').replace('another\n```', 'rewritten\n```'));
  send({kind: 'release', x, y: foldY});
  await delay(360);
  assert.equal(actions.length, 1);
  // A closing fence split across backtick deltas keeps the fold button clickable.
  await show(code('closing').slice(0, -1));
  const closingFoldY = viewport.layout.chatY + viewport.content.findIndex((row) => row.codeEnd);
  send({kind: 'click', x, y: closingFoldY});
  await show(code('closing'));
  send({kind: 'release', x, y: closingFoldY});
  await delay(360);
  assert.equal(actions.length, 2);
});

test('live /outline preview offset resolution and modal drag-select copy in preview & fullscreen viewer', () => {
  const items = [
    {kind: 'user', id: 'u1', text: 'Turn 1'},
    {kind: 'assistant', id: 'a1', text: 'line\n\n'.repeat(20)},
    {kind: 'user', id: 'u2', text: 'Turn 2'},
    {kind: 'assistant', id: 'a2', text: 'done'},
  ];
  const rows = chatRows(items, 60, new Set());
  const bottom = Math.max(0, rows.length - 10);
  const off0 = resolveOutlinePreviewOffset(rows, 0, bottom);
  const off2 = resolveOutlinePreviewOffset(rows, 2, bottom);
  assert.equal(off0, 0);
  assert.ok(off2 !== undefined || rows.findIndex((r) => r.anchor === 2) >= bottom);

  // Modal drag-select in split dashboard preview pane
  const layout = layoutFor(100, 30, 1);
  const dashPanel = {
    title: 'Diff',
    variant: 'dashboard',
    options: [{label: 'src/app.tsx', preview: ['Header line', 'alpha beta gamma', '中文测试行']}],
  };
  const metrics = measurePanel(layout, dashPanel, 0);
  const surface = modalDragSurface(metrics, dashPanel);
  assert.ok(surface && surface.lines.some((l) => l.includes('alpha beta gamma')));

  const longPanel = {
    ...dashPanel,
    options: [{label: 'long', preview: Array.from({length: 40}, (_, i) => 'row ' + i)}],
  };
  const scrolled = measurePanel(layout, longPanel, 0, 8);
  const visible = modalDragSurface(scrolled, longPanel);
  assert.equal(visible.lines[0], 'row 8');
  assert.equal(scrolled.splitPreview.more, true);
  const title = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 100, height: 30},
        createElement(DialogPanel, {panel: longPanel, metrics: scrolled, selected: 0}),
      ),
      {columns: 100},
    ),
  )
    .trim()
    .split('\n')[0];
  assert.match(title, /预览 9–18 ↓/);
  assert.equal(modalSelectedText(visible.lines, {start: {x: 0, y: 0}, end: {x: 4, y: 0}}), 'row 8');
  const last = measurePanel(layout, longPanel, 0, 999);
  assert.equal(last.splitPreview.lines.at(-1).text, 'row 39');
  assert.equal(last.splitPreview.more, false);
  const alphaLine = surface.lines.findIndex((l) => l.includes('alpha beta gamma'));
  const startPt = modalTextEndpoint(
    surface.lines,
    surface.rect,
    0,
    surface.rect.x + 6,
    surface.rect.y + alphaLine,
  );
  const endPt = modalTextEndpoint(
    surface.lines,
    surface.rect,
    0,
    surface.rect.x + 9,
    surface.rect.y + alphaLine,
  );
  assert.ok(startPt && endPt);
  const span = range(startPt, endPt);
  assert.equal(modalSelectedText(surface.lines, span), 'beta');
  const hl = modalLineHighlight(surface.lines[alphaLine], alphaLine, span);
  assert.equal(hl?.selected, 'beta');

  // Rendering DialogPanel with modalSelection succeeds cleanly without overflowing
  const rendered = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 100, height: 30},
        createElement(DialogPanel, {
          panel: dashPanel,
          selected: 0,
          metrics,
          modalSelection: span,
          theme: color,
          onClose() {},
          onChoose() {},
          onNavigate() {},
          onSearch() {},
          onField() {},
        }),
      ),
      {columns: 100},
    ),
  );
  assert.ok(rendered.includes('beta'), rendered);
});

test('reverse drag across Chinese and emoji rows replaces exactly the highlighted text', () => {
  const view = editorView(draft('a中文\n🙂b'), 12, 5);
  const selected = {...view.clicked(1, 0), anchor: view.clicked(2, 1).cursor};
  const {start, end} = selectionRange(selected);
  assert.equal(selected.text.slice(start, end), '中文\n🙂');
  assert.deepEqual(editorView(selected, 12, 5).highlights, [
    {start: 1, end: 4},
    {start: 0, end: 2},
  ]);
  for (const key of [{delete: true}, {backspace: true}]) {
    assert.deepEqual(edit(selected, '', key, 12), {text: 'ab', cursor: 1});
  }
  assert.equal(edit(selected, '新', {}, 12).text, 'a新b');
  assert.equal(pasteDraft(selected, 'paste').text, 'apasteb');
  assert.equal(view.clicked(0, 0).anchor, undefined);
});

test('select all includes hidden rows and the original folded paste', () => {
  const text = '长文本\n'.repeat(20);
  const selected = selectAll(pasteDraft(draft('prefix\n'), text));
  const {start, end} = selectionRange(selected);
  assert.equal(selected.text.slice(start, end), 'prefix\n' + text);
  const view = editorView(selected, 40, 1);
  assert.deepEqual(view.highlights, [{start: 0, end: view.rows[0].length}]);
  assert.deepEqual(edit(selected, '', {delete: true}, 40), draft());
  assert.deepEqual(pasteDraft(selected, text), pasteDraft(draft(), text));
});

test('prepending commands preserves the full draft and shifts folds even with a reverse selection', () => {
  for (const [anchor, cursor] of [
    [3, 5],
    [5, 3],
  ]) {
    const selected = {...draft('abcdef'), anchor, cursor, selectionTop: 1};
    assert.deepEqual(prependDraft(selected, '/skill '), {text: '/skill abcdef', cursor: 7});
  }
  const folded = pasteDraft(draft('abc'), 'line\n'.repeat(14));
  assert.deepEqual(prependDraft(selectAll(folded), 'xy').fold, {start: 5, end: folded.text.length + 2});
});

test('default dark theme keeps a neutral brand and subdued controls', () => {
  assert.equal(color.brand, '#D1CFC8');
  assert.equal(color.sessionInfo, '#8FAFC4');
  assert.equal(color.muted, '#8E8D88');
});

test('word and line selection preserve paths, emoji and URLs', () => {
  for (const token of ['src/editor.ts:12:3', 'ERR_NAME', '👩‍💻', 'https://example.org/a?q=2']) {
    const text = 'a\n' + token + ' ok';
    const {start, end} = wordBounds(text, 3);
    assert.equal(text.slice(start, end), token);
    assert.deepEqual(wordBounds(text, 3, true), {start: 2, end: text.length});
  }
});

test('Alt+E expands only a real adjacent paste and undo restores it', () => {
  const folded = pasteDraft(draft(), 'line\n'.repeat(15));
  const view = editorView(folded, 45, 5);
  assert.equal(view.chipRanges[0].length, 1);
  assert.equal(editorView(draft(view.rows[0]), 45, 5).chipRanges, undefined);
  for (const cursor of [0, folded.text.length]) {
    const value = {...folded, cursor};
    const next = edit(value, 'e', {meta: true}, 45);
    assert.equal(next.text, value.text);
    assert.equal(next.fold, undefined);
    const history = recordDraftChange(createDraftHistory(), value, next);
    assert.deepEqual(undoDraft(history, next).draft.fold, value.fold);
  }
});

test('drag snaps to fold boundaries while a click expands the chip', () => {
  const body = 'line\n'.repeat(14);
  const value = insert(pasteDraft(draft('pre '), body), 'tail');
  const view = editorView(value, 45, 5);
  const left = view.clicked(6, 0, 'drag');
  const right = view.clicked(widthOf(view.rows[0].split('tail')[0]) - 1, 0, 'drag');
  assert.equal(left.cursor, 4);
  assert.equal(right.cursor, 4 + body.length);
  assert.deepEqual(left.fold, value.fold);
  assert.deepEqual(right.fold, value.fold);
  assert.equal(view.clicked(6, 0).fold, undefined);
  assert.equal(edit({...left, anchor: right.cursor}, '', {delete: true}, 45).text, 'pre tail');
});

test('selected line breaks remain visible on empty and full rows, never on soft wraps', () => {
  const selected = {...draft('abc\n\nxyz'), anchor: 3, cursor: 5};
  const view = editorView(selected, 3, 5);
  for (const index of [0, 1]) {
    const text = view.rows[index];
    const highlight = view.highlights[index];
    assert.match(renderToString(createElement(PromptText, {width: 3, text, highlight})), /↵/);
  }
  assert.equal(edit(selected, '', {delete: true}, 3).text, 'abcxyz');
  assert.equal(editorView(selectAll(draft('abcdef')), 3, 5).highlights[0].end, 3);
});
