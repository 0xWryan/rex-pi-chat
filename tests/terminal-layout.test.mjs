import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Box, render, renderToString} from 'ink';
import {PassThrough} from 'node:stream';
import {Pointer, PointerContext} from '../dist/pointer.js';
import {createElement} from 'react';
import {FooterBar, footerWidth, PromptNavigation, StatusBar} from '../dist/chat-viewport.js';
import {footerMetrics} from '../dist/app.js';
import {Chat} from '../dist/chat.js';
import {streamOutputChars} from '../dist/inspector.js';
import {Composer, formatSplitPreview, Welcome} from '../dist/panels.js';
import {DEFAULT_UI_SETTINGS, readUiSettings, writeUiSettings} from '../dist/settings.js';
import {ActivityLine} from '../dist/spinner.js';
import {cleanText, widthOf} from '../dist/text.js';
import {applyScheme} from '../dist/theme.js';
import {Transcript} from '../dist/transcript.js';
import {changeStats, turnFileChanges, turnPreviews} from '../dist/turn-changes.js';
import {
  chatRows,
  color,
  createChatLayout,
  layoutFor,
  promptRowIndices,
  TranscriptRow,
} from '../dist/views.js';

function screen(component, props, columns) {
  return cleanText(renderToString(createElement(component, props), {columns}));
}

