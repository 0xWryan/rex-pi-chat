import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {Box, renderToString} from 'ink';
import {createElement} from 'react';

import {
  BUILTIN_COMMANDS,
  BUSY_SAFE_COMMANDS,
  clampDragPoint,
  helpChoices,
  isBuiltinOrBash,
  mergeAttachments,
  normalizeOffset,
  pushBoundedHistory,
  reflowOffset,
  setBounded,
  setBoundedMap,
} from '../dist/app-helpers.js';
import {draft} from '../dist/editor.js';
import {renderMarkdown} from '../dist/markdown.js';
import {
  CHANGELOG,
  DialogPanel,
  formatSplitPreview,
  measurePanel,
  SlashPopup,
  slashBounds,
  Welcome,
} from '../dist/panels.js';
import {OrchestratorWidgetTracker} from '../dist/orchestrator.js';
import {
  DEFAULT_UI_SETTINGS,
  readUiSettings,
  writeUiSettings,
  writeUiSettingsAsync,
} from '../dist/settings.js';
import {indexSubagents, parseAsyncWidgetSnapshot} from '../dist/subagents.js';
import pkg from '../package.json' with {type: 'json'};
import {LAYER, Pointer} from '../dist/pointer.js';
import {findMatches, searchSelection, lineSelection, range, selectedText} from '../dist/selection.js';
import {listSessions, readLocal, readSessionOrigin, searchHistory} from '../dist/sessions.js';
import {ActivityLine, Spinner} from '../dist/spinner.js';
import {cleanText, clip, hasSelectedModel, widthOf} from '../dist/text.js';
import {applyScheme} from '../dist/theme.js';
import {Transcript} from '../dist/transcript.js';
import {writeLocalAsync} from '../dist/use-drafts.js';
import {chatRows, createChatLayout, layoutFor, TranscriptRow} from '../dist/views.js';

test('resize keeps the reading position inside the same message or its leading gap', () => {
  const rows = (ids) => ids.map((anchor) => ({anchor, text: ''}));
  const before = rows([0, undefined, 1, 1, 1, 1, undefined, 2]);
  const after = rows([0, 0, 0, undefined, 1, 1, undefined, 2]);
  assert.equal(reflowOffset(before, after, 1, 7), 3);
  assert.equal(reflowOffset(before, after, 2, 7), 4);
  assert.equal(reflowOffset(before, after, 5, 7), 5);
  assert.equal(reflowOffset(before, after, 7, 4), 4);
  assert.equal(reflowOffset(before, [], 6, 0), 0);
});

test('reuse stable history during streaming without changing grouping, anchors or model separators', (t) => {
  t.after(() => applyScheme('dark'));
  const layout = createChatLayout();
  const history = [
    {kind: 'user', id: 'u', text: '第一轮'},
    {kind: 'assistant', id: 'a', text: '已完成', reply: {model: 'a', turnIndex: 0}},
    {kind: 'user', id: 'v', text: '第二轮'},
    {kind: 'tool', id: 't', name: 'read', status: 'done', output: 'ok'},
  ];
  const thinking = {kind: 'thinking', id: 'thinking-live', text: '分析中', streaming: true};
  const answer = {kind: 'assistant', id: 'live', streamIndex: 0, text: '回复'};
  const open = new Set(['steps:t', 'thinking-live']);
  const check = (tail, width = 60, expanded = open, focus) => {
    const items = history.concat(tail);
    const rows = layout(items, width, expanded, focus);
    assert.deepEqual(rows, chatRows(items, width, expanded, focus));
    return rows;
  };
  const initial = check([thinking]);
  const tool = {kind: 'tool', id: 't2', name: 'bash', status: 'running', output: 'running'};
  assert.equal(check([tool])[0], initial[0]);
  check([{...tool, output: 'running 2'}]);
  const next = check([{...thinking, streaming: false}, answer]);
  assert.equal(initial[0], next[0]);
  check(
    [
      {...thinking, streaming: false},
      {...answer, text: '回复内容'},
    ],
    36,
  );
  check([thinking], 36, new Set(), 'steps:t');
  check([answer]);
  // Model dividers have no per-item cache, so identity verifies prefix reuse.
  const divider = {kind: 'model', id: 'm', from: {id: 'a'}, to: {id: 'b'}};
  const split = (text) =>
    check([
      divider,
      {...answer},
      {...tool, status: 'waiting'},
      {...answer, id: 'live-3', streamIndex: 1, text},
    ]);
  const cached = split('后').find((row) => row.anchor === history.length && row.divider);
  assert.ok(cached);
  assert.ok(split('后续').includes(cached));
  applyScheme('light');
  check([answer]);
  history[0] = {...history[0], text: '更新后的提问'};
  check([answer]);
  check([{...answer, id: 'final', reply: {model: 'b', turnIndex: 1}}]);
  assert.deepEqual(layout([], 60, open), []);
});

test('center the welcome panel and keep its actions visible on short or narrow screens', () => {
  for (const [width, height] of [
    [28, 4],
    [28, 9],
    [52, 8],
    [52, 10],
    [108, 30],
  ]) {
    const screen = cleanText(renderToString(createElement(Welcome, {width, height}), {columns: width}));
    assert.ok(screen.includes('Pi Chat  v' + pkg.version));
    assert.match(screen, /恢复会话 +Ctrl\+R/);
    assert.doesNotMatch(screen, /更新日志|退出|工具记录|协作中心|最近会话/);
    assert.equal(screen.includes('███'), height >= 10 && width >= 52);
    const lines = screen.split('\n');
    assert.ok(lines.length <= height && lines.every((line) => widthOf(line) <= width));
    if (width === 108) {
      assert.equal(lines[10].indexOf('╭'), 20);
      assert.equal(lines[19].indexOf('╰'), 20);
    }
  }
  assert.ok(BUILTIN_COMMANDS.has('/changelog') && BUSY_SAFE_COMMANDS.has('/changelog'));
  assert.ok(CHANGELOG.every((entry) => widthOf(entry.label) <= 22));
});

