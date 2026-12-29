import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {renderToString} from 'ink';
import {createElement} from 'react';

import {
  BUILTIN_COMMANDS,
  BUSY_SAFE_COMMANDS,
  clampDragPoint,
  chatDragDirection,
  flattenSessionTree,
} from '../dist/app-helpers.js';
import {Chat} from '../dist/chat.js';
import {ExtensionWidgets, extensionWidgetsHeight} from '../dist/panels.js';
import {SubagentPanel, subagentPanelLayout} from '../dist/subagent-panel.js';
import {
  activeDetailsActivity,
  aggregateSubagentUsage,
  formatAgentModalLines,
  formatRunSummary,
  indexSubagents,
  isMultiAgentRun,
  readSubagentTrace,
  runCounts,
} from '../dist/subagents.js';
import {notificationSequence} from '../dist/terminal.js';
import {cleanText, widthOf} from '../dist/text.js';
import {applyScheme} from '../dist/theme.js';
import {Transcript, toolArguments} from '../dist/transcript.js';
import {agentRows, collaborationRows} from '../dist/workbench.js';
import {chatRows, createChatLayout, layoutFor, turnFileChanges} from '../dist/views.js';

const noop = () => {};

test('paused, stopped and unreported workers do not count as successful completions', () => {
  const results = ['done', 'failed', 'paused', 'stopped', 'unreported'].map((status) => ({status}));
  assert.equal(
    activeDetailsActivity('subagent', {mode: 'parallel', results}),
    'Running subagents · 1/5 done · 1 failed · 1 stopped · 1 paused · 1 unreported',
  );
});

test('workflow result is accessible in F4, the inline card and Ctrl+A without counting it as a worker', () => {
  for (const status of ['failed', 'stopped', 'paused', 'unreported']) {
    const output = 'Final notice token=private\nsecond line';
    const tool = {
      kind: 'tool',
      name: 'subagent',
      id: 'workflow',
      status: 'done',
      output: 'launch',
      args: {
        tasks: [
          {agent: 'a', task: 'A'},
          {agent: 'b', task: 'B'},
        ],
      },
      details: {mode: 'parallel', asyncId: 'async', results: []},
      asyncResult: {status, output},
    };
    const [run] = indexSubagents([tool]).runs;
    const [row] = collaborationRows([run]);
    const detail = agentRows(run).at(-1).collabAgent;
    assert.equal(detail.output, output);
    assert.equal(detail.status, status);
    assert.equal(runCounts(run).total, 2);
    assert.equal(runCounts(run).unreported, 2);
    for (const expanded of [new Set(), new Set([run.id])]) {
      const result = chatRows([tool], 100, expanded).filter((r) => r.workflowResult);
      assert.equal(result.length, 1);
      assert.equal(result[0].subagentRunId, run.id);
      assert.match(result[0].text, /Final notice token=\*\*\*/);
      assert.doesNotMatch(result[0].text, /private|launch/);
    }
    for (const width of [32, 80, 120]) {
      const props = {
        run,
        runIndex: 0,
        runCount: 1,
        width,
        maxHeight: 12,
        focused: true,
        column: 'left',
        selectedPhase: 0,
        selectedAgent: 0,
        busy: false,
        onFocus: noop,
        onClose: noop,
        onSelectPhase: noop,
        onSelectAgent: noop,
        onInspectAgent: noop,
      };
      const panel = cleanText(renderToString(createElement(SubagentPanel, props), {columns: width}));
      assert.match(panel, /\[R\] 工作流结果/);
      assert.match(panel, /未报告/);
      assert.doesNotMatch(panel, /未报告.*· 2 未报告/);
      if (width >= 80) assert.match(panel, /Final notice token=\*\*\*/);
      assert.doesNotMatch(panel + row.preview.join(' '), /private|launch/);
      assert.ok(panel.split('\n').every((line) => widthOf(line) <= width));
    }
  }
});

test('named synchronous workflows retain live widget workers without declared tasks', () => {
  const tool = {
    kind: 'tool',
    name: 'subagent',
    id: 'sync',
    status: 'running',
    args: {workflow: 'review'},
    output: '',
  };
  const children = [
    {id: 'a', agent: 'alpha', state: 'running'},
    {id: 'b', agent: 'beta', state: 'done'},
  ];
  const widget = {runs: [{id: 'sync', state: 'running', children}]};
  for (const view of ['panel', 'delegation']) {
    const {runs, byFirstToolId} = indexSubagents([tool], widget, 0, view);
    assert.equal(runs.length, 1);
    const [run] = runs;
    assert.equal(byFirstToolId.get(tool.id), run);
    assert.deepEqual(
      run.agents.map((a) => [a.runId, a.status]),
      [
        ['a', 'running'],
        ['b', 'done'],
      ],
    );
  }
});

test('sync positional keys follow their declared slots without a widget and respect explicit keys', () => {
  for (const mode of ['chain', 'parallel']) {
    const tasks = ['A', 'B', 'C'].map((task) => ({agent: 'worker', task}));
    tasks[2].key = 'custom';
    const args = mode === 'chain' ? {chain: tasks} : {tasks};
    const keys = [mode === 'chain' ? 'step-2' : 'task-2', 'step:0', 'step:2'];
    const results = keys.map((workflowKey) => ({
      workflowKey,
      agent: 'worker',
      exitCode: 0,
      finalOutput: workflowKey,
    }));
    const tool = {
      kind: 'tool',
      name: 'subagent',
      id: 'sync',
      status: 'done',
      args,
      output: '',
      details: {mode: 'workflow', workflow: mode, results},
    };
    for (const view of ['panel', 'delegation']) {
      const [run] = indexSubagents([tool], undefined, 0, view).runs;
      assert.deepEqual(
        run.agents.map((a) => [a.task, a.output]),
        [
          ['A', keys[1]],
          ['B', keys[0]],
          ['C', ''],
          ['', keys[2]],
        ],
      );
    }
  }
});