test('unified headers are metadata, but identical prefixes in hunks are real changes', () => {
  const diff = [
    '',
    'Index: a',
    '===',
    '--- a/a',
    '+++ b/a',
    '@@ -1 +1 @@',
    '--- comment',
    '+++ foo',
    'diff --git a/b b/b',
    '--- a/b',
    '+++ b/b',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  const tool = {
    id: 'edit',
    kind: 'tool',
    name: 'edit',
    status: 'done',
    args: {path: 'a'},
    output: '',
    details: {diff},
  };
  const items = [tool, {kind: 'assistant', text: 'done', id: 'reply', reply: {turnIndex: 0}}];
  assert.deepEqual(turnFileChanges(items, 1), [{path: 'a', added: 2, removed: 2}]);
  const lines = turnPreviews(items, 1).get('a');
  assert.deepEqual(
    lines.filter((line) => /^[+-]/.test(line)),
    ['--- comment', '+++ foo', '-old', '+new'],
  );
  const preview = formatSplitPreview(['a', ...lines], 64, true);
  assert.equal(preview.find((row) => row.text === '--- comment').tone, 'error');
  assert.equal(preview.find((row) => row.text === '+++ foo').tone, 'success');
  const rows = chatRows(items, 64, new Set(['edit']), 'changes:reply');
  assert.equal(rows.find((row) => row.text === '+++ foo').surface, color.diffAddBg);
  assert.equal(rows.find((row) => row.turnFiles).surface, color.selected);
});

test('unknown edit keeps original arguments visible when expanded', () => {
  const tool = {
    id: 'e',
    kind: 'tool',
    name: 'edit',
    status: 'done',
    output: '',
    args: {path: 'a', instruction: 'rename user'},
  };
  const rows = chatRows([tool], 64, new Set(['e']));
  assert.ok(rows.some((row) => row.text === '参数'));
  assert.ok(rows.some((row) => row.text.includes('rename user')));
  assert.ok(!rows.some((row) => row.text === '变更预览'));
});

test('empty composer right-aligns shortcuts and hides them when IME space is limited', () => {
  for (const columns of [32, 80]) {
    const layout = layoutFor(columns, 24);
    const render = (value) =>
      screen(
        Composer,
        {
          layout,
          value,
          view: {rows: [value], lineCount: 1},
          focused: true,
          model: 'Example',
          thinking: 'High',
          ready: true,
          busy: false,
        },
        columns,
      );
    const [border, input] = render('').split('\n');
    assert.match(border, /^╭─+╮$/);
    assert.equal(widthOf(border), layout.lane);
    assert.equal(widthOf(input), layout.lane);
    assert.match(input, columns === 32 ? /^│ ❯ +│$/ : /^│ ❯ {21,}\/ 命令 · @ 文件 │$/);
    const committed = render('的');
    assert.match(committed, /❯ 的/);
    assert.doesNotMatch(committed, /命令|文件/);
  }
});

test('non-guidable work and stopping show no idle or steer affordance', () => {
  for (const columns of [32, 48, 80]) {
    const props = {
      layout: layoutFor(columns, 24),
      value: '',
      view: {rows: [''], lineCount: 1},
      model: 'Example',
      thinking: 'High',
      busy: true,
      canGuide: false,
      ready: false,
    };
    const busy = screen(Composer, props, columns);
    assert.match(busy, /任务运行中 · Esc 停止/);
    assert.doesNotMatch(busy, /引导|排队|输入消息|正在连接/);
    assert.match(screen(Composer, {...props, stopping: true}, columns), /正在停止任务/);
    assert.match(
      screen(Composer, {...props, value: 'abc', view: {rows: ['abc'], lineCount: 1}}, columns),
      /运行中/,
    );
  }
});

test('streamed text, thinking and tools retain content order on completion and interruption', () => {
  const content = [
    {type: 'thinking', thinking: 'A'},
    {type: 'text', text: 'one'},
    {type: 'text', text: 'two'},
    {type: 'thinking', thinking: 'B'},
    {type: 'text', text: 'three'},
    {type: 'toolCall', id: 'read-1', name: 'read', arguments: {}},
    {type: 'text', text: 'four'},
  ];
  for (const abort of [false, true]) {
    const tr = new Transcript();
    for (const [contentIndex, block] of content.entries()) {
      tr.update({
        assistantMessageEvent:
          block.type === 'toolCall'
            ? {type: 'toolcall_end', contentIndex, toolCall: block}
            : {type: block.type + '_end', contentIndex, content: block[block.type]},
      });
    }
    const order = () => tr.snapshot().map((item) => item.text ?? item.id);
    const expected = ['A', 'one\n\ntwo', 'B', 'three', 'read-1', 'four'];
    assert.deepEqual(order(), expected);
    assert.equal(new Set(tr.snapshot().map((item) => item.id)).size, expected.length);
    if (abort) tr.finish(true);
    else tr.message({role: 'assistant', content});
    assert.deepEqual(order(), expected);
    assert.equal(tr.snapshot()[4].status, abort ? 'stopped' : 'waiting');
  }
});

test('a final-only thinking block cannot take the timing or expansion of a later exact match', (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  tr.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex: 1, delta: 'B'}});
  now += 1400;
  tr.update({assistantMessageEvent: {type: 'thinking_end', contentIndex: 1, content: 'B'}});
  const [{id}] = tr.snapshot();
  tr.message({role: 'assistant', content: ['A', 'B'].map((thinking) => ({type: 'thinking', thinking}))});
  const [a, b] = tr.snapshot();
  assert.notEqual(a.id, id);
  assert.equal(a.durationMs, undefined);
  assert.equal(b.id, id);
  assert.equal(b.durationMs, 1400);
  const rows = createChatLayout()(tr.snapshot(), 64, new Set([id]));
  assert.ok(rows.some((row) => row.text === 'B'));
  assert.ok(!rows.some((row) => row.text === 'A'));
});

test('missing thinking_end and renumbered content preserve distinct block timings', (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  const update = (type, contentIndex) =>
    tr.update({assistantMessageEvent: {type, contentIndex, delta: 'x', content: 'x'}});
  update('thinking_delta', 1);
  now += 400;
  update('thinking_end', 1);
  update('thinking_delta', 4);
  now += 800;
  tr.message({
    role: 'assistant',
    content: [
      {type: 'thinking', thinking: 'x'},
      {type: 'thinking', thinking: 'y'},
    ],
  });
  assert.deepEqual(
    tr.snapshot().map((item) => item.durationMs),
    [400, 800],
  );
  update('thinking_delta', 0);
  now += 120;
  tr.finish(true);
  assert.equal(tr.snapshot().at(-1).durationMs, 120);
});

