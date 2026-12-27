import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  symlinkSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {showPeerMenu} from '../dist/settings-menu.js';
import {Chat} from '../dist/chat.js';
import {callPeer, listPeers} from '../dist/peer-bus.js';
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

test('first run asks, persists off across restarts and restores live peer state on enable', async (t) => {
  const {start, file, meta} = setup(t);
  const first = await start();
  assert.deepEqual(first.initial, {policy: 'off', firstRun: true});
  assert.equal(first.snapshot().server, undefined);
  assert.equal(existsSync(meta), false);
  assert.equal(existsSync(file), false);
  assert.equal(first.rename('@offline-name'), 'offline-name');
  assert.equal(existsSync(meta), false);
  await first.save('confirm');
  assert.equal(first.getName(), 'offline-name');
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

test('CLI overrides do not silently change stored policy and auto requires no approval', async (t) => {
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

test('invalid preferences keep discovery off, and failed writes cannot enable auto', async (t) => {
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

test('rapid policy changes serialize listener teardown and never leave duplicate sockets', async (t) => {
  const {start, file, meta} = setup(t);
  const listener = await start();
  await listener.save('confirm');
  const socket = listener.snapshot().server.socketPath;
  await Promise.all(['off', 'auto', 'confirm', 'off'].map((mode) => listener.save(mode)));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {policy: 'off'});
  assert.equal(listener.snapshot().status, 'disabled');
  assert.equal(existsSync(socket), false);
  assert.equal(existsSync(meta), false);
});

test('first-run details return to the prompt and enabling auto requires explicit confirmation', () => {
  const saved = [];
  let options;
  const show = (intro) =>
    showPeerMenu({
      intro,
      current: intro ? 'off' : 'confirm',
      savedPolicy: intro ? undefined : 'confirm',
      showOptions: (_, choices) => {
        options = choices;
      },
      save: (policy, scope) => saved.push([policy, scope]),
      rename() {},
    });
  show(true);
  assert.equal(options.length, 3);
  options[2].action();
  options[0].action();
  assert.deepEqual(saved, []);
  options[0].action();
  assert.deepEqual(saved, [['confirm', 'default']]);
  show(false);
  options[2].action();
  options[0].action();
  assert.deepEqual(saved, [['confirm', 'default']]);
  options[2].action();
  options[1].action();
  assert.deepEqual(saved.at(-1), ['auto', 'window']);
  show(false);
  options[3].action();
  options[1].action();
  assert.deepEqual(saved.at(-1), ['auto', 'default']);
});

test('window-only auto never writes the default, and stale menu selections cannot apply a changed policy', async (t) => {
  const {start, file} = setup(t);
  const a = await start();
  await a.save('confirm');
  const b = await start({id: 'second'});
  assert.equal((await b.save('auto', 'window')).state.temporary, true);
  assert.equal(b.snapshot().status, 'auto');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).policy, 'confirm');
  assert.equal((await b.save('confirm', 'sync')).state.status, 'online');
  await a.save('off');
  assert.equal(b.snapshot().status, 'online');
  assert.equal(b.preference().policy, 'off');
  await a.save('auto');
  assert.equal((await b.save('off', 'sync')).saved, false);
  assert.equal(b.snapshot().status, 'online');
  await b.save('auto', 'sync');
  assert.equal(b.snapshot().status, 'auto');
  const fixed = await start({id: 'third', override: 'off'});
  assert.equal((await fixed.save('auto', 'window')).state.status, 'disabled');
});

test('settings distinguish current, saved, invalid and command-line policies', () => {
  const open = (patch) => {
    let view;
    showPeerMenu({
      intro: false,
      current: 'confirm',
      savedPolicy: 'off',
      ...patch,
      showOptions: (_, options, description) => {
        view = {options, description};
      },
      save() {},
      rename() {},
    });
    return view;
  };
  const diff = open({});
  assert.match(diff.description, /当前窗口：逐次确认 · 默认：关闭监听/);
  assert.ok(diff.options.some((o) => o.label === '应用最新默认策略'));
  assert.ok(!open({invalid: true}).options.some((o) => o.active || o.detail === '默认'));
  const cli = open({override: 'confirm'});
  assert.match(cli.description, /启动参数/);
  assert.ok(!cli.options.some((o) => /仅本窗口|应用最新/.test(o.label)));
});

test('long socket paths use a private uid directory and reject symlinks, open permissions and excessive lengths', async (t) => {
  const {start, file} = setup(t);
  const previous = process.env.TMPDIR;
  const root = mkdtempSync('/tmp/pc-');
  process.env.TMPDIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, {recursive: true, force: true});
  });
  const peersDir = join(dirname(file), 'x'.repeat(105));
  const open = () => start({override: 'confirm', peersDir});
  const first = await open();
  const socket = first.snapshot().server.socketPath;
  const dir = dirname(socket);
  assert.equal(dir, join(root, 'pi-chat-' + process.getuid()));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(socket).mode & 0o777, 0o600);
  assert.equal((await listPeers({peersDir, verifySocket: true})).length, 1);
  chmodSync(dir, 0o755);
  assert.deepEqual(await listPeers({peersDir}), []);
  await first.dispose();
  assert.equal((await open()).snapshot().status, 'failed');
  rmSync(dir, {recursive: true});
  const target = join(root, 'other');
  mkdirSync(target, {mode: 0o700});
  symlinkSync(target, dir);
  assert.equal((await open()).snapshot().status, 'failed');
  assert.equal(existsSync(join(target, 'test.sock')), false);
  process.env.TMPDIR = join(root, 'z'.repeat(105));
  assert.equal((await open()).snapshot().status, 'failed');
});