test('welcome distinguishes Pi placeholder models and reports inbound collaboration status', () => {
  assert.equal(hasSelectedModel(undefined), false);
  assert.equal(hasSelectedModel({id: 'unknown'}), false);
  assert.equal(hasSelectedModel({id: 'real-model'}), true);
  const view = (listenStatus, setupHint, width = 100, height = 24) =>
    cleanText(
      renderToString(
        createElement(Welcome, {
          width,
          height,
          setupHint,
          listenStatus,
          project: 'project',
        }),
        {columns: width},
      ),
    );
  assert.match(view('online', true), /pi-chat pi.*\/login/);
  assert.doesNotMatch(view('online', true), /--no-listen/);
  assert.doesNotMatch(view('disabled', false), /\/login|--no-listen/);
  assert.match(view('auto', false), /自动接收任务/);
  assert.match(view('failed', true), /窗口监听失败/);
  for (const [width, height] of [
    [28, 12],
    [48, 16],
    [56, 17],
    [80, 24],
  ]) {
    const lines = view('online', true, width, height).split('\n');
    assert.ok(lines.length <= height && lines.every((line) => widthOf(line) <= width));
    assert.match(lines.join('\n'), /Ctrl\+R/);
  }
});

const mockNode = (left, top, width, height, parentNode) => ({
  parentNode,
  yogaNode: {
    getComputedLeft: () => left,
    getComputedTop: () => top,
    getComputedWidth: () => width,
    getComputedHeight: () => height,
    getComputedBorder: () => 0,
  },
});

test('Pointer prioritizes higher layer over smaller underlying hit target and supports minLayer', () => {
  const pointer = new Pointer();
  const hits = [];
  // Underlying small transcript button (e.g. Copy icon, area 4) on default layer 0
  const smallBtn = mockNode(12, 10, 4, 1);
  // Wide SlashPopup item (area 56) overlapping the small button on LAYER.popup
  const popupItem = mockNode(8, 10, 56, 1);
  // Popup outer container (area 58*6) on LAYER.popup
  const popupBox = mockNode(7, 8, 58, 6);

  pointer.add(smallBtn, {scope: 'main', layer: LAYER.main, press: () => hits.push('smallBtn')});
  pointer.add(popupBox, {scope: 'main', layer: LAYER.popup, press: () => hits.push('popupBox')});
  pointer.add(popupItem, {scope: 'main', layer: LAYER.popup, press: () => hits.push('popupItem')});

  // Click over smallBtn inside popupItem: popupItem (layer 10) beats smallBtn (layer 0) despite larger area!
  assert.equal(pointer.press({x: 13, y: 10}, 'main'), true);
  assert.deepEqual(hits, ['popupItem']);

  // Click on popup border (inside popupBox, outside popupItem): hits popupBox, not underlying layer 0
  assert.equal(pointer.press({x: 7, y: 8}, 'main', LAYER.popup), true);
  assert.deepEqual(hits, ['popupItem', 'popupBox']);

  // Click outside popup with minLayer = LAYER.popup: misses (allowing outside click to dismiss popup)
  assert.equal(pointer.press({x: 2, y: 2}, 'main', LAYER.popup), false);
  assert.deepEqual(hits, ['popupItem', 'popupBox']);
});

test('soft wrap joiners preserve CJK and emoji cell coordinates across search paths', () => {
  for (const prefix of ['中文', '中😀']) {
    const rows = [
      {text: prefix + '甲', anchor: 0, continued: false},
      {text: '乙' + prefix + '尾', anchor: 0, continued: true, joiner: ' '},
    ];
    const [hit] = findMatches(rows, 40, '甲 乙' + prefix + '尾');
    assert.deepEqual(hit, {start: {x: 4, y: 0}, end: {x: 6, y: 1}});
    assert.equal(selectedText(rows, 40, hit), '甲 乙' + prefix + '尾');
  }
});

test('dense matches retain cell coordinates across long wrapped paragraphs', () => {
  const rows = Array.from({length: 2000}, (_, y) => ({text: '中a'.repeat(20), anchor: 0, continued: y > 0}));
  const hits = findMatches(rows, 80, 'a');
  assert.equal(hits.length, 40000);
  assert.deepEqual(hits[0].start, {x: 2, y: 0});
  assert.deepEqual(hits.at(-1).end, {x: 59, y: 1999});
  const across = findMatches(rows, 80, 'a中');
  assert.deepEqual(across[19], {start: {x: 59, y: 0}, end: {x: 0, y: 1}});
  for (const i of [0, 1, 1999]) {
    const {parts} = searchSelection(rows[i], i, 80, across, across[19]);
    assert.equal(parts.map((p) => p.text).join(''), rows[i].text);
    assert.deepEqual(
      parts.filter((p) => p.tone === 'active').map((p) => p.text),
      i === 0 ? ['a'] : i === 1 ? ['中'] : [],
    );
  }
});

test('search preserves graphemes, code margins, and indentation', () => {
  for (const row of [
    {text: '  中x中', indent: 2},
    {text: '  中x中', codeLine: '中x中'},
    {text: '👨‍👧‍👦中é中'},
  ]) {
    const hits = findMatches([row], 60, '中');
    const {parts} = searchSelection(row, 0, 60, hits, hits[1]);
    assert.equal(parts.map((p) => p.text).join(''), row.text);
    assert.deepEqual(
      parts.filter((p) => p.tone !== 'plain').map((p) => p.text),
      ['中', '中'],
    );
  }
});

