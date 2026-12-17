import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {renderToString} from 'ink';
import {createElement} from 'react';
import {footerMetrics} from '../dist/app.js';
import {Composer, formatSplitPreview, Welcome} from '../dist/panels.js';
import {DEFAULT_UI_SETTINGS, readUiSettings, writeUiSettings} from '../dist/settings.js';
import {ActivityLine} from '../dist/spinner.js';
import {cleanText, widthOf} from '../dist/text.js';
import {applyScheme} from '../dist/theme.js';
import {Transcript} from '../dist/transcript.js';
import {changeStats, turnFileChanges, turnPreviews} from '../dist/turn-changes.js';
import {chatRows, color, createChatLayout, layoutFor, TranscriptRow} from '../dist/views.js';

function screen(component, props, columns) {
  return cleanText(renderToString(createElement(component, props), {columns}));
}

test('unified headers are metadata, but identical prefixes in hunks are real changes', () => {
  const diff = [
    '', 'Index: a', '===', '--- a/a', '+++ b/a', '@@ -1 +1 @@', '--- comment', '+++ foo',
    'diff --git a/b b/b', '--- a/b', '+++ b/b', '@@ -1 +1 @@', '-old', '+new',
  ].join('\n');
  const tool = {id: 'edit', kind: 'tool', name: 'edit', status: 'done', args: {path: 'a'}, output: '', details: {diff}};
  const items = [tool, {kind: 'assistant', text: 'done', id: 'reply', reply: {turnIndex: 0}}];
  assert.deepEqual(turnFileChanges(items, 1), [{path: 'a', added: 2, removed: 2}]);
  const lines = turnPreviews(items, 1).get('a');
  assert.deepEqual(lines.filter(line => /^[+-]/.test(line)), ['--- comment', '+++ foo', '-old', '+new']);
  const preview = formatSplitPreview(['a', ...lines], 64, true);
  assert.equal(preview.find(row => row.text === '--- comment').tone, 'error');
  assert.equal(preview.find(row => row.text === '+++ foo').tone, 'success');
  const rows = chatRows(items, 64, new Set(['edit']), 'changes:reply');
  assert.equal(rows.find(row => row.text === '+++ foo').surface, color.diffAddBg);
  assert.equal(rows.find(row => row.turnFiles).surface, color.selected);
});

test('unknown edit keeps original arguments visible when expanded', () => {
  const tool = {id: 'e', kind: 'tool', name: 'edit', status: 'done', output: '', args: {path: 'a', instruction: 'rename user'}};
  const rows = chatRows([tool], 64, new Set(['e']));
  assert.ok(rows.some(row => row.text === '参数'));
  assert.ok(rows.some(row => row.text.includes('rename user')));
  assert.ok(!rows.some(row => row.text === '变更预览'));
});

test('non-guidable work and stopping show no idle or steer affordance', () => {
  for (const columns of [32, 48, 80]) {
    const props = {layout: layoutFor(columns, 24), value: '', view: {rows: [''], lineCount: 1},
      model: 'Example', thinking: 'High', busy: true, canGuide: false, ready: false};
    const busy = screen(Composer, props, columns);
    assert.match(busy, /任务运行中 · Esc 停止/);
    assert.doesNotMatch(busy, /引导|排队|输入消息|正在连接/);
    assert.match(screen(Composer, {...props, stopping: true}, columns), /正在停止任务/);
    assert.match(screen(Composer, {...props, value: 'abc', view: {rows: ['abc'], lineCount: 1}}, columns), /运行中/);
  }
});

test('missing thinking_end and renumbered content preserve distinct block timings', t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  const update = (type, contentIndex) => tr.update({assistantMessageEvent: {type, contentIndex, delta: 'x', content: 'x'}});
  update('thinking_delta', 1);
  now += 400;
  update('thinking_end', 1);
  update('thinking_delta', 4);
  now += 800;
  tr.message({role: 'assistant', content: [{type: 'thinking', thinking: 'x'}, {type: 'thinking', thinking: 'y'}]});
  assert.deepEqual(tr.snapshot().map(item => item.durationMs), [400, 800]);
  update('thinking_delta', 0);
  now += 120;
  tr.finish(true);
  assert.equal(tr.snapshot().at(-1).durationMs, 120);
});

test('successful bash retry crosses cached assistant boundaries without leaking into another cwd', () => {
  const layout = createChatLayout();
  const expanded = new Set();
  const failed = {id: 'a', kind: 'tool', name: 'bash', status: 'failed', output: 'failed', args: {command: ' npm test ', timeout: 2}};
  const retry = {...failed, id: 'b', status: 'done', output: 'ok', args: {timeout: 60, command: 'npm test'}};
  const history = [{kind: 'user', id: 'u', text: 'test'}, failed, {kind: 'assistant', id: 'mid', text: '再试一次'}];
  const running = {...failed, id: 'c', status: 'running', args: {command: 'ls'}};
  const stream = {id: 'stream', kind: 'assistant', text: '完成'};
  for (const tail of [[running], [retry, running], [retry, {kind: 'thinking', id: 'stream-thinking', text: 'x', streaming: true}], [retry, stream]]) {
    const items = [...history, ...tail];
    const rows = layout(items, 60, expanded);
    assert.deepEqual(rows, chatRows(items, 60, expanded));
    assert.equal(rows.find(row => row.tool === 'a').status.text, tail.includes(retry) ? '重试成功' : '✗ 失败');
  }
  const distinct = {...retry, args: {...retry.args, cwd: 'other'}};
  assert.equal(layout([...history, distinct, running], 60, expanded).find(row => row.tool === 'a').status.text, '✗ 失败');
});

