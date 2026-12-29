import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';

import {Box, render, renderToString} from 'ink';
import {createElement} from 'react';

import {attachment, attachmentPayload, readAttachments, recoverPrompt} from '../dist/attachments.js';
import {Chat} from '../dist/chat.js';
import {FooterBar} from '../dist/chat-viewport.js';
import {draft, edit, editorView, insert, pasteDraft, replaceSlash, slashAtCursor} from '../dist/editor.js';
import {findMatches, lineSelection, range, selectedText} from '../dist/selection.js';
import {checkoutBranch, gitHead, gitDiffIndex, diffPage, gitStatus, localBranches} from '../dist/git.js';
import {renderMarkdown} from '../dist/markdown.js';
import {Composer, composerTriggerLayout, DialogPanel, measurePanel, WorkspaceLabel} from '../dist/panels.js';
import {sessionRows} from '../dist/workbench.js';
import {matchPaths, projectFiles, targetAt} from '../dist/references.js';
import {IconContext, IconLayer, IconOverlay} from '../dist/icons.js';
import {Pointer, PointerContext} from '../dist/pointer.js';
import {PiProcess} from '../dist/rpc.js';
import {
  activeMessages,
  archiveSession,
  listSessions,
  renameStoredSession,
  reserveBranchName,
  pinSession,
  readLocal,
  searchHistory,
  sessionGroup,
  writeLocal,
} from '../dist/sessions.js';
import {TerminalInput} from '../dist/terminal.js';
import {applyScheme, ansi} from '../dist/theme.js';
import {cellWindow, cleanText, clip, parseError, promptTitle, widthOf, wrap} from '../dist/text.js';
import {Transcript} from '../dist/transcript.js';
import {
  chatRows,
  contextDetails,
  contextGauge,
  layoutFor,
  Toast,
  TranscriptRow,
  usageSummary,
} from '../dist/views.js';

test('reserve one blank row above status and keep the footer flush with the composer', () => {
  for (const height of [10, 18, 30]) {
    const layout = layoutFor(96, height);
    assert.ok(layout.chatY <= 1);
    assert.equal(layout.chatY + layout.chatRows + 1, layout.statusY);
    assert.equal(layout.statusY + 1, layout.formY);
    assert.equal(layout.footerY, layout.formY + layout.formHeight);
    const panel = {
      title: '会话操作',
      variant: 'actions',
      options: Array.from({length: 12}, (_, i) => ({
        label: '功能' + i,
        group: i < 8 ? '会话' : i < 10 ? '工作区' : '工具',
      })),
    };
    const metrics = measurePanel(layout, panel, 11);
    assert.equal(metrics.x, layout.laneLeft + Math.floor((layout.lane - metrics.width) / 2));
    assert.equal(metrics.y, Math.floor((height - metrics.height) / 2));
    assert.ok(metrics.y >= 0 && metrics.y + metrics.height <= layout.footerY);
    assert.equal(metrics.first + metrics.count, 12);
    assert.equal(metrics.headings[0], panel.options[metrics.first].group);
    if (height === 30) assert.deepEqual(metrics.headings.filter(Boolean), ['会话', '工作区', '工具']);
  }
});

test('notifications keep the quote action visible at minimum width', () => {
  for (const columns of [32, 48, 96, 160]) {
    const width = layoutFor(columns, 24).lane - 12;
    const feedback = {kind: 'success', text: '已复制选中内容', quote: '正文'};
    const line = cleanText(renderToString(createElement(Toast, {feedback, width, onQuote() {}}), {columns}));
    assert.ok(!line.includes('\n') && widthOf(line) <= width);
    assert.match(line, /✓.*引用/);
  }
});
import {openInRex, openWorkspace, rexContext, splitWorkspace} from '../dist/workspace.js';

test('recover pre-compaction history on the active branch', () => {
  const entries = [
    {type: 'message', id: 'root', parentId: null, message: {role: 'user', content: '原始问题'}},
    {type: 'message', id: 'abandoned', parentId: 'root', message: {role: 'assistant', content: '旁支'}},
    {type: 'compaction', id: 'compact', parentId: 'root'},
    {type: 'message', id: 'answer', parentId: 'compact', message: {role: 'assistant', content: '保留的回答'}},
  ];
  assert.deepEqual(
    activeMessages({entries, leafId: 'answer'}).map((item) => item.content),
    ['原始问题', '保留的回答'],
  );
});

test('replace streaming deltas with authoritative messages and keep tools in request order', () => {
  const transcript = new Transcript();
  transcript.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 1, delta: '暂时内容'}});
  assert.equal(transcript.snapshot()[0].text, '暂时内容');
  transcript.message({
    role: 'assistant',
    content: [
      {type: 'text', text: '最终文字'},
      {type: 'toolCall', id: 'one', name: 'bash'},
      {type: 'toolCall', id: 'two', name: 'read'},
    ],
  });
  transcript.tool('two', {status: 'done', output: '第二份结果'});
  transcript.message({
    role: 'toolResult',
    toolCallId: 'one',
    toolName: 'bash',
    content: [{type: 'text', text: '失败'}],
    isError: true,
  });
  assert.deepEqual(
    transcript.snapshot().map((item) => item.text ?? item.output),
    ['最终文字', '失败', '第二份结果'],
  );
  assert.equal(cleanText('\x1b]52;c;payload\x07汉字\x1b[31m。'), '汉字。');
});

test('slash completion follows the caret after prose, spaces or a newline', () => {
  for (const prefix of ['', '帮我看看', '看看，', 'draft ', '第一行\n', '下一行\n  ']) {
    assert.deepEqual(slashAtCursor(draft(prefix + '/')), {start: prefix.length, prefix: '/'});
    assert.deepEqual(slashAtCursor(draft(prefix + '/Mo')), {start: prefix.length, prefix: '/mo'});
  }
  for (const text of [
    'src/',
    '看 src/app',
    'https://example.com/',
    'https://example.com/中文/',
    '@项目/文件',
    './文档/',
    '1/2',
    '/help ',
    '/name 主题',
    '!ls /',
    '!!cat /mo',
  ]) {
    assert.equal(slashAtCursor(draft(text)), undefined, text);
  }
});

test('completing and consuming a slash command preserves surrounding draft and caret', () => {
  const before = '先看看👩‍💻\n这里';
  const value = {text: before + '/mo后面的字', cursor: before.length + 3};
  const completed = replaceSlash(value, slashAtCursor(value).start, '/model');
  assert.equal(completed.text, before + '/model后面的字');
  assert.equal(slashAtCursor(completed).prefix, '/model');
  const restored = replaceSlash(completed, slashAtCursor(completed).start, '');
  assert.equal(restored.text, before + '后面的字');
  assert.equal(restored.cursor, before.length);
  assert.equal(insert(restored, '继续').text, before + '继续后面的字');
});

test('slash commands beside folded pastes preserve folds and ignore pasted triggers', () => {
  const long = '行\n'.repeat(15) + '/help';
  const pasted = pasteDraft(draft(''), long);
  assert.equal(slashAtCursor(pasted), undefined);
  const first = insert({...pasted, cursor: 0}, '/mo');
  const restored = replaceSlash(first, slashAtCursor(first).start, '');
  assert.equal(restored.text, long);
  assert.deepEqual(restored.fold, pasted.fold);
});

test('edit Chinese and joined emoji across a narrow composer', () => {
  let value = draft('中文👩‍💻\n第二行');
  value = edit(value, '', {home: true}, 20);
  value = edit(value, '', {leftArrow: true}, 20);
  value = edit(value, '', {backspace: true}, 20);
  assert.equal(value.text, '中文\n第二行');
  value = insert(value, '补充');
  assert.equal(value.text, '中文补充\n第二行');
  const view = editorView(value, 4, 2);
  assert.deepEqual(view.rows, ['中文', '补充']);
  assert.equal(view.clicked(0, 1).cursor, 2);
});

test('pass keyboard and bracketed paste to Ink and decode Rex mouse and F1', () => {
  const raw = new EventEmitter();
  raw.setRawMode = raw.ref = raw.unref = raw.pause = () => raw;
  const input = new TerminalInput(raw);
  const reports = [];
  const bytes = [];
  input.listen((event) => reports.push(event));
  input.on('data', (chunk) => bytes.push(chunk.toString()));
  input.setRawMode(true);
  raw.emit('data', Buffer.from('\x1b[P\x1b[<0;'));
  raw.emit('data', Buffer.from('4;5M中文\x1b[200~\x1b[<0;1;1M\x1b[201~'));
  raw.emit('data', Buffer.from('\x1b[<32;8;'));
  raw.emit('data', Buffer.from('5M\x1b[<0;8;5m'));
  raw.emit('data', Buffer.from('\x1b[<2;8;5M\x1b[<2;8;5m'));
  assert.deepEqual(reports, [
    {kind: 'help'},
    {kind: 'click', x: 3, y: 4},
    {kind: 'drag', x: 7, y: 4},
    {kind: 'release', x: 7, y: 4},
    {kind: 'context', x: 7, y: 4},
  ]);
  assert.equal(bytes.join(''), '中文\x1b[200~\x1b[<0;1;1M\x1b[201~');
  input.setRawMode(false);
});

test('consume Rex theme reports across chunks without treating paste or keystrokes as reports', () => {
  const raw = new EventEmitter();
  raw.setRawMode = raw.ref = raw.unref = raw.pause = () => raw;
  const input = new TerminalInput(raw);
  const events = [],
    keys = [];
  input.listen((event) => events.push(event));
  input.on('data', (chunk) => keys.push(chunk.toString()));
  input.setRawMode(true);
  for (const part of ['前\x1b[?', '99', '7;2', 'n后', '\x1b[?997;1n', '\x1b[200~\x1b[?997;2n\x1b[201~']) {
    raw.emit('data', Buffer.from(part));
  }
  input.setRawMode(false);
  assert.deepEqual(events, [
    {kind: 'scheme', scheme: 'light'},
    {kind: 'scheme', scheme: 'dark'},
  ]);
  assert.equal(keys.join(''), '前后\x1b[200~\x1b[?997;2n\x1b[201~');
});

