import assert from 'node:assert/strict';
import test from 'node:test';
import {AssistantMessageComponent, initTheme} from '@earendil-works/pi-coding-agent';
import {renderToString} from 'ink';
import {createElement} from 'react';
import {Transcript} from '../dist/transcript.js';
import {findMatches} from '../dist/selection.js';
import {cleanText} from '../dist/text.js';
import {chatRows, createChatLayout, layoutFor, TranscriptRow} from '../dist/views.js';

test('minimum pane fits both exploration counts and live progress', () => {
  const width = layoutFor(32, 24).lane - 4;
  for (const [reads, searches, progress] of [
    [2, 1, '1/3'],
    [12, 10, '1/22'],
  ]) {
    const items = [
      ...Array.from({length: reads}, (_, i) => ({
        kind: 'tool',
        id: 'r' + i,
        name: 'read',
        args: {path: 'f' + i},
        status: i ? 'running' : 'done',
        output: '',
      })),
      ...Array.from({length: searches}, (_, i) => ({
        kind: 'tool',
        id: 'g' + i,
        name: 'grep',
        status: 'running',
        output: '',
      })),
    ];
    const [row] = chatRows(items, width, new Set());
    const line = cleanText(renderToString(createElement(TranscriptRow, {row, width}), {columns: width}));
    assert.ok(line.includes(String(reads)) && line.includes(String(searches)) && line.includes(progress));
    assert.doesNotMatch(line, /…|\n/);
  }
});

test('replay identical assistant frames through native pi and the expanded chat layout', () => {
  initTheme('dark');
  for (const width of [36, 100]) {
    const native = new AssistantMessageComponent();
    const tr = new Transcript();
    const layout = createChatLayout();
    const content = [];
    const message = {role: 'assistant', content, stopReason: 'stop'};
    const markers = (lines) => lines.join(' ').match(/TAG\d/g) ?? [];
    const check = (live) => {
      native.updateContent(message, live);
      const items = tr.snapshot();
      const open = new Set(items.filter((item) => item.kind === 'thinking').map((item) => item.id));
      const rows = layout(items, width, open);
      assert.deepEqual(rows, chatRows(items, width, open));
      assert.deepEqual(markers(rows.map((row) => row.text)), markers(native.render(width)));
      assert.equal(findMatches(rows, width, 'TAG0').length, 1);
      assert.equal(findMatches(layout(items, width, new Set()), width, 'TAG0').length, 0);
    };
    for (const type of ['thinking', 'text', 'thinking', 'text']) {
      const contentIndex = content.length;
      const delta = 'TAG' + contentIndex;
      content.push({type, [type]: delta});
      tr.update({assistantMessageEvent: {type: type + '_delta', contentIndex, delta}});
      check(true);
      tr.update({assistantMessageEvent: {type: type + '_end', contentIndex, content: delta}});
      check(true);
    }
    tr.message(message);
    check(false);
    tr.reset([message]);
    check(false);
  }
});

test('expanded live thinking trims outer newlines to match finalized height', () => {
  const tr = new Transcript();
  tr.update({
    assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: '\n\n第一行\n第二行\n\n'},
  });
  const live = tr.snapshot();
  const liveRows = chatRows(live, 60, new Set([live[0].id]));
  tr.message({role: 'assistant', content: [{type: 'thinking', thinking: '\n\n第一行\n第二行\n\n'}]});
  const done = tr.snapshot();
  const doneRows = chatRows(done, 60, new Set([done[0].id]));
  assert.equal(liveRows.length, doneRows.length);
  assert.equal(liveRows[0].status?.text, '2 行');
  assert.equal(doneRows[0].status?.text, '2 行');
});

test('closing a preceding read preserves an open group until explicitly collapsed', () => {
  const items = ['r1', 'r2', 'r3'].map((id) => ({
    kind: 'tool',
    id,
    name: 'read',
    status: 'done',
    output: id,
  }));
  for (const width of [24, 100]) {
    const visible = (...open) => chatRows(items, width, new Set(open)).flatMap((row) => row.tool ?? []);
    const expected = ['r1', 'steps:r2', 'r2', 'r3'];
    assert.deepEqual(visible('r1', 'steps:r2'), expected);
    assert.deepEqual(visible('steps:r2'), expected);
    assert.deepEqual(visible('steps:r2', 'r3'), expected);
    assert.deepEqual(visible(), ['steps:r1']);
  }
});

test('parallel exploration keeps one row across reverse completion and exposes failures', () => {
  for (const width of [36, 100]) {
    const layout = createChatLayout();
    const tr = new Transcript();
    const calls = ['a', 'b', 'c'].map((id) => ({type: 'toolCall', id, name: 'read', arguments: {path: id}}));
    const rows = (open = new Set()) => {
      const items = tr.snapshot();
      const result = layout(items, width, open);
      assert.deepEqual(result, chatRows(items, width, open));
      return result;
    };
    for (const [contentIndex, toolCall] of calls.entries()) {
      tr.update({assistantMessageEvent: {type: 'toolcall_end', contentIndex, toolCall}});
      assert.equal(rows().filter((row) => row.text).length, 1);
    }
    assert.ok(rows(new Set(['a'])).some((row) => row.tool === 'a'));
    tr.message({role: 'assistant', content: calls, stopReason: 'toolUse'});
    for (const call of calls) tr.tool(call.id, {status: 'running'});
    const height = rows().length;
    for (const [done, id] of ['c', 'b', 'a'].entries()) {
      assert.equal(rows()[0].tool, 'steps:a');
      assert.equal(rows()[0].running, true);
      assert.equal(rows()[0].status.text, done + '/3');
      assert.deepEqual(
        rows(new Set(['steps:a'])).flatMap((row) => row.tool ?? []),
        ['steps:a', 'a', 'b', 'c'],
      );
      tr.tool(id, {status: 'done'});
      assert.equal(rows().length, height);
    }
    assert.ok(!rows()[0].running);
    assert.deepEqual(rows()[0].children, ['a', 'b', 'c']);
    tr.tool('b', {status: 'failed', output: 'missing file'});
    assert.ok(rows().some((row) => row.text === 'missing file'));
    assert.ok(!rows().some((row) => row.children?.includes('b')));
    tr.reset([]);
    for (const [contentIndex, toolCall] of calls.entries()) {
      tr.update({assistantMessageEvent: {type: 'toolcall_end', contentIndex, toolCall}});
    }
    tr.finish(true);
    assert.deepEqual(
      rows().flatMap((row) => row.tool ?? []),
      ['a', 'b', 'c'],
    );
  }
});
