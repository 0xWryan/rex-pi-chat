import {matchingSlashItems} from '../dist/command-palette.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  sessionRows,
  sessionTabs,
  tabs,
  activityRows,
  toolRows,
  toolDetail,
  promptRows,
} from '../dist/workbench.js';
import {claimUpdateNotice, readUiSettings, writeUiSettings, DEFAULT_UI_SETTINGS} from '../dist/settings.js';
import {parseKeys, defaultKeys} from '../dist/shortcuts.js';
import {edit, draft, insert} from '../dist/editor.js';
import {widthOf} from '../dist/text.js';
import {chatRows} from '../dist/views.js';
import {commandByName} from '../dist/commands.js';

test('Session filters keep archives isolated, order active and pinned, and include parent titles', () => {
  const data = ['child', 'old', 'old-pin', 'pin', 'current'].map((id) => ({
    id,
    title: id,
    path: '/repo/' + id,
    modified: Date.now(),
    archived: id === 'old' || id === 'old-pin',
    pinned: id === 'pin' || id === 'old-pin',
    parent: id === 'child' ? '/repo/current' : undefined,
  }));
  let chosen;
  const list = (n) =>
    sessionRows(data, 'current', n, (s) => {
      chosen = s.id;
    });
  assert.deepEqual(
    list(0).map((r) => r.label),
    ['current', 'pin', 'child'],
  );
  assert.deepEqual(
    list(1).map((r) => r.label),
    ['pin'],
  );
  assert.deepEqual(
    list(2).map((r) => r.label),
    ['child'],
  );
  assert.match(list(2)[0].search, /current/);
  assert.deepEqual(
    list(3).map((r) => r.label),
    ['old', 'old-pin'],
  );
  assert.deepEqual(
    list(3).map((r) => r.group),
    [sessionTabs[3], sessionTabs[3]],
  );
  list(3)[0].action();
  assert.equal(chosen, 'old');
  assert.ok(widthOf(tabs(sessionTabs, 3, 32)) <= 24);
});

test('Tool log distinguishes running, waiting, failed and completed, redacts errors and preserves timings', () => {
  const items = ['waiting', 'failed', 'done', 'running'].map((status, i) => ({
    id: String(i),
    name: 'bash',
    kind: 'tool',
    args: {command: 'check'},
    status,
    startedAt: 1000,
    duration: i === 1 ? 19 : undefined,
    output: 'api_key=secret\nmore',
  }));
  assert.equal(toolRows(items, 1, 1500).length, 2);
  assert.match(toolRows(items, 1, 1500)[0].detail, /500ms/);
  assert.match(toolDetail(items[0], 1500)[0], /500ms/);
  assert.equal(toolRows(items, 3)[0].toolItem.status, 'done');
  const failed = toolRows(items, 2)[0];
  assert.match(failed.detail, /19ms/);
  assert.doesNotMatch(failed.preview.join(' '), /secret/);
  assert.doesNotMatch(toolDetail(failed.toolItem).join(' '), /secret/);
  assert.match(toolDetail(failed.toolItem).join(' '), /more/);
  const expanded = chatRows([failed.toolItem], 80, new Set(['1']))
    .map((row) => row.text)
    .join('\n');
  assert.match(expanded, /19ms/);
  assert.doesNotMatch(expanded, /secret/);
});

test('Agent hub prioritizes live work and only routes a peer selection to its action menu', () => {
  const actions = [];
  const boundaryOutput = 'x'.repeat(200) + 'api_key=super_secret_tail ' + 'y'.repeat(585);
  const agents = ['running', 'failed'].map((status) => ({
    name: status,
    task: 'review',
    status,
    activities: [],
    output: status === 'failed' ? boundaryOutput : 'token=secret',
  }));
  const rows = activityRows(
    agents.map((a) => ({title: 'Review', agents: [a]})),
    [{name: 'peer', phase: 'working', cwd: '/repo'}],
    (a) => actions.push(a.name),
    (p) => actions.push(p.name),
  );
  assert.deepEqual(actions, []);
  assert.ok(rows[0].label.startsWith('running'));
  assert.doesNotMatch(rows[1].preview.join(' '), /super_secret_tail/);
  rows[0].action();
  rows[2].action();
  assert.deepEqual(actions, ['running', 'peer']);
  for (const [cmd, menu] of [
    ['/collab', 'collab'],
    ['/tools', 'tools'],
    ['/history', 'history'],
  ])
    assert.equal(commandByName.get(cmd).menu, menu);
});

test('Prompt history deduplicates newest first and inserts multiline prompts without sending', () => {
  let current = {...draft('ab'), cursor: 1};
  const rows = promptRows(['x', 'm\nn', 'x'], (text) => {
    current = insert(current, text);
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].label, 'x');
  rows[1].action();
  assert.equal(current.text, 'am\nnb');
  assert.equal(edit(current, '', {meta: true, home: true}, 30).cursor, 0);
  assert.equal(edit(current, '', {meta: true, end: true}, 30).cursor, 5);
});

test('Key bindings round-trip, unknown actions fall back and release notices are claimed once', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'settings.json');
  const keys = parseKeys(['sidebar', 'none', 'constructor', null]);
  assert.deepEqual(keys, ['sidebar', 'none', ...defaultKeys.slice(2)]);
  writeUiSettings({...DEFAULT_UI_SETTINGS, keys}, file);
  assert.deepEqual(readUiSettings(file).keys, keys);
  assert.equal(claimUpdateNotice('0.2.0', false, dir), false);
  assert.equal(claimUpdateNotice('0.2.0', true, dir), false);
  assert.equal(claimUpdateNotice('0.3.0', true, dir), true);
  assert.equal(claimUpdateNotice('0.3.0', true, dir), false);
  assert.equal(claimUpdateNotice('../unsafe', true, dir), false);
});

test('Slash completion prioritizes exact commands ahead of longer names and descriptions', () => {
  const items = [
    {command: '/help', description: 'peer'},
    {command: '/peers', description: ''},
    {command: '/peer', description: ''},
  ];
  assert.deepEqual(
    matchingSlashItems(items, '/peer').map((i) => i.command),
    ['/peer', '/peers', '/help'],
  );
});