test('search highlights all visible hits and distinguishes the selected occurrence', () => {
  const rows = [{text: '中文🙂 中文 中文'}];
  const hits = findMatches(rows, 60, '中文');
  const parts = searchSelection(rows[0], 0, 60, hits, hits[1]).parts;
  assert.equal(parts.map((p) => p.text).join(''), rows[0].text);
  assert.deepEqual(
    parts.filter((p) => p.tone !== 'plain').map((p) => p.tone),
    ['match', 'active', 'match'],
  );
});

test('findMatches does not concatenate unrelated tool/thinking/table/notice lines and clips truncated headers', () => {
  const items = [
    {kind: 'tool', id: 't1', name: 'read', args: {path: 'foo.ts'}, status: 'done', output: 'const bar\nbaz'},
    {
      kind: 'assistant',
      id: 'a1',
      text: '| col1 | col2 |\n| --- | --- |\n| alpha | beta |\n| gamma | delta |',
    },
    {kind: 'notice', id: 'n1', text: 'first line\nsecond line'},
  ];
  const rows = chatRows(items, 44, new Set(['steps:t1', 't1']));

  // Separate tool output lines must NOT match across newline boundary
  assert.equal(findMatches(rows, 44, 'barbaz').length, 0);
  assert.equal(findMatches(rows, 44, 'ts输出').length, 0);
  // Separate table rows must NOT match across row boundary
  assert.equal(findMatches(rows, 44, 'betagamma').length, 0);
  // Separate notice lines must NOT match across newline boundary
  assert.equal(findMatches(rows, 44, 'linesecond').length, 0);
  // Real matches still work cleanly
  assert.equal(findMatches(rows, 44, 'const bar').length, 1);
  assert.equal(findMatches(rows, 44, 'gamma').length, 1);

  // Truncated long tool title must NOT produce phantom unhighlighted matches in clipped tail
  const longCmd = 'echo ' + 'a'.repeat(80) + 'HIDDEN_TAIL_TOKEN';
  const truncatedRows = chatRows(
    [{kind: 'tool', id: 'local-bash-1', name: 'bash', args: {command: longCmd}, status: 'done', output: ''}],
    40,
    new Set(),
  );
  assert.equal(findMatches(truncatedRows, 40, 'HIDDEN_TAIL_TOKEN').length, 0);
  const headHits = findMatches(truncatedRows, 40, 'echo');
  assert.equal(headHits.length, 1);
  assert.ok(lineSelection(truncatedRows[headHits[0].start.y], headHits[0].start.y, 40, headHits[0]));
});

test('center pickers in the chat pane, including short terminals', () => {
  const options = Array.from({length: 20}, (_, i) => ({label: `Model ${i}`, detail: `provider/m-${i}`}));
  const modelPanel = {
    title: '选择模型',
    search: draft(''),
    placeholder: '搜索模型…',
    variant: 'picker',
    options,
  };
  for (const rows of [10, 12, 16, 18, 24, 30])
    for (const width of [86, 112]) {
      const layout = layoutFor(width, rows, 1);
      const metrics = measurePanel(layout, modelPanel, 0);
      assert.ok(metrics.y >= 0, `rows=${rows}: y=${metrics.y}`);
      assert.equal(metrics.x, layout.laneLeft + Math.floor((layout.lane - metrics.width) / 2));
      assert.equal(metrics.y, Math.floor((rows - metrics.height) / 2));
    }
});

test('measurePanel removes scroll dead zone for readonly /help modal and clamps out-of-bounds selection', () => {
  const layout = layoutFor(90, 30, 1);
  const choices = helpChoices();
  const helpPanel = {
    title: '快捷键与用量',
    readonly: true,
    options: choices,
  };
  const m0 = measurePanel(layout, helpPanel, 0);
  const m1 = measurePanel(layout, helpPanel, 1);
  const mMax = measurePanel(layout, helpPanel, 999);
  assert.equal(m0.scrollOnly, true);
  assert.equal(m0.first, 0);
  // Single Down press scrolls immediately (no 4-press dead zone!)
  assert.equal(m1.first, 1);
  assert.equal(mMax.first, choices.length - m0.count);
  assert.equal(mMax.maxSelect, choices.length - m0.count);

  // Interactive picker clamps out-of-bounds selection (e.g. type-ahead while async list shrinks)
  const shrunkPanel = {
    title: '选择模型',
    search: draft('claude'),
    options: [{label: 'Claude 4'}, {label: 'Claude 3.7'}],
  };
  const mOob = measurePanel(layout, shrunkPanel, 25);
  assert.equal(mOob.maxSelect, 1);
  assert.equal(mOob.first, 0);
  const rendered = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 90, height: 28},
        createElement(DialogPanel, {
          panel: shrunkPanel,
          selected: 25,
          metrics: mOob,
          onClose: () => {},
          onChoose: () => {},
          onSearch: () => {},
          onField: () => {},
        }),
      ),
      {columns: 90},
    ),
  );
  assert.match(rendered, /Claude 3\.7/);
});

test('SlashPopup renders safely with out-of-bounds selection and respects slashBounds', () => {
  const layout = layoutFor(80, 24, 1);
  const items = [
    {command: '/help', description: '查看快捷键'},
    {command: '/model', description: '切换模型', badge: 'UI'},
  ];
  const bounds = slashBounds(layout, items.length);
  assert.equal(bounds.y + bounds.height, layout.formY);
  const out = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 80, height: 24},
        createElement(SlashPopup, {layout, items, selected: 99, onChoose: () => {}}),
      ),
      {columns: 80},
    ),
  );
  assert.match(out, /\/help/);
  assert.match(out, /\/model/);
});

