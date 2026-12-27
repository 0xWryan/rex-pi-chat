import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {resolveLanguage, readLanguage, saveLanguage} from '../dist/locale.js';
import {commandChoices, slashItems} from '../dist/command-palette.js';
import {canExecute, executeBuiltin} from '../dist/command-executor.js';
import {dispatchCompletion, dispatchControl, routeKey} from '../dist/keyboard.js';
import {buildHandoffPacket, formatHandoff} from '../dist/peer-bus.js';

test('preview, startup, dialogs and search take precedence over draft shortcuts', () => {
  const state = {drafting: true, selected: true, armed: true, searching: true, dialog: true, offline: true};
  assert.equal(routeKey('q', {ctrl: true}, {...state, preview: true}), 'closePreview');
  assert.equal(routeKey('q', {ctrl: true}, {...state, small: true}), 'quit');
  assert.equal(routeKey('', {escape: true}, state), 'cancelStartup');
  assert.equal(routeKey('r', {ctrl: true}, state), 'dialog');
  assert.equal(routeKey('r', {ctrl: true}, {...state, dialog: false}), 'retry');
  assert.equal(routeKey('z', {super: true}, state), 'ignore');
  assert.equal(routeKey('', {escape: true}, {...state, armed: false, dialog: false}), 'find');
  assert.equal(routeKey('', {escape: true}, {drafting: true, selected: true}), 'clearSelection');
});

test('completion wraps after results shrink and leaves modified Enter to the composer', () => {
  let index = 5;
  const calls = [];
  const actions = {
    select: (update) => {
      index = update(index);
    },
    dismiss: () => calls.push('dismiss'),
    choose: (only) => calls.push(only),
  };
  assert.equal(dispatchCompletion({downArrow: true}, 3, actions), true);
  assert.equal(index, 0);
  dispatchCompletion({upArrow: true}, 3, actions);
  assert.equal(index, 2);
  assert.equal(dispatchCompletion({return: true, shift: true}, 3, actions), false);
  assert.equal(dispatchCompletion({return: true, meta: true}, 3, actions), false);
  assert.equal(dispatchCompletion({tab: true}, 0, actions), false);
  for (const key of [{tab: true}, {return: true}, {escape: true}]) dispatchCompletion(key, 3, actions);
  assert.deepEqual(calls, [true, false, 'dismiss']);
});

test('language uses CLI, environment, saved preference, then POSIX locale in order', () => {
  const env = {PI_CHAT_LANG: 'zh-CN', LC_ALL: 'en_US', LC_MESSAGES: 'zh_TW', LANG: 'en_US.UTF-8'};
  assert.equal(resolveLanguage(['--lang=en'], env, 'zh-CN'), 'en');
  assert.equal(resolveLanguage(['--lang', 'en'], env, 'zh-CN'), 'en');
  assert.equal(resolveLanguage([], env, 'en'), 'zh-CN');
  delete env.PI_CHAT_LANG;
  assert.equal(resolveLanguage([], env, 'zh-CN'), 'zh-CN');
  assert.equal(resolveLanguage([], env, 'auto'), 'en');
  delete env.LC_ALL;
  assert.equal(resolveLanguage([], env, 'auto'), 'zh-CN');
  for (const LANG of ['zh', 'ZH-cn', 'zh_HK.UTF-8', 'zh_CN'])
    assert.equal(resolveLanguage([], {LANG}, 'auto'), 'zh-CN');
  for (const LANG of ['', 'C', 'en_US', 'fr_FR', 'ja_JP', 'zhother'])
    assert.equal(resolveLanguage([], {LANG}, 'auto'), 'en');
});

test('preference survives a new CLI process and selecting system default clears it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-language-'));
  t.after(() => rmSync(dir, {force: true, recursive: true}));
  const file = join(dir, 'pi-chat', 'language');
  const help = (...args) =>
    spawnSync(process.execPath, ['dist/main.js', '--help', ...args], {
      env: {PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, LANG: 'en_US.UTF-8'},
      encoding: 'utf8',
    }).stdout;
  saveLanguage('zh-CN', file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(help(), /用法/);
  assert.match(help('--lang', 'en'), /Usage/);
  assert.equal(readLanguage(file), 'zh-CN');
  writeFileSync(file, 'broken');
  assert.equal(readLanguage(file), 'auto');
  saveLanguage('auto', file);
  assert.match(help(), /Usage/);
});