test('sync workflow results follow explicit indices and keys in both views', () => {
  const tasks = ['A', 'B'].map((task) => ({agent: 'worker', task, key: task}));
  for (const mode of ['parallel', 'chain']) {
    for (const identity of [
      [{index: 1}, {index: 0}],
      [{workflowKey: 'B'}, {workflowKey: 'A'}],
    ]) {
      const results = identity.map((id, i) => ({
        ...id,
        agent: 'worker',
        exitCode: 0,
        finalOutput: i ? 'answer A' : 'answer B',
      }));
      const args = mode === 'chain' ? {chain: tasks} : {tasks};
      const tool = {
        kind: 'tool',
        name: 'subagent',
        id: 'sync',
        status: 'done',
        args,
        output: '',
        details: {mode: 'workflow', workflow: mode, results},
      };
      for (const view of ['panel', 'delegation']) {
        const [run] = indexSubagents([tool], undefined, 0, view).runs;
        assert.deepEqual(
          run.agents.map((a) => [a.task, a.output]),
          [
            ['A', 'answer A'],
            ['B', 'answer B'],
          ],
        );
      }
    }
  }
});

test('partial sync results and summary-only workflows never invent worker verdicts', () => {
  const tasks = [
    {agent: 'a', task: 'A'},
    {agent: 'b', task: 'B'},
  ];
  for (const mode of ['parallel', 'chain']) {
    const args = mode === 'chain' ? {chain: tasks} : {tasks};
    const tool = {kind: 'tool', name: 'subagent', id: 'sync', status: 'done', args, output: 'Summary'};
    for (const view of ['panel', 'delegation']) {
      const run = (results, status = 'done') =>
        indexSubagents([{...tool, status, details: {mode, results}}], undefined, 0, view).runs[0];
      const partial = run([{agent: 'b', status: 'failed', error: 'failed B'}]);
      assert.deepEqual(
        partial.agents.map((a) => [a.task, a.status]),
        [
          ['A', 'unreported'],
          ['B', 'failed'],
        ],
      );
      assert.equal(partial.status, 'failed');
      for (const status of ['done', 'failed', 'stopped']) {
        const summary = run([], status);
        assert.equal(summary.output, 'Summary');
        assert.equal(summary.status, status);
        assert.ok(summary.agents.every((a) => a.status === 'unreported' && !a.output));
      }
    }
  }
});

test('duplicate and invalid result indices cannot claim another task', () => {
  const tasks = ['A', 'B'].map((task) => ({agent: 'worker', task}));
  const results = [1, 1, -1, 3].map((index, i) => ({index, agent: 'worker', exitCode: 0, output: String(i)}));
  const tool = {
    kind: 'tool',
    name: 'subagent',
    id: 'sync',
    status: 'done',
    args: {tasks},
    output: '',
    details: {mode: 'parallel', results},
  };
  const [run] = indexSubagents([tool]).runs;
  assert.deepEqual(
    run.agents.map((a) => [a.task, a.output]),
    [
      ['A', ''],
      ['B', '0'],
      ['', '1'],
      ['', '2'],
      ['', '3'],
    ],
  );
});

test('a stopped synchronous tool cannot keep running through a stale widget', () => {
  const tasks = [
    {target: 'pi', task: 'A'},
    {target: 'codex', task: 'B'},
  ];
  const tool = {
    kind: 'tool',
    name: 'orchestrate_agents',
    id: 'sync',
    status: 'stopped',
    args: {tasks},
    output: '',
  };
  const widget = {
    runs: [
      {
        id: 'sync',
        state: 'running',
        children: [
          {id: 'sync-0', state: 'failed'},
          {id: 'sync-1', state: 'running', progressText: 'old'},
        ],
      },
    ],
  };
  const [run] = indexSubagents([tool], widget).runs;
  assert.equal(run.status, 'stopped');
  assert.deepEqual(
    run.agents.map((a) => a.status),
    ['failed', 'unreported'],
  );
  assert.equal(run.agents[1].output, '');
});

test('batched notifications never assign the shared body to an individual run', () => {
  for (const early of [false, true]) {
    const tr = new Transcript();
    const notify = () =>
      tr.message({
        role: 'custom',
        customType: 'subagent-notify',
        content: 'Summary A and B',
        details: {
          runs: [
            {runId: 'a', status: 'completed'},
            {runId: 'b', status: 'failed', output: 'only B'},
            {runId: 'c'},
          ],
        },
      });
    if (early) notify();
    for (const id of ['a', 'b', 'c'])
      tr.tool(id, {
        name: 'subagent',
        status: 'done',
        output: 'launch',
        details: {mode: 'single', asyncId: id, results: []},
      });
    if (!early) notify();
    const runs = indexSubagents(tr.snapshot(), undefined, 2, 'delegation').runs;
    assert.deepEqual(
      runs.map((r) => [r.status, r.agents[0].output]),
      [
        ['done', ''],
        ['failed', 'only B'],
        ['unreported', ''],
      ],
    );
  }
});

test('Worker errors are masked in the expanded transcript and Pi panel', () => {
  const error = 'api_key=sk-FAKEDEMO12345678';
  const results = ['pi', 'codex'].map((agent) => ({
    agent,
    status: 'failed',
    task: 'Check',
    error,
    output: error,
  }));
  const items = [
    {
      kind: 'tool',
      name: 'orchestrate_agents',
      id: 'review',
      args: {tasks: results},
      status: 'failed',
      output: '',
      details: {mode: 'parallel', results},
    },
  ];
  const [run] = indexSubagents(items).runs;
  const transcript = chatRows(items, 120, new Set([run.id]))
    .map((row) => row.text)
    .join('\n');
  const panel = cleanText(
    renderToString(
      createElement(SubagentPanel, {
        run,
        runIndex: 0,
        runCount: 1,
        width: 120,
        maxHeight: 16,
        focused: true,
        column: 'left',
        selectedPhase: 0,
        selectedAgent: 0,
        busy: false,
        onFocus: noop,
        onClose: noop,
        onSelectPhase: noop,
        onSelectAgent: noop,
        onInspectAgent: noop,
      }),
      {columns: 120},
    ),
  );
  for (const text of [transcript, panel]) {
    assert.match(text, /api_key=\*\*\*/);
    assert.doesNotMatch(text, /FAKEDEMO/);
  }
});