test('views.tsx caches items independently of unrelated expanded IDs, caps diff lines, and fixes argumentsVisible', () => {
  // 1. Diff capping at 80 lines + truncation notice
  const oldText = Array.from({length: 60}, (_, i) => `old line ${i}`).join('\n');
  const newText = Array.from({length: 60}, (_, i) => `new line ${i}`).join('\n');
  const editItem = {
    kind: 'tool',
    id: 'edit-big',
    name: 'edit',
    args: {path: 'a.ts', oldText, newText},
    status: 'done',
    output: '',
  };
  const diffRows = chatRows([editItem], 60, new Set(['steps:edit-big', 'edit-big']));
  assert.ok(diffRows.some((r) => r.text.includes('已省略其余 40 行变更')));
  assert.ok(!diffRows.some((r) => r.text.includes('+ new line 59')));

  // 2. argumentsVisible width check uses width - 7 - widthOf(status.text)
  const width = 40;
  // label "命令  " is 6 cells; status "✓ 完成" is 6 cells -> visible budget = 40 - 7 - 6 = 27 -> cmd width 22 overflows by 1 cell
  const exactOverflowCmd = 'x'.repeat(22);
  const toolItem = {
    kind: 'tool',
    id: 'local-bash-ovf',
    name: 'bash',
    args: {command: exactOverflowCmd},
    status: 'done',
    output: 'ok',
  };
  const expandedTool = chatRows([toolItem], width, new Set(['local-bash-ovf']));
  assert.ok(
    expandedTool.some((r) => r.text === '参数'),
    'Truncated argument must show 参数 section on expand',
  );

  // 3. Markdown cache stays valid when unrelated tool expansion changes
  const assistant = {kind: 'assistant', id: 'msg-1', text: 'Hello **world**'};
  const r1 = chatRows([assistant], 60, new Set());
  const r2 = chatRows([assistant], 60, new Set(['unrelated-tool']));
  assert.deepEqual(r1, r2);

  // 4. Spinner / ActivityLine leaf rendering
  assert.equal(
    cleanText(
      renderToString(createElement(Spinner, {prefix: ' ', suffix: '!', active: false}), {columns: 20}),
    ),
    ' ⠋!',
  );
  const act = cleanText(
    renderToString(createElement(ActivityLine, {text: '等待 Pi…', width: 30, animating: true}), {
      columns: 30,
    }),
  );
  assert.match(act, /⠋ 等待 Pi…/);

  // 5. Running tool sets spinStatus and running step sets spinMarker
  const runningTool = {
    kind: 'tool',
    id: 'local-bash-run',
    name: 'bash',
    args: {command: 'sleep 1'},
    status: 'running',
    output: '',
  };
  const runRows = chatRows([runningTool], 60, new Set());
  assert.equal(runRows[0].spinStatus, true);
  const renderedRun = cleanText(
    renderToString(createElement(TranscriptRow, {width: 60, row: runRows[0]}), {columns: 60}),
  );
  assert.match(renderedRun, /⠋ 运行中/);
  const stepTool = {
    kind: 'tool',
    id: 'step-run',
    name: 'read',
    args: {path: 'src/app.tsx'},
    status: 'running',
    output: '',
  };
  const stepRows = chatRows([stepTool], 60, new Set());
  assert.equal(stepRows[0].spinMarker, true);
  const renderedStep = cleanText(
    renderToString(createElement(TranscriptRow, {width: 60, row: stepRows[0]}), {columns: 60}),
  );
  assert.match(renderedStep, /^ ⠋ 正在读取 src\/app\.tsx/);
});

test('app-helpers: builtin/bash detection, busy-safe commands, drag clamping, offset normalization, and LRU caps', () => {
  // Builtin vs Pi dynamic commands with attachments
  assert.equal(isBuiltinOrBash('/help'), true);
  assert.equal(isBuiltinOrBash('/HELP'), true);
  assert.equal(isBuiltinOrBash('/Model foo'), true);
  assert.equal(isBuiltinOrBash('!ls -la'), true);
  assert.equal(isBuiltinOrBash('!!pwd'), true);
  assert.equal(isBuiltinOrBash('/review check this image'), false);
  assert.equal(isBuiltinOrBash('normal prompt'), false);

  assert.ok(BUILTIN_COMMANDS.has('/help'));
  assert.ok(BUSY_SAFE_COMMANDS.has('/help'));
  assert.ok(!BUSY_SAFE_COMMANDS.has('/new'));
  assert.ok(!BUSY_SAFE_COMMANDS.has('/model'));

  // Drag clamping to visible viewport rows
  const layout = layoutFor(80, 24, 1);
  const above = clampDragPoint(layout.laneLeft + 5, 0, layout, 10);
  assert.equal(above.y, 10);
  const below = clampDragPoint(layout.laneLeft + 5, 23, layout, 10);
  assert.equal(below.y, 10 + layout.chatRows - 1);

  // Offset normalization keeps auto-follow engaged at bottom
  assert.equal(normalizeOffset(undefined, 20), undefined);
  assert.equal(normalizeOffset(20, 20), undefined);
  assert.equal(normalizeOffset(25, 20), undefined);
  assert.equal(normalizeOffset(12, 20), 12);
  assert.equal(normalizeOffset(-5, 20), 0);

  // Bounded history & LRU map
  const history = [];
  for (let i = 0; i < 10; i++) pushBoundedHistory(history, `msg-${i}`, 5);
  pushBoundedHistory(history, 'msg-9', 5); // dedupe consecutive
  assert.deepEqual(history, ['msg-5', 'msg-6', 'msg-7', 'msg-8', 'msg-9']);

  const map = new Map();
  setBounded(map, 'a', 1, 2);
  setBounded(map, 'b', 2, 2);
  setBounded(map, 'a', 10, 2); // refresh 'a'
  setBounded(map, 'c', 3, 2); // evicts 'b'
  assert.deepEqual(
    [...map.entries()],
    [
      ['a', 10],
      ['c', 3],
    ],
  );

  const m2 = setBoundedMap(map, 'd', 4, 2);
  assert.deepEqual(
    [...m2.entries()],
    [
      ['c', 3],
      ['d', 4],
    ],
  );

  // mergeAttachments respects mode and size limit
  const f1 = {name: 'a.txt', size: 6, text: '123456'};
  const f2 = {name: 'b.txt', size: 6, text: 'abcdef'};
  assert.deepEqual(mergeAttachments([f1], [f2], 'replace', 20), {files: [f2], overflow: false});
  assert.deepEqual(mergeAttachments([f1], [f2], 'prepend', 20), {files: [f2, f1], overflow: false});
  assert.deepEqual(mergeAttachments([f1], [f2], 'append', 10), {files: [f1], overflow: true});

  // Help choices include Ctrl+L and Ctrl+C
  const choices = helpChoices();
  assert.ok(choices.some((c) => c.detail?.includes('Ctrl+L')));
  assert.ok(choices.some((c) => c.detail?.includes('Ctrl+C')));
});