test('decode terminal focus reports across chunks and ignore them inside bracketed paste', () => {
  const raw = new EventEmitter();
  raw.setRawMode = raw.ref = raw.unref = raw.pause = () => raw;
  const input = new TerminalInput(raw);
  const events = [],
    keys = [];
  input.listen((event) => events.push(event));
  input.on('data', (chunk) => keys.push(chunk.toString()));
  input.setRawMode(true);
  for (const part of ['a\x1b', '[Ob\x1b[', 'Ic', '\x1b[200~\x1b[O\x1b[I\x1b[201~']) {
    raw.emit('data', Buffer.from(part));
  }
  input.setRawMode(false);
  assert.deepEqual(events, [
    {kind: 'focus', focused: false},
    {kind: 'focus', focused: true},
  ]);
  assert.equal(keys.join(''), 'abc\x1b[200~\x1b[O\x1b[I\x1b[201~');
});

test('switch cached Markdown and inline code colors without changing text or layout', (t) => {
  t.after(() => applyScheme('dark'));
  const items = [
    {kind: 'user', id: 'u', text: '你好'},
    {kind: 'assistant', id: 'a', text: '**入口** 在 `src/app.tsx`。\n\n~~~ts\nconst n = 42;\n~~~'},
  ];
  const expanded = new Set();
  const draw = () => chatRows(items, 62, expanded);
  const darkRows = draw();
  const darkCode = ansi.fgInlineCode;
  applyScheme('light');
  const lightRows = draw();
  assert.notEqual(ansi.fgInlineCode, darkCode);
  assert.ok(lightRows.some((r) => r.text.includes(ansi.fgInlineCode)));
  assert.ok(lightRows.some((r) => r.text.includes(ansi.fgKeyword)));
  assert.ok(lightRows.every((r) => !r.text.includes(darkCode)));
  assert.deepEqual(
    lightRows.map((r) => cleanText(r.text)),
    darkRows.map((r) => cleanText(r.text)),
  );
  applyScheme('dark');
  assert.deepEqual(draw(), darkRows);
});

test('coalesce trackpad drift by region but preserve boundaries, reversals and clicks', (t) => {
  const raw = new EventEmitter();
  raw.setRawMode = raw.ref = raw.unref = raw.pause = () => raw;
  const input = new TerminalInput(raw);
  input.setRawMode(true);
  t.after(() => input.setRawMode(false));
  const events = [];
  input.listen(
    (e) => events.push(e),
    (x) => (x < 20 ? 'menu' : 'chat'),
  );
  const swipe = Array.from(
    {length: 100},
    (_, i) => '\x1b[<64;' + (30 + (i % 5)) + ';' + (5 + (i % 7)) + 'M',
  ).join('');
  raw.emit('data', Buffer.from(swipe + '\x1b[<64;2;3M\x1b[<65;3;3M\x1b[<0;3;3M'));
  assert.deepEqual(
    events.map((e) => e.delta ?? e.kind),
    [-100, -1, 1, 'click'],
  );
});

test('coalesce bursts across reads, keep direction and ignore horizontal trackpad motion', async (t) => {
  const raw = new EventEmitter();
  raw.setRawMode = raw.ref = raw.unref = raw.pause = () => raw;
  const input = new TerminalInput(raw);
  input.setRawMode(true);
  t.after(() => input.setRawMode(false));
  const reports = [];
  const send = (data) => raw.emit('data', Buffer.from(data));
  const up = '\x1b[<64;70;16M';
  const down = '\x1b[<65;70;16M';
  const delivered = new Promise((resolve) =>
    input.listen((event) => {
      reports.push(event);
      resolve();
    }),
  );
  send(up.repeat(12) + '\x1b[<6');
  send('4;70;16M' + up.repeat(27));
  send('\x1b[<66;70;16M\x1b[<67;70;16M\x1b[<65;70;16m');
  await delivered;
  assert.deepEqual(reports, [{kind: 'wheel', x: 69, y: 15, delta: -40}]);
  send(down.repeat(3) + up.repeat(2) + '\x1b[<64;4;8M' + '\x1b[<0;4;8M');
  assert.deepEqual(reports.slice(1), [
    {kind: 'wheel', x: 69, y: 15, delta: 3},
    {kind: 'wheel', x: 69, y: 15, delta: -2},
    {kind: 'wheel', x: 3, y: 7, delta: -1},
    {kind: 'click', x: 3, y: 7},
  ]);
  input.on('data', (chunk) => reports.push(chunk.toString()));
  send(up + '\x1b[1;5F');
  assert.deepEqual(reports.slice(-2), [{kind: 'wheel', x: 69, y: 15, delta: -1}, '\x1b[1;5F']);
  input.listen(
    (event) => reports.push(event),
    (_x, y) => (y < 12 ? 'chat' : 'draft'),
  );
  send(up + '\x1b[<64;70;8M' + '\x1b[<64;71;8M' + '\x1b[1;5F');
  assert.deepEqual(reports.slice(-3, -1), [
    {kind: 'wheel', x: 69, y: 15, delta: -1},
    {kind: 'wheel', x: 69, y: 7, delta: -2},
  ]);
  send(down);
  input.setRawMode(false);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(reports.at(-1), '\x1b[1;5F');
});

const node = (left, top, width, height, parentNode) => ({
  parentNode,
  yogaNode: {
    getComputedLeft: () => left,
    getComputedTop: () => top,
    getComputedWidth: () => width,
    getComputedHeight: () => height,
    getComputedBorder: () => 0,
  },
});