test('indexSubagents normalizes parallel details, chain phases, concurrent tool calls, and parentId children', () => {
  // 1. Single tool with parallel details (Pi official subagent extension shape)
  const parallelTool = {
    kind: 'tool',
    id: 'tc-par',
    name: 'subagent',
    status: 'running',
    startedAt: 1000,
    args: {
      tasks: [
        {agent: 'scout', task: 'locate auth entry points'},
        {agent: 'reviewer', task: 'audit rpc.ts close handling'},
      ],
    },
    details: {
      mode: 'parallel',
      results: [
        {
          agent: 'scout',
          task: 'locate auth entry points',
          status: 'completed',
          exitCode: 0,
          durationMs: 16_000,
          model: 'claude-sonnet',
          usage: {input: 3200, output: 800, cost: 0.012, turns: 3},
          messages: [
            {
              role: 'assistant',
              content: [
                {type: 'toolCall', id: 'c1', name: 'read', arguments: {path: 'src/rpc.ts'}},
                {type: 'text', text: 'Found auth entry points in src/rpc.ts'},
              ],
            },
          ],
        },
        {
          agent: 'reviewer',
          task: 'audit rpc.ts close handling',
          status: 'running',
          exitCode: null,
          messages: [
            {
              role: 'assistant',
              content: [{type: 'toolCall', id: 'c2', name: 'grep', arguments: {pattern: 'exitTimer'}}],
            },
          ],
        },
      ],
    },
    output: 'Parallel: 1/2 done, 1 running, 0 pending...',
  };

  const parIdx = indexSubagents([{kind: 'user', id: 'u1', text: 'check repo'}, parallelTool]);
  assert.equal(parIdx.runs.length, 1);
  const parRun = parIdx.runs[0];
  assert.equal(parRun.mode, 'parallel');
  assert.equal(parRun.status, 'running');
  assert.equal(parRun.phases.length, 1);
  assert.equal(parRun.agents.length, 2);
  assert.equal(parRun.agents[0].status, 'done');
  assert.equal(parRun.agents[0].durationMs, 16_000);
  assert.equal(parRun.agents[0].activities[0].label, 'read src/rpc.ts');
  assert.match(parRun.agents[0].output, /Found auth entry points/);
  assert.equal(parRun.agents[1].status, 'running');
  assert.equal(parRun.agents[1].activities[0].label, 'grep exitTimer');
  assert.deepEqual(runCounts(parRun), {
    total: 2,
    done: 1,
    delivered: 0,
    running: 1,
    pending: 0,
    failed: 0,
    stopped: 0,
    paused: 0,
    unreported: 0,
  });
  assert.match(formatRunSummary(parRun), /并行子代理 · 1\/2 完成 · 1 运行中/);

  // 2. Chain mode with remaining pending steps from args.chain
  const chainTool = {
    kind: 'tool',
    id: 'tc-chain',
    name: 'subagent',
    status: 'running',
    startedAt: 2000,
    args: {
      chain: [
        {agent: 'Explore', task: 'survey pricing and rounding'},
        {agent: 'Report', task: 'write final summary for {previous}'},
      ],
    },
    details: {
      mode: 'chain',
      title: 'survey',
      results: [
        {
          agent: 'Explore',
          task: 'survey pricing and rounding',
          status: 'running',
          exitCode: null,
          step: 1,
          messages: [],
        },
      ],
    },
    output: '(running...)',
  };
  const chainIdx = indexSubagents([chainTool]);
  assert.equal(chainIdx.runs.length, 1);
  const chainRun = chainIdx.runs[0];
  assert.equal(chainRun.mode, 'chain');
  assert.equal(chainRun.phases.length, 2);
  assert.equal(chainRun.phases[0].title, 'Explore');
  assert.equal(chainRun.phases[0].status, 'running');
  assert.equal(chainRun.phases[1].title, 'Report');
  assert.equal(chainRun.phases[1].status, 'pending');
  assert.ok(isMultiAgentRun(chainRun));

  // 3. Multiple independent concurrent tool calls + parentId nested child tools
  const items = [
    {
      kind: 'tool',
      id: 'sa-1',
      name: 'subagent',
      args: {agent: 'angle-1', task: 'check prices'},
      status: 'done',
      duration: 16_000,
      output: 'prices use banker rounding',
    },
    {
      kind: 'tool',
      id: 'child-1',
      parentId: 'sa-1',
      name: 'read',
      args: {path: 'src/price.ts'},
      status: 'done',
      duration: 40,
      output: 'ok',
    },
    {
      kind: 'tool',
      id: 'sa-2',
      name: 'subagent',
      args: {agent: 'angle-2', task: 'check taxes'},
      status: 'running',
      startedAt: 3000,
      output: '',
    },
    {
      kind: 'tool',
      id: 'child-2',
      parentId: 'sa-2',
      name: 'grep',
      args: {pattern: 'taxRate'},
      status: 'running',
      output: '',
    },
  ];
  const multiIdx = indexSubagents(items);
  assert.equal(multiIdx.runs.length, 1);
  assert.equal(multiIdx.nestedToolIds.has('child-1'), true);
  assert.equal(multiIdx.nestedToolIds.has('child-2'), true);
  assert.equal(multiIdx.runs[0].agents.length, 2);
  assert.equal(multiIdx.runs[0].agents[0].activities[0].label, 'read src/price.ts');
  assert.equal(multiIdx.runs[0].agents[1].activities[0].label, 'grep taxRate');
  assert.equal(multiIdx.runs[0].status, 'running');
});