test('successful bash retry crosses cached assistant boundaries without leaking into another cwd', () => {
  const layout = createChatLayout();
  const expanded = new Set();
  const failed = {
    id: 'a',
    kind: 'tool',
    name: 'bash',
    status: 'failed',
    output: 'failed',
    args: {command: ' npm test ', timeout: 2},
  };
  const retry = {...failed, id: 'b', status: 'done', output: 'ok', args: {timeout: 60, command: 'npm test'}};
  const history = [
    {kind: 'user', id: 'u', text: 'test'},
    failed,
    {kind: 'assistant', id: 'mid', text: '再试一次'},
  ];
  const running = {...failed, id: 'c', status: 'running', args: {command: 'ls'}};
  const stream = {id: 'live', streamIndex: 0, kind: 'assistant', text: '完成'};
  for (const tail of [
    [running],
    [retry, running],
    [retry, {kind: 'thinking', id: 'thinking-live', text: 'x', streaming: true}],
    [retry, stream],
  ]) {
    const items = [...history, ...tail];
    const rows = layout(items, 60, expanded);
    assert.deepEqual(rows, chatRows(items, 60, expanded));
    assert.equal(
      rows.find((row) => row.tool === 'a').status.text,
      tail.includes(retry) ? '重试成功' : '✗ 失败',
    );
  }
  const distinct = {...retry, args: {...retry.args, cwd: 'other'}};
  assert.equal(
    layout([...history, distinct, running], 60, expanded).find((row) => row.tool === 'a').status.text,
    '✗ 失败',
  );
});

test('compact exploration summaries omit empty categories', () => {
  for (const name of ['read', 'grep']) {
    const tools = ['a', 'b'].map((id) => ({id, name, kind: 'tool', output: '', status: 'done'}));
    assert.equal(chatRows(tools, 10, new Set())[0].text, name === 'read' ? '读取 2' : '检索 2');
  }
});

test('composer keeps modes visible and frames aligned across split widths and schemes', (t) => {
  t.after(() => applyScheme('dark'));
  for (const theme of ['light', 'dark']) {
    applyScheme(theme);
    for (const columns of [32, 36, 48, 71, 80, 120]) {
      const layout = layoutFor(columns, 24);
      for (const [value, hint] of [
        ['', '排队'],
        ['继续', '引导'],
        ['!!ls', '仅本地'],
        ['!ls', '写入上下文'],
      ]) {
        const frame = screen(
          Composer,
          {
            layout,
            value,
            view: {rows: [value], lineCount: 1},
            model: '测试模型 very long model name',
            thinking: 'Minimal',
            busy: !value.startsWith('!'),
            ready: true,
          },
          columns,
        );
        assert.ok(frame.includes(hint), frame);
        assert.ok(
          frame.split('\n').every((line) => widthOf(line) === layout.lane),
          frame,
        );
        if (!value) assert.equal(frame.match(/引导/g)?.length, 1);
        if (value.startsWith('!')) assert.ok(frame.includes('$ ' + value));
      }
    }
  }
});

test('minimal welcome keeps project and resume visible even in narrow terminals', () => {
  for (const [width, height] of [
    [28, 4],
    [48, 15],
    [52, 10],
    [60, 16],
    [108, 32],
  ]) {
    const output = screen(Welcome, {width, height, project: '项目', onResume() {}}, width);
    assert.ok(output.split('\n').length <= height);
    assert.ok(output.split('\n').every((line) => widthOf(line) <= width));
    assert.match(output, /恢复会话 +Ctrl\+R/);
    assert.ok(output.includes('项目'));
    assert.doesNotMatch(output, /更新日志|最近会话|退出/);
  }
});

test('failed command neither hides live progress nor leaks secrets, identical successful retry is muted', () => {
  const failed = {
    kind: 'tool',
    id: 'a',
    name: 'bash',
    args: {command: 'npm test'},
    output: 'denied api_key=secret',
    status: 'failed',
  };
  const live = {...failed, id: 'b', output: 'PASS login', status: 'running'};
  const rows = chatRows([failed, live], 60, new Set());
  assert.ok(rows.some((row) => row.status?.text === '✗ 失败'));
  assert.ok(rows.some((row) => row.running && row.text.includes('npm test')));
  assert.ok(rows.some((row) => row.text.includes('PASS login')));
  assert.ok(!rows.some((row) => row.text.includes('secret')));
  const done = {...live, status: 'done', duration: 2000};
  assert.equal(chatRows([failed, done], 60, new Set())[0].status.text, '重试成功');
  assert.equal(
    chatRows([failed, {kind: 'user', text: 'again', id: 'q'}, done], 60, new Set())[0].status.text,
    '✗ 失败',
  );
  assert.equal(chatRows([failed, {...done, args: {command: 'ls'}}], 60, new Set())[0].status.text, '✗ 失败');
});