test('place Rex icons once per frame, clip them behind menus and release only their images', async () => {
  const output = {
    columns: 96,
    rows: 24,
    write(data) {
      this.data += data;
    },
  };
  const layer = new IconLayer(output);
  const render = async () => {
    output.data = '';
    layer.onRender();
    await Promise.resolve();
    return output.data;
  };
  // Ink fires onRender before React commits new refs (e.g. closing a modal when nodes was empty).
  output.data = '';
  layer.onRender();
  const remove = layer.add(node(9, 7, 2, 1), 'copy');
  const removeFork = layer.add(node(13, 7, 2, 1), 'fork');
  await Promise.resolve();
  const first = output.data;
  assert.ok(first.startsWith('\x1b[?2026h') && first.endsWith('\x1b[?2026l'));
  const icons = [...first.matchAll(/a=t,[^;]+;([A-Za-z0-9+/=]+)/g)].map((m) => m[1]);
  assert.equal(icons.length, 4);
  assert.equal(new Set(icons).size, 4);
  for (const data of icons) assert.equal(Buffer.from(data, 'base64').length, 24 * 24 * 4);
  assert.match(first, /\x1b\[8;10H.*\x1b\[8;14H/);
  assert.equal(await render(), '');
  // Unmounting all icons (like opening a modal) clears the frame, and remounting repaints them.
  remove();
  removeFork();
  assert.match(await render(), /a=d,d=i/);
  output.data = '';
  layer.onRender();
  const removeAgain = layer.add(node(9, 7, 2, 1), 'copy');
  layer.add(node(13, 7, 2, 1), 'fork');
  await Promise.resolve();
  assert.match(output.data, /\x1b\[8;10H.*\x1b\[8;14H/);
  removeAgain();
  layer.add(node(9, 7, 2, 1), 'copy', {x: 10, y: 7, width: 20, height: 10});
  const clipped = await render();
  assert.doesNotMatch(clipped, /a=t|\x1b\[8;10H/);
  assert.match(clipped, /\x1b\[8;14H/);
  output.rows++;
  assert.match(await render(), /a=t/);
  // Remounting an icon at the exact same coordinates must still repaint after Ink rewrites the row.
  const copyNode = node(9, 7, 2, 1);
  const removeCopy = layer.add(copyNode, 'copy');
  await render();
  removeCopy();
  layer.add(node(9, 7, 2, 1), 'copy');
  const remounted = await render();
  assert.match(remounted, /\x1b\[8;10H/);
  assert.match(remounted, /\x1b\[8;14H/);
  assert.equal(await render(), '');
  // Invalidating (e.g. onRedraw / onResize screen clear) cancels stale microtasks and re-uploads on the next render.
  output.data = '';
  layer.onRender();
  layer.invalidate(true);
  await Promise.resolve();
  assert.equal(output.data, '');
  const repainted = await render();
  assert.match(repainted, /a=t/);
  assert.match(repainted, /\x1b\[8;10H/);
  assert.match(repainted, /\x1b\[8;14H/);
  output.data = '';
  layer.close();
  assert.equal(output.data.match(/a=d,d=I,i=\d+/g).length, 4);
  assert.equal(await render(), '');
});

test('Rex session clock occupies two cells without a visible label', async () => {
  const stdout = new PassThrough();
  stdout.columns = 100;
  let data = '';
  const layer = new IconLayer({
    columns: 100,
    rows: 24,
    write(chunk) {
      data += chunk;
    },
  });
  const view = render(
    createElement(
      IconContext.Provider,
      {value: layer},
      createElement(FooterBar, {width: 96, cwd: '/demo', mode: 'default', onSessions() {}, onActions() {}}),
    ),
    {stdout, debug: true, patchConsole: false, exitOnCtrlC: false},
  );
  try {
    layer.onRender();
    await Promise.resolve();
    const placement = data.match(/\x1b\[1;1H\x1b_Gq=2,a=p,C=1,c=2,r=1,i=(\d+),/);
    assert.ok(placement);
    const payload = data.split('a=t,f=32,s=24,v=24,i=' + placement[1] + ';')[1].split('\x1b')[0];
    const pixels = Buffer.from(payload, 'base64');
    const ink = Array.from({length: 24 * 24}, (_, i) => i).filter((i) => pixels[i * 4 + 3] > 0);
    const xs = ink.map((i) => i % 24);
    const ys = ink.map((i) => Math.floor(i / 24));
    assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], [5, 18, 5, 18]);
    assert.doesNotMatch(stdout.read().toString(), /◷|会话|Sessions/);
  } finally {
    view.unmount();
    view.cleanup();
    layer.close();
  }
});

test('Rex fullscreen icon follows the right edge and returns after an overlay closes', async () => {
  const stdout = new PassThrough();
  stdout.columns = 80;
  const output = {
    columns: 80,
    rows: 24,
    data: '',
    write(data) {
      this.data += data;
    },
  };
  const layer = new IconLayer(output);
  const footer = (overlay) =>
    createElement(
      IconContext.Provider,
      {value: layer},
      createElement(
        IconOverlay.Provider,
        {value: overlay},
        createElement(TranscriptRow, {
          width: output.columns,
          row: {copy: 'reply', text: 'model', forkTurn: 0},
        }),
      ),
    );
  const view = render(footer(), {stdout, debug: true, patchConsole: false, exitOnCtrlC: false});
  const placements = async () => {
    output.data = '';
    layer.onRender();
    await Promise.resolve();
    return [...output.data.matchAll(/\x1b\[1;(\d+)H\x1b_Gq=2,a=p/g)]
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b);
  };
  try {
    assert.deepEqual(await placements(), [1, 5, 79]);
    output.columns = stdout.columns = 32;
    view.rerender(footer());
    assert.deepEqual(await placements(), [1, 5, 31]);
    view.rerender(footer({x: 31, y: 0, width: 1, height: 1}));
    assert.deepEqual(await placements(), [1, 5]);
    view.rerender(footer());
    assert.deepEqual(await placements(), [1, 5, 31]);
  } finally {
    view.unmount();
    view.cleanup();
    layer.close();
  }
});

test('route clicks through measured parent offsets and isolate open dialogs', () => {
  const pointer = new Pointer();
  const events = [];
  const pressed = (name) => (point) => events.push([name, point]);
  const lane = node(20, 0, 50, 24);
  const panel = node(3, 6, 40, 8, lane);
  const button = node(30, 1, 8, 1, panel);
  pointer.add(lane, {scope: 'main', press: pressed('transcript')});
  pointer.add(panel, {scope: 'dialog', press: pressed('panel')});
  const remove = pointer.add(button, {scope: 'dialog', press: pressed('close')});
  assert.equal(pointer.press({x: 54, y: 7}, 'dialog'), true);
  assert.equal(pointer.press({x: 22, y: 7}, 'dialog'), false);
  remove();
  pointer.press({x: 54, y: 7}, 'dialog');
  pointer.press({x: 54, y: 7}, 'main');
  assert.deepEqual(events, [
    ['close', {x: 1, y: 0}],
    ['panel', {x: 31, y: 1}],
    ['transcript', {x: 34, y: 7}],
  ]);
});

test('open the native workspace selector on the Rex client that owns the pane', async () => {
  assert.equal(rexContext({REX_CLIENT: 'client:orphan'}), undefined);
  const calls = [];
  await openWorkspace(rexContext({REX_BLOCK: 'block:chat', REX_SESSION: 'session:work'}), async (args) => {
    calls.push(args);
    return JSON.stringify({owner: 'client:desktop'});
  });
  assert.deepEqual(calls, [
    ['block', 'call', 'size', '-b', 'block:chat'],
    ['-C', 'client:desktop', 'do', 'session.switch', '-b', 'block:chat'],
  ]);
});

test('keep the full Pi cost visible when a splitter narrows the usage summary', () => {
  const state = {
    items: [{}],
    stats: {tokens: {total: 4100}, cost: 0.002254, contextUsage: {percent: 6}},
  };
  assert.match(usageSummary(state, 24), /\$0\.002254$/);
  assert.match(usageSummary(state, 95), /Context 6% .*4\.1k tok .*\$0\.002254$/);
});

test('leave the composer at the bottom and render only available reply statistics', () => {
  assert.equal(layoutFor(132, 36).formY + layoutFor(132, 36).formHeight, 34);
  assert.equal(layoutFor(38, 13, 4).formY + layoutFor(38, 13, 4).formHeight, 12);
  const transcript = new Transcript();
  transcript.message({
    role: 'assistant',
    content: [{type: 'text', text: '入口在 `src/app.tsx`。'}],
    model: 'local',
    provider: 'fixture',
    durationMs: 1500,
    usage: {output: 60},
    stopReason: 'stop',
  });
  transcript.message({role: 'assistant', content: '旧会话也能复制。', model: 'older', stopReason: 'stop'});
  const rows = chatRows(transcript.snapshot(), 70, new Set(), undefined, {
    id: 'local',
    name: '本地模型',
    provider: 'fixture',
  });
  assert.match(rows[0].text, /\x1b\[38;2;.*src\/app\.tsx.*\x1b\[39m/);
  assert.doesNotMatch(rows[0].text, /\x1b\[48;2;/);
  assert.deepEqual(
    rows.filter((row) => row.copy).map((row) => row.text),
    ['本地模型 · 1.5s · 40.0 tok/s', 'older'],
  );
  assert.equal(rows.find((row) => row.copy).reply.output, 60);
});

test('align prompt bands and composer frames across wrapped Chinese and emoji', () => {
  function assertFrame(screen, expectedWidth, view) {
    const [top, ...body] = cleanText(screen).trimEnd().split('\n');
    const left = top.indexOf('╭');
    assert.ok(left >= 0);
    const padding = ' '.repeat(left);
    const marker = '╭─ ' + (view.activeLine + 1) + '/' + view.lineCount + ' ';
    assert.equal(top, padding + marker + '─'.repeat(expectedWidth - widthOf(marker) - 1) + '╮');
    const bottom = body.findIndex((line) => line.startsWith(padding + '╰'));
    assert.match(body[bottom], /─ 预览模型 · 中 ──╯$/);
    assert.equal(widthOf(body[bottom]), left + expectedWidth);
    body.splice(bottom);
    for (const line of body) {
      assert.ok(line.startsWith(padding + '│') && line.endsWith('│'));
      assert.equal(widthOf(line), left + expectedWidth);
    }
  }

  const value = draft('中文和 👩‍💻 会占用不同数量的字符格，窗口变窄时需要正确换行。\n第二行');
  for (const columns of [36, 132]) {
    const layout = layoutFor(columns, 25, 4);
    const width = layout.lane - 4;
    const transcript = new Transcript();
    transcript.message({role: 'user', content: value.text, timestamp: new Date(2026, 0, 1, 9, 7).getTime()});
    const rows = chatRows(transcript.snapshot(), width, new Set()).filter((row) => row.bubble);
    assert.ok(rows.length >= 4);
    const bubbles = rows.map((row, index) => createElement(TranscriptRow, {key: index, width, row}));
    const rendered = renderToString(createElement(Box, {flexDirection: 'column'}, bubbles), {columns});
    if (rendered.includes('\x1b[')) {
      for (const line of rendered.split('\n'))
        assert.match(line, /\x1b\[(?:[0-9;]*;)?(?:4[0-7]|10[0-7]|48;[25];)/);
    }
    const bubble = cleanText(rendered);
    assert.doesNotMatch(bubble, /[│╭╰]/);
    const lines = bubble.split('\n').filter((line) => line.trim());
    assert.match(lines[0], /^  ❯ 中文/);
    assert.equal(bubble.includes('09:07'), width >= 48);
    assert.equal(
      selectedText(rows, width, range({x: 0, y: 0}, {x: width - 1, y: rows.length - 1})),
      value.text,
    );
    for (const line of lines.slice(1)) {
      assert.ok(line.startsWith('    '));
      assert.ok(widthOf(line) <= width);
    }

    const composer = createElement(Composer, {
      layout,
      value: value.text,
      view: editorView(value, layout.lane - 6, layout.inputRows),
      model: '预览模型',
      thinking: '中',
      busy: false,
      ready: true,
    });
    assertFrame(renderToString(composer, {columns}), layout.lane, composer.props.view);
  }
});

test('keep context stats and the compact action visible on short screens', () => {
  for (let rows = 10; rows <= 24; rows++) {
    const layout = layoutFor(32, rows, 1);
    const panel = {
      title: 'Context',
      variant: 'context',
      gauge: {label: '25%', tokens: '8k / 32k', tone: '#aaaaaa'},
      metrics: [
        ['Input', '1'],
        ['Output', '2'],
        ['Cache read', '3'],
        ['Cost', '$0'],
      ],
      options: [{label: 'Compact context'}],
    };
    const metrics = measurePanel(layout, panel, 0);
    assert.ok(metrics.height <= 2 * layout.footerY - rows, String(rows));
    const text = cleanText(
      renderToString(
        createElement(
          Box,
          {width: 32, height: rows},
          createElement(DialogPanel, {panel, selected: 0, metrics}),
        ),
        {columns: 32},
      ),
    );
    assert.match(text, /Cache read.*3/);
    assert.match(text, /Cost.*\$0/);
    assert.match(text, /Compact context/);
  }
});

test('embed titles and close buttons in native-background dialog borders and group models', () => {
  const layout = layoutFor(100, 30, 1);
  const modelPanel = {
    title: 'Models',
    search: draft(''),
    placeholder: '搜索模型…',
    variant: 'picker',
    options: [
      {label: 'Gemini 4 Neon', group: 'Google'},
      {label: 'DeepSeek V4.1 Flash', group: 'DeepSeek', active: true},
    ],
  };
  const modelMetrics = measurePanel(layout, modelPanel, 1);
  const modelText = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 100, height: 28},
        createElement(DialogPanel, {
          panel: modelPanel,
          selected: 1,
          metrics: modelMetrics,
          onClose: () => {},
          onChoose: () => {},
          onSearch: () => {},
          onField: () => {},
        }),
      ),
      {columns: 100},
    ),
  );
  assert.match(modelText, /⌕ 搜索模型…/);
  assert.match(modelText, /DeepSeek V4\.1 Flash.*✓/);
  assert.ok(!modelText.includes('× 关闭'));
  assert.match(modelText, /┌─ Models ─+ \[×\] ─┐/);
  assert.match(modelText, /Google ─+.*\n.*Gemini 4 Neon/);
  assert.match(modelText, /DeepSeek ─+.*\n.*DeepSeek V4/);
  assert.doesNotMatch(modelText, /[╭╮╰╯]/);

  const levelPanel = {
    title: 'Thinking',
    variant: 'picker',
    compact: true,
    options: [{label: 'Off'}, {label: 'High', active: true}, {label: 'Max'}],
  };
  const levelMetrics = measurePanel(layout, levelPanel, 1);
  assert.equal(levelMetrics.width, 36);
  assert.equal(levelMetrics.hasFooter, false);
  const levelText = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 100, height: 28},
        createElement(DialogPanel, {
          panel: levelPanel,
          selected: 1,
          metrics: levelMetrics,
          onClose: () => {},
          onChoose: () => {},
          onSearch: () => {},
          onField: () => {},
        }),
      ),
      {columns: 100},
    ),
  );
  assert.match(levelText, /Off/);
  assert.match(levelText, /High\s+✓/);
  assert.match(levelText, /Max/);
  assert.match(levelText, /┌─ Thinking ─+ \[×\] ─┐/);
});

test('attach copy and fork turn index to every assistant reply footer', () => {
  const transcript = new Transcript();
  transcript.message({role: 'user', content: '第一个问题'});
  transcript.message({
    role: 'assistant',
    content: '第一条回复',
    model: 'deepseek',
    durationMs: 2100,
    usage: {output: 210},
    stopReason: 'stop',
  });
  transcript.message({role: 'user', content: '第二个问题'});
  transcript.message({
    role: 'assistant',
    content: '第二条回复',
    model: 'deepseek',
    durationMs: 1000,
    usage: {output: 100},
    stopReason: 'stop',
  });
  const rows = chatRows(transcript.snapshot(), 80, new Set());
  const footers = rows.filter((r) => r.copy);
  assert.deepEqual(
    footers.map((r) => [r.forkTurn, r.text]),
    [
      [0, 'deepseek · 2.1s · 100.0 tok/s'],
      [1, 'deepseek · 1.0s · 100.0 tok/s'],
    ],
  );
  const footer = (row, done) =>
    cleanText(
      renderToString(createElement(TranscriptRow, {width: 80, row, done, statsOpen: true}), {columns: 80}),
    ).trim();
  for (const row of footers) {
    const tail = row.text.padEnd(70) + '⛶';
    assert.equal(footer(row), '⧉   ⤨   ' + tail);
    assert.equal(footer(row, 'copy'), '✓   ⤨   ' + tail);
    assert.equal(footer(row, 'fork'), '⧉   ✓   ' + tail);
  }
  const longFooter = {
    ...footers[0],
    text: 'deepseek-v4.1-flash (self hosted) · 11s · 45.1 tok/s · extra caption',
  };
  const narrow = cleanText(
    renderToString(createElement(TranscriptRow, {width: 36, row: longFooter, statsOpen: true}), {
      columns: 36,
    }),
  );
  assert.ok(
    narrow.startsWith('⧉   ⤨   deepseek'),
    `copy/fork buttons must not shrink on narrow panes: ${JSON.stringify(narrow)}`,
  );
});

test('failed state belongs to the failed prompt without rendering an inline retry row', () => {
  const transcript = new Transcript();
  const messages = [
    {role: 'user', content: '失败的问题'},
    {role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Unauthorized'},
  ];
  const failedTurns = () =>
    transcript
      .snapshot()
      .filter((item) => item.kind === 'user')
      .map((item, turn) => (item.failed ? turn : -1))
      .filter((turn) => turn >= 0);
  transcript.reset(messages);
  const failed = transcript.snapshot();
  assert.deepEqual(failedTurns(), [0]);
  assert.equal(
    chatRows(failed, 48, new Set()).some((row) => row.text === 'Retry'),
    false,
  );
  transcript.message({role: 'assistant', content: '恢复了', stopReason: 'stop'});
  assert.equal(failed[0].failed, true);
  assert.deepEqual(failedTurns(), []);
  transcript.reset([
    ...messages,
    {role: 'user', content: '第二个问题'},
    {role: 'assistant', content: [], stopReason: 'aborted'},
  ]);
  transcript.add('error', 'unrelated failure');
  assert.deepEqual(failedTurns(), [0]);
});

test('only the rightmost reply button opens fullscreen', () => {
  const pointer = new Pointer();
  const stdout = new PassThrough();
  stdout.columns = 80;
  const hits = [];
  const view = render(
    createElement(
      PointerContext.Provider,
      {value: pointer},
      createElement(TranscriptRow, {
        width: 80,
        row: {copy: 'reply', text: 'model', forkTurn: 0},
        onStats: () => hits.push('stats'),
        onCopy: () => hits.push('copy'),
        onFork: () => hits.push('fork'),
        onInfo: () => hits.push('fullscreen'),
      }),
    ),
    {stdout, debug: true, patchConsole: false, exitOnCtrlC: false},
  );
  try {
    for (let x = 0; x < 80; x++) {
      hits.length = 0;
      pointer.press({x, y: 0}, 'main');
      assert.deepEqual(
        hits,
        x < 4 ? ['copy'] : x < 8 ? ['fork'] : x < 13 ? ['stats'] : x >= 77 ? ['fullscreen'] : [],
        'column ' + x,
      );
    }
  } finally {
    view.unmount();
    view.cleanup();
  }
});

test('reply actions and statistics share one line even with long model names', () => {
  const reply = {model: 'DeepSeek V4.1 Flash', durationMs: 2000, output: 325, turnIndex: 0};
  const item = {kind: 'assistant', id: 'one', text: '你好', reply};
  for (const width of [20, 32, 42, 80]) {
    const row = chatRows([item], width, new Set()).find((r) => r.copy);
    const footer = (statsOpen) =>
      cleanText(renderToString(createElement(TranscriptRow, {row, width, statsOpen}), {columns: width}));
    const collapsed = footer(false);
    assert.match(collapsed, /^⧉   ⤨   ··· +⛶ *$/);
    assert.equal(widthOf(collapsed.slice(0, collapsed.indexOf('⛶'))), width - 2);
    const line = footer(true);
    assert.doesNotMatch(line, /⋯/);
    assert.match(line, /⧉ +⤨ +Dee/);
    assert.equal(widthOf(line.slice(0, line.indexOf('⛶'))), width - 2);
    assert.doesNotMatch(line, /···|\n/);
    assert.ok(widthOf(line) <= width);
    if (width >= 32) assert.match(line, /2\.0s.*162\.5 tok\/s +⛶/);
    if (width === 80) assert.ok(line.includes('DeepSeek V4.1 Flash · 2.0s · 162.5 tok/s'));
  }
  const missing = {...item, reply: {...reply, durationMs: 0}};
  assert.equal(chatRows([missing], 80, new Set()).find((r) => r.copy).text, reply.model);
});

test('reply statistics fit without partial units when the model is unavailable', () => {
  for (const model of [undefined, 'unknown']) {
    const reply = {model, durationMs: 2000, output: 325, turnIndex: 0};
    const item = {kind: 'assistant', id: 'one', text: '你好', reply};
    for (const width of [24, 26, 27, 28, 29]) {
      const row = chatRows([item], width, new Set()).find((r) => r.copy);
      const expected = width < 27 ? '2.0s' : width < 29 ? '2.0s 162.5 tok/s' : '2.0s · 162.5 tok/s';
      assert.equal(row.text, expected);
    }
  }
});

test('session hub keeps new, close and selected-row actions in narrow and wide terminals', () => {
  const data = Array.from({length: 30}, (_, i) => ({
    id: String(i),
    path: '/session/' + i,
    title: '项目 ' + i,
    modified: Date.now() - i * 60000,
    firstPrompt: '最初的问题',
    preview: '最后的问题',
    messages: 6,
    pinned: i === 1,
  }));
  const options = sessionRows(data, '0', 0, () => {});
  for (const columns of [32, 36, 48, 60, 80, 90, 100, 130]) {
    const layout = layoutFor(columns, 28);
    const panel = {sessionHub: true, title: '会话中心', options, variant: 'dashboard', search: draft()};
    const metrics = measurePanel(layout, panel, 1);
    const out = cleanText(
      renderToString(
        createElement(
          Box,
          {width: columns, height: 28},
          createElement(DialogPanel, {panel, metrics, selected: 1}),
        ),
        {columns},
      ),
    );
    assert.match(out, /\[×\]/);
    assert.ok(out.includes(metrics.width < 40 ? '[+]' : '+ 新建'), out);
    assert.equal(out.match(/···/g)?.length, 1, out);
    assert.ok(out.includes('●') && out.includes('▸') && out.includes('★'), out);
    assert.equal(metrics.splitActive, false);
    assert.ok(metrics.width <= 72);
    assert.doesNotMatch(out, /最初的问题|最后的问题/);
    assert.doesNotMatch(out, /最近提问|\d+-\d+\/30|Ctrl\+O/);
    assert.ok(out.split('\n').every((line) => widthOf(line) <= columns));
    if (columns >= 60) {
      const times = out
        .split('\n')
        .filter((line) => line.includes('项目 ') && !line.includes('条消息'))
        .slice(1, 3);
      assert.equal(times.length, 2);
      assert.equal(widthOf(times[0].split('1m')[0]), widthOf(times[1].split('2m')[0]));
    }
    const tabLine = out.split('\n').find((line) => line.includes('最近'));
    const left = metrics.x + 1 + metrics.padX;
    const edge = (i) => left + Math.round((i * metrics.bodyWidth) / 4);
    for (const [i, label] of ['最近', '置顶', '分叉', '归档'].entries()) {
      assert.ok(tabLine.includes(label), out);
      const center = widthOf(tabLine.split(label)[0]) + widthOf(label) / 2;
      assert.ok(Math.abs(center - (edge(i) + edge(i + 1)) / 2) <= 0.5, out);
    }
    if (![32, 48, 130].includes(columns)) continue;
    const pointer = new Pointer();
    const stdout = new PassThrough();
    stdout.columns = columns;
    stdout.rows = 30;
    const hits = [];
    const view = render(
      createElement(
        PointerContext.Provider,
        {value: pointer},
        createElement(
          Box,
          {width: columns, height: 28},
          createElement(DialogPanel, {
            panel,
            metrics,
            selected: 1,
            onSessionTab: (i) => hits.push('tab ' + i),
            onNew: () => hits.push('new'),
            onClose: () => hits.push('close'),
            onMore: (s) => hits.push('more ' + s.id),
            onChoose: (i) => hits.push('choose ' + i),
          }),
        ),
      ),
      {stdout, debug: true, patchConsole: false, exitOnCtrlC: false},
    );
    try {
      const lines = out.split('\n');
      for (const label of ['+', '×', '···', '▸']) {
        const y = lines.findIndex((line) => line.includes(label));
        const x = widthOf(lines[y].split(label)[0]);
        pointer.press({x, y}, 'dialog');
      }
      assert.deepEqual(hits, ['new', 'close', 'more 1', 'choose 1'], out);
      const y = lines.indexOf(tabLine);
      for (let i = 0; i < 4; i++) {
        for (let x = edge(i); x < edge(i + 1); x++) {
          pointer.press({x, y}, 'dialog');
          assert.equal(hits.pop(), 'tab ' + i, 'column ' + x);
        }
      }
    } finally {
      view.unmount();
      view.cleanup();
    }
  }
});

test('session body matches stay visible in a single column while paging mixed results', () => {
  const options = Array.from({length: 25}, (_, i) => ({
    session: {id: String(i)},
    label: '会话 ' + i,
    snippet: i % 2 ? '前文'.repeat(14) + '关键词和后文' : undefined,
  }));
  const panel = {sessionHub: true, title: '会话中心', options, variant: 'dashboard', search: draft('关键词')};
  for (const [columns, rows] of [
    [32, 16],
    [120, 30],
  ]) {
    for (const selected of [0, 13, 23, 24]) {
      const metrics = measurePanel(layoutFor(columns, rows), panel, selected);
      const visible = options.slice(metrics.first, metrics.first + metrics.count);
      assert.ok(visible.includes(options[selected]));
      const excerpts = visible.filter((o) => o.snippet).length;
      assert.equal(metrics.listHeight, visible.length + excerpts);
      const out = cleanText(
        renderToString(
          createElement(
            Box,
            {width: columns, height: rows},
            createElement(DialogPanel, {panel, metrics, selected}),
          ),
          {columns},
        ),
      );
      assert.equal(out.match(/↳.*关键词/g)?.length ?? 0, excerpts, out);
      assert.equal(out.match(/···/g)?.length, 1, out);
      assert.ok(out.includes('└') && out.includes('┘'), out);
    }
  }
});

test('fork and copy titles reserve independent numbers across windows, including archived sessions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-chat-branch-names-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
  });
  const source = {id: 'root', title: '检查项目'};
  const file = join(root, 'archived.jsonl');
  const reserve = (kind, parent, id) =>
    reserveBranchName(root, kind, parent, {id, file: join(root, id + '.jsonl')});
  const first = await reserve('fork', source, 'first');
  assert.equal(first.title, 'fork-检查项目');
  const child = {id: 'first', title: first.title};
  assert.equal((await reserve('fork', child, 'second')).title, 'fork(2)-检查项目');
  const copy = await reserve('copy', child, 'third');
  assert.equal(copy.title, 'copy-检查项目');
  assert.equal((await reserve('copy', {id: 'third', title: copy.title}, 'fourth')).title, 'copy(2)-检查项目');
  assert.equal((await reserve('fork', {...child, title: '改名'}, 'fifth')).title, 'fork-改名');
  assert.equal(
    (await reserve('fork', {...child, title: 'fork-手动命名'}, 'manual')).title,
    'fork-fork-手动命名',
  );
  await writeFile(
    file,
    [
      {type: 'session', id: 'archived'},
      {type: 'session_info', id: 'n', name: 'fork(5)-检查项目'},
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n',
  );
  await archiveSession('archived', true);
  const simultaneous = await Promise.all(Array.from({length: 5}, (_, i) => reserve('fork', source, 's' + i)));
  assert.deepEqual(
    new Set(simultaneous.map((n) => n.title)),
    new Set([6, 7, 8, 9, 10].map((n) => 'fork(' + n + ')-检查项目')),
  );
});

test('cancelled and failed fork naming cannot rename the parent or lose the new session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-chat-fork-recovery-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  const chat = new Chat({cwd: root});
  t.after(async () => {
    await chat.close();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(root, {recursive: true, force: true});
  });
  const parent = {sessionId: 'parent', sessionName: '原始标题'};
  Object.assign(chat.snapshot(), {phase: 'ready', state: parent});
  let mode = 'cancel';
  const titles = [];
  chat.rpc.call = async (req) => {
    if (req.type === 'fork') return {cancelled: mode === 'cancel'};
    if (req.type === 'get_state')
      return mode === 'unchanged'
        ? parent
        : {
            sessionId: mode,
            sessionFile: join(root, mode + '.jsonl'),
          };
    if (req.type === 'set_session_name') {
      titles.push(req.name);
      if (mode === 'fail') throw new Error('unavailable');
      chat.event({type: 'session_info_changed', name: req.name});
    }
    if (req.type === 'get_entries') return {leafId: null, entries: []};
    if (req.type === 'get_commands') return {commands: []};
    return {};
  };
  assert.equal(await chat.forkAtEntry('one'), false);
  mode = 'unchanged';
  assert.equal(await chat.forkAtEntry('one'), false);
  assert.deepEqual(titles, []);
  assert.equal(chat.snapshot().state.sessionName, '原始标题');
  mode = 'fail';
  assert.equal(await chat.forkAtEntry('one'), true);
  assert.equal(chat.snapshot().state.sessionId, 'fail');
  assert.equal(chat.snapshot().state.sessionName, undefined);
  assert.match(chat.snapshot().notice.text, /自动命名失败/);
  chat.snapshot().state = parent;
  mode = 'retry';
  assert.equal(await chat.forkAtEntry('one'), true);
  assert.deepEqual(titles, ['fork-原始标题', 'fork-原始标题']);
  assert.equal(chat.snapshot().state.sessionName, 'fork-原始标题');
  assert.equal(parent.sessionName, '原始标题');
});

test('history rename appends metadata to the selected leaf and refuses concurrent changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-chat-session-actions-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = join(root, 'session.jsonl');
  const source =
    [
      {type: 'session', id: 'stored'},
      ...['请帮我检查这个项目', '第二次', '最后一次'].map((content, i) => ({
        type: 'message',
        id: String(i + 1),
        parentId: i ? String(i) : null,
        message: {role: 'user', content},
      })),
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n';
  await writeFile(file, source);
  const [session] = await listSessions(root, file);
  await renameStoredSession(session, '历史会话');
  const raw = await readFile(file, 'utf8');
  assert.equal(raw.slice(0, source.length), source);
  assert.equal(JSON.parse(raw.slice(source.length)).parentId, '3');
  const [changed] = await listSessions(root, file);
  assert.equal(changed.title, '历史会话');
  assert.equal(changed.firstPrompt, '请帮我检查这个项目');
  assert.equal(changed.preview, '最后一次');
  await writeFile(file, source + '{"type":');
  await assert.rejects(renameStoredSession(changed, '拒绝过期写入'));
  assert.equal(await readFile(file, 'utf8'), source + '{"type":');
  const broken = source + '{"type":\n';
  await writeFile(file, broken);
  const [partial] = await listSessions(root, file);
  await assert.rejects(renameStoredSession(partial, '拒绝写入残缺记录'));
  assert.equal(await readFile(file, 'utf8'), broken);
});

test('parse nested API JSON errors into readable structured error cards', () => {
  const raw = JSON.stringify({
    error: {
      message:
        '{\n "error": {\n "code": 400,\n "message": "API key not valid. Please pass a valid API key.",\n "status": "INVALID_ARGUMENT",\n "details": [{"reason": "API_KEY_INVALID"}]\n }\n}\n',
      code: 400,
      status: 'Bad Request',
    },
  });
  const parsed = parseError(raw);
  assert.equal(parsed.title, '请求失败 · 400 API_KEY_INVALID');
  assert.equal(parsed.message, 'API key not valid. Please pass a valid API key.');
  assert.match(parsed.hint, /\/model/);

  const rows = chatRows([{kind: 'error', id: 'e1', text: raw}], 72, new Set());
  assert.ok(rows.some((r) => r.text.includes('模型认证失败')));
  const details = chatRows([{kind: 'error', id: 'e1', text: raw}], 72, new Set(['e1']));
  assert.ok(details.some((r) => r.text.includes('API_KEY_INVALID')));
  assert.ok(details.some((r) => r.text.includes('API key not valid')));
  assert.ok(!rows.some((r) => r.text.includes('{"error"')));
});

test('capture streaming and persisted thinking blocks and diff-highlight edit tools', (t) => {
  t.mock.method(Date, 'now', () => 1000);
  const transcript = new Transcript();
  transcript.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: '先检查布局'}});
  transcript.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: '和颜色'}});
  assert.equal(transcript.snapshot()[0].kind, 'thinking');
  assert.equal(transcript.snapshot()[0].text, '先检查布局和颜色');
  assert.equal(transcript.snapshot()[0].streaming, true);

  transcript.message({
    role: 'assistant',
    content: [
      {type: 'thinking', thinking: '最终思考过程'},
      {
        type: 'toolCall',
        id: 'edit-1',
        name: 'edit',
        arguments: {path: 'src/a.ts', oldText: 'old()', newText: 'new()'},
      },
      {type: 'text', text: '已完成修改'},
    ],
    stopReason: 'stop',
  });
  const snap = transcript.snapshot();
  assert.deepEqual(
    snap.map((i) => i.kind),
    ['thinking', 'tool', 'assistant'],
  );

  const [thought, summary] = chatRows(snap, 70, new Set());
  assert.equal(thought.text, '已思考');
  assert.match(summary.text, /正在编辑/);
  const expandedRows = chatRows(snap, 70, new Set([summary.tool, 'edit-1']));
  assert.ok(expandedRows.some((r) => r.text === '- old()'));
  assert.ok(expandedRows.some((r) => r.text === '+ new()'));
});