test('SubagentPanel renders aligned Grok-style multi-phase and single-phase layouts across widths and themes', (t) => {
  t.after(() => applyScheme('dark'));

  const multiPhaseRun = {
    id: 'subagents:survey',
    title: 'survey',
    subtitle: 'how prices and tax are rounded',
    mode: 'parallel',
    status: 'running',
    startedAt: Date.now() - 22_000,
    phases: [
      {
        id: 'p1',
        index: 1,
        title: 'Explore',
        status: 'running',
        agents: [
          {
            id: 'a1',
            toolId: 't1',
            name: 'angle-1',
            task: 'check prices',
            status: 'done',
            durationMs: 16_000,
            activities: [],
            output: 'done',
          },
          {
            id: 'a2',
            toolId: 't2',
            name: 'angle-2',
            task: 'check tax',
            status: 'running',
            startedAt: Date.now() - 8000,
            activities: [],
            output: '',
          },
        ],
      },
      {
        id: 'p2',
        index: 2,
        title: 'Report',
        status: 'pending',
        agents: [
          {
            id: 'a3',
            toolId: 't3',
            name: 'writer',
            task: 'summarize findings',
            status: 'pending',
            activities: [],
            output: '',
          },
        ],
      },
    ],
    agents: [
      {
        id: 'a1',
        toolId: 't1',
        name: 'angle-1',
        task: 'check prices',
        status: 'done',
        durationMs: 16_000,
        activities: [],
        output: 'done',
      },
      {
        id: 'a2',
        toolId: 't2',
        name: 'angle-2',
        task: 'check tax',
        status: 'running',
        startedAt: Date.now() - 8000,
        activities: [],
        output: '',
      },
      {
        id: 'a3',
        toolId: 't3',
        name: 'writer',
        task: 'summarize findings',
        status: 'pending',
        activities: [],
        output: '',
      },
    ],
    toolIds: ['t1', 't2', 't3'],
    anchor: 1,
  };

  for (const width of [96, 72, 48]) {
    const metrics = subagentPanelLayout(multiPhaseRun, width, 13);
    const out = cleanText(
      renderToString(
        createElement(SubagentPanel, {
          run: multiPhaseRun,
          runIndex: 1,
          runCount: 2,
          width,
          maxHeight: metrics.totalHeight,
          focused: true,
          column: 'left',
          selectedPhase: 0,
          selectedAgent: 0,
          busy: true,
          onFocus: noop,
          onClose: noop,
          onSelectPhase: noop,
          onSelectAgent: noop,
          onInspectAgent: noop,
          onPrevRun: noop,
          onNextRun: noop,
        }),
        {columns: width},
      ),
    );
    const lines = out.split('\n');
    assert.equal(lines.length, metrics.totalHeight, `height mismatch at width ${width}`);
    assert.ok(
      lines[0].startsWith('╭─') && lines[0].endsWith('─╮'),
      `top border misaligned at width ${width}: ${lines[0]}`,
    );
    assert.ok(
      lines.at(-1).startsWith('╰─') && lines.at(-1).endsWith('─╯'),
      `bottom border misaligned at width ${width}`,
    );
    for (const line of lines) {
      assert.equal(widthOf(line), width, `line width ${widthOf(line)} !== ${width}: ${line}`);
    }
    assert.ok(out.includes('survey'));
    assert.ok(out.includes('阶段'));
    assert.ok(out.includes('Explore'));
    assert.equal(out.includes('angle-1'), width >= 66);
  }

  // Narrow multi-phase right column switches to Agents view so agents stay reachable below 66 cols
  const narrowMetrics = subagentPanelLayout(multiPhaseRun, 48, 12);
  const narrowRight = cleanText(
    renderToString(
      createElement(SubagentPanel, {
        run: multiPhaseRun,
        runIndex: 0,
        runCount: 1,
        width: 48,
        maxHeight: narrowMetrics.totalHeight,
        focused: true,
        column: 'right',
        selectedPhase: 0,
        selectedAgent: 0,
        busy: true,
        onFocus: noop,
        onClose: noop,
        onSelectPhase: noop,
        onSelectAgent: noop,
        onInspectAgent: noop,
      }),
      {columns: 48},
    ),
  );
  assert.ok(narrowRight.includes('← Explore · 2 个子代理'));
  assert.ok(narrowRight.includes('angle-1') && narrowRight.includes('angle-2'));
  for (const line of narrowRight.split('\n')) assert.equal(widthOf(line), 48);

  // maxHeight < 8 renders nothing instead of overflowing an undersized container
  const tooShort = renderToString(
    createElement(SubagentPanel, {
      run: multiPhaseRun,
      runIndex: 0,
      runCount: 1,
      width: 80,
      maxHeight: 7,
      focused: false,
      column: 'left',
      selectedPhase: 0,
      selectedAgent: 0,
      busy: false,
      onFocus: noop,
      onClose: noop,
      onSelectPhase: noop,
      onSelectAgent: noop,
      onInspectAgent: noop,
    }),
    {columns: 80},
  );
  assert.equal(tooShort, '');

  // Single-phase parallel layout shows Agents on left + Live Preview on right
  applyScheme('light');
  const parallelRun = {
    ...multiPhaseRun,
    phases: [multiPhaseRun.phases[0]],
    agents: [
      {
        id: 'a1',
        toolId: 't1',
        name: 'scout',
        task: '检查 rpc.ts 的退出清理',
        status: 'done',
        durationMs: 12_400,
        turns: 3,
        inputTokens: 4200,
        outputTokens: 900,
        cost: 0.014,
        activities: [{kind: 'tool', label: 'read src/rpc.ts', status: 'done'}],
        output: 'close() 超时后需要清理子进程管道',
      },
      {
        id: 'a2',
        toolId: 't2',
        name: 'tester',
        task: '补充并发测试',
        status: 'running',
        startedAt: Date.now() - 4000,
        activities: [{kind: 'tool', label: 'grep subagent src/', status: 'running'}],
        output: '',
      },
    ],
  };
  const parMetrics = subagentPanelLayout(parallelRun, 90, 13);
  const parOut = cleanText(
    renderToString(
      createElement(SubagentPanel, {
        run: parallelRun,
        runIndex: 0,
        runCount: 1,
        width: 90,
        maxHeight: parMetrics.totalHeight,
        focused: false,
        column: 'left',
        selectedPhase: 0,
        selectedAgent: 0,
        busy: true,
        onFocus: noop,
        onClose: noop,
        onSelectPhase: noop,
        onSelectAgent: noop,
        onInspectAgent: noop,
      }),
      {columns: 90},
    ),
  );
  const parLines = parOut.split('\n');
  assert.equal(parLines.length, parMetrics.totalHeight);
  for (const line of parLines) assert.equal(widthOf(line), 90);
  assert.ok(parOut.includes('子代理 · 1/2'));
  assert.ok(parOut.includes('read src/rpc.ts'));
  assert.ok(parOut.includes('[查看]'));

  const modalLines = formatAgentModalLines(parallelRun.agents[0]);
  assert.ok(modalLines.some((l) => l.label.includes('✓ 完成')));
  assert.ok(modalLines.some((l) => l.label.includes('read src/rpc.ts')));
  assert.ok(modalLines.some((l) => l.label.includes('close() 超时后需要清理子进程管道')));
});

