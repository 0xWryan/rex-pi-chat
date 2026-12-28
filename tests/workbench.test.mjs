import {Transcript} from '../dist/transcript.js';
import {findSubagentRun, indexSubagents, formatAgentModalLines, formatRunSummary} from '../dist/subagents.js';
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
import {chatRows, subagentRunRows} from '../dist/views.js';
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
  for (const output of ['a'.repeat(1601), 'a\n'.repeat(17)]) {
    const row = toolRows([{...items[0], output}], 0)[0];
    assert.match(row.preview.at(-1), /预览已截断.*Enter/);
  }
  assert.doesNotMatch(failed.preview.join(' '), /预览已截断/);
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

test('F4 keeps widget-first and tool-first plugin tasks addressable after pairing', () => {
  const snapshot = {runs: [{id: 'async-r1', state: 'running', agent: 'worker'}]};
  const tool = {
    kind: 'tool',
    id: 'bg-1',
    name: 'subagent',
    status: 'running',
    args: {agent: 'worker', task: 'Check'},
    output: '',
  };
  const [widgetFirst] = delegations([], snapshot);
  const [toolFirst] = delegations([tool]);
  const paired = {
    ...tool,
    status: 'done',
    output: 'Launched async run async-r1',
    details: {mode: 'single', asyncId: 'async-r1', runId: 'async-r1', results: []},
  };
  const other = singleCall('other', 'Other');
  for (const widget of [snapshot, undefined]) {
    const runs = delegations([other, paired], widget);
    assert.equal(runs.length, 2);
    const rows = collaborationRows(runs);
    const otherIndex = rows.findIndex((row) => row.collabRunId === 'subagents:other');
    const pairedIndex = rows.findIndex((row) => row.collabRunId === 'subagents:bg-1');
    assert.notEqual(otherIndex, pairedIndex);
    for (const opened of [widgetFirst, toolFirst]) {
      assert.equal(resolveRowIndex(rows, otherIndex, opened.id), pairedIndex);
      assert.equal(findSubagentRun(runs, opened.id)?.id, 'subagents:bg-1');
    }
  }
});

test('Async launch receipt never masks the completed widget output or final notification', () => {
  const tool = {
    kind: 'tool',
    id: 'bg-1',
    name: 'subagent',
    status: 'done',
    duration: 42,
    args: {agent: 'worker', task: 'Check'},
    output: 'Launched async run async-r1',
    details: {mode: 'single', asyncId: 'async-r1', results: []},
  };
  const done = {runs: [{id: 'async-r1', state: 'completed', progressText: '42 assertions passed'}]};
  const live = {runs: [{id: 'async-r1', state: 'running', progressText: 'Still checking'}]};
  const [completed] = delegations([tool], done);
  assert.equal(completed.status, 'done');
  assert.equal(completed.agents[0].output, '42 assertions passed');
  const [notified] = delegations(
    [{...tool, asyncResult: {status: 'completed', output: 'Full final result'}}],
    live,
  );
  assert.equal(notified.status, 'done');
  assert.equal(notified.agents[0].output, 'Full final result');
  const [empty] = delegations([{...tool, asyncResult: {status: 'completed'}}], live);
  assert.equal(empty.status, 'done');
  assert.equal(empty.agents[0].output, '');
});

// Run nodes emitted by pi-subagents 0.90.0's projectAsyncStatusSnapshot for synthetic jobs.
const [singleWidget, workflowWidget] = [
  {
    id: 'r-single',
    kind: 'subagent',
    label: 'reviewer',
    state: 'complete',
    startedAt: 1000,
    updatedAt: 5000,
    endedAt: 5000,
    children: [
      {
        id: 'step:0',
        kind: 'step',
        label: 'reviewer',
        state: 'complete',
        startedAt: 1000,
        updatedAt: 5000,
        endedAt: 5000,
        activity: {
          turnCount: 7,
        },
        progressText: '42 tests passed',
        agent: 'reviewer',
        model: 'fixture-model',
      },
    ],
  },
  {
    id: 'r-batch',
    kind: 'workflow',
    label: 'scout, reviewer',
    state: 'running',
    startedAt: 1000,
    updatedAt: 1000,
    children: [
      {
        id: 'scan',
        kind: 'step',
        label: 'scout',
        state: 'complete',
        progressText: 'scan ready',
        agent: 'scout',
      },
      {
        id: 'review',
        kind: 'step',
        label: 'reviewer',
        state: 'running',
        progressText: 'checking result',
        agent: 'reviewer',
      },
    ],
  },
];