test('writeLocalAsync persists, serializes, and clears drafts without blocking', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ui-drafts-'));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    await rm(root, {recursive: true, force: true});
  });

  // Fire overlapping async writes for same key: final write must win
  const [ok1, ok2] = await Promise.all([
    writeLocalAsync('draft:test:1', 'first'),
    writeLocalAsync('draft:test:1', 'second'),
  ]);
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(readLocal('draft:test:1'), 'second');

  assert.equal(await writeLocalAsync('draft:test:1', ''), true);
  assert.equal(readLocal('draft:test:1'), '');
});

test('applyScheme switches theme cleanly for cached non-assistant rows too', (t) => {
  t.after(() => applyScheme('dark'));
  const items = [
    {kind: 'notice', id: 'n-theme', text: 'notice text'},
    {kind: 'error', id: 'e-theme', text: 'boom'},
    {kind: 'tool', id: 't-theme', name: 'bash', args: {command: 'ls'}, status: 'done', output: 'a.ts'},
  ];
  const expanded = new Set(['steps:t-theme', 't-theme', 'e-theme']);
  const darkRows = chatRows(items, 60, expanded);
  applyScheme('light');
  const lightRows = chatRows(items, 60, expanded);
  assert.notEqual(darkRows[0].surface, lightRows[0].surface);
  assert.equal(widthOf(cleanText(lightRows[0].text)), widthOf(cleanText(darkRows[0].text)));
});

test('chatRows preserves row references for memoization and streaming code blocks reuse unchanged lines', (t) => {
  t.after(() => applyScheme('dark'));
  const items = [
    {kind: 'user', id: 'u-ref', text: '问题一'},
    {
      kind: 'assistant',
      id: 'a-ref',
      text: '回答一\n\n```ts\nconst x = 1;\n```',
      reply: {model: 'local', provider: 'p', turnIndex: 0},
    },
    {kind: 'tool', id: 't-ref', name: 'bash', args: {command: 'ls'}, status: 'done', output: 'ok'},
  ];
  const first = chatRows(items, 64, new Set());
  const second = chatRows(items, 64, new Set(['t-ref']));
  // User and assistant rows keep identical object references across unrelated layout passes.
  const assistantIdx = first.findIndex((r) => r.text.includes('回答一'));
  assert.strictEqual(first[0], second[0]);
  assert.strictEqual(first[assistantIdx], second[assistantIdx]);
  assert.strictEqual(
    first.find((r) => r.copy),
    second.find((r) => r.copy),
  );

  // Streaming code block reuses exact RenderedRow objects for unchanged prefix lines.
  const prefix = Array.from({length: 20}, (_, i) => `const line${i} = ${i};`).join('\n');
  const expanded = new Set([renderMarkdown('```ts\n' + prefix, 64, 'stream-perf')[0].code.id]);
  const r1 = renderMarkdown('```ts\n' + prefix + '\nconst tail = 1', 64, 'stream-perf', expanded);
  const r2 = renderMarkdown('```ts\n' + prefix + '\nconst tail = 123', 64, 'stream-perf', expanded);
  const c1 = r1.filter((r) => r.codeLine !== undefined);
  const c2 = r2.filter((r) => r.codeLine !== undefined);
  assert.equal(c1.length, 21);
  for (let i = 0; i < 20; i++) assert.strictEqual(c1[i], c2[i]);
  assert.notStrictEqual(c1[20], c2[20]);
  // Switching theme invalidates cached code lines.
  applyScheme('light');
  const r3 = renderMarkdown('```ts\n' + prefix + '\nconst tail = 123', 64, 'stream-perf', expanded);
  const c3 = r3.filter((r) => r.codeLine !== undefined);
  assert.notStrictEqual(c2[0], c3[0]);
  assert.deepEqual(
    c3.map((r) => cleanText(r.text)),
    c2.map((r) => cleanText(r.text)),
  );
});