test('render rich markdown tables, aligned code frames, checklists, and ANSI-safe clip', () => {
  const md = [
    '- [x] 完成重构',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 值1 | 值2 |',
    '',
    '```ts',
    'const x = 1;',
    '```',
  ].join('\n');
  const rows = renderMarkdown(md, 60);
  const plain = rows.map((r) => cleanText(r.text));
  assert.ok(plain.some((line) => line.includes('☑ 完成重构') && !line.includes('[x]')));
  assert.ok(plain.some((line) => /^┌─+┬─+┐$/.test(line)));
  assert.ok(plain.some((line) => /│\s*列\u2009?A\s*│\s*列\u2009?B\s*│/.test(line)));
  assert.ok(plain.some((line) => /^├─+┼─+┤$/.test(line)));
  assert.ok(plain.some((line) => /^└─+┴─+┘$/.test(line)));
  assert.ok(rows.some((row) => row.code?.language === 'ts'));
  assert.ok(rows.some((row) => row.codeLine === 'const x = 1;'));
  assert.equal(cleanText(clip('\x1b[31m你好世界\x1b[0m', 5)), '你好…');
  assert.ok(clip('\x1b[31m你好世界\x1b[0m', 5).endsWith('\x1b[0m…'));
});

test('report git working tree status, context gauge thresholds, and Rex split/open commands', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-git-status-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  execFileSync('git', ['init', '-b', 'main'], {cwd: dir, stdio: 'pipe'});
  assert.deepEqual(await gitStatus(dir), {dirty: false, staged: 0, modified: 0, untracked: 0, files: []});
  await writeFile(join(dir, 'a.txt'), 'hello');
  const status = await gitStatus(dir);
  assert.equal(status.dirty, true);
  assert.equal(status.untracked, 1);

  assert.equal(contextGauge({stats: {contextUsage: {percent: 24}}}).label, '24%');
  assert.equal(contextGauge({stats: {contextUsage: {percent: 90}}}).label, '90%');

  const calls = [];
  const ctx = rexContext({REX_BLOCK: 'block:1', REX_CLIENT: 'client:1'});
  await splitWorkspace(ctx, '/tmp/demo', 'right', async (args) => {
    calls.push(args);
    return '';
  });
  await openInRex(ctx, '/tmp/export.html', async (args) => {
    calls.push(args);
    return '';
  });
  assert.deepEqual(calls, [
    ['split', '--split=right', '-c', '/tmp/demo', '-b', 'block:1'],
    ['-C', 'client:1', 'open', '/tmp/export.html'],
  ]);
});

