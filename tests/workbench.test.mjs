import {indexSubagents, formatAgentModalLines} from '../dist/subagents.js';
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
  collaborationRows,
  agentRows,
  collaborationDetail,
  resolveRowIndex,
  toolRows,
  toolDetail,
  promptRows,
} from '../dist/workbench.js';
import {readUiSettings, writeUiSettings, DEFAULT_UI_SETTINGS} from '../dist/settings.js';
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
    modified: new Date().setHours(12, 0, 0, 0),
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
    ['今天', '今天'],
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

const delegations = (items, snapshot) => indexSubagents(items, snapshot, undefined, 'delegation').runs;
function singleCall(id, task, more = {}) {
  return {
    kind: 'tool',
    name: 'orchestrate_agents',
    id,
    output: '',
    status: 'done',
    args: {target: 'pi', task},
    details: {mode: 'single', results: [{agent: 'pi', task, status: 'done', runId: id + '-0', ...more}]},
  };
}

test('F4 keeps independent calls separate without changing panel grouping or dropping file mentions', () => {
  const items = [
    {kind: 'user', text: '@pi @README.md Check changes'},
    singleCall('A', 'Plan', {durationMs: 1000}),
    singleCall('B', 'Audit', {durationMs: 3000}),
  ];
  assert.equal(indexSubagents(items).runs.length, 1);
  const runs = delegations(items);
  assert.deepEqual(
    runs.map((r) => [r.mode, r.durationMs]),
    [
      ['single', 1000],
      ['single', 3000],
    ],
  );
  assert.deepEqual(
    collaborationRows(runs).map((r) => r.label),
    ['#2 · Audit · @README.md Check changes', '#1 · Plan · @README.md Check changes'],
  );
  assert.equal(indexSubagents(items).runs.length, 1);
});

test('F4 follows a widget root across arrivals, transcript pairing and completion reordering', () => {
  const a = {id: 'A', state: 'running', children: [{id: 'A-0', state: 'running', agent: 'pi'}]};
  const b = {id: 'B', state: 'completed', agent: 'codex'};
  const [first] = delegations([], {runs: [a]});
  const live = collaborationRows(delegations([], {runs: [a, b]}));
  assert.equal(live.length, 2);
  assert.equal(live[0].collabRunId, first.id);
  const done = collaborationRows(
    delegations([singleCall('A', 'Plan')], {
      runs: [{...a, state: 'completed', children: [{id: 'A-0', state: 'completed'}]}, b],
    }),
  );
  assert.equal(done.length, 2);
  assert.equal(done[1].collabRunId, first.id);
  assert.equal(resolveRowIndex(done, 0, first.id), 1);
  assert.equal(resolveRowIndex(done, 0, 'removed'), 0);
});

test('Legacy single-element tasks keep context out of labels and search', () => {
  const call = singleCall('A', 'Plan', {task: 'Plan\n\nprivate-facts'});
  call.args = {tasks: [call.args]};
  const [run] = delegations([call]);
  assert.equal(run.agents[0].delegatedPrompt, 'Plan\n\nprivate-facts');
  assert.equal(run.agents[0].task, 'Plan');
  assert.doesNotMatch(JSON.stringify(collaborationRows([run])), /private-facts/);
  assert.doesNotMatch(agentRows(run)[0].label, /private-facts/);
});

test('Widget preview cannot overwrite a completed worker result', () => {
  const output = 'x'.repeat(100) + '\nFinal verdict';
  const call = singleCall('A', 'Review', {output});
  const snapshot = {
    runs: [
      {
        id: 'A',
        state: 'completed',
        children: [{id: 'A-0', state: 'completed', progressText: output.slice(0, 80)}],
      },
    ],
  };
  const [run] = delegations([call], snapshot);
  assert.equal(run.agents[0].output, output);
  assert.match(JSON.stringify(formatAgentModalLines(run.agents[0])), /Final verdict/);
  const stale = {runs: [{id: 'A-0', state: 'running', progressText: 'Still working'}]};
  const [finished] = delegations([call], stale);
  assert.equal(finished.status, 'done');
  assert.equal(finished.agents[0].output, output);
});

test('Detail masks credentials in errors and echoed output without mutating results', () => {
  const error = 'api_key=sk-FAKEDEMO12345678';
  const call = singleCall('A', 'Review', {status: 'failed', error, output: error});
  const [run] = delegations([call]);
  const agent = run.agents[0];
  const labels = formatAgentModalLines(agent).map((row) => row.label);
  assert.equal(labels.filter((label) => label === 'api_key=***').length, 2);
  assert.doesNotMatch(labels.join(' '), /FAKEDEMO/);
  assert.equal(agent.error, error);
  assert.equal(agent.output, error);
});

test('Collaboration lists a delegation once, separates the prompt and keeps live work first', () => {
  const prompt = 'Review\n\n' + 'private-context'.repeat(3000);
  const results = ['codex', 'claude', 'pi'].map((agent, i) => ({
    agent,
    task: 'Review',
    delegatedPrompt: prompt,
    status: i === 0 ? 'done' : 'running',
    output: i === 0 ? 'api_key=secret' : '',
    runId: 'agent' + i,
  }));
  const items = [
    {kind: 'user', id: 'u', text: '@codex @claude @pi Review changes'},
    {
      kind: 'tool',
      name: 'orchestrate_agents',
      output: '',
      id: 'r',
      args: {tasks: results},
      status: 'running',
      details: {mode: 'parallel', results},
    },
    {kind: 'user', id: 'u2', text: 'Check tests'},
    {
      kind: 'tool',
      name: 'orchestrate_agents',
      output: '',
      id: 'r2',
      args: {target: 'pi', task: 'Tests'},
      status: 'failed',
      details: {
        mode: 'single',
        results: [{agent: 'pi', task: 'Tests', status: 'failed', error: 'api_key=secret'}],
      },
    },
  ];
  const runs = delegations(items);
  const rows = collaborationRows(runs);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].label, 'Review changes');
  assert.equal(rows[0].detail, '1/3');
  assert.equal(rows[0].collabRunId, runs[0].id);
  assert.match(rows[0].search, /claude/);
  assert.match(collaborationDetail(runs[0]), /@codex @claude @pi/);
  assert.equal(rows[1].label, 'Check tests');
  assert.doesNotMatch(JSON.stringify(rows), /private-context|secret/);
  const agents = agentRows(runs[0]);
  assert.equal(agents.length, 3);
  assert.equal(agents[0].collabAgent.task, 'Review');
  assert.doesNotMatch(agents[0].preview.join(' '), /private-context|secret/);
  assert.doesNotMatch(agentRows(runs[1])[0].preview.join(' '), /secret/);
  const detail = formatAgentModalLines(agents[0].collabAgent)
    .map((row) => row.label)
    .join('\n');
  assert.ok(detail.includes(prompt));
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

test('Key bindings round-trip and unknown actions fall back', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'settings.json');
  const keys = parseKeys(['sidebar', 'none', 'constructor', null]);
  assert.deepEqual(keys, ['sessions', 'none', ...defaultKeys.slice(2)]);
  writeUiSettings({...DEFAULT_UI_SETTINGS, keys}, file);
  assert.deepEqual(readUiSettings(file).keys, keys);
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
