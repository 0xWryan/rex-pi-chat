import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {showPeerMenu} from '../dist/settings-menu.js';
import {Chat} from '../dist/chat.js';
import {callPeer} from '../dist/peer-bus.js';
import {startPeerListener} from '../dist/peer-listener.js';

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'peer-pref-'));
  const chat = new Chat({cwd, executable: 'pi'});
  chat.set({phase: 'ready'});
  const file = join(cwd, 'peer.json');
  const options = {file, peersDir: join(cwd, 'peers'), name: 'review', id: 'test'};
  const listeners = [];
  t.after(async () => {
    for (const listener of listeners) await listener.dispose();
    await chat.close();
    rmSync(cwd, {recursive: true, force: true});
  });
  async function start(patch = {}) {
    const listener = await startPeerListener(chat, {...options, ...patch});
    listeners.push(listener);
    return listener;
  }
  return {start, file, chat, meta: join(options.peersDir, 'test.json')};
}

test('first run asks, persists off across restarts and restores live peer state on enable', async t => {
  const {start, file, meta} = setup(t);
  const first = await start();
  assert.deepEqual(first.initial, {policy: 'confirm', firstRun: true});
  const original = first.snapshot().server;
  assert.equal(original.getInfo().phase, 'ready');
  original.setName('worker');
  await first.save('off');
  assert.equal(existsSync(original.socketPath), false);
  assert.equal(existsSync(meta), false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const live = (await first.save('confirm')).state;
  assert.equal(live.server.getInfo().name, 'worker');
  assert.equal(live.server.getInfo().phase, 'ready');
  await first.save('off');
  await first.dispose();
  const next = await start();
  assert.deepEqual(next.initial, {policy: 'off'});
  assert.equal(next.snapshot().status, 'disabled');
  assert.equal(existsSync(meta), false);
  await next.save('confirm');
  await next.dispose();
  assert.deepEqual((await start()).initial, {policy: 'confirm'});
});

test('CLI overrides do not silently change stored policy and auto requires no approval', async t => {
  const {start, file, chat} = setup(t);
  const disabled = await start({override: 'off'});
  assert.equal(existsSync(file), false);
  assert.equal((await disabled.save('auto')).state.status, 'disabled');
  const saved = readFileSync(file, 'utf8');
  await disabled.dispose();
  const temporary = await start({override: 'confirm'});
  assert.equal(temporary.snapshot().status, 'online');
  await temporary.dispose();
  assert.equal(readFileSync(file, 'utf8'), saved);
  const automatic = await start();
  assert.equal(automatic.snapshot().status, 'auto');
  const status = await callPeer(automatic.snapshot().server.socketPath, {type: 'status'}, 1500);
  assert.equal(status.ok, true);
  assert.equal(chat.snapshot().dialog, undefined);
  await automatic.save('off');
  await automatic.dispose();
  const once = await start({override: 'auto'});
  assert.equal(once.snapshot().status, 'auto');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).policy, 'off');
});

test('invalid preferences keep discovery off, and failed writes cannot enable auto', async t => {
  const {start, file, meta} = setup(t);
  for (const raw of ['{', '{"policy":"yes"}', 'null']) {
    writeFileSync(file, raw);
    const listener = await start();
    assert.equal(listener.initial.invalid, true);
    assert.equal(listener.snapshot().status, 'disabled');
    assert.equal(existsSync(meta), false);
    await listener.dispose();
  }
  const broken = await start({file: join(file, 'child')});
  const attempt = await broken.save('auto');
  assert.equal(attempt.saved, false);
  assert.equal(attempt.state.status, 'disabled');
  const failed = await start({peersDir: join(file, 'child'), override: 'confirm'});
  assert.equal(failed.snapshot().status, 'failed');
});

test('rapid policy changes serialize listener teardown and never leave duplicate sockets', async t => {
  const {start, file, meta} = setup(t);
  const listener = await start();
  const socket = listener.snapshot().server.socketPath;
  await Promise.all(['off', 'auto', 'confirm', 'off'].map(mode => listener.save(mode)));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {policy: 'off'});
  assert.equal(listener.snapshot().status, 'disabled');
  assert.equal(existsSync(socket), false);
  assert.equal(existsSync(meta), false);
});

test('first-run details return to the prompt and enabling auto requires explicit confirmation', () => {
  const saved = [];
  let options;
  const show = intro => showPeerMenu({
    intro, name: 'reviewer', savedPolicy: 'confirm', peerLabel: 'confirm',
    showOptions: (_, choices) => { options = choices; },
    save: policy => saved.push(policy), rename() {},
  });
  show(true);
  assert.equal(options.length, 3);
  options[2].action();
  options[0].action();
  assert.deepEqual(saved, []);
  options[0].action();
  assert.deepEqual(saved, ['confirm']);
  show(false);
  options[2].action();
  options[0].action();
  assert.deepEqual(saved, ['confirm']);
  options[2].action();
  options[1].action();
  assert.deepEqual(saved, ['confirm', 'auto']);
});
