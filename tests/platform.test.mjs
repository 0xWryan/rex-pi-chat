import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync, mkdirSync, copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attachmentTools} from '../dist/attachments.js';
import {builtinSlashItems, BUILTIN_COMMANDS, BUSY_SAFE_COMMANDS} from '../dist/commands.js';

const fixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi chat tools '));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
};

test('commands share a registry and languages do not change command names', () => {
  const commands = builtinSlashItems(true).map((x) => x.command);
  assert.deepEqual(
    new Set([...commands, '/claude', '/codex', '/peer', '/peers', '/peer-to-peer']),
    BUILTIN_COMMANDS,
  );
  assert.equal(commands.length, new Set(commands).size);
  assert.ok([...BUSY_SAFE_COMMANDS].every((c) => BUILTIN_COMMANDS.has(c)));
  assert.equal(
    builtinSlashItems(false).some((x) => x.command === '/split'),
    false,
  );
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {builtinSlashItems} from './dist/commands.js';
    console.log(JSON.stringify(builtinSlashItems(true)));
  `,
    ],
    {env: {...process.env, PI_CHAT_LANG: 'en'}, encoding: 'utf8'},
  );
  const items = JSON.parse(result.stdout);
  assert.deepEqual(
    items.map((x) => x.command),
    commands,
  );
  assert.ok(items.every((x) => !/\p{Script=Han}/u.test(x.description)));
  const help = (lang) =>
    spawnSync(process.execPath, ['dist/main.js', '--lang', lang, '--help'], {
      encoding: 'utf8',
      env: {...process.env, PI_CHAT_LANG: 'en'},
    });
  assert.match(help('zh-CN').stdout, /用法/);
  assert.match(help('en').stdout, /Usage/);
  assert.equal(help('bad').status, 1);
});

test('login delegates provider selection to Pi and only launches chat on success', (t) => {
  const dir = fixture(t);
  const script = join(dir, 'scripts/start.sh');
  for (const path of ['scripts', 'node_modules/.bin', 'dist']) mkdirSync(join(dir, path), {recursive: true});
  copyFileSync('scripts/start.sh', script);
  writeFileSync(join(dir, 'node_modules/.bin/pi'), '#!/bin/sh\necho "$@"\nexit "$RESULT"\n', {mode: 0o755});
  writeFileSync(join(dir, 'dist/main.js'), 'console.log("started", ...process.argv.slice(2));');
  const login = (code, ...args) =>
    spawnSync('sh', [script, 'login', ...args], {
      encoding: 'utf8',
      env: {PATH: process.env.PATH, RESULT: String(code)},
    });
  assert.equal(login(0, 'example', '--api-key').stdout, 'auth login example --api-key\nstarted\n');
  assert.equal(
    login(0, 'example', '--lang', 'en', '--no-browser').stdout,
    'auth login example --no-browser\nstarted --lang en\n',
  );
  assert.equal(login(0, 'example', '--lang=zh-CN').stdout, 'auth login example\nstarted --lang zh-CN\n');
  for (const args of [
    ['--lang'],
    ['--lang', 'bad'],
    ['--lang=en', '--lang=en'],
    ['--api-key', '--no-browser'],
  ]) {
    const result = login(0, 'example', ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
  assert.equal(login(1, 'example').stdout, 'auth login example\n');
  assert.equal(login(0, 'example', '--api-key', 'invalid-positional-value').status, 1);
  assert.equal(login(0, '--unrecognized').status, 1);
});

test('Linux attachments detect display and executable availability independently', (t) => {
  const dir = fixture(t);
  const env = {PATH: dir, DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-1'};
  const tool = (name, command) => writeFileSync(join(dir, name), '#!/bin/sh\n' + command, {mode: 0o755});
  tool('zenity', 'printf "%s\\n" "$SAMPLE"');
  tool('xclip', 'printf "not an image"');
  tool('xdg-open', 'test -s "$1"');
  assert.deepEqual(attachmentTools('linux', {PATH: dir}), {
    disk: undefined,
    clipboard: undefined,
    preview: undefined,
  });
  assert.deepEqual(attachmentTools('linux', env), {disk: 'zenity', clipboard: 'xclip', preview: 'xdg-open'});
  tool('wl-paste', 'printf "\\211PNG\\r\\n\\032\\n"');
  assert.equal(attachmentTools('linux', env).clipboard, 'wl-paste');
  if (process.platform !== 'linux') return;
  const sample = join(dir, 'file with spaces.txt');
  writeFileSync(sample, 'sample');
  const run = (wayland) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {pickNativeAttachments, previewImage} from './dist/attachments.js';
    console.log((await pickNativeAttachments('disk'))[0].text);
    const [file] = await pickNativeAttachments('clipboard');
    await previewImage(file);
    console.log(file.image.mimeType);
  `,
      ],
      {encoding: 'utf8', env: {...env, SAMPLE: sample, WAYLAND_DISPLAY: wayland}},
    );
  assert.equal(run('wayland-1').stdout, 'sample\nimage/png\n');
  assert.equal(run('').status, 1);
  rmSync(join(dir, 'zenity'));
  tool('kdialog', 'test "$1" = "--getopenfilename" && printf "%s\\n" "$SAMPLE"');
  assert.equal(run('wayland-1').stdout, 'sample\nimage/png\n');
});

test('English status bar fits localized labels and uses the actual percentage width', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {renderToString} from 'ink';
    import {createElement} from 'react';
    import {StatusBar} from './dist/chat-viewport.js';
    import {color} from './dist/views.js';
    const render = (width, scrollPercent) => renderToString(createElement(StatusBar, {
      width, scrollPercent, subagentBadge: '', queueBadge: '', showLatest: true, theme: color,
      statusText: '', statusTone: color.muted, onLatest() {},
    }), {columns: width}).trim();
    console.log(JSON.stringify([render(80,42), render(32,100), render(31,100), render(26,42)]));
  `,
    ],
    {env: {...process.env, PI_CHAT_LANG: 'en'}, encoding: 'utf8'},
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['42% ↓ Latest', '100% ↓ Latest', '↓ Latest', '↓']);
});

test('English peer notifications and direct worker failures remain in English', (t) => {
  const dir = fixture(t);
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {Chat} from './dist/chat.js';
    import {createChatPeerServer, callPeer} from './dist/peer-bus.js';
    const cwd = process.env.HOME;
    const chat = new Chat({cwd, executable: 'pi'});
    const peer = createChatPeerServer(chat, {cwd, peersDir: cwd, confirm: false, onIncoming: console.log});
    try {
      await peer.server.start();
      chat.prompt = chat.steer = async () => true;
      for (const phase of ['ready', 'working']) {
        chat.set({phase});
        await callPeer(peer.server.socketPath, {type: 'prompt', from: 'test', message: 'sample', wait: false, steerIfBusy: true});
      }
      chat.set({phase: 'ready'});
      chat.rpc.call = async () => ({commands: []});
      await chat.runDirectWorker('claude', {task: 'sample', executable: 'invalid\\0path'});
      console.log(chat.snapshot().items.find(i => i.kind === 'error')?.text);
    } finally {
      await peer.dispose();
      await chat.close();
    }
  `,
    ],
    {env: {HOME: dir, PATH: process.env.PATH, PI_CHAT_LANG: 'en'}, encoding: 'utf8', timeout: 10000},
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Task from @test\nSteering from @test\nclaude failed · /);
});