test('recorded changes preserve order, isolate turns and avoid fabricating additions for writes', () => {
  const edit = {
    kind: 'tool',
    id: 'e',
    status: 'done',
    name: 'edit',
    output: '',
    args: {
      path: 'a.ts',
      edits: [
        {oldText: 'A', newText: 'B'},
        {oldText: 'C', newText: 'D'},
      ],
    },
  };
  const items = [
    {...edit, id: 'old', details: {diff: '+99 previous'}},
    {kind: 'user', text: 'fix', id: 'u'},
    edit,
    {...edit, id: 'failed', status: 'failed'},
    {...edit, id: 'next', details: {diff: '-3 B\n+3 E'}},
    {...edit, id: 'w', name: 'write', args: {path: 'b.ts', content: 'x\ny'}},
    {kind: 'assistant', id: 'answer', text: '完成', reply: {turnIndex: 0}},
  ];
  const changes = turnFileChanges(items, items.length - 1);
  assert.equal(changeStats(changes), '+3 -3 写入 1 次');
  const previews = turnPreviews(items, items.length - 1);
  assert.deepEqual(previews.get('a.ts'), [
    '@@ 编辑片段 @@',
    '- A',
    '+ B',
    '@@ 编辑片段 @@',
    '- C',
    '+ D',
    '',
    '-3 B',
    '+3 E',
  ]);
  assert.ok(previews.get('b.ts')[0].includes('未记录原文件'));
  for (const width of [24, 28, 40, 72, 104]) {
    const row = chatRows(items, width, new Set()).find((row) => row.turnFiles);
    assert.equal(row.tool, 'changes:answer');
    const output = screen(TranscriptRow, {row, width}, width);
    assert.ok(output.includes('2 个文件'), output);
    assert.ok(widthOf(output) <= width);
  }
});

test('each finished thought keeps its own timer and expanded row across later thoughts and finalization', (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  for (const abort of [false, true]) {
    const tr = new Transcript();
    const layout = createChatLayout();
    const update = (type, contentIndex, text) =>
      tr.update({assistantMessageEvent: {type, contentIndex, delta: text, content: text}});
    update('thinking_delta', 1, '第一段');
    now += 1200;
    update('thinking_end', 1, '第一段');
    const first = tr.snapshot()[0];
    const expanded = new Set([first.id]);
    const before = layout(tr.snapshot(), 64, expanded);
    assert.ok(before.some((row) => row.text === '第一段'));
    update('thinking_delta', 3, '第二段');
    now += 2400;
    const ids = tr.snapshot().map((item) => item.id);
    const during = layout(tr.snapshot(), 64, expanded);
    assert.deepEqual(
      during.filter((row) => row.tool !== ids[1]),
      before,
    );
    assert.deepEqual(
      during.filter((row) => row.tool === ids[1]).map((row) => [row.text, row.marker]),
      [['思考过程', '▸']],
    );
    assert.notEqual(ids[0], ids[1]);
    if (abort) tr.finish(true);
    else {
      update('thinking_end', 3, '第二段');
      tr.message({
        role: 'assistant',
        content: ['第一段', '第二段'].map((thinking) => ({type: 'thinking', thinking})),
      });
    }
    assert.deepEqual(
      tr.snapshot().map((item) => item.id),
      ids,
    );
    const rows = layout(tr.snapshot(), 64, expanded);
    assert.equal(rows.length, during.length);
    assert.deepEqual(
      rows.filter((row) => row.tool).map((row) => [row.text, row.marker]),
      [
        ['已思考 1.2s', '▾'],
        ['已思考 2.4s', '▸'],
      ],
    );
    assert.ok(rows.some((row) => row.text === '第一段'));
    assert.ok(!rows.some((row) => row.text === '第二段'));
  }
});

test('empty reply events keep thinking active until the first real text arrives', (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const chat = new Chat({cwd: process.cwd(), executable: 'pi'});
  chat.event({type: 'agent_start'});
  const update = (type, contentIndex, text) => {
    chat.event({
      type: 'message_update',
      assistantMessageEvent: {type, contentIndex, delta: text, content: text},
    });
    t.mock.timers.tick(40);
  };
  update('thinking_delta', 0, '分析');
  for (const type of ['text_delta', 'text_end']) {
    now += 100;
    update(type, 1, '');
    assert.equal(chat.snapshot().activity, 'Thinking…');
    assert.equal(chat.snapshot().items[0].streaming, true);
  }
  now += 800;
  update('text_delta', 1, '结果');
  assert.equal(chat.snapshot().activity, 'Responding…');
  assert.equal(chat.snapshot().items[0].durationMs, 1000);
});