test('chatRows hides nested parentId tools, renders expandable multi-subagent rows, and keeps incremental cache warm', () => {
  const layout = createChatLayout();
  const base = [
    {kind: 'user', id: 'u1', text: '并行调研'},
    {kind: 'assistant', id: 'a0', text: '开始分派子代理', reply: {model: 'm1', turnIndex: 0}},
  ];
  const sub1 = {
    kind: 'tool',
    id: 's1',
    name: 'subagent',
    args: {agent: 'scout', task: 'read code'},
    status: 'running',
    output: '',
  };
  const child = {
    kind: 'tool',
    id: 'c1',
    parentId: 's1',
    name: 'read',
    args: {path: 'src/app.tsx'},
    status: 'done',
    output: 'file',
  };
  const sub2Done = {
    kind: 'tool',
    id: 's2',
    name: 'subagent',
    args: {agent: 'tester', task: 'run tests'},
    status: 'done',
    duration: 2400,
    output: 'all green',
  };

  const items1 = [...base, sub1, child, sub2Done];
  const collapsed = layout(items1, 80, new Set());
  assert.deepEqual(collapsed, chatRows(items1, 80, new Set()));
  // Nested child tool should not appear as a separate top-level row
  assert.equal(
    collapsed.some((r) => r.tool === 'c1'),
    false,
  );
  // Multi-agent summary row appears with subagentRunId
  const header = collapsed.find((r) => r.subagentRunId === 'subagents:s1');
  assert.ok(header);
  assert.match(header.text, /并行子代理 · 1\/2 完成 · 1 运行中/);

  // Updating earlier running tool s1 while trailing tool s2 is already done still reuses cached prefix rows
  const items2 = [...base, {...sub1, output: 'progress...'}, child, sub2Done];
  const updated = layout(items2, 80, new Set());
  assert.equal(updated[0], collapsed[0]);

  // Changing asyncSubagents snapshot while only live tail uses it keeps cached prefix rows intact
  const tick1 = layout(items2, 80, new Set(), undefined, undefined, undefined, undefined, {
    runs: [{id: 'live-only', state: 'running'}],
  });
  const tick2 = layout(items2, 80, new Set(), undefined, undefined, undefined, undefined, {
    runs: [{id: 'live-only', state: 'running', progressText: 'step 2'}],
  });
  assert.equal(tick2[0], tick1[0]);

  // Expanding inline shows each subagent row with subagentAgentId
  const expanded = chatRows(items1, 80, new Set(['subagents:s1']));
  assert.ok(expanded.some((r) => r.subagentAgentId === 's1'));
  assert.ok(expanded.some((r) => r.subagentAgentId === 's2'));
});

test('layoutFor reserves dockHeight cleanly and clampDragPoint stops above dock', () => {
  const docked = layoutFor(100, 30, 1, false, 11);
  assert.equal(docked.dockHeight, 11);
  assert.equal(docked.dockY, docked.chatY + docked.chatRows);
  assert.equal(docked.dockY + docked.dockHeight + 1, docked.statusY);
  assert.equal(docked.chatRows, 11);

  // Too short terminal collapses dock to 0 so chat keeps space
  const cramped = layoutFor(100, 14, 1, false, 11);
  assert.equal(cramped.dockHeight, 0);
  assert.equal(chatDragDirection(docked, docked.chatY, docked.chatY), 0);
  assert.equal(chatDragDirection(docked, docked.dockY - 1, docked.dockY - 1), 0);
  assert.equal(chatDragDirection(docked, 3, docked.chatY - 1), -1);
  assert.equal(chatDragDirection(docked, 3, docked.dockY), 1);
  assert.equal(chatDragDirection(cramped, 0, 0), 0);
  assert.equal(chatDragDirection(cramped, 2, 0), -1);

  // Drag clamping stays inside ChatViewport (above dockY)
  const pt = clampDragPoint(20, docked.dockY + 5, docked, 0);
  assert.equal(pt.y, docked.chatRows - 1);

  assert.ok(BUILTIN_COMMANDS.has('/agents') && BUSY_SAFE_COMMANDS.has('/agents'));
});

test('Transcript preserves tool details/parentId/startedAt and toolArguments summarizes subagent args', () => {
  const tr = new Transcript();
  tr.tool('t1', {
    name: 'subagent',
    args: {
      tasks: [
        {agent: 'a', task: 'x'},
        {agent: 'b', task: 'y'},
      ],
    },
    status: 'running',
    startedAt: 12345,
    details: {mode: 'parallel', results: [{agent: 'a', task: 'x', status: 'running'}]},
  });
  tr.tool('t1', {status: 'running', output: 'halfway'});
  const [item] = tr.snapshot();
  assert.equal(item.kind, 'tool');
  assert.equal(item.startedAt, 12345);
  assert.equal(item.details.mode, 'parallel');

  assert.equal(
    toolArguments({
      tasks: [
        {agent: 'a', task: 'x'},
        {agent: 'b', task: 'y'},
      ],
    }).summary,
    'parallel (2 tasks)',
  );
  assert.equal(toolArguments({chain: [{agent: 'a', task: 'x'}]}).summary, 'chain (1 steps)');
  assert.equal(toolArguments({agent: 'scout', task: 'find bugs'}).summary, 'scout · find bugs');

  assert.equal(
    activeDetailsActivity('subagent', {
      mode: 'parallel',
      results: [{status: 'completed'}, {status: 'running'}],
    }),
    'Running subagents · 1/2 done · 1 active',
  );
});

