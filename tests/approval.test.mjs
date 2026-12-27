import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Chat} from '../dist/chat.js';
import {callPeer, createChatPeerServer} from '../dist/peer-bus.js';

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'approve-'));
  const chat = new Chat({cwd, executable: 'pi'});
  const peer = createChatPeerServer(chat, {cwd, peersDir: cwd});
  t.after(async () => {
    await peer.dispose();
    await chat.close();
    await rm(cwd, {recursive: true, force: true});
  });
  await peer.server.start();
  const send = (request, signal) => callPeer(peer.server.socketPath, request, 2500, signal);
  const waitFor = async (predicate) => {
    for (let i = 0; i < 200; i++) {
      if (predicate(chat.snapshot().dialog)) return;
      await delay(5);
    }
    assert.fail('Dialog did not reach expected state');
  };
  return {chat, send, waitFor};
}

test('incoming tasks, handoffs, steering and status require independent approval', async (t) => {
  const {chat, send, waitFor} = await fixture(t);
  const calls = [];
  chat.prompt = async () => calls.push('prompt');
  chat.steer = async () => calls.push('steer');
  chat.switchSession = async () => calls.push('switch');
  chat.prefillDraft = () => calls.push('draft');
  assert.equal((await send({type: 'ping'})).ok, true);
  for (const request of [
    {type: 'prompt', message: 'review', wait: false},
    {type: 'handoff', summary: 'handoff', newSession: true, autoSend: false},
    {type: 'steer', message: 'stop'},
    {type: 'status'},
  ]) {
    const pending = send(request);
    await waitFor(Boolean);
    assert.equal(chat.snapshot().dialog.method, 'confirm');
    assert.equal((await send({type: 'status'})).ok, false);
    chat.reply({cancelled: true});
    assert.equal((await pending).ok, false);
    assert.equal(chat.snapshot().dialog, undefined);
  }
  assert.deepEqual(calls, []);
  const status = send({type: 'status'});
  await waitFor(Boolean);
  chat.reply({confirmed: true});
  assert.equal((await status).ok, true);
});

test('approval distinguishes sharing a reply from steering or submitting without a reply', async (t) => {
  const {chat, send, waitFor} = await fixture(t);
  for (const phase of ['working', 'ready']) {
    const busy = phase === 'working';
    const start = async () => {
      chat.set({phase: 'working'});
      chat.set({phase: 'ready', items: [{id: 'answer', kind: 'assistant', text: 'local result'}]});
      return true;
    };
    chat.steer = chat.prompt = start;
    for (const request of [
      ...(busy ? [{type: 'steer'}] : []),
      {type: 'prompt', wait: false},
      {type: 'prompt'},
      {type: 'prompt', wait: true},
    ]) {
      chat.set({phase, items: []});
      const pending = send({...request, steerIfBusy: busy, message: 'check', from: 'test'});
      await waitFor(Boolean);
      const title = chat.snapshot().dialog.title;
      const shares = request.type === 'prompt' && request.wait !== false;
      assert.equal(/^(回传回复|Share reply)/i.test(title), shares, title);
      assert.match(title, busy ? /引导|steer/i : /执行任务|run task/i);
      chat.reply({confirmed: true});
      const response = await pending;
      assert.equal(response.ok, true);
      assert.equal(response.reply, shares ? 'local result' : undefined);
    }
  }
});

test('an approved reply cannot follow a session change', async (t) => {
  const {chat, send, waitFor} = await fixture(t);
  chat.set({phase: 'ready', state: {sessionId: 'first'}});
  chat.prompt = async () => {
    chat.set({phase: 'working'});
    chat.set({
      phase: 'ready',
      state: {sessionId: 'second'},
      items: [{kind: 'assistant', id: 'a', text: 'unrelated'}],
    });
    return true;
  };
  const pending = send({type: 'prompt', message: 'review'});
  await waitFor(Boolean);
  chat.reply({confirmed: true});
  const response = await pending;
  assert.equal(response.ok, false);
  assert.equal(response.reply, undefined);
});

test('a disconnected sender loses its approval and a stale dialog cannot run a task', async (t) => {
  const {chat, send, waitFor} = await fixture(t);
  const ac = new AbortController();
  const pending = send({type: 'prompt', message: 'check'}, ac.signal);
  await waitFor(Boolean);
  ac.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  await waitFor((dialog) => !dialog);
  const result = chat.confirmIncoming('task', 'pending');
  await chat.close();
  assert.equal(await result, false);
});

test('unanswered approval expires after 25 seconds', async (t) => {
  const {chat} = await fixture(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  const approval = chat.confirmIncoming('task', 'pending');
  t.mock.timers.tick(24_999);
  assert.equal(chat.snapshot().dialog.method, 'confirm');
  t.mock.timers.tick(1);
  assert.equal(await approval, false);
  assert.equal(chat.snapshot().dialog, undefined);
  t.mock.timers.reset();
});

test('busy requests without steering fail before approval and history changes cancel pending approval', async (t) => {
  const {chat, send, waitFor} = await fixture(t);
  chat.set({phase: 'working'});
  const response = await send({type: 'prompt', message: 'review', wait: false});
  assert.equal(response.ok, false);
  assert.match(response.error, /steerIfBusy/);
  assert.equal(chat.snapshot().dialog, undefined);
  const pending = send({type: 'prompt', message: 'review', steerIfBusy: true, wait: false});
  await waitFor(Boolean);
  chat.rpc.call = async () => {
    throw new Error('history unavailable');
  };
  await assert.rejects(chat.loadHistory(), /history unavailable/);
  assert.equal(chat.snapshot().dialog, undefined);
  assert.equal((await pending).ok, false);
});