test('Confirmed failed worker with no stdout cannot regress to running from stale widget', () => {
  const call = {
    kind: 'tool',
    name: 'orchestrate_agents',
    id: 'parallel',
    status: 'running',
    output: '',
    args: {
      tasks: [
        {agent: 'pi', task: 'Check'},
        {agent: 'pi', task: 'Verify'},
      ],
    },
    details: {
      mode: 'parallel',
      results: [
        {agent: 'pi', task: 'Check', runId: 'worker-a', status: 'failed', error: 'exit 1'},
        {agent: 'pi', task: 'Verify', runId: 'worker-b', status: 'done', output: 'OK'},
      ],
    },
  };
  const stale = {runs: [{id: 'worker-a', state: 'running', progressText: 'Old progress'}]};
  const [run] = delegations([call], stale);
  assert.equal(run.status, 'failed');
  assert.equal(run.agents[0].status, 'failed');
  assert.equal(run.agents[0].error, 'exit 1');
  assert.equal(run.agents[0].output, '');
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

function launchInTranscript(mode, widget) {
  const tr = new Transcript();
  const callId = 'call-' + mode;
  const tasks = [
    {agent: 'scout', task: 'Scan'},
    {agent: 'reviewer', task: 'Review'},
  ];
  const args =
    mode === 'single'
      ? {agent: 'reviewer', task: 'Inspect'}
      : {workflow: mode, args: {[mode === 'chain' ? 'chain' : 'tasks']: tasks}};
  tr.tool(callId, {name: 'subagent', args, status: 'running'});
  const receipt = () =>
    tr.message({
      role: 'toolResult',
      toolName: 'subagent',
      toolCallId: callId,
      content: [{type: 'text', text: 'Launched background job'}],
      isError: false,
      details: {
        mode: mode === 'single' ? mode : 'workflow',
        ...(mode === 'single' ? {} : {workflow: mode}),
        asyncId: widget.id,
        runId: widget.id,
        results: [],
      },
    });
  const notify = (status, extra = {}) =>
    tr.message({
      role: 'custom',
      customType: 'subagent-notify',
      display: true,
      content:
        'Background task ' +
        status +
        ': **' +
        (mode === 'single' ? 'reviewer' : 'workflow') +
        '**\n\nFinal notice',
      details: {runs: [{runId: widget.id, status, ...extra}]},
    });
  return {tr, receipt, notify};
}

test('Real plugin single: nested preview survives pairing without borrowing another root’s step:0', () => {
  const {tr, receipt} = launchInTranscript('single', singleWidget);
  const unrelated = {
    ...singleWidget,
    id: 'another-run',
    children: [{...singleWidget.children[0], progressText: 'not ours'}],
  };
  const snapshot = {runs: [singleWidget, unrelated]};
  const opened = delegations([], snapshot)[0];
  assert.equal(opened.agents[0].output, '42 tests passed');
  receipt();
  const runs = delegations(tr.snapshot(), snapshot);
  assert.equal(runs.length, 2);
  for (const id of [opened.id, 'subagents:call-single']) {
    const run = findSubagentRun(runs, id);
    assert.equal(run.status, 'done');
    assert.equal(run.agents[0].output, '42 tests passed');
  }
});

test('Real plugin single: matching terminal snapshot only fills missing notification metadata', () => {
  const {tr, receipt, notify} = launchInTranscript('single', singleWidget);
  receipt();
  notify('completed');
  const run = () => delegations(tr.snapshot(), {runs: [singleWidget]})[0];
  assert.equal(run().agents[0].output, 'Final notice');
  assert.equal(run().durationMs, 4000);
  assert.equal(run().agents[0].turns, 7);
  assert.equal(run().agents[0].model, 'fixture-model');
  notify('completed', {durationMs: 4300});
  assert.equal(run().durationMs, 4300);
});

for (const mode of ['parallel', 'chain']) {
  test('Real plugin ' + mode + ': receipt pairs one F4 row and failure survives widget removal', () => {
    const snapshot = {runs: [workflowWidget]};
    const {tr, receipt, notify} = launchInTranscript(mode, workflowWidget);
    const widgetFirst = delegations([], snapshot)[0].id;
    const toolFirst = delegations(tr.snapshot())[0].id;
    receipt();
    const live = delegations(tr.snapshot(), snapshot);
    assert.equal(live.length, 1);
    for (const id of [widgetFirst, toolFirst]) assert.equal(findSubagentRun(live, id), live[0]);
    assert.equal(live[0].status, 'running');
    assert.deepEqual(
      live[0].agents.map((a) => [a.status, a.output]),
      [
        ['done', 'scan ready'],
        ['running', 'checking result'],
      ],
    );
    notify('failed', {
      workflowRunId: workflowWidget.id,
      childRuns: [
        {workflowKey: 'review', runId: 'child-b', agent: 'reviewer', status: 'failed'},
        {workflowKey: 'scan', runId: 'child-a', agent: 'scout', status: 'completed'},
      ],
    });
    for (const snap of [snapshot, undefined]) {
      const runs = delegations(tr.snapshot(), snap);
      assert.equal(runs.length, 1);
      const run = findSubagentRun(runs, widgetFirst);
      assert.equal(run.mode, mode);
      assert.equal(run.status, 'failed');
      assert.deepEqual(
        run.agents.map((a) => [a.name, a.status, a.task]),
        [
          ['scout', 'done', 'Scan'],
          ['reviewer', 'failed', 'Review'],
        ],
      );
      assert.equal(agentRows(run).at(-1).collabAgent.output, 'Final notice');
      assert.ok(run.agents.every((a) => !/Launched background job|Final notice/.test(a.output)));
      assert.match(collaborationRows(runs)[0].detail, /失败/);
      assert.match(collaborationRows(runs)[0].preview.join('\n'), /Final notice/);
    }
  });
}

test('A workflow-only stop reports the overall outcome, not fictional worker verdicts', () => {
  const {tr, receipt, notify} = launchInTranscript('parallel', workflowWidget);
  receipt();
  notify('stopped');
  const [run] = delegations(tr.snapshot());
  assert.equal(run.status, 'stopped');
  assert.equal(run.agents.length, 2);
  for (const agent of run.agents) {
    assert.equal(agent.status, 'unreported');
    assert.equal(agent.output, '');
  }
  const [row] = collaborationRows([run]);
  assert.match(row.detail, /停止/);
  assert.match(row.preview.join('\n'), /Final notice/);
});

test('A notification overtaking the receipt stays with its workflow and keeps missing children unreported', () => {
  const {tr, receipt, notify} = launchInTranscript('parallel', workflowWidget);
  notify('failed', {
    childRuns: [{runId: 'child-b', workflowKey: 'task-2', agent: 'reviewer', status: 'failed'}],
  });
  tr.tool('management', {
    name: 'subagent',
    args: {action: 'status'},
    status: 'done',
    details: {mode: 'management', asyncId: workflowWidget.id, results: []},
  });
  receipt();
  const [run] = delegations(tr.snapshot());
  assert.equal(run.status, 'failed');
  assert.deepEqual(
    run.agents.map((a) => a.status),
    ['unreported', 'failed'],
  );
  assert.equal(tr.snapshot().find((t) => t.id === 'management').asyncResult, undefined);
  assert.equal(agentRows(run).at(-1).collabAgent.output, 'Final notice');
});

test('Indistinguishable legacy child receipts keep the worker count without guessing prompt ownership', () => {
  const tr = new Transcript();
  const tasks = [
    {agent: 'worker', task: 'private-a'},
    {agent: 'worker', task: 'private-b'},
  ];
  tr.tool('call', {
    name: 'subagent',
    status: 'done',
    args: {tasks},
    details: {mode: 'parallel', asyncId: 'r', results: []},
    output: 'launch receipt',
    asyncResult: {
      status: 'failed',
      childRuns: [
        {runId: 'r17', agent: 'worker', status: 'failed'},
        {runId: 'r13', agent: 'worker', status: 'completed'},
      ],
    },
  });
  const snapshot = {
    runs: [
      {
        id: 'r',
        state: 'running',
        children: tasks.map((spec, i) => ({
          id: 'step:' + i,
          agent: spec.agent,
          state: 'running',
          progressText: 'stale preview',
        })),
      },
    ],
  };
  for (const widget of [snapshot, undefined]) {
    const [run] = delegations(tr.snapshot(), widget);
    assert.deepEqual(
      run.agents.map((a) => [a.runId, a.status, a.task, a.output]),
      [
        ['r17', 'failed', '', ''],
        ['r13', 'done', '', ''],
      ],
    );
  }
});

test('A paused workflow notice is not overwritten by a stale running snapshot', () => {
  const {tr, receipt, notify} = launchInTranscript('parallel', workflowWidget);
  receipt();
  notify('paused');
  for (const snapshot of [{runs: [workflowWidget]}, undefined]) {
    const [run] = delegations(tr.snapshot(), snapshot);
    assert.equal(run.status, 'paused');
    assert.equal(run.output, 'Final notice');
    assert.match(collaborationRows([run])[0].detail, /暂停/);
  }
  tr.message({
    role: 'custom',
    customType: 'subagent-notify',
    content: 'Background task paused: **workflow**',
    details: {runs: [{runId: workflowWidget.id, status: 'paused'}]},
  });
  assert.equal(delegations(tr.snapshot())[0].output, undefined);
});

test('A valid but unreported aggregate has no success badge in the chat card', () => {
  // Current root notices usually settle the workflow even when no worker reported.
  // The view must still render the full SubagentStatus contract without inventing success.
  const {tr, receipt, notify} = launchInTranscript('parallel', workflowWidget);
  receipt();
  notify('stopped');
  const [stopped] = delegations(tr.snapshot());
  const run = {...stopped, status: 'unreported'};
  const rows = subagentRunRows(run, 100, true, '⠋', 0);
  assert.equal(rows[0].status.text, '○ 未报告');
  assert.equal(rows[0].status.tone, rows.find((row) => row.subagentAgentId).status.tone);
  assert.doesNotMatch(rows[0].text, /处理中|完成/);
});

test('Empty or settled lanes never label a still-active workflow complete', () => {
  const {tr, receipt} = launchInTranscript('parallel', workflowWidget);
  receipt();
  tr.tool('call-parallel', {args: {workflow: 'parallel'}});
  for (const [state, children, expected] of [
    ['running', [], /运行中/],
    ['queued', [], /等待/],
    ['running', [workflowWidget.children[0]], /运行中/],
  ]) {
    const [run] = delegations(tr.snapshot(), {runs: [{...workflowWidget, state, children}]});
    const summary = formatRunSummary(run);
    assert.match(summary, expected);
    assert.doesNotMatch(summary, /\d+\/\d+ 完成/);
    assert.match(subagentRunRows(run, 100, false, '⠋', 0)[0].status.text, expected);
  }
});

test('An anonymous failed receipt cannot borrow either differently named worker or its task', () => {
  const {tr, receipt, notify} = launchInTranscript('parallel', workflowWidget);
  receipt();
  notify('failed', {childRuns: [{runId: 'r99', status: 'failed'}]});
  for (const snapshot of [
    undefined,
    {runs: [{...workflowWidget, children: workflowWidget.children.map((n) => ({...n, state: 'running'}))}]},
  ]) {
    const [run] = delegations(tr.snapshot(), snapshot);
    assert.deepEqual(
      run.agents.slice(0, 2).map((a) => [a.name, a.task, a.status]),
      [
        ['scout', 'Scan', 'unreported'],
        ['reviewer', 'Review', 'unreported'],
      ],
    );
    const anonymous = run.agents.filter((a) => a.status === 'failed');
    assert.equal(anonymous.length, 1);
    assert.equal(anonymous[0].runId, 'r99');
    assert.equal(anonymous[0].name, '未归属回执');
    assert.equal(anonymous[0].task, '');
  }
});

test('An explicit conflicting receipt key cannot override a named task by agent alone', () => {
  const {tr, receipt, notify} = launchInTranscript('parallel', workflowWidget);
  receipt();
  tr.tool('call-parallel', {args: {tasks: [{key: 'review-A', agent: 'reviewer', task: 'Review A'}]}});
  notify('failed', {
    childRuns: [{agent: 'reviewer', workflowKey: 'different-B', runId: 'r99', status: 'failed'}],
  });
  const snapshots = [
    undefined,
    ...['different-B', 'r99'].map((id) => ({
      runs: [{...workflowWidget, children: [{...workflowWidget.children[1], id, state: 'failed'}]}],
    })),
  ];
  for (const snap of snapshots) {
    const [run] = delegations(tr.snapshot(), snap);
    assert.deepEqual(
      run.agents.map((a) => [a.task, a.status]),
      [
        ['Review A', 'unreported'],
        ['', 'failed'],
      ],
    );
  }
  // A node ID may instead be the worker runId: trust a corroborating receipt key.
  notify('failed', {
    childRuns: [{agent: 'reviewer', workflowKey: 'review-A', runId: 'r99', status: 'failed'}],
  });
  const [matched] = delegations(tr.snapshot(), snapshots[2]);
  assert.deepEqual(
    matched.agents.map((a) => [a.task, a.status]),
    [['Review A', 'failed']],
  );
});

test('Pre-receipt local step IDs neither borrow progress nor consume the other root', () => {
  const tool = {
    kind: 'tool',
    id: singleWidget.id,
    name: 'subagent',
    args: {agent: 'reviewer', task: 'ours'},
    status: 'running',
    output: '',
  };
  const another = {
    ...singleWidget,
    id: 'unrelated',
    children: [{...singleWidget.children[0], progressText: 'other root'}],
  };
  for (const roots of [
    [singleWidget, another],
    [another, singleWidget],
  ]) {
    const snapshot = {runs: roots};
    for (const grouping of ['panel', 'delegation']) {
      const {runs} = indexSubagents([tool], snapshot, undefined, grouping);
      assert.equal(runs.find((r) => r.toolIds.includes(tool.id)).agents[0].output, '42 tests passed');
      const orphans = runs.filter((r) => !r.toolIds.length);
      assert.equal(orphans.length, 1);
      assert.deepEqual(
        orphans[0].agents.map((a) => a.output),
        ['other root'],
      );
    }
  }
});

test('Early and late notifications agree on nonempty runId even with an empty or distinct asyncId', () => {
  for (const asyncId of ['', 'async-alias']) {
    for (const early of [true, false]) {
      const tr = new Transcript();
      const payload = {
        name: 'subagent',
        status: 'done',
        output: 'launch',
        details: {mode: 'single', asyncId, runId: 'other-id', results: []},
      };
      const notify = () =>
        tr.message({
          role: 'custom',
          customType: 'subagent-notify',
          content: 'worker output',
          details: {runs: [{runId: 'other-id', status: 'failed'}]},
        });
      if (early) notify();
      tr.tool('mgmt', {...payload, details: {...payload.details, mode: 'management'}});
      tr.tool('call', payload);
      if (!early) notify();
      assert.equal(tr.snapshot()[0].asyncResult, undefined);
      assert.equal(tr.snapshot()[1].asyncResult?.status, 'failed');
      const [run] = delegations(tr.snapshot());
      assert.equal(run.status, 'failed');
      assert.equal(run.agents[0].output, 'worker output');
    }
  }
});

test('When both IDs have notifications, the latest wins just as it would after the receipt', () => {
  for (const early of [true, false]) {
    const tr = new Transcript();
    const receipt = () =>
      tr.tool('call', {
        name: 'subagent',
        status: 'done',
        details: {mode: 'single', asyncId: 'a', runId: 'b', results: []},
      });
    if (!early) receipt();
    for (const [runId, output] of [
      ['a', 'first'],
      ['b', 'second'],
      ['a', 'third'],
    ]) {
      tr.message({
        role: 'custom',
        customType: 'subagent-notify',
        content: output,
        details: {runs: [{runId, status: 'completed'}]},
      });
    }
    if (early) receipt();
    assert.equal(tr.snapshot()[0].asyncResult?.output, 'third');
    tr.tool('other', {name: 'subagent', details: {mode: 'single', asyncId: 'b', results: []}});
    assert.equal(tr.snapshot()[1].asyncResult, undefined);
  }
});

test('Widget-first host steps are never workers, even when the root only has a host step', () => {
  const host = {id: 'setup', kind: 'host-step', state: 'running', label: 'Host bookkeeping'};
  for (const workers of [[], workflowWidget.children]) {
    const snapshot = {runs: [{...workflowWidget, children: [...workers, host]}]};
    const [orphan] = delegations([], snapshot);
    assert.equal(orphan.status, 'running');
    assert.deepEqual(
      orphan.agents.map((a) => a.name),
      workers.map((n) => n.label),
    );
    const {tr, receipt} = launchInTranscript('parallel', workflowWidget);
    receipt();
    tr.tool('call-parallel', {args: {workflow: 'parallel'}});
    const paired = delegations(tr.snapshot(), snapshot);
    assert.equal(paired.length, 1);
    assert.deepEqual(
      paired[0].agents.map((a) => a.name),
      orphan.agents.map((a) => a.name),
    );
  }
});