test('Chat preserves details, parentToolCallId, and concurrent subagent activity across RPC events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-subagent-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const script = join(dir, 'fake-pi');
  await writeFile(
    script,
    [
      '#!' + process.execPath,
      'let buf = "";',
      'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk;',
      '  let nl;',
      '  while ((nl = buf.indexOf("\\n")) !== -1) {',
      '    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);',
      '    if (!line) continue;',
      '    const cmd = JSON.parse(line);',
      '    if (cmd.type === "get_state") send({id: cmd.id, type: "response", command: "get_state", success: true, data: {sessionId: "s1", thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0}});',
      '    else if (cmd.type === "get_entries") send({id: cmd.id, type: "response", command: "get_entries", success: true, data: {entries: [], leafId: null}});',
      '    else if (cmd.type === "get_session_stats") send({id: cmd.id, type: "response", command: "get_session_stats", success: true, data: {tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}});',
      '    else if (cmd.type === "get_commands") send({id: cmd.id, type: "response", command: "get_commands", success: true, data: {commands: []}});',
      '    else if (cmd.type === "get_available_models") send({id: cmd.id, type: "response", command: "get_available_models", success: true, data: {models: []}});',
      '    else if (cmd.type === "prompt") {',
      '      send({id: cmd.id, type: "response", command: "prompt", success: true, data: {disposition: "started"}});',
      '      send({type: "agent_start"});',
      '      send({type: "tool_execution_start", toolCallId: "sa1", toolName: "subagent", args: {agent: "scout", task: "find files"}});',
      '      send({type: "tool_execution_start", toolCallId: "sa2", toolName: "subagent", args: {agent: "reviewer", task: "check rpc"}});',
      '      send({type: "tool_execution_start", toolCallId: "c1", parentToolCallId: "sa1", toolName: "read", args: {path: "src/rpc.ts"}});',
      '      setTimeout(() => {',
      '        send({type: "tool_execution_end", toolCallId: "c1", parentToolCallId: "sa1", toolName: "read", result: {content: [{type: "text", text: "ok"}]}, isError: false, durationMs: 25});',
      '        send({type: "tool_execution_end", toolCallId: "sa1", toolName: "subagent", result: {content: [{type: "text", text: "scout done"}]}, isError: false, durationMs: 1200});',
      '      }, 30);',
      '      setTimeout(() => {',
      '        send({type: "tool_execution_end", toolCallId: "sa2", toolName: "subagent", result: {content: [{type: "text", text: "reviewer done"}]}, isError: false, durationMs: 2200});',
      '        send({type: "agent_settled", aborted: false});',
      '      }, 90);',
      '    }',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const chat = new Chat({cwd: dir, executable: script});
  t.after(() => chat.close());
  const activities = [];
  chat.subscribe(() => activities.push(chat.snapshot().activity));
  await chat.start();
  await chat.prompt('run parallel agents');

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && chat.snapshot().phase !== 'ready') {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(chat.snapshot().phase, 'ready');
  // While both subagents ran, activity reported 2 concurrent subagents.
  assert.ok(activities.includes('Running 2 subagents…'), `activities: ${JSON.stringify(activities)}`);
  // After sa1 finished while sa2 was still running, activity stayed on reviewer instead of jumping straight to Processing…
  const firstIdx = activities.indexOf('Running 2 subagents…');
  const midIdx = activities.indexOf('Running subagent reviewer…', firstIdx);
  const doneIdx = activities.indexOf('Processing…', firstIdx);
  assert.ok(
    midIdx > firstIdx && doneIdx > midIdx,
    `expected reviewer activity before finish: ${JSON.stringify(activities)}`,
  );

  const runs = indexSubagents(chat.snapshot().items).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].agents.length, 2);
  assert.equal(runs[0].agents[0].activities[0].label, 'read src/rpc.ts');
});

test('pi-subagents: filters management calls, parses workflow/finalOutput, overlays setWidget async JSON, and applies subagent-notify', () => {
  const tr = new Transcript();
  tr.message({role: 'user', content: 'run pi-subagents'});
  // 1. Workflow parallel call with nested args.args.tasks & finalOutput
  tr.tool('wf-1', {
    name: 'subagent',
    args: {
      workflow: 'parallel',
      args: {
        tasks: [
          {agent: 'worker', label: 'Count top-level filenames', task: 'count files'},
          {agent: 'worker', label: 'Verify filename count', task: 'verify count'},
        ],
      },
    },
    status: 'done',
    duration: 4200,
    details: {
      mode: 'workflow',
      workflow: 'parallel',
      runId: 'wf-run-1',
      results: [
        {
          index: 0,
          agent: 'worker',
          sessionName: 'worker: Count top-level filenames',
          task: 'count files',
          exitCode: 0,
          usage: {input: 3786, output: 1379, cost: 0, turns: 4},
          finalOutput: '总数：16',
          model: 'deepseek-flash:high',
        },
        {
          index: 1,
          agent: 'worker',
          sessionName: 'worker: Verify filename count',
          task: 'verify count',
          exitCode: 0,
          usage: {input: 2100, output: 900, cost: 0, turns: 3},
          finalOutput: '核实一致：16',
          model: 'deepseek-flash:high',
        },
      ],
    },
    output: 'done',
  });

  // 2. Management guide calls should NOT pollute subagent runs
  tr.tool('mgmt-1', {
    name: 'subagent',
    args: {action: 'guide', options: {topic: 'tool-reference/steer'}},
    status: 'done',
    duration: 2,
    details: {mode: 'management', results: []},
    output: 'guide docs',
  });

  // 3. Two async background subagent launches (return in 42ms while running in background)
  tr.tool('bg-1', {
    name: 'subagent',
    args: {agent: 'worker', label: 'Standby worker 1', task: 'standby 1'},
    status: 'done',
    duration: 42,
    startedAt: 1000,
    details: {mode: 'single', runId: 'async-r1', asyncId: 'async-r1', results: []},
    output: 'Launched async run async-r1',
  });
  tr.tool('bg-2', {
    name: 'subagent',
    args: {agent: 'worker', label: 'Standby worker 2', task: 'standby 2'},
    status: 'done',
    duration: 40,
    startedAt: 1005,
    details: {mode: 'single', runId: 'async-r2', asyncId: 'async-r2', results: []},
    output: 'Launched async run async-r2',
  });

  // Before async completion: bg-1 and bg-2 should be running, mgmt-1 excluded, workflow parsed with labels & finalOutput
  const liveSnapshot = {
    runs: [
      {
        id: 'async-r1',
        kind: 'subagent',
        label: 'Standby worker 1',
        state: 'running',
        startedAt: 1000,
        activity: {currentTool: 'contact_supervisor', turnCount: 2},
        progressText: 'waiting for supervisor',
      },
      {
        id: 'async-r2',
        kind: 'subagent',
        label: 'Standby worker 2',
        state: 'running',
        startedAt: 1005,
        activity: {currentTool: 'read src/app.tsx', turnCount: 1},
      },
    ],
  };

  const runsLive = indexSubagents(tr.snapshot(), liveSnapshot).runs;
  assert.equal(runsLive.length, 2);
  // Run 1: workflow parallel
  assert.equal(runsLive[0].agents.length, 2);
  assert.equal(runsLive[0].agents[0].name, 'Count top-level filenames');
  assert.equal(runsLive[0].agents[0].output, '总数：16');
  assert.equal(runsLive[0].agents[0].status, 'done');
  assert.equal(runsLive[0].agents[1].name, 'Verify filename count');
  // Run 2: only the 2 real async workers (mgmt-1 excluded!), both running with live widget tool activity
  assert.equal(runsLive[1].agents.length, 2);
  assert.equal(runsLive[1].agents[0].name, 'Standby worker 1');
  assert.equal(runsLive[1].agents[0].status, 'running');
  assert.equal(runsLive[1].agents[0].activities[0].label, 'contact_supervisor');
  assert.equal(runsLive[1].agents[0].durationMs, undefined);
  assert.equal(runsLive[1].agents[1].name, 'Standby worker 2');
  assert.equal(runsLive[1].agents[1].status, 'running');

  // Now deliver subagent-notify custom messages (display: false)
  tr.message({
    role: 'custom',
    customType: 'subagent-notify',
    display: false,
    content: 'Background task completed: **worker**\n\nstandby-1 待命中',
    details: {runs: [{runId: 'async-r1', agent: 'worker', status: 'completed', durationMs: 7754}]},
  });
  tr.message({
    role: 'custom',
    customType: 'subagent-notify',
    display: false,
    content: 'Background task completed: **worker**\n\nstandby-2 待命中',
    details: {runs: [{runId: 'async-r2', agent: 'worker', status: 'completed', durationMs: 8679}]},
  });

  const runsAfterNotify = indexSubagents(tr.snapshot()).runs;
  assert.equal(runsAfterNotify[1].agents[0].status, 'done');
  assert.equal(runsAfterNotify[1].agents[0].durationMs, 7754);
  assert.match(runsAfterNotify[1].agents[0].output, /standby-1 待命中/);
  assert.equal(runsAfterNotify[1].agents[1].status, 'done');
  assert.equal(runsAfterNotify[1].agents[1].durationMs, 8679);
});