test('compact exploration summaries omit empty categories', () => {
  for (const name of ['read', 'grep']) {
    const tools = ['a', 'b'].map(id => ({id, name, kind: 'tool', output: '', status: 'done'}));
    assert.equal(chatRows(tools, 10, new Set())[0].text, name === 'read' ? '读取 2' : '检索 2');
  }
});

test('composer keeps modes visible and frames aligned across split widths and schemes', t => {
  t.after(() => applyScheme('dark'));
  for (const theme of ['light', 'dark']) {
    applyScheme(theme);
    for (const columns of [32, 36, 48, 71, 80, 120]) {
      const layout = layoutFor(columns, 24);
      for (const [value, hint] of [['', '排队'], ['继续', '引导'], ['!!ls', '仅本地'], ['!ls', '写入上下文']]) {
        const frame = screen(Composer, {
          layout, value, view: {rows: [value], lineCount: 1}, model: '测试模型 very long model name',
          thinking: 'Minimal', busy: !value.startsWith('!'), ready: true,
        }, columns);
        assert.ok(frame.includes(hint), frame);
        assert.ok(frame.split('\n').every(line => widthOf(line) === layout.lane), frame);
        if (!value) assert.equal(frame.match(/引导/g)?.length, 1);
        if (value.startsWith('!')) assert.ok(frame.includes('$ ' + value));
      }
    }
  }
});

test('welcome preserves visible buttons and caps recent sessions at three', () => {
  const recent = [1, 2, 3, 4].map(i => ({id: String(i), title: '历史 ' + i, modified: Date.now()}));
  for (const [width, height] of [[28, 4], [48, 15], [52, 10], [60, 16], [108, 32]]) {
    const output = screen(Welcome, {width, height, project: '项目 · main', recent, onSelect() {}, onWorktree() {}}, width);
    assert.ok(output.split('\n').length <= height);
    assert.ok(output.split('\n').every(line => widthOf(line) <= width));
    assert.ok(output.includes('退出'));
    assert.equal(output.includes('项目 · main'), width >= 52 && height >= 10);
    assert.equal(output.includes('历史 3'), height >= 16);
    assert.ok(!output.includes('历史 4'));
  }
});

test('failed command neither hides live progress nor leaks secrets, identical successful retry is muted', () => {
  const failed = {kind: 'tool', id: 'a', name: 'bash', args: {command: 'npm test'}, output: 'denied api_key=secret', status: 'failed'};
  const live = {...failed, id: 'b', output: 'PASS login', status: 'running'};
  const rows = chatRows([failed, live], 60, new Set());
  assert.ok(rows.some(row => row.status?.text === '✗ 失败'));
  assert.ok(rows.some(row => row.running && row.text.includes('npm test')));
  assert.ok(rows.some(row => row.text.includes('PASS login')));
  assert.ok(!rows.some(row => row.text.includes('secret')));
  const done = {...live, status: 'done', duration: 2000};
  assert.equal(chatRows([failed, done], 60, new Set())[0].status.text, '重试成功');
  assert.equal(chatRows([failed, {kind: 'user', text: 'again', id: 'q'}, done], 60, new Set())[0].status.text, '✗ 失败');
  assert.equal(chatRows([failed, {...done, args: {command: 'ls'}}], 60, new Set())[0].status.text, '✗ 失败');
});

test('recorded changes preserve order, isolate turns and avoid fabricating additions for writes', () => {
  const edit = {kind: 'tool', id: 'e', status: 'done', name: 'edit', output: '',
    args: {path: 'a.ts', edits: [{oldText: 'A', newText: 'B'}, {oldText: 'C', newText: 'D'}]}};
  const items = [
    {...edit, id: 'old', details: {diff: '+99 previous'}}, {kind: 'user', text: 'fix', id: 'u'},
    edit, {...edit, id: 'failed', status: 'failed'}, {...edit, id: 'next', details: {diff: '-3 B\n+3 E'}},
    {...edit, id: 'w', name: 'write', args: {path: 'b.ts', content: 'x\ny'}},
    {kind: 'assistant', id: 'answer', text: '完成', reply: {turnIndex: 0}},
  ];
  const changes = turnFileChanges(items, items.length - 1);
  assert.equal(changeStats(changes), '+3 -3 写入 1 次');
  const previews = turnPreviews(items, items.length - 1);
  assert.deepEqual(previews.get('a.ts'), ['@@ 编辑片段 @@', '- A', '+ B', '@@ 编辑片段 @@', '- C', '+ D', '', '-3 B', '+3 E']);
  assert.ok(previews.get('b.ts')[0].includes('未记录原文件'));
  for (const width of [24, 28, 40, 72, 104]) {
    const row = chatRows(items, width, new Set()).find(row => row.turnFiles);
    assert.equal(row.tool, 'changes:answer');
    const output = screen(TranscriptRow, {row, width}, width);
    assert.ok(output.includes('2 个文件'), output);
    assert.ok(widthOf(output) <= width);
  }
});

test('thinking timer uses actual streaming boundaries and live token counts are marked as estimates', t => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  tr.update({assistantMessageEvent: {type: 'thinking_start', contentIndex: 0}});
  now += 2300;
  tr.update({assistantMessageEvent: {type: 'thinking_end', contentIndex: 0, content: '分析'}});
  now += 1000;
  tr.message({role: 'assistant', content: [{type: 'thinking', thinking: '分析'}]});
  assert.equal(chatRows(tr.snapshot(), 40, new Set())[0].text, '已思考 2.3s');
  const props = {text: '正在生成回复…', startedAt: 10000, animating: true, streamChars: 1050};
  assert.match(screen(ActivityLine, {...props, width: 64}, 64), /≈↓300 tok/);
  assert.ok(screen(ActivityLine, {...props, width: 24}, 24).includes('3.3s'));
});

test('footer presets persist and progressively drop details on narrow panes', async t => {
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
