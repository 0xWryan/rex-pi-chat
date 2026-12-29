import test from 'node:test';
import assert from 'node:assert/strict';
import {questionSource} from '../dist/use-side-question.js';
import {slashItems} from '../dist/command-palette.js';
import {Transcript} from '../dist/transcript.js';

test('local commands and direct workers do not replace or contaminate main question context', () => {
  const t = new Transcript();
  const main = [
    {role: 'user', content: 'main'},
    {role: 'assistant', content: 'reply'},
  ];
  const details = {command: '/codex private', output: 'WORKER_OUTPUT', status: 'done'};
  t.reset([...main, {role: 'custom', customType: 'pi-chat-direct-worker', details}]);
  const expected = {prompt: 'main', answer: 'reply', truncated: false};
  assert.deepEqual(questionSource([...t.snapshot(), {kind: 'user', localOnly: true, text: '!ls'}]), expected);
  t.reset([
    ...main,
    {role: 'user', content: 'private command'},
    {role: 'custom', customType: 'pi-chat-direct-worker', details: {...details, userEntryId: 'u'}},
  ]);
  assert.deepEqual(questionSource(t.snapshot()), expected);
  t.resetEntries([
    ...main.map((message) => ({type: 'message', message})),
    {type: 'message', id: 'u', message: {role: 'user', content: 'private command'}},
    {
      type: 'custom_message',
      parentId: 'u',
      customType: 'pi-chat-direct-worker',
      details: {...details, userEntryId: 'u'},
    },
  ]);
  assert.deepEqual(questionSource(t.snapshot()), expected);
});

test('side question source only uses current public text and strips sensitive lines', () => {
  const source = questionSource([
    {kind: 'user', text: 'previous'},
    {kind: 'assistant', text: 'previous answer'},
    {kind: 'user', text: 'question', pictures: ['secret']},
    {kind: 'thinking', text: 'private'},
    {kind: 'tool', text: 'log'},
    {kind: 'assistant', failed: true, text: 'error'},
    {kind: 'assistant', text: 'public\n-----BEGIN PRIVATE KEY-----'},
  ]);
  assert.deepEqual(source, {prompt: 'question', answer: 'public\n[redacted]', truncated: false});
  const long = questionSource([
    {kind: 'user', text: 'test'},
    {kind: 'assistant', text: 'a'.repeat(9000)},
  ]);
  assert.equal(long.answer.length, 7996);
  assert.equal(long.truncated, true);
});
test('side question preserves Pi aliases and always has a fixed entry', () => {
  const items = (commands, ready = true) =>
    slashItems(commands, false, ready).filter((i) => i.command === '/btw');
  assert.deepEqual(items([], false), []);
  assert.equal(items([]).length, 1);
  assert.equal(items([{name: 'btw', description: 'other', source: 'extension'}])[0].fromPi, true);
  assert.ok(slashItems([], false, false).some((i) => i.command === '/side-question'));
});