test('whitespace-only thoughts stay hidden throughout streaming and finalization', () => {
  const tr = new Transcript();
  const thinking = ' \n  ';
  tr.update({assistantMessageEvent: {type: 'thinking_end', contentIndex: 0, content: thinking}});
  assert.deepEqual(tr.snapshot(), []);
  tr.message({role: 'assistant', content: [{type: 'thinking', thinking}]});
  assert.deepEqual(tr.snapshot(), []);
});

test('activity labels remain readable with non-RGB theme colors and empty verbs', () => {
  for (const tone of ['gray', '#abc', color.muted]) {
    const props = {width: 30, animating: true, theme: {...color, text: 'white'}, tone};
    assert.equal(screen(ActivityLine, {...props, text: 'Thinking…'}, 30), '⠋ Thinking…');
    assert.equal(screen(ActivityLine, {...props, text: '等待'}, 30), '⠋ 等待');
  }
});

test('assistant message_end publishes pending status atomically even inside the throttle window', (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const explicitEnd of [true, false]) {
    const chat = new Chat({cwd: process.cwd(), executable: 'pi'});
    chat.event({type: 'agent_start'});
    const update = (type) =>
      chat.event({
        type: 'message_update',
        assistantMessageEvent: {
          type,
          contentIndex: 0,
          delta: '分析',
          content: '分析',
        },
      });
    update('thinking_delta');
    t.mock.timers.tick(40);
    assert.equal(chat.snapshot().activity, 'Thinking…');
    if (explicitEnd) update('thinking_end');
    const notices = [];
    const unsubscribe = chat.subscribe(() => notices.push(chat.snapshot().activity));
    chat.event({
      type: 'message_end',
      message: {role: 'assistant', content: [{type: 'thinking', thinking: '分析'}]},
    });
    t.mock.timers.tick(50);
    unsubscribe();
    assert.deepEqual(notices, ['Waiting…']);
    assert.equal(chat.snapshot().items[0].text, '分析');
  }
});

test('composer leaves connection and session switching progress to the status bar', () => {
  for (const columns of [32, 80]) {
    const output = screen(
      Composer,
      {
        layout: layoutFor(columns, 24),
        value: '',
        view: {rows: [''], lineCount: 1},
        model: 'Example',
        thinking: 'High',
        ready: false,
        busy: false,
      },
      columns,
    );
    assert.match(output, /可继续编辑草稿/);
    assert.doesNotMatch(output, /连接|Connecting|Loading/);
  }
});

test('live thinking keeps one activity line and a stable expandable transcript header', (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  const layout = createChatLayout();
  const update = (event) => tr.update({assistantMessageEvent: {contentIndex: 0, ...event}});
  const delta = '分析'.repeat(600);
  update({type: 'thinking_delta', delta});
  now += 7000;
  const live = tr.snapshot();
  const collapsed = layout(live, 64, new Set());
  assert.deepEqual(
    collapsed.filter((row) => row.text).map((row) => row.text),
    ['思考过程'],
  );
  assert.ok(layout(live, 64, new Set([live[0].id])).some((row) => row.text.includes('分析')));
  const props = {text: 'Thinking…', startedAt: 10000, animating: true, streamChars: streamOutputChars(live)};
  assert.equal(screen(ActivityLine, {...props, width: 64}, 64), '⠋ Thinking… · 7.0s · ↓ ≈343 tok · 49/s');
  assert.equal(screen(ActivityLine, {...props, width: 24}, 24), '⠋ Thinking… · 7.0s');
  update({type: 'thinking_end', content: '分析'});
  const done = tr.snapshot();
  const rows = layout(done, 64, new Set());
  assert.equal(rows[0].text, '已思考 7.0s');
  assert.equal(rows[0].tool, collapsed[0].tool);
  assert.equal(rows.length, collapsed.length);
  assert.equal(rows[0].marker, '▸');
  assert.ok(layout(done, 64, new Set([rows[0].tool])).some((row) => row.text === '分析'));
});