test('Feature 1: readSubagentTrace loads JSONL thinking/tools/output and aggregateSubagentUsage sums usage cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-subagent-trace-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const tracePath = join(dir, 'session.jsonl');
  await writeFile(
    tracePath,
    [
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            {type: 'thinking', thinking: '先查 rpc.ts\n再查 chat.ts'},
            {type: 'toolCall', id: 'tc1', name: 'read', arguments: {path: 'src/rpc.ts'}},
            {type: 'toolCall', id: 'tc2', name: 'bash', arguments: {command: 'npm test'}},
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'tc1',
          content: [{type: 'text', text: 'ok'}],
          isError: false,
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'tc2',
          content: [{type: 'text', text: 'exit 1'}],
          isError: true,
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {role: 'assistant', content: [{type: 'text', text: '最终排查报告内容'}]},
      }),
    ].join('\n'),
  );

  const agent = {
    id: 'a1',
    toolId: 't1',
    name: 'scout',
    task: 'check rpc',
    status: 'done',
    durationMs: 3200,
    activities: [],
    output: '',
    sessionFile: tracePath,
  };
  const lines = await readSubagentTrace(agent);
  assert.ok(lines.some((l) => l.label.includes('─── Trace (3 steps) ───')));
  assert.ok(lines.some((l) => l.label.includes('思考 (2 行)')));
  assert.ok(lines.some((l) => l.label.includes('→ read src/rpc.ts')));
  assert.ok(lines.some((l) => l.label.includes('✗ bash npm test') && l.tone === 'error'));
  assert.ok(lines.some((l) => l.label.includes('最终排查报告内容')));

  // Disallowed paths outside ~/.pi/agent or tmpdir (or non-.jsonl) are safely ignored
  const blocked = await readSubagentTrace({...agent, sessionFile: '/etc/passwd'});
  assert.equal(
    blocked.some((l) => l.label.includes('─── Trace')),
    false,
  );

  // Oversized (> 512 KiB) trace reads trailing tail instead of dropping trace silently
  const bigPath = join(dir, 'big.jsonl');
  const filler =
    JSON.stringify({
      type: 'message',
      message: {role: 'assistant', content: [{type: 'text', text: 'x'.repeat(2000)}]},
    }) + '\n';
  const tailLine =
    JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        content: [{type: 'toolCall', id: 'tail-tc', name: 'read', arguments: {path: 'src/tail.ts'}}],
      },
    }) + '\n';
  await writeFile(bigPath, filler.repeat(300) + tailLine);
  const bigLines = await readSubagentTrace({...agent, sessionFile: bigPath});
  assert.ok(bigLines.some((l) => l.label.includes('tail')));
  assert.ok(bigLines.some((l) => l.label.includes('→ read src/tail.ts')));

  const usage = aggregateSubagentUsage([
    {
      kind: 'tool',
      id: 'wf',
      name: 'subagent',
      status: 'done',
      output: '',
      details: {
        mode: 'workflow',
        workflow: 'parallel',
        totalChildUsage: {input: 5000, output: 1500, cacheRead: 2000, turns: 6},
        totalCost: 0.025,
        results: [
          {agent: 'a', exitCode: 0, usage: {input: 2500, output: 750, turns: 3}},
          {agent: 'b', exitCode: 0, usage: {input: 2500, output: 750, turns: 3}},
        ],
      },
    },
  ]);
  assert.equal(usage.agents, 2);
  assert.equal(usage.input, 5000);
  assert.equal(usage.output, 1500);
  assert.equal(usage.turns, 6);
  assert.equal(usage.cost, 0.025);
});

test('Feature 2: Supervisor request custom messages render structured cards and resolve on reply', () => {
  const tr = new Transcript();
  tr.message({
    role: 'custom',
    customType: 'subagent_supervisor_request',
    display: true,
    content:
      'Subagent needs a supervisor decision.\nRun: run-1\nAgent: worker\nChild index: 0\n\nstandby-1 已就绪，等待任务。\n\nReply with: subagent_supervisor({ action: "reply", replyTo: "req-1", message: "..." })',
    details: {requestId: 'req-1', runId: 'run-1', agent: 'worker'},
  });
  const pendingItems = tr.snapshot();
  assert.equal(pendingItems.length, 1);
  assert.equal(pendingItems[0].kind, 'supervisor');
  assert.equal(pendingItems[0].message, 'standby-1 已就绪，等待任务。');

  const pendingRows = chatRows(pendingItems, 72, new Set());
  assert.ok(pendingRows.some((r) => r.supervisor?.requestId === 'req-1' && !r.supervisor.resolved));
  assert.ok(pendingRows.some((r) => r.text.includes('子代理请求决策 · worker')));
  assert.equal(
    pendingRows.some((r) => r.text.includes('Subagent needs a supervisor decision')),
    false,
  );

  tr.tool('sup-reply-1', {
    name: 'subagent_supervisor',
    args: {action: 'reply', replyTo: 'req-1', message: '批准执行'},
    status: 'done',
    output: 'ok',
  });
  const resolvedItems = tr.snapshot();
  assert.equal(resolvedItems[0].resolved, true);
  assert.equal(resolvedItems[0].replyText, '批准执行');
  const resolvedRows = chatRows(resolvedItems, 72, new Set());
  assert.ok(resolvedRows.some((r) => r.text.includes('已回复子代理 · worker')));
  assert.ok(resolvedRows.some((r) => r.text.includes('回复  批准执行')));
});