test('list local branches, preserve conflicting edits, and report detached HEAD', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-git-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const run = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Pi Test',
        '-c',
        'user.email=pi@test.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {cwd: dir, encoding: 'utf8', stdio: 'pipe'},
    ).trim();
  const file = join(dir, 'note.txt');
  assert.equal(await gitHead(dir), undefined);
  run('init', '-b', 'main');
  assert.deepEqual(await gitHead(dir), {name: 'main', detached: false});
  await writeFile(file, 'main');
  run('add', 'note.txt');
  run('commit', '--no-gpg-sign', '-m', 'Main');
  run('switch', '-c', 'feature/chat');
  await writeFile(file, 'feature');
  run('commit', '--no-gpg-sign', '-am', 'Feature');
  await checkoutBranch(dir, 'main');
  assert.deepEqual(new Set(await localBranches(dir)), new Set(['main', 'feature/chat']));
  await writeFile(file, 'my edits');
  await assert.rejects(checkoutBranch(dir, 'feature/chat'));
  assert.equal(await readFile(file, 'utf8'), 'my edits');
  assert.deepEqual(await gitHead(dir), {name: 'main', detached: false});
  run('restore', 'note.txt');
  run('switch', '--detach', 'HEAD');
  assert.deepEqual(await gitHead(dir), {name: run('rev-parse', '--short', 'HEAD'), detached: true});
});