test('first reply token ends thinking when the provider omits thinking_end', (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  tr.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: '分析'}});
  now += 1500;
  tr.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 1, delta: '开始回复'}});
  assert.equal(chatRows(tr.snapshot(), 40, new Set())[0].text, '已思考 1.5s');
  now += 3000;
  tr.message({
    role: 'assistant',
    content: [
      {type: 'thinking', thinking: '分析'},
      {type: 'text', text: '开始回复'},
    ],
  });
  assert.equal(tr.snapshot()[0].durationMs, 1500);
});

test('thinking timer uses actual streaming boundaries and live token counts are marked as estimates', (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  tr.update({assistantMessageEvent: {type: 'thinking_start', contentIndex: 0}});
  now += 2300;
  tr.update({assistantMessageEvent: {type: 'thinking_end', contentIndex: 0, content: '分析'}});
  now += 1000;
  tr.message({role: 'assistant', content: [{type: 'thinking', thinking: '分析'}]});
  assert.equal(chatRows(tr.snapshot(), 40, new Set())[0].text, '已思考 2.3s');
  const props = {text: 'Responding…', startedAt: 10000, animating: true, streamChars: 1050};
  assert.match(screen(ActivityLine, {...props, width: 64}, 64), /↓ ≈300 tok/);
  assert.ok(screen(ActivityLine, {...props, width: 24}, 24).includes('3.3s'));
});

test('footer presets persist and progressively drop details on narrow panes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-preferences-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'settings.json');
  const gauge = {tokens: '24k / 200k', icon: '◔', label: '12%'};
  for (const statusLine of ['minimal', 'default', 'detailed', 'invalid']) {
    writeUiSettings({...DEFAULT_UI_SETTINGS, statusLine}, file);
    assert.equal(readUiSettings(file).statusLine, statusLine === 'invalid' ? 'default' : statusLine);
  }
  assert.equal(footerMetrics(80, gauge, 'minimal').usage, '◔ 12%');
  assert.equal(footerMetrics(80, gauge, 'default').usage, gauge.tokens);
  assert.equal(footerMetrics(80, gauge, 'detailed', undefined, 0.42, '+23 -4').extra, '+23 -4 · $0.42');
  assert.equal(footerMetrics(32, gauge, 'detailed', undefined, 0.42, '+23 -4').extra, '');
});

test('composer points toward the off-screen insertion line', () => {
  const layout = layoutFor(80, 30, 10);
  for (const [activeLine, top, expected] of [
    [0, 4, '1/10 ↑'],
    [9, 0, '10/10 ↓'],
    [5, 3, '6/10 '],
  ]) {
    const view = {rows: Array(5).fill('row'), lineCount: 10, activeLine, top};
    const line = screen(
      Composer,
      {layout, view, value: 'row', ready: true, model: 'Example', thinking: 'High', onStash: () => {}},
      80,
    ).split('\n')[0];
    assert.ok(line.includes(expected), line);
    assert.equal(widthOf(line.trimEnd()), layout.lane);
  }
});

test('composer keeps multiline position alongside the stash button', () => {
  for (const width of [32, 80]) {
    const layout = layoutFor(width, 30, 4);
    const row = screen(
      Composer,
      {
        layout,
        value: 'a\nb\nc\nd',
        view: {rows: ['a', 'b', 'c', 'd'], activeLine: 1, lineCount: 4},
        ready: true,
        model: 'Example',
        thinking: 'High',
        onStash: () => {},
      },
      width,
    ).split('\n')[0];
    assert.match(row, /^╭─ 2\/4 .*暂存草稿 · Ctrl\+S ─╮/);
    assert.equal(widthOf(row.trimEnd()), layout.lane);
  }
});