test('palette keeps groups contiguous, aliases executable, bilingual search and Pi items intact', () => {
  const items = slashItems(
    [{name: 'help'}, {name: '__orch_record'}, {name: 'sample', description: 'Sample', source: 'skill'}],
    false,
  );
  assert.ok(items.some((i) => i.command === '/clear'));
  const calls = [];
  const options = commandChoices(items, (item) => calls.push(item.command));
  const groups = options.filter((o, i) => o.group !== options[i - 1]?.group).map((o) => o.group);
  assert.equal(groups.length, new Set(groups).size);
  assert.equal(groups.length, 6);
  assert.equal(options.filter((o) => o.label === '/help').length, 1);
  assert.ok(!options.some((o) => ['/clear', '/exit', '/split', '/__orch_record'].includes(o.label)));
  const first = options[0];
  assert.equal(first.label, '/new');
  assert.match(first.detail, /Ctrl\+N/);
  assert.match(first.search, /新建/);
  assert.match(first.search, /New session/);
  assert.match(options.find((o) => o.label === '/quit').search, /\/exit/);
  options.at(-1).action();
  assert.deepEqual(calls, ['/sample']);
});

test('command dispatch keeps aliases, menu routes and offline reload behavior', () => {
  const calls = [];
  const actions = {openMenu: (menu) => calls.push(menu), runViewAction: (cmd) => calls.push(cmd)};
  for (const cmd of ['/clear', '/exit', '/resume', '/settings', '/thinking'])
    executeBuiltin(cmd, '', actions);
  assert.deepEqual(calls, ['/new', '/quit', 'sessions', 'settings', 'levels']);
  const chat = {snapshot: () => ({phase: 'offline'})};
  assert.ok(canExecute('/reload', chat, () => false));
  assert.ok(canExecute('/help', chat, () => false));
  assert.ok(!canExecute('/new', chat, () => false));
  assert.ok(!canExecute('/codex', chat, () => false));
});

test('keyboard dispatch preserves Ctrl+A for editing and falls through for unbound keys', () => {
  const calls = [];
  const actions = {
    toggleAgents: () => calls.push('agents'),
    openMenu: (value) => calls.push(value),
    latest: () => calls.push('latest'),
  };
  assert.equal(dispatchControl('a', false, true, actions), false);
  assert.equal(dispatchControl('z', false, true, actions), false);
  for (const key of ['A', 'k', 'l', 'r', 't', ','])
    assert.equal(dispatchControl(key, false, false, actions), true);
  assert.equal(dispatchControl('', true, false, actions), true);
  assert.deepEqual(calls, ['agents', 'commands', 'models', 'sessions', 'levels', 'settings', 'latest']);
});

test('English and Chinese receivers preserve each other’s handoff headers, goal and user text', () => {
  const chinese = buildHandoffPacket([], {}, '/repo', '核对 readme', 'reviewer');
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {buildHandoffPacket,formatHandoff} from './dist/peer-bus.js';
    const packet=buildHandoffPacket([{kind:'user',text:'保留用户输入'}],{},'/repo','Review README','reviewer');
    console.log(JSON.stringify([packet,formatHandoff(process.env.SUMMARY,'reviewer','核对 readme')]));
  `,
    ],
    {env: {...process.env, PI_CHAT_LANG: 'en', SUMMARY: chinese}, encoding: 'utf8'},
  );
  assert.equal(result.status, 0, result.stderr);
  const [english, roundtrip] = JSON.parse(result.stdout);
  assert.equal(roundtrip, chinese);
  assert.match(english, /^\[Handoff · from @reviewer\]/);
  assert.match(english, /## Next goal\nReview README/);
  assert.match(english, /保留用户输入/);
  assert.equal(formatHandoff(english, 'reviewer', 'Review README'), english);
  assert.equal(formatHandoff('[任务交接]摘要', 'reviewer', '目标').match(/任务交接/g).length, 1);
});