test('read existing session metadata even when Pi is appending', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-session-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'session.jsonl');
  const header = JSON.stringify({type: 'session', id: 'one', cwd: dir});
  const named = JSON.stringify({type: 'session_info', name: '原有会话'});
  await writeFile(path, header + '\n' + named + '\n{"partial":');
  await writeFile(
    join(dir, 'unrelated.jsonl'),
    JSON.stringify({type: 'session', id: 'two', cwd: '/unrelated'}),
  );
  const sessions = await listSessions(dir, path);
  assert.deepEqual(
    sessions.map((item) => [item.id, item.title]),
    [['one', '原有会话']],
  );
});

test('run an executable in RPC mode and correlate out-of-order JSONL replies', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'pi-fixture');
  await writeFile(
    path,
    [
      '#!' + process.execPath,
      'const send = record => process.stdout.write(JSON.stringify(record) + "\\n");',
      'let buffer = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", chunk => {',
      '  const lines = (buffer + chunk).split("\\n"); buffer = lines.pop();',
      '  for (const line of lines) {',
      '    const {type, id} = JSON.parse(line);',
      '    const data = { argv: process.argv.slice(2), note: "分隔符\\u2028双宽文本" };',
      '    setTimeout(() => send({type:"response", command:type, id, success:true, data}), type === "get_state" ? 20 : 0);',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );
  const exits = [];
  const rpc = new PiProcess(
    {cwd: dir, executable: path, session: 'old-session'},
    () => {},
    (error) => exits.push(error),
  );
  t.after(() => rpc.close());
  rpc.start();
  const [state, stats] = await Promise.all([
    rpc.call({type: 'get_state'}),
    rpc.call({type: 'get_session_stats'}),
  ]);
  assert.deepEqual(state.argv, ['--mode', 'rpc', '--session', 'old-session']);
  assert.equal(stats.note, '分隔符\u2028双宽文本');
  await rpc.close();
  assert.deepEqual(exits, []);
});

test('group adjacent steps, preserve turn boundaries and keep failures visible', () => {
  const tool = {kind: 'tool', id: 'read', name: 'read', status: 'done', output: 'file contents'};
  const items = [
    {kind: 'thinking', id: 'think', text: 'preview text'},
    tool,
    {...tool, id: 'ls', name: 'ls'},
    {kind: 'assistant', id: 'a', text: '结果'},
    {...tool, id: 'fail', status: 'failed', output: 'denied api_key=private'},
  ];
  const rows = chatRows(items, 70, new Set());
  const visible = rows.filter((row) => row.text);
  assert.deepEqual(
    visible.map((row) => row.text),
    ['已思考', '读取 1 个文件，检索 1 次', '结果', '读取', 'denied api_key=***'],
  );
  assert.equal(visible[3].status.text, '✗ 失败');
  assert.deepEqual(visible[1].children, ['read', 'ls']);
  const expanded = chatRows(items, 70, new Set([visible[1].tool, 'read']));
  assert.ok(expanded.some((row) => row.text === tool.output));
  assert.ok(expanded.every((row) => !row.text.includes('preview text')));
  assert.equal(parseError('Bearer abc123').message, 'Bearer ***');
});

test('archive is reversible without changing Pi history or showing hidden sessions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-archive-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(root, {recursive: true, force: true});
  });
  const path = join(root, 'history.jsonl');
  const original = JSON.stringify({type: 'session', cwd: root, id: 'abc'}) + '\n';
  await writeFile(path, original);
  await archiveSession('abc', true);
  const sessions = await listSessions(root, path);
  assert.equal(sessions[0].archived, true);
  assert.deepEqual(
    sessionRows(sessions, 'abc', 0, () => {}),
    [],
  );
  assert.equal(sessionRows(sessions, 'abc', 3, () => {}).length, 1);
  await archiveSession('abc', false);
  assert.equal((await listSessions(root, path))[0].archived, false);
  assert.equal(await readFile(path, 'utf8'), original);
  await pinSession('abc', true);
  assert.equal(sessionRows(await listSessions(root, path), 'abc', 1, () => {})[0].session.id, 'abc');
  await pinSession('abc', false);
  assert.equal((await listSessions(root, path))[0].pinned, false);
  assert.equal(await readFile(path, 'utf8'), original);
  assert.ok(writeLocal('draft:one', '未发送'));
  assert.equal(readLocal('draft:one'), '未发送');
  assert.equal(readLocal('draft:two'), '');
  assert.ok(writeLocal('draft:one', ''));
  assert.equal(readLocal('draft:one'), '');
});

test('archive the open pinned session immediately, even during a concurrent refresh', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-chat-archive-list-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(root, {recursive: true, force: true});
  });
  const cwd = await realpath(root);
  const folder = join(root, 'sessions', '--' + cwd.slice(1).replaceAll('/', '-') + '--');
  await mkdir(folder, {recursive: true});
  for (const id of ['abc', 'other']) {
    await writeFile(join(folder, id + '.jsonl'), JSON.stringify({type: 'session', id, cwd}) + '\n');
  }
  await pinSession('abc', true);
  const chat = new Chat({cwd, executable: 'pi'});
  await chat.refreshSessions();
  const lines = () => sessionRows(chat.snapshot().sessions, 'abc', 0, () => {});
  assert.ok(lines().find((line) => line.session.id === 'abc').session.pinned);
  const pending = chat.refreshSessions();
  await chat.setArchived('abc', true);
  const ids = () => lines().flatMap((line) => (line.session ? [line.session.id] : []));
  assert.deepEqual(ids(), ['other']);
  await pending;
  assert.deepEqual(ids(), ['other']);
  await chat.refreshSessions();
  assert.deepEqual(ids(), ['other']);
  await chat.setArchived('abc', false);
  assert.deepEqual(ids().sort(), ['abc', 'other']);
  assert.ok(lines().find((line) => line.session.id === 'abc').session.pinned);
});

test('group by calendar day, keep named sessions and distinguish duplicates', () => {
  const now = new Date(2026, 11, 13, 0, 5);
  assert.equal(sessionGroup(now.getTime() - 600000, now), '昨天');
  assert.equal(sessionGroup(now.getTime() - 7 * 86400000, now), '更早');
  const rows = sessionRows(
    [
      {id: 'a', title: 'hello', modified: +now, preview: '修复点击'},
      {id: 'b', title: 'hello', modified: +now - 60000},
      {id: 'c', title: 'later', modified: +now - 600000},
    ],
    undefined,
    0,
    () => {},
  );
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((r) => r.session.id),
    ['a', 'b', 'c'],
  );
  assert.equal(promptTitle('请帮我调整侧栏布局。'), '调整侧栏布局');
  assert.deepEqual(wrap('中文排版。', 8), ['中文排', '版。']);
  assert.deepEqual(wrap('中文排版。', 8, true), ['中文排版', '。']);
});

test('copy full code even while folded, keep headers and long lines aligned', () => {
  assert.equal(cellWindow('abc中文👩‍💻!', 4, 5), ' 文👩‍💻');
  assert.equal(cellWindow('hello👩‍💻', 0, 6), 'hello');
  const source = Array.from({length: 22}, (_, i) => 'const value' + i + ' = "中文";').join('\n');
  const item = {kind: 'assistant', id: 'example', text: '~~~ts\n' + source + '\n~~~'};
  const rows = chatRows([item], 36, new Set());
  const header = rows.find((r) => r.code);
  assert.equal(header.code.source, source);
  assert.match(rows.find((r) => r.tool).text, /展开其余 16 行/);
  assert.equal(
    rows.some((r) => r.text.includes('value21')),
    false,
  );
  const open = chatRows([item], 36, new Set([header.code.id]));
  assert.ok(open.some((r) => r.text.includes('value21')));
  const rendered = cleanText(
    renderToString(createElement(TranscriptRow, {width: 36, row: header}), {columns: 36}),
  );
  assert.equal(widthOf(rendered), 36);
  assert.match(rendered, /^╭─ ts ─+ 查看  ⧉  ─╮$/);
  const bodyRow = rows.find((r) => r.codeLine !== undefined);
  const renderedBody = cleanText(
    renderToString(createElement(TranscriptRow, {width: 36, row: bodyRow}), {columns: 36}),
  );
  assert.equal(widthOf(renderedBody), 36);
  assert.match(renderedBody, /^│  const value0 .*│$/);
  const footer = rows.find((r) => r.codeEnd);
  const renderedFooter = cleanText(
    renderToString(createElement(TranscriptRow, {width: 36, row: footer}), {columns: 36}),
  );
  assert.equal(widthOf(renderedFooter), 36);
  assert.match(renderedFooter, /^╰─ ▸ 展开其余 16 行 ─+╯$/);
  const plainBlock = chatRows([{kind: 'assistant', id: 'plain', text: '```\ndist\n```'}], 36, new Set());
  const plainHeader = cleanText(
    renderToString(createElement(TranscriptRow, {width: 36, row: plainBlock.find((r) => r.code)}), {
      columns: 36,
    }),
  );
  assert.equal(widthOf(plainHeader), 36);
  assert.match(plainHeader, /^╭─+ 查看  ⧉  ─╮$/);
  assert.doesNotMatch(plainHeader, /text/);
  const plainFooter = cleanText(
    renderToString(createElement(TranscriptRow, {width: 36, row: plainBlock.find((r) => r.codeEnd)}), {
      columns: 36,
    }),
  );
  assert.equal(plainFooter, '╰' + '─'.repeat(34) + '╯');
  const narrowLang = chatRows(
    [{kind: 'assistant', id: 'narrow', text: '```typescript\nconst a = 1;\n```'}],
    20,
    new Set(),
  ).find((r) => r.code);
  assert.equal(narrowLang.code.language, 'typescript');
  const renderedNarrow = cleanText(
    renderToString(createElement(TranscriptRow, {width: 20, row: narrowLang}), {columns: 20}),
  );
  assert.equal(widthOf(renderedNarrow), 20);
  assert.match(renderedNarrow, /^╭─ ty… ─ 查看  ⧉  ─╮$/);
});