test('listSessions fast metadata parser handles large toolResult/assistant lines, branches and parallel searchHistory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-sess-fast-'));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    await rm(root, {recursive: true, force: true});
  });

  const rawCwd = join(root, 'repo');
  await mkdir(rawCwd, {recursive: true});
  const cwd = await realpath(rawCwd);
  const slug = cwd.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-');
  const dir = join(root, 'sessions', '--' + slug + '--');
  await mkdir(dir, {recursive: true});

  const bigOutput = 'x'.repeat(4000);
  const bigAssistant = 'answer '.repeat(600) + 'needle-hit';
  const file = join(dir, 's1.jsonl');
  await writeFile(
    file,
    [
      JSON.stringify({type: 'session', id: 's-fast', cwd}),
      JSON.stringify({
        type: 'message',
        id: 'e1',
        parentId: null,
        message: {role: 'user', content: '第一个问题'},
      }),
      JSON.stringify({
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        message: {role: 'assistant', content: bigAssistant},
      }),
      JSON.stringify({
        type: 'message',
        id: 'e3',
        parentId: 'e2',
        message: {role: 'toolResult', content: bigOutput},
      }),
      // Abandoned branch with large assistant payload must not be counted.
      JSON.stringify({
        type: 'message',
        id: 'dead1',
        parentId: 'e1',
        message: {role: 'assistant', content: 'dead '.repeat(400)},
      }),
      // Out-of-order JSON keys (id after message) must fall back to JSON.parse and stay on active branch.
      `{"type":"message","message":{"role":"assistant","content":"${'y'.repeat(600)}"},"id":"e4","parentId":"e3"}`,
      JSON.stringify({
        type: 'message',
        id: 'e5',
        parentId: 'e4',
        message: {role: 'user', content: '第二个问题'},
      }),
    ].join('\n') + '\n',
  );

  const list = await listSessions(cwd);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 's-fast');
  assert.equal(list[0].title, '第一个问题');
  assert.equal(list[0].preview, '第二个问题');
  // Active branch has e1 (user), e2 (assistant), e4 (assistant), e5 (user) = 4 (excludes toolResult e3 & abandoned dead1).
  assert.equal(list[0].messages, 4);

  const hits = await searchHistory(list, 'needle-hit', new AbortController().signal);
  assert.deepEqual([...hits], ['s-fast']);

  // Verify cleanText / clip ASCII fast paths preserve exact semantics.
  assert.equal(cleanText('hello world 123'), 'hello world 123');
  assert.equal(cleanText('a\tb\r\nc\x1b[31md\x1b[0m'), 'a    b\ncd');
  assert.equal(clip('abcdef', 6), 'abcdef');
  assert.equal(clip('abcdef', 5), 'abcd…');
  assert.equal(clip('abcdef', 1), '…');
});

test('forked sessions read parent origin and render a centered fork divider at the fork boundary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-fork-banner-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const forkedFile = join(root, 'forked.jsonl');
  const plainFile = join(root, 'plain.jsonl');
  await writeFile(
    forkedFile,
    JSON.stringify({
      type: 'session',
      id: 'child-1',
      timestamp: '2026-12-15T00:05:00.000Z',
      cwd: root,
      parentSession: './parent.jsonl',
    }) + '\n',
  );
  await writeFile(
    plainFile,
    JSON.stringify({
      type: 'session',
      id: 'plain-1',
      timestamp: '2026-12-15T00:05:00.000Z',
      cwd: root,
    }) + '\n',
  );

  const origin = await readSessionOrigin(forkedFile);
  assert.deepEqual(origin, {parent: join(root, 'parent.jsonl'), at: Date.parse('2026-12-15T00:05:00.000Z')});
  assert.equal(await readSessionOrigin(plainFile), undefined);
  assert.equal(await readSessionOrigin(join(root, 'missing.jsonl')), undefined);

  const inherited = [
    {kind: 'user', id: 'u0', text: '旧问题', timestamp: origin.at - 60_000},
    {kind: 'assistant', id: 'a0', text: '旧回答'},
  ];
  // Newly forked session with no post-fork messages yet places the divider at the bottom.
  const atBottom = chatRows(inherited, 64, new Set(), undefined, undefined, 0, origin);
  const bottomMid = atBottom.findIndex((r) => r.forkBanner);
  assert.ok(bottomMid > atBottom.findIndex((r) => r.text.includes('旧回答')));
  assert.equal(atBottom.filter((r) => r.forkBanner).length, 1);

  // Sending a pending prompt or reloading post-fork turns keeps the divider right before the first new turn.
  const withNew = [
    ...inherited,
    {kind: 'user', id: 'u1', text: '新问题', timestamp: origin.at + 5_000},
    {kind: 'assistant', id: 'live', streamIndex: 0, text: '流式回答'},
  ];
  const layout = createChatLayout();
  const streamed = layout(withNew, 64, new Set(), undefined, undefined, origin);
  const midIdx = streamed.findIndex((r) => r.forkBanner);
  const oldIdx = streamed.findIndex((r) => r.text.includes('旧回答'));
  const newIdx = streamed.findIndex((r) => r.text.includes('新问题'));
  assert.ok(midIdx > oldIdx && midIdx < newIdx);
  assert.equal(streamed.filter((r) => r.forkBanner).length, 1);

  // Divider is skipped by selection and search, and renders aligned at both normal and narrow widths.
  assert.deepEqual(findMatches(streamed, 64, '从对话分叉'), []);
  assert.equal(
    selectedText(streamed, 64, range({x: 0, y: 0}, {x: 63, y: streamed.length - 1})).includes('从对话分叉'),
    false,
  );

  const bannerRow = streamed.find((r) => r.forkBanner);
  const rendered = cleanText(
    renderToString(createElement(TranscriptRow, {row: bannerRow, width: 64}), {columns: 64}),
  );
  assert.match(rendered, /^─+  从对话分叉  ─+$/);
  assert.equal(widthOf(rendered), 64);

  const renderedNarrow = cleanText(
    renderToString(createElement(TranscriptRow, {row: bannerRow, width: 14}), {columns: 14}),
  );
  assert.equal(renderedNarrow, '从对话分叉');
});