test('search navigation requires multiple matches and close stays clickable', () => {
  for (const matchCount of [0, 1, 2]) {
    const hits = [];
    const props = {
      width: 80,
      theme: color,
      find: true,
      findRow: 'word',
      matchIndex: 0,
      matchCount,
      onStepFind: (delta) => hits.push(delta),
      onCloseFind: () => hits.push('close'),
    };
    const line = screen(StatusBar, props, props.width);
    const pointer = new Pointer();
    const stdout = new PassThrough();
    stdout.columns = props.width;
    const view = render(
      createElement(PointerContext.Provider, {value: pointer}, createElement(StatusBar, props)),
      {stdout, debug: true, patchConsole: false, exitOnCtrlC: false},
    );
    try {
      for (const label of ['‹', '›', '×']) pointer.press({x: widthOf(line.split(label)[0]), y: 0}, 'main');
      assert.deepEqual(hits, matchCount > 1 ? [-1, 1, 'close'] : ['close']);
    } finally {
      view.unmount();
      view.cleanup();
    }
  }
});

test('prompt navigation indexes wrapped questions across streaming and reflow without pending drafts', () => {
  const layout = createChatLayout();
  const expanded = new Set();
  const items = [
    {kind: 'user', id: 'a', text: '第一轮'.repeat(40)},
    {kind: 'assistant', id: 'b', text: '回复'.repeat(120)},
    {kind: 'user', id: 'c', text: '第二轮'},
  ];
  for (const width of [80, 32, 120]) {
    for (const text of ['start', 'more'.repeat(120)]) {
      const rows = layout([...items, {kind: 'assistant', id: 'live', streamIndex: 0, text}], width, expanded);
      assert.deepEqual(
        promptRowIndices(rows).map((i) => rows[i].anchor),
        [0, 2],
      );
      assert.ok(promptRowIndices(rows).every((i) => rows[i].bubble.edge === 'top'));
    }
  }
  const rows = layout([...items, {kind: 'user', id: 'pending-prompt', text: 'pending'}], 60, expanded);
  assert.equal(promptRowIndices(rows).length, 2);
});