test('composer stays compact without a permanent toolbar', () => {
  for (const columns of [32, 36, 45, 48, 64, 80, 120, 166]) {
    for (const busy of [false, true]) {
      const layout = layoutFor(columns, 24);
      const props = {
        layout,
        value: '内容',
        view: editorView(draft('内容'), layout.lane - 6, 1),
        model: 'DeepSeek very long name',
        thinking: 'Medium',
        ready: !busy,
        busy,
      };
      const screen = cleanText(renderToString(createElement(Composer, props), {columns}));
      assert.doesNotMatch(screen, /📎|\uf4fb|Ctrl\+|Send|Steer|Stop/);
      assert.equal(layout.formHeight, 3);
      assert.equal(screen.split('\n').length, layout.formHeight);
    }
  }
});

test('workspace footer shortens only the home directory and preserves trailing path segments', () => {
  const label = (cwd, width = 80, branch) =>
    cleanText(renderToString(createElement(WorkspaceLabel, {cwd, width, branch}), {columns: width}));
  const home = homedir();
  assert.equal(label(home), '~');
  assert.equal(label(join(home, 'Downloads')), '~/Downloads');
  assert.equal(label(home + '-other'), home + '-other');
  const cwd = join(home, 'workspace', 'repo', 'rex-pi-chat');
  assert.equal(label(cwd, 60, {name: 'main'}), 'main · ~/workspace/repo/rex-pi-chat');
  assert.equal(label(cwd, 25, {name: 'main'}), 'main · …/repo/rex-pi-chat');
  assert.equal(label(join(home, 'workspace', '中文项目'), 10), '…/中文项目');
});

test('model and thinking anchors follow the bottom border at every width', () => {
  for (const columns of [32, 44, 65, 136]) {
    const layout = layoutFor(columns, 34);
    const model = '测试模型 Gemini 4 Argon';
    const props = {
      layout,
      value: '',
      view: editorView(draft(), layout.lane - 6, 1),
      model,
      thinking: 'High',
      ready: true,
      busy: false,
    };
    const screen = cleanText(renderToString(createElement(Composer, props), {columns}));
    const line = screen.split('\n')[2];
    assert.match(line, /^╰─+ .* · High ──╯$/);
    assert.equal(widthOf(line), layout.lane);
    assert.doesNotMatch(screen, /Send|Steer|Stop/);
    const anchors = composerTriggerLayout(layout.lane, model, 'High');
    const column = (label) => widthOf(line.slice(0, line.indexOf(label)));
    assert.equal(column(anchors.modelLabel), anchors.modelOffset);
    assert.equal(column('High'), anchors.levelOffset);
  }
});

test('context gauge represents used window tokens independently of session totals', () => {
  const state = (percent) => ({
    stats: {tokens: {total: 99999}, contextUsage: {percent, tokens: 8000, contextWindow: 32000}},
  });
  assert.deepEqual(
    [0, 25, 50, 75, 100].map((n) => contextGauge(state(n)).icon),
    ['○', '◔', '◑', '◕', '●'],
  );
  assert.equal(contextDetails(state(25)), '25% used · 8,000 / 32,000 tokens');
  assert.equal(contextGauge(state(25)).tokens, '8k / 32k');
  assert.equal(contextGauge(state(null)), undefined);
  assert.match(contextDetails(state(null)), /unavailable/);
  for (const columns of [38, 136]) {
    const layout = layoutFor(columns, 32);
    const menu = measurePanel(
      layout,
      {
        variant: 'context',
        title: 'Context window',
        description: contextDetails(state(25)),
        options: [{label: 'Compact context'}],
      },
      0,
    );
    assert.equal(menu.x, layout.laneLeft + Math.floor((layout.lane - menu.width) / 2));
    assert.equal(menu.y, Math.floor((layout.rows - menu.height) / 2));
  }
});

test('select whole graphemes across terminal cells in either direction without copying UI', () => {
  const rows = [
    {text: '\x1b[1m前文👩‍💻e\u0301\x1b[0m'},
    {text: ''},
    {text: '╭─ ts ───╮', code: {id: 'block', source: '内容'}},
    {text: '  内容', codeLine: '内容'},
    {text: '╰────────╯', skipSelection: true},
    {text: 'copy fork', copy: 'original answer'},
  ];
  const a = {x: 3, y: 0},
    b = {x: 12, y: 5};
  assert.equal(selectedText(rows, 20, range(b, a)), '文👩‍💻e\u0301\n\n内容');
  assert.equal(selectedText(rows, 20, range(a, b)), selectedText(rows, 20, range(b, a)));
  assert.deepEqual(lineSelection(rows[0], 0, 20, range({x: 5, y: 0}, {x: 5, y: 0})), {
    before: '前文',
    selected: '👩‍💻',
    after: 'e\u0301',
  });
  assert.equal(selectedText(rows, 20, range({x: 4, y: 3}, {x: 5, y: 3})), '内容');
  const code = 'if (true) {\n\n  const name = "这是一个很长的测试";\n}';
  const rendered = renderMarkdown('~~~ts\n' + code + '\n~~~', 22);
  assert.equal(selectedText(rendered, 22, range({x: 0, y: 0}, {x: 21, y: rendered.length - 1})), code);
});

test('send file contents through Pi and show only compact attachment names in chat', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-chat-files-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const paths = [join(root, '说明 文本.md'), join(root, '截图.png')];
  await writeFile(paths[0], '第一行\n第二行');
  await writeFile(paths[1], png);
  const files = await readAttachments(paths);
  const {message, images} = attachmentPayload('分析截图', files);
  assert.ok(message.includes('第一行\\n第二行'));
  assert.ok(!message.includes(root));
  assert.deepEqual(images, [{type: 'image', mimeType: 'image/png', data: png.toString('base64')}]);
  const recovered = recoverPrompt([{type: 'text', text: message}, ...images]);
  assert.equal(recovered.text, '分析截图');
  assert.deepEqual(attachmentPayload(recovered.text, recovered.files), {message, images});
  assert.deepEqual(attachmentPayload('', [files[1]]), {message: '', images});
  assert.deepEqual(attachmentPayload('hello', []), {message: 'hello'});
  const transcript = new Transcript();
  transcript.message({
    role: 'user',
    content: [
      {type: 'text', text: message},
      ...images,
      {
        type: 'text',
        text: '[Image: original 2000x1000, displayed at 1000x500. Multiply coordinates by 2.0 to map to original image.]',
      },
    ],
  });
  assert.equal(transcript.snapshot()[0].text, '分析截图\n[附件 · 说明 文本.md]\n[图片]');
  await assert.rejects(readAttachments([root]), /常规文件/);
  assert.throws(() => attachment('blank', Buffer.alloc(0)), /空文件/);
  assert.throws(() => attachment('file', Buffer.from('%PDF-1.7')), /仅支持/);
  assert.throws(() => attachment('bad.bin', Buffer.from([0xff, 0xfd])), /UTF-8/);
  assert.throws(() => attachment('big.txt', Buffer.alloc(128 * 1024 + 1, 65)), /128 KiB/);
  assert.throws(() => attachment('big.png', Buffer.alloc(16 * 1024 * 1024 + 1)), /16 MiB/);
});

test('show pending attachments and management even without a caption', () => {
  for (const columns of [32, 48, 80, 144]) {
    const layout = layoutFor(columns, 24, 1, true);
    const screen = cleanText(
      renderToString(
        createElement(Composer, {
          layout,
          value: '',
          view: editorView(draft(), layout.lane - 6, 1),
          model: 'Local',
          thinking: 'High',
          filenames: ['剪贴板.png', 'note.txt'],
          ready: true,
          busy: false,
        }),
        {columns},
      ),
    );
    assert.match(screen, /2 个附件.*管理/);
    assert.doesNotMatch(screen, /📎|\uf4fb|Send/);
    assert.equal(screen.split('\n').length, layout.formHeight);
  }
});

test('quiet transcript groups real tools, deduplicates files and marks model transitions', () => {
  const tool = (id, name, path) => ({id, kind: 'tool', name, args: {path}, status: 'done', output: ''});
  const first = {kind: 'user', id: 'one', text: '你好'};
  const answer = {kind: 'assistant', id: 'two', text: '完成', reply: {model: 'one', provider: 'local'}};
  const items = [
    first,
    tool('a', 'read', 'a.ts'),
    tool('b', 'read', 'a.ts'),
    tool('c', 'write', 'b.ts'),
    tool('d', 'bash', ''),
    answer,
    {...first, id: 'other'},
    {...answer, id: 'three', reply: {model: 'two', provider: 'local'}},
  ];
  const rows = chatRows(items, 72, new Set());
  assert.equal(rows.filter((r) => r.bubble && !r.bubble.edge).length, 2);
  assert.ok(rows.some((r) => r.text === '读取 1 个文件'));
  assert.ok(rows.some((r) => r.tool === 'c' && r.text.includes('b.ts')));
  assert.ok(rows.some((r) => r.tool === 'd' && r.text === '命令'));
  const separator = rows.findIndex((r) => r.divider && r.text.includes('one → two'));
  assert.ok(separator > 0);
  assert.equal(rows[separator + 2].bubble.turn, 1);
  assert.equal(rows[separator + 2].anchor, 6);
  const x = 4;
  assert.equal(selectedText(rows, 72, range({x, y: 1}, {x: x + 1, y: 1})), '你');
});

