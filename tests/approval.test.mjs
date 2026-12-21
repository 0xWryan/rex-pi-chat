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
  const waitFor = async predicate => {
    for (let i = 0; i < 200; i++) {
      if (predicate(chat.snapshot().dialog)) return;
      await delay(5);
    }
    assert.fail('Dialog did not reach expected state');
  };
  return {chat, send, waitFor};
}

test('incoming tasks, handoffs, steering and status require independent approval', async t => {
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

test('a disconnected sender loses its approval and a stale dialog cannot run a task', async t => {
  const {chat, send, waitFor} = await fixture(t);
  const ac = new AbortController();
  const pending = send({type: 'prompt', message: 'check'}, ac.signal);
  await waitFor(Boolean);
  ac.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  await waitFor(dialog => !dialog);
  const result = chat.confirmIncoming('task', 'pending');
  await chat.close();
  assert.equal(await result, false);
});

test('unanswered approval expires after 25 seconds', async t => {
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

test('busy requests without steering fail before approval and history changes cancel pending approval', async t => {
  const {chat, send, waitFor} = await fixture(t);
  chat.set({phase: 'working'});
  const response = await send({type: 'prompt', message: 'review', wait: false});
  assert.equal(response.ok, false);
  assert.match(response.error, /steerIfBusy/);
  assert.equal(chat.snapshot().dialog, undefined);
  const pending = send({type: 'prompt', message: 'review', steerIfBusy: true, wait: false});
  await waitFor(Boolean);
  chat.rpc.call = async () => { throw new Error('history unavailable'); };
  await assert.rejects(chat.loadHistory(), /history unavailable/);
  assert.equal(chat.snapshot().dialog, undefined);
  assert.equal((await pending).ok, false);
});