test('prompt navigation stays in the margin and maps long sessions to the correct question', () => {
  const prompts = Array.from({length: 100}, (_, i) => i * 30);
  const hits = [];
  const props = {prompts, current: 50, onJump: (i) => hits.push(i), onOutline: () => hits.push('outline')};
  const draw = (layout, overrides) =>
    createElement(
      Box,
      {width: layout.columns, height: layout.rows},
      createElement(PromptNavigation, {...props, layout, ...overrides}),
    );
  for (const [width, height, list] of [
    [48, 30, prompts],
    [100, 10, prompts],
    [100, 30, [0]],
  ])
    assert.equal(
      renderToString(draw(layoutFor(width, height), {prompts: list}), {columns: width}).trim(),
      '',
    );
  const layout = layoutFor(100, 30);
  const tree = draw(layout);
  const lines = cleanText(renderToString(tree, {columns: 100})).split('\n');
  const active = lines.findIndex((line) => line.includes('━'));
  const list = lines.findIndex((line) => line.includes('≡'));
  const x = lines[active].indexOf('━');
  assert.ok(x >= layout.laneLeft + layout.lane);
  assert.ok(list < layout.dockY);
  assert.equal(lines.filter((line) => line.includes('━')).length, 1);
  const pointer = new Pointer();
  const stdout = new PassThrough();
  stdout.columns = 100;
  stdout.rows = 30;
  const view = render(createElement(PointerContext.Provider, {value: pointer}, tree), {
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  try {
    for (const y of [active - 1, active, active + 1, list]) pointer.press({x, y}, 'main');
    assert.deepEqual(hits, [49, 50, 51, 'outline']);
    assert.equal(pointer.press({x: layout.laneLeft + layout.lane - 1, y: active}, 'main'), false);
  } finally {
    view.unmount();
    view.cleanup();
  }
});

test('idle status bar stays quiet while keeping agent, queue and side-question actions clickable', () => {
  const hits = [];
  const props = {
    width: 60,
    statusText: '',
    theme: color,
    queueBadge: '队列 1',
    subagentBadge: '子代理 2/2',
    sideBadge: '追问中',
    onSide: () => hits.push('side'),
    onSubagents: () => hits.push('agents'),
    onQueue: () => hits.push('queue'),
  };
  const idle = screen(StatusBar, props, props.width);
  assert.doesNotMatch(idle, /会话详情|Session details/);
  assert.match(idle, /子代理 2\/2.*队列 1.*追问中/);
  assert.doesNotMatch(idle, /\n/);
  const pointer = new Pointer();
  const stdout = new PassThrough();
  stdout.columns = props.width;
  const view = render(
    createElement(PointerContext.Provider, {value: pointer}, createElement(StatusBar, props)),
    {stdout, debug: true, patchConsole: false, exitOnCtrlC: false},
  );
  try {
    for (const label of ['子代理', '队列', '追问中']) {
      pointer.press({x: widthOf(idle.split(label)[0]), y: 0}, 'main');
    }
    assert.deepEqual(hits, ['agents', 'queue', 'side']);
  } finally {
    view.unmount();
    view.cleanup();
  }
});

test('footer icons use the composer edges and retain clickable padding', () => {
  for (const columns of [32, 80, 120, 200]) {
    const layout = layoutFor(columns, 24);
    const hits = [];
    const frame = createElement(
      Box,
      {width: columns},
      createElement(
        Box,
        {
          width: layout.lane,
          marginLeft: layout.laneLeft,
          flexDirection: 'column',
        },
        createElement(Composer, {
          layout,
          value: '',
          view: {rows: [''], lineCount: 1},
          ready: true,
          model: 'Example',
          thinking: 'High',
        }),
        createElement(FooterBar, {
          width: footerWidth(layout.lane),
          mode: 'default',
          cwd: '/repo',
          theme: color,
          onSessions: () => hits.push('sessions'),
          onActions: () => hits.push('actions'),
        }),
      ),
    );
    const lines = cleanText(renderToString(frame, {columns})).split('\n');
    const left = widthOf(lines[0].split('╭')[0]);
    const right = widthOf(lines[0].split('╮')[0]);
    const footer = lines.at(-1);
    assert.equal(widthOf(footer.split('◷')[0]), left);
    assert.equal(widthOf(footer.split('☰')[0]), right);
    assert.ok(widthOf(footer) <= columns);
    const pointer = new Pointer();
    const stdout = new PassThrough();
    stdout.columns = columns;
    const view = render(createElement(PointerContext.Provider, {value: pointer}, frame), {
      stdout,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    try {
      for (const x of [left, left + 1, left + 3, right - 4, right, right + 1]) {
        pointer.press({x, y: lines.length - 1}, 'main');
      }
      assert.deepEqual(hits, ['sessions', 'sessions', 'sessions', 'actions', 'actions', 'actions']);
    } finally {
      view.unmount();
      view.cleanup();
    }
  }
});

test('automatic peer status stays visible across footer widths and presets', () => {
  for (const width of [32, 42, 48, 80, 120])
    for (const mode of ['minimal', 'default', 'detailed']) {
      const props = {
        width,
        mode,
        cwd: '/workspace/long-project-name',
        theme: color,
        branch: {name: 'release/feature'},
        ctxGauge: {tokens: '24k / 200k', icon: '◔', label: '100%'},
        cost: 12.34,
        onActions() {},
        onBranch() {},
        onSessions() {},
        onContext() {},
      };
      const row = screen(FooterBar, {...props, onPeerSettings() {}}, width);
      assert.ok(row.includes('◷') && row.trimEnd().endsWith('☰'), row);
      assert.ok(row.includes(width < 48 ? 'W:auto' : 'Win:auto'), row);
      assert.ok(!row.includes('\n') && widthOf(row) <= width, row);
      assert.doesNotMatch(screen(FooterBar, props, width), /:auto/);
    }
  const wide = screen(
    FooterBar,
    {
      width: 96,
      mode: 'default',
      cwd: '/workspace/demo',
      theme: color,
      branch: {name: 'main'},
      ctxGauge: {tokens: '12k / 200k', icon: '◔', label: '6%'},
      onActions() {},
      onBranch() {},
      onSessions() {},
      onContext() {},
    },
    96,
  );
  assert.ok(wide.includes('◷') && !/会话|Sessions/.test(wide), wide);
  const narrow = screen(
    FooterBar,
    {
      width: 45,
      mode: 'default',
      cwd: '/workspace/demo',
      theme: color,
      branch: {name: 'main'},
      ctxGauge: {tokens: '12k / 200k', icon: '◔', label: '6%'},
      onActions() {},
      onBranch() {},
      onSessions() {},
      onContext() {},
    },
    45,
  );
  assert.ok(narrow.includes('◷') && !/◷ (?:会话|Sessions)/.test(narrow), narrow);
  assert.ok(narrow.includes('main'), narrow);
});