test('short prompts have blank padding without including decoration in selection or search', () => {
  for (const text of ['你好哇', 'A', '👩‍💻']) {
    const rows = chatRows([{kind: 'user', id: 'one', text}], 48, new Set()).filter((r) => r.bubble);
    assert.deepEqual(
      rows.map((r) => r.bubble.edge),
      ['top', undefined, 'bottom'],
    );
    assert.ok(rows.every((r) => r.bubble.textWidth === 42 && r.bubble.turn === 0 && r.anchor === 0));
    assert.equal(selectedText(rows, 48, range({x: 0, y: 0}, {x: 47, y: 2})), text);
    assert.equal(findMatches(rows, 48, text)[0].start.y, 1);
    assert.deepEqual(findMatches(rows, 48, '▀'), []);
    const native = rows.map((row) =>
      renderToString(createElement(TranscriptRow, {row, width: 48, nativeSelect: true}), {columns: 48}),
    );
    assert.doesNotMatch(native.join(''), /[▀▄]/);
  }
  const text = '第一段\n\n第二段';
  const rows = chatRows([{kind: 'user', id: 'two', text}], 48, new Set());
  assert.equal(selectedText(rows, 48, range({x: 0, y: 0}, {x: 47, y: rows.length - 1})), text);
});

test('search spans wrapped Chinese, matches code case-insensitively and skips action rows', () => {
  const rows = [
    {text: '中文测', anchor: 0},
    {text: '试内容', anchor: 0},
    {text: 'copy', copy: 'foo', anchor: 0},
    {text: '  TEST', codeLine: 'TEST', anchor: 1},
  ];
  const [hit] = findMatches(rows, 30, '测试');
  assert.equal(hit.start.x, 4);
  assert.equal(hit.end.y, 1);
  assert.equal(findMatches(rows, 30, 'copy').length, 0);
  const [code] = findMatches(rows, 30, 'test');
  assert.equal(selectedText(rows, 30, code), 'TEST');
  const source = '~~~js\n' + 'hello\n'.repeat(20) + 'needle\n~~~';
  assert.equal(
    findMatches(renderMarkdown(source, 30, 'a', new Set(['search:code'])), 30, 'needle').length,
    1,
  );
  assert.equal(findMatches(renderMarkdown(source, 30), 30, 'needle').length, 0);
});

test('soft-wrap mixed Chinese, paths and ANSI styles without breaking file names', () => {
  const lines = renderMarkdown(
    '项目入口在 ' + String.fromCharCode(96) + 'src/app.tsx' + String.fromCharCode(96) + '。建议先看。',
    18,
  );
  assert.ok(lines.some((l) => cleanText(l.text).includes('src/app.tsx。')));
  assert.ok(lines.every((l) => widthOf(l.text) <= 18));
  assert.deepEqual(wrap('/Users/dev/workspace/repo/rex-pi-chat/src/app.tsx', 18), [
    '/Users/dev/',
    'workspace/repo/',
    'rex-pi-chat/src/',
    'app.tsx',
  ]);
});

test('selection and search preserve spaces at soft breaks and respect explicit newlines', () => {
  const text = '检查 hello world 和 src/path/to/the/app.tsx 的换行';
  for (const width of [12, 16, 23, 40]) {
    for (const prefix of ['', '1. ']) {
      const rows = renderMarkdown(prefix + text, width);
      assert.equal(
        selectedText(rows, width, range({x: 0, y: 0}, {x: width, y: rows.length - 1})),
        prefix + text,
      );
      const hits = findMatches(rows, width, 'hello world 和 src/path');
      assert.equal(hits.length, 1);
      assert.equal(selectedText(rows, width, hits[0]), 'hello world 和 src/path');
    }
    const rows = chatRows([{kind: 'user', id: 'a', text: 'hello world\n中文'}], width, new Set());
    assert.equal(findMatches(rows, width, 'world中文').length, 0);
    assert.equal(selectedText(rows, width, findMatches(rows, width, 'hello world')[0]), 'hello world');
  }
});

test('collapsed pasted text stays editable and is never sent as a placeholder', () => {
  const raw = '中文\n'.repeat(18);
  const next = pasteDraft(draft('prefix'), raw);
  const view = editorView(next, 50, 3);
  assert.match(view.rows[0], /已粘贴/);
  assert.equal(view.clicked(10, 0).fold, undefined);
  assert.equal(insert(next, 'suffix').text, 'prefix' + raw + 'suffix');
  assert.equal(edit(next, '', {backspace: true}, 50).text, 'prefix');
  const before = edit(next, '', {leftArrow: true}, 50);
  assert.equal(before.cursor, 6);
  assert.equal(edit(before, '', {delete: true}, 50).text, 'prefix');
});

test('search history on demand, including replies but excluding thoughts and tool output', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'chat-search-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const path = join(root, 'a.jsonl');
  const sessions = [{path, id: 'a'}];
  const messages = [
    {role: 'user', content: '请分析项目'},
    {
      role: 'assistant',
      content: [
        {type: 'thinking', thinking: '私有思考'},
        {type: 'text', text: 'Needle 目标'},
      ],
    },
    {role: 'toolResult', content: '工具日志'},
  ];
  await writeFile(path, messages.map((message) => JSON.stringify({type: 'message', message})).join('\n'));
  const controller = new AbortController();
  for (const text of ['分析', 'needle', '目标'])
    assert.ok((await searchHistory(sessions, text, controller.signal)).has('a'));
  for (const text of ['私有思考', '工具日志'])
    assert.equal((await searchHistory(sessions, text, controller.signal)).size, 0);
  controller.abort();
  assert.equal((await searchHistory(sessions, '分析', controller.signal)).size, 0);
});

test('match file paths with line ranges, locate clicked cells and review Git sections', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'chat-review-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const run = (...args) => execFileSync('git', args, {cwd: root});
  run('init', '-q');
  await writeFile(join(root, 'panels.tsx'), 'one\n');
  run('add', 'panels.tsx');
  await writeFile(join(root, 'panels.tsx'), 'two\n');
  await writeFile(join(root, 'notes.txt'), 'not included');
  const review = await gitDiffIndex(root);
  assert.deepEqual(
    review.map((f) => f.section),
    ['Unstaged', 'Staged', 'Untracked'],
  );
  assert.ok((await diffPage(root, review[0])).lines.includes('+two'));
  assert.ok((await diffPage(root, review[1])).lines.includes('+one'));
  assert.equal(review[2].path, 'notes.txt');
  assert.ok(!JSON.stringify(review).includes('not included'));
  const files = await projectFiles(root, '', new AbortController().signal);
  assert.deepEqual(matchPaths(files, 'pnls:14-19'), ['panels.tsx:14-19']);
  assert.equal(targetAt('入口 src/panels.tsx:31。', 7), 'src/panels.tsx:31');
  assert.equal(targetAt('入口 src/panels.tsx:31。', 2), undefined);
});

test('typography: emphasis, inline code, code wrap marker, links, rules and plain user text', () => {
  applyScheme('dark');
  const width = 40;

  // Strong is brighter than body text; CJK emphasis gains an underline, Latin keeps plain italic.
  const strong = renderMarkdown('**重点**', width)[0].text;
  assert.ok(strong.includes(ansi.boldOn + ansi.fgAccent), JSON.stringify(strong));
  const cjkEm = renderMarkdown('*强调*', width)[0].text;
  assert.ok(cjkEm.includes(ansi.underlineOn) && !cjkEm.includes(ansi.fgSecondary), JSON.stringify(cjkEm));
  const latinEm = renderMarkdown('*stress*', width)[0].text;
  assert.ok(latinEm.includes(ansi.italicOn) && !latinEm.includes(ansi.underlineOn), JSON.stringify(latinEm));
  // Emphasis inside a link must not cut the link underline short.
  const linkEm = renderMarkdown('[看 *这里* 吧](https://a.dev/x)', 60)[0].text;
  assert.equal(linkEm.split(ansi.underlineOff).length - 1, 1, JSON.stringify(linkEm));

  // CJK/Latin text stays compact without terminal full-cell thin-space gaps; inline code uses foreground accent.
  const source = '使用React和Node22渲染，`npm`不变';
  const rows = renderMarkdown(source, width);
  assert.equal(cleanText(rows[0].text).replace(/\u00a0/g, ' '), '使用React和Node22渲染，npm不变');
  assert.ok(rows[0].text.includes(ansi.fgInlineCode + 'npm'));
  assert.ok(!rows[0].text.includes('\x1b[48;2;'));
  assert.equal(
    selectedText(rows, width, range({x: 0, y: 0}, {x: width, y: rows.length - 1})),
    '使用React和Node22渲染，npm不变',
  );
  const hit = findMatches(rows, width, 'React和Node22');
  assert.equal(hit.length, 1);
  assert.equal(selectedText(rows, width, hit[0]), 'React和Node22');

  // Wrapped code continuations carry a marker, but copies keep the original source.
  const code = 'const message = "a long line that must wrap";';
  const codeRows = renderMarkdown('```ts\n' + code + '\n```', 24);
  const lines = codeRows.filter((r) => r.codeLine !== undefined);
  assert.ok(lines.length > 1 && lines.slice(1).every((r) => cleanText(r.text).startsWith('↪ ')));
  assert.ok(cleanText(lines[0].text).startsWith('  '));
  assert.equal(selectedText(codeRows, 24, range({x: 0, y: 0}, {x: 23, y: codeRows.length - 1})), code);

  // A label that restates its URL shows the clickable URL once.
  const dup = cleanText(renderMarkdown('[github.com/a/b](https://github.com/a/b/)', 60)[0].text);
  assert.equal(dup, 'https://github.com/a/b/');
  assert.equal(targetAt(dup, 3), 'https://github.com/a/b/');
  const named = cleanText(renderMarkdown('[文档](https://a.dev)', 60)[0].text);
  assert.equal(named, '文档 (https://a.dev)');

  // Horizontal rules span the prose measure and stay out of copies.
  const hr = renderMarkdown('a\n\n---\n\nb', width).find((r) => r.text.startsWith('─'));
  assert.equal(hr.text, '─'.repeat(width));
  assert.equal(hr.skipSelection, true);

  // User messages are not bolded wholesale.
  const user = chatRows([{kind: 'user', id: 'u', text: '你好\n第二行'}], width, new Set());
  assert.ok(user.filter((r) => r.bubble && r.text).every((r) => !r.bold));
});