test('Feature 3: Generic setWidget updates Chat.snapshot().widgets and ExtensionWidgets renders compact lines', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-widget-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const script = join(dir, 'fake-pi-widget');
  await writeFile(
    script,
    [
      '#!' + process.execPath,
      'let buf = "";',
      'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk;',
      '  let nl;',
      '  while ((nl = buf.indexOf("\\n")) !== -1) {',
      '    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);',
      '    if (!line) continue;',
      '    const cmd = JSON.parse(line);',
      '    if (cmd.type === "get_state") send({id: cmd.id, type: "response", command: "get_state", success: true, data: {sessionId: "s1", thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0}});',
      '    else if (cmd.type === "get_entries") send({id: cmd.id, type: "response", command: "get_entries", success: true, data: {entries: [], leafId: null}});',
      '    else if (cmd.type === "get_session_stats") send({id: cmd.id, type: "response", command: "get_session_stats", success: true, data: {tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}});',
      '    else if (cmd.type === "get_commands") {',
      '      send({id: cmd.id, type: "response", command: "get_commands", success: true, data: {commands: []}});',
      '      setTimeout(() => send({type: "extension_ui_request", id: "w1", method: "setWidget", widgetKey: "todo", widgetLines: ["Plan 2/4", "✓ Step 1"], widgetPlacement: "aboveEditor"}), 20);',
      '      setTimeout(() => send({type: "extension_ui_request", id: "w2", method: "setWidget", widgetKey: "todo", widgetLines: undefined}), 80);',
      '    }',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const chat = new Chat({cwd: dir, executable: script});
  t.after(() => chat.close());
  const seen = [];
  chat.subscribe(() => seen.push(chat.snapshot().widgets));
  await chat.start();
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && !seen.some((w) => w.length > 0))
    await new Promise((r) => setTimeout(r, 15));
  const populated = seen.find((w) => w.length > 0);
  assert.ok(populated);
  assert.equal(populated[0].key, 'todo');
  assert.equal(extensionWidgetsHeight(populated), 2);

  const rendered = cleanText(
    renderToString(createElement(ExtensionWidgets, {widgets: populated, width: 60}), {columns: 60}),
  );
  assert.ok(rendered.includes('Plan 2/4') && rendered.includes('✓ Step 1'));

  while (Date.now() < deadline && chat.snapshot().widgets.length > 0)
    await new Promise((r) => setTimeout(r, 15));
  assert.equal(chat.snapshot().widgets.length, 0);
});

test('Feature 4: Turn file summary aggregates edit/write changes and write tools render numbered preview', () => {
  const items = [
    {kind: 'user', id: 'u1', text: 'update files'},
    {
      kind: 'tool',
      id: 'e1',
      name: 'edit',
      args: {path: 'src/a.ts', oldText: 'ctx1\nold\nctx2', newText: 'ctx1\nnew1\nnew2\nctx2'},
      status: 'done',
      output: 'ok',
    },
    {
      kind: 'tool',
      id: 'w1',
      name: 'write',
      args: {path: 'src/new.ts', content: 'export const x = 1;\nexport const y = 2;'},
      status: 'done',
      output: 'ok',
    },
    {kind: 'assistant', id: 'a1', text: '已更新文件', reply: {model: 'm1', turnIndex: 0}},
  ];
  const changes = turnFileChanges(items, 3);
  assert.deepEqual(changes, [
    {path: 'src/new.ts', added: 0, removed: 0, writes: 1},
    {path: 'src/a.ts', added: 2, removed: 1},
  ]);
  const rows = chatRows(items, 80, new Set());
  const summaryRow = rows.find((r) => r.turnFiles?.length === 2);
  assert.ok(summaryRow);
  assert.match(summaryRow.text, /变更 2 个文件/);

  const expanded = chatRows(items, 80, new Set(['steps:e1', 'w1']));
  assert.ok(expanded.some((r) => r.text.includes('写入预览 (2 行)')));
  assert.ok(expanded.some((r) => cleanText(r.text).includes('export const x = 1;')));
});

test('Feature 5: flattenSessionTree formats multi-branch session trees and /tree command is registered', () => {
  const tree = [
    {
      entry: {
        id: 'u1',
        type: 'message',
        timestamp: '2026-12-16T14:20:00Z',
        message: {role: 'user', content: '初始提问'},
      },
      children: [
        {
          entry: {id: 'a1', type: 'message', message: {role: 'assistant', content: '回答'}},
          children: [
            {
              entry: {id: 'u2a', type: 'message', message: {role: 'user', content: '分支 A'}},
              children: [],
            },
            {
              entry: {id: 'u2b', type: 'message', message: {role: 'user', content: '分支 B'}},
              children: [
                {
                  entry: {id: 'a2b', type: 'message', message: {role: 'assistant', content: '叶子回答'}},
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
  ];
  const rows = flattenSessionTree(tree, 'a2b');
  assert.equal(rows.length, 3);
  assert.match(rows[0].label, /^● 初始提问/);
  assert.match(rows[1].label, /^├─ ○ 分支 A/);
  assert.match(rows[2].label, /^└─ ● 分支 B/);
  assert.equal(rows[2].isLeaf, true);
  assert.ok(BUILTIN_COMMANDS.has('/tree') && BUSY_SAFE_COMMANDS.has('/tree'));
});

test('Feature 6: Collapsed running bash shows 2-line live tail and notificationSequence sanitizes OSC payload', () => {
  const items = [
    {
      kind: 'tool',
      id: 'local-bash-1',
      name: 'bash',
      args: {command: 'npm test'},
      status: 'running',
      output: 'line 1\n\nline 2\nline 3\n',
    },
  ];
  const rows = chatRows(items, 72, new Set());
  assert.equal(
    rows.some((r) => r.text === 'line 1'),
    false,
  );
  assert.ok(rows.some((r) => r.text === 'line 2'));
  assert.ok(rows.some((r) => r.text === 'line 3'));

  // Emits single protocol per terminal (no duplicate OSC 777 + OSC 9)
  const osc777 = notificationSequence('Pi;Chat\n', '2 个子代理完成\x07', 'Rex');
  assert.equal(osc777, '\x1b]777;notify;Pi Chat;2 个子代理完成\x07');
  const osc9 = notificationSequence('Pi;Chat\n', '2 个子代理完成\x07', 'iTerm.app');
  assert.equal(osc9, '\x1b]9;Pi Chat: 2 个子代理完成\x07');
  assert.ok(BUILTIN_COMMANDS.has('/notify') && BUSY_SAFE_COMMANDS.has('/notify'));
});