test('model and thinking switches render centered dividers immediately, collapse consecutive changes, and reload from session entries', () => {
  const names = new Map([
    ['google/deep-research', 'Deep Research Max Preview (Apr-21-2026)'],
    ['deepseek/deepseek-flash', 'DeepSeek V4.1 Flash'],
  ]);
  const resolve = (provider, id) => names.get(provider + '/' + id);

  const transcript = new Transcript();
  // Pre-conversation model/level setup should never emit a leading divider.
  transcript.resetEntries(
    [
      {
        type: 'model_change',
        id: 'm0',
        parentId: null,
        timestamp: '2026-12-15T00:00:00.000Z',
        provider: 'google',
        modelId: 'deep-research',
      },
      {
        type: 'thinking_level_change',
        id: 't0',
        parentId: 'm0',
        timestamp: '2026-12-15T00:00:01.000Z',
        thinkingLevel: 'low',
      },
      {
        type: 'message',
        id: 'u1',
        parentId: 't0',
        timestamp: '2026-12-15T00:01:00.000Z',
        message: {role: 'user', content: '第一问', timestamp: Date.parse('2026-12-15T00:01:00.000Z')},
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-15T00:01:05.000Z',
        message: {
          role: 'assistant',
          content: [{type: 'text', text: '第一答'}],
          provider: 'google',
          model: 'deep-research',
          stopReason: 'stop',
        },
      },
      // Consecutive model + thinking changes collapse into one divider.
      {
        type: 'model_change',
        id: 'm1',
        parentId: 'a1',
        timestamp: '2026-12-15T00:02:00.000Z',
        provider: 'deepseek',
        modelId: 'deepseek-flash',
      },
      {
        type: 'thinking_level_change',
        id: 't1',
        parentId: 'm1',
        timestamp: '2026-12-15T00:02:01.000Z',
        thinkingLevel: 'high',
      },
      {
        type: 'message',
        id: 'u2',
        parentId: 't1',
        timestamp: '2026-12-15T00:02:10.000Z',
        message: {role: 'user', content: '第二问', timestamp: Date.parse('2026-12-15T00:02:10.000Z')},
      },
      {
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: '2026-12-15T00:02:15.000Z',
        message: {
          role: 'assistant',
          content: [{type: 'text', text: '第二答'}],
          provider: 'deepseek',
          model: 'deepseek-flash',
          stopReason: 'stop',
        },
      },
    ],
    resolve,
  );

  const items = transcript.snapshot();
  const modelItems = items.filter((item) => item.kind === 'model');
  assert.equal(modelItems.length, 1);
  assert.equal(modelItems[0].from.id, 'deep-research');
  assert.equal(modelItems[0].from.level, 'low');
  assert.equal(modelItems[0].to.id, 'deepseek-flash');
  assert.equal(modelItems[0].to.level, 'high');

  // Rendering does not duplicate the separator for the following assistant reply.
  const rows = chatRows(items, 96, new Set(), undefined, undefined, 0, undefined, names);
  const dividers = rows.filter((r) => r.divider);
  assert.equal(dividers.length, 1);
  assert.equal(dividers[0].text, 'Deep Research Max Preview (Apr-21-2026) Low → DeepSeek V4.1 Flash High');

  const rendered = cleanText(
    renderToString(createElement(TranscriptRow, {row: dividers[0], width: 96}), {columns: 96}),
  );
  assert.match(
    rendered,
    /^─+  Deep Research Max Preview \(Apr-21-2026\) Low → DeepSeek V4\.1 Flash High  ─+$/,
  );
  assert.equal(widthOf(rendered), 96);

  // Narrow width clips the older model first so the target model stays visible.
  const narrowRows = chatRows(items, 56, new Set(), undefined, undefined, 0, undefined, names);
  const narrowDivider = narrowRows.find((r) => r.divider);
  assert.ok(narrowDivider.text.includes('→ DeepSeek V4.1 Flash High'));

  // Live thinking-only switch appends immediately, and switching back removes the trailing divider.
  assert.equal(
    transcript.modelChange(
      {provider: 'deepseek', id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', level: 'high'},
      {provider: 'deepseek', id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', level: 'off'},
      Date.parse('2026-12-15T00:06:00.000Z'),
    ),
    true,
  );
  const afterLevel = chatRows(
    transcript.snapshot(),
    80,
    new Set(),
    undefined,
    undefined,
    0,
    undefined,
    names,
  );
  assert.equal(
    afterLevel.filter((r) => r.divider).at(-1).text,
    'DeepSeek V4.1 Flash High → DeepSeek V4.1 Flash Off',
  );

  // Post-fork model switch appears below the fork divider.
  const forkOrigin = {parent: '/tmp/parent.jsonl', at: Date.parse('2026-12-15T00:05:00.000Z')};
  const forkedRows = chatRows(
    transcript.snapshot(),
    80,
    new Set(),
    undefined,
    undefined,
    0,
    forkOrigin,
    names,
  );
  const forkIdx = forkedRows.findIndex((r) => r.forkBanner);
  const lastModelIdx = forkedRows.findLastIndex((r) => r.divider);
  assert.ok(forkIdx >= 0 && lastModelIdx > forkIdx);

  // Reverting back to the original level removes the trailing divider cleanly.
  assert.equal(
    transcript.modelChange(
      {provider: 'deepseek', id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', level: 'off'},
      {provider: 'deepseek', id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', level: 'high'},
    ),
    true,
  );
  assert.equal(transcript.snapshot().filter((item) => item.kind === 'model').length, 1);
});

test('chatRows preserves 100% row references across exploration groups, turn changes, subagents, and model dividers', (t) => {
  t.after(() => applyScheme('dark'));
  const items = [
    {kind: 'user', id: 'u1', text: '分析并修改代码'},
    {kind: 'tool', id: 'r1', name: 'read', args: {path: 'src/a.ts'}, status: 'done', output: 'a'},
    {kind: 'tool', id: 'r2', name: 'grep', args: {pattern: 'foo'}, status: 'done', output: 'b'},
    {
      kind: 'tool',
      id: 'e1',
      name: 'edit',
      args: {path: 'src/a.ts', oldText: 'const a = 1;', newText: 'const a = 2;'},
      status: 'done',
      output: 'ok',
    },
    {
      kind: 'tool',
      id: 's1',
      name: 'orchestrate_agents',
      status: 'done',
      output: 'done',
      duration: 2500,
      args: {
        tasks: [
          {agent: 'claude', task: 'review'},
          {agent: 'codex', task: 'test'},
        ],
      },
      details: {
        mode: 'parallel',
        results: [
          {agent: 'claude', status: 'done', output: 'ok', durationMs: 1200},
          {agent: 'codex', status: 'done', output: 'pass', durationMs: 1500},
        ],
      },
    },
    {
      kind: 'assistant',
      id: 'a1',
      text: '已完成修改。',
      reply: {model: 'sonnet', durationMs: 1800, turnIndex: 0},
    },
    {kind: 'model', id: 'm1', from: {id: 'sonnet'}, to: {id: 'opus'}},
    {kind: 'user', id: 'u2', text: '继续'},
    {kind: 'assistant', id: 'a2', text: '好的。', reply: {model: 'opus', durationMs: 900, turnIndex: 1}},
  ];
  const expanded = new Set();
  const first = chatRows(items, 90, expanded);
  const second = chatRows(items, 90, expanded);
  assert.equal(first.length, second.length);
  for (let i = 0; i < first.length; i++) {
    assert.equal(first[i], second[i], `row ${i} (${first[i].text}) should preserve object identity`);
  }

  // indexSubagents reuses the exact same result across streaming tail updates when tools are unchanged.
  const idxBefore = indexSubagents(items);
  const withStream = [...items, {kind: 'assistant', id: 'live', streamIndex: 0, text: '流式增量文本'}];
  const idxDuringStream = indexSubagents(withStream);
  assert.equal(idxDuringStream, idxBefore);

  // Adding a new tool invalidates indexSubagents cleanly.
  const withNewTool = [
    ...items,
    {kind: 'tool', id: 'r3', name: 'read', args: {path: 'src/b.ts'}, status: 'done', output: 'ok'},
  ];
  const idxAfterTool = indexSubagents(withNewTool);
  assert.notEqual(idxAfterTool, idxBefore);
  assert.equal(idxAfterTool.runs.length, 1);

  // Theme switch invalidates cached palette-dependent rows cleanly.
  applyScheme('light');
  const lightRows = chatRows(items, 90, expanded);
  const darkChangesRow = first.find((r) => r.turnFiles);
  const lightChangesRow = lightRows.find((r) => r.turnFiles);
  assert.ok(darkChangesRow && lightChangesRow);
  assert.notEqual(darkChangesRow, lightChangesRow);
  assert.notEqual(darkChangesRow.tone, lightChangesRow.tone);
});

test('formatSplitPreview honors maxRows cap, OrchestratorWidgetTracker.snapshot matches widgetLines, and writeUiSettingsAsync persists in order', async () => {
  const manyDiff = [
    'src/big.ts (+500 -500)',
    ...Array.from({length: 500}, (_, i) => (i % 2 ? '+' : '-') + 'line ' + i),
  ];
  const boundedDiff = formatSplitPreview(manyDiff, 40, true, 12);
  assert.equal(boundedDiff.length, 12);
  assert.equal(boundedDiff[0].bold, true);
  assert.equal(boundedDiff[1].tone, 'error');
  assert.equal(boundedDiff[2].tone, 'success');

  const manyText = ['Title', 'Meta', ...Array.from({length: 200}, (_, i) => 'paragraph line ' + i)];
  const boundedText = formatSplitPreview(manyText, 40, false, 8);
  assert.equal(boundedText.length, 8);

  const tracker = new OrchestratorWidgetTracker();
  tracker.startRun('run-1', 'codex', [{id: 'run-1-0', agent: 'codex', kind: 'codex', model: 'gpt-5'}]);
  tracker.updateChild('run-1', 'run-1-0', {
    progressText: 'Running tests',
    currentTool: 'Bash npm test',
    turnCount: 2,
    toolCount: 3,
  });
  const directSnap = tracker.snapshot();
  const parsedSnap = parseAsyncWidgetSnapshot(tracker.widgetLines());
  assert.deepEqual(directSnap.runs, parsedSnap.runs);
  // Mutating tracker after snapshot must not mutate previously returned snapshot.
  tracker.finishRun('run-1', false);
  assert.equal(directSnap.runs[0].state, 'running');
  assert.equal(tracker.snapshot().runs[0].state, 'completed');

  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-settings-async-'));
  try {
    const file = join(dir, 'settings.json');
    const p1 = writeUiSettingsAsync({...DEFAULT_UI_SETTINGS, theme: 'grok'}, file);
    const p2 = writeUiSettingsAsync({...DEFAULT_UI_SETTINGS, theme: 'tokyo', statusLine: 'detailed'}, file);
    assert.equal(p1, p2);
    await Promise.all([p1, p2]);
    const loaded = readUiSettings(file);
    assert.equal(loaded.theme, 'tokyo');
    assert.equal(loaded.statusLine, 'detailed');
    const stale = writeUiSettingsAsync({...DEFAULT_UI_SETTINGS, theme: 'tokyo'}, file);
    await Promise.resolve();
    writeUiSettings({...DEFAULT_UI_SETTINGS, theme: 'grok'}, file);
    await stale;
    assert.equal(readUiSettings(file).theme, 'grok');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
