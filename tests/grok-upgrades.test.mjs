import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';

import {Box, renderToString} from 'ink';
import {createElement} from 'react';

import {BUILTIN_COMMANDS, BUSY_SAFE_COMMANDS, helpChoices} from '../dist/app-helpers.js';
import {Chat} from '../dist/chat.js';
import {draft, editorView, mentionAtCursor, pasteDraft, replaceSlash} from '../dist/editor.js';
import {addWorktree, diffPage, gitDiffIndex, isValidWorktreeBranchName, listWorktrees} from '../dist/git.js';
import {
  buildPlanPrompt,
  collectEnvironmentChoices,
  environmentDetail,
  contextBreakdown,
  conversationOutline,
  extractTurnTodos,
  latestTurnAssistantText,
  rewindCheckpoints,
  streamOutputChars,
} from '../dist/inspector.js';
import {
  Composer,
  composerTriggerLayout,
  DialogPanel,
  formatSplitPreview,
  measurePanel,
  SlashPopup,
  TodoDock,
  todoDockHeight,
} from '../dist/panels.js';
import {parseDraggedPaths, resolvePastedPaths} from '../dist/references.js';
import {
  DEFAULT_UI_SETTINGS,
  findModelMatch,
  readUiSettings,
  recordRecentModel,
  writeUiSettings,
} from '../dist/settings.js';
import {ActivityLine} from '../dist/spinner.js';
import {SubagentPanel, subagentPanelLayout} from '../dist/subagent-panel.js';
import {editInExternalEditor, parseCommandLine, TerminalInput} from '../dist/terminal.js';
import {cleanText, tokenizePromptLine, widthOf} from '../dist/text.js';
import {applyScheme, applyThemePreset, color as themeColor, THEME_PRESETS} from '../dist/theme.js';
import {layoutFor} from '../dist/views.js';

const noop = () => {};

test('Item 1: rewindCheckpoints tracks per-turn changed files and tool counts', () => {
  const items = [
    {kind: 'user', id: 'u1', text: 'first prompt', timestamp: 1000},
    {kind: 'tool', id: 't1', name: 'read', args: {path: 'a.ts'}, status: 'done', output: 'ok'},
    {
      kind: 'tool',
      id: 't2',
      name: 'edit',
      args: {path: 'src/a.ts', oldText: 'a', newText: 'b'},
      status: 'done',
      output: 'ok',
    },
    {
      kind: 'tool',
      id: 't2-child',
      parentId: 't2',
      name: 'read',
      args: {path: 'x'},
      status: 'done',
      output: 'ok',
    },
    {kind: 'assistant', id: 'a1', text: 'done'},
    {kind: 'user', id: 'u2', text: 'second prompt', timestamp: 2000},
    {
      kind: 'tool',
      id: 't3',
      name: 'write',
      args: {path: 'src/b.ts', content: 'hi'},
      status: 'done',
      output: 'ok',
    },
    {
      kind: 'tool',
      id: 't4',
      name: 'edit',
      args: {path: 'src/b.ts', oldText: 'hi', newText: 'bye'},
      status: 'done',
      output: 'ok',
    },
  ];
  const cps = rewindCheckpoints(items);
  assert.equal(cps.length, 2);
  assert.deepEqual(cps[0], {
    turnIndex: 0,
    text: 'first prompt',
    timestamp: 1000,
    toolCount: 2,
    changedFiles: 1,
  });
  assert.deepEqual(cps[1], {
    turnIndex: 1,
    text: 'second prompt',
    timestamp: 2000,
    toolCount: 2,
    changedFiles: 1,
  });
  assert.ok(BUILTIN_COMMANDS.has('/rewind'));
});

test('Item 2: UiSettings persists locally and Chat RPC setting mutators update state', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-settings-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'settings.json');
  assert.deepEqual(readUiSettings(file), DEFAULT_UI_SETTINGS);
  writeUiSettings(
    {
      notifications: false,
      autoOpenSubagents: false,
      confirmQuitBusy: true,
      autoRetry: false,
      recentModels: ['anthropic/claude-sonnet'],
      theme: 'grok',
    },
    file,
  );
  assert.deepEqual(readUiSettings(file), {
    statusLine: 'default',
    notifications: false,
    autoOpenSubagents: false,
    confirmQuitBusy: true,
    autoRetry: false,
    recentModels: ['anthropic/claude-sonnet'],
    theme: 'grok',
  });

  const script = join(dir, 'fake-pi-settings');
  await writeFile(
    script,
    [
      '#!' + process.execPath,
      'let state = {sessionId: "s1", thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0};',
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
      '    if (cmd.type === "get_state") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: state});',
      '    else if (cmd.type === "get_entries") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {entries: [], leafId: null}});',
      '    else if (cmd.type === "get_session_stats") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}});',
      '    else if (cmd.type === "get_commands") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {commands: []}});',
      '    else if (cmd.type === "get_available_models") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {models: []}});',
      '    else if (cmd.type === "set_steering_mode") { state = {...state, steeringMode: cmd.mode}; send({id: cmd.id, type: "response", command: cmd.type, success: true}); }',
      '    else if (cmd.type === "set_follow_up_mode") { state = {...state, followUpMode: cmd.mode}; send({id: cmd.id, type: "response", command: cmd.type, success: true}); }',
      '    else if (cmd.type === "set_auto_compaction") { state = {...state, autoCompactionEnabled: cmd.enabled}; send({id: cmd.id, type: "response", command: cmd.type, success: true}); }',
      '    else if (cmd.type === "set_auto_retry") { send({id: cmd.id, type: "response", command: cmd.type, success: true}); }',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const chat = new Chat({cwd: dir, executable: script});
  t.after(() => chat.close());
  await chat.start();
  await chat.setSteeringMode('one-at-a-time');
  await chat.setFollowUpMode('one-at-a-time');
  await chat.setAutoCompaction(false);
  await chat.setAutoRetry(false);
  assert.equal(chat.snapshot().state.steeringMode, 'one-at-a-time');
  assert.equal(chat.snapshot().state.followUpMode, 'one-at-a-time');
  assert.equal(chat.snapshot().state.autoCompactionEnabled, false);
  assert.ok(BUILTIN_COMMANDS.has('/settings') && BUSY_SAFE_COMMANDS.has('/settings'));
});

test('Item 3: contextBreakdown computes shares and DialogPanel renders segmented context bar', () => {
  const items = [
    {kind: 'user', id: 'u1', text: 'a'.repeat(100)},
    {kind: 'thinking', id: 'th1', text: 'b'.repeat(200)},
    {kind: 'tool', id: 't1', name: 'read', status: 'done', output: 'c'.repeat(500)},
    {kind: 'assistant', id: 'a1', text: 'd'.repeat(200)},
  ];
  const segments = contextBreakdown(items, 10_000);
  assert.equal(segments.length, 4);
  assert.equal(segments.find((s) => s.id === 'tool').percent, 50);
  assert.equal(segments.find((s) => s.id === 'user').percent, 10);

  const layout = layoutFor(90, 30, 1);
  const panel = {
    title: 'Context',
    variant: 'context',
    gauge: {icon: '◑', label: '45%', tone: '#8E8D88', tokens: '90k / 200k'},
    breakdown: segments,
    metrics: [
      ['Input', '10,000'],
      ['Output', '2,000'],
    ],
    options: [{label: 'Compact context', action: noop}],
  };
  const metrics = measurePanel(layout, panel, 0);
  assert.equal(metrics.showBreakdown, true);
  const out = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 90, height: 28},
        createElement(DialogPanel, {
          panel,
          selected: 0,
          metrics,
          onClose: noop,
          onChoose: noop,
          onNavigate: noop,
          onSearch: noop,
          onField: noop,
        }),
      ),
      {columns: 90},
    ),
  );
  assert.ok(out.includes('工具 50%'));
  assert.ok(out.includes('提问 10%'));
  assert.ok(out.includes('Compact context'));
});

test('Item 4: SubagentPanel renders pending supervisor badges, aggregated tokens, and steer/copy hints', () => {
  const run = {
    id: 'subagents:1',
    title: 'Subagents',
    subtitle: 'standby-1, standby-2',
    mode: 'parallel',
    status: 'running',
    startedAt: Date.now() - 12_000,
    phases: [
      {
        id: 'p1',
        index: 1,
        title: 'Parallel',
        status: 'running',
        agents: [
          {
            id: 'a1',
            toolId: 't1',
            runId: 'r1',
            name: 'standby-1',
            task: 'wait',
            status: 'running',
            inputTokens: 3200,
            outputTokens: 800,
            activities: [],
            output: '',
          },
          {
            id: 'a2',
            toolId: 't2',
            runId: 'r2',
            name: 'standby-2',
            task: 'check',
            status: 'done',
            durationMs: 4200,
            inputTokens: 1000,
            outputTokens: 300,
            activities: [],
            output: 'ok',
          },
        ],
      },
    ],
    agents: [
      {
        id: 'a1',
        toolId: 't1',
        runId: 'r1',
        name: 'standby-1',
        task: 'wait',
        status: 'running',
        inputTokens: 3200,
        outputTokens: 800,
        activities: [],
        output: '',
      },
      {
        id: 'a2',
        toolId: 't2',
        runId: 'r2',
        name: 'standby-2',
        task: 'check',
        status: 'done',
        durationMs: 4200,
        inputTokens: 1000,
        outputTokens: 300,
        activities: [],
        output: 'ok',
      },
    ],
    toolIds: ['t1', 't2'],
    anchor: 1,
  };
  const metrics = subagentPanelLayout(run, 88, 13);
  const out = cleanText(
    renderToString(
      createElement(SubagentPanel, {
        run,
        runIndex: 0,
        runCount: 1,
        width: 88,
        maxHeight: metrics.totalHeight,
        focused: true,
        column: 'left',
        selectedPhase: 0,
        selectedAgent: 0,
        busy: true,
        pendingSupervisorRunIds: new Set(['r1']),
        onFocus: noop,
        onClose: noop,
        onSelectPhase: noop,
        onSelectAgent: noop,
        onInspectAgent: noop,
      }),
      {columns: 88},
    ),
  );
  for (const line of out.split('\n')) assert.equal(widthOf(line), 88);
  assert.ok(out.includes('待决策'));
  assert.ok(out.includes('↑4.2k ↓1.1k'));
  assert.ok(out.includes('s 引导'));
});

test('Item 5: session details distinguish MCP config and commands and read documents only on selection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-inspect-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent-home');
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  await mkdir(join(dir, 'agent-home', 'agents'), {recursive: true});
  await mkdir(join(dir, '.pi'));
  await writeFile(join(dir, 'agent-home', 'agents', 'scout.md'), '# scout');
  await writeFile(join(dir, 'AGENTS.md'), '# rules');
  await writeFile(
    join(dir, 'agent-home', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        docs: {command: 'hidden_command', env: {TOKEN: 'hidden_secret'}},
        other: {url: 'hidden_endpoint', enabled: false},
      },
    }),
  );
  await writeFile(
    join(dir, '.pi', 'mcp.json'),
    '\uFEFF' +
      JSON.stringify({
        mcpServers: {
          docs: {enabled: false},
          other: {command: 'hidden_replacement'},
        },
      }),
  );
  const choices = await collectEnvironmentChoices(dir, [
    {
      name: 'survey',
      source: 'extension',
      description: 'run survey',
      sourceInfo: {scope: 'project', path: 'my-ext.ts'},
    },
    {name: 'skill:clean-code', source: 'skill', description: 'clean things up', sourceInfo: {scope: 'user'}},
  ]);
  assert.deepEqual(
    choices.map((c) => c.label),
    ['MCP', 'Skills', 'Extensions', 'Agents', 'Rules'],
  );
  const [mcp, skills, extensions, agents, rules] = choices;
  assert.equal(mcp.entries.length, 2);
  assert.equal(mcp.entries[0].detail, '已禁用');
  assert.equal(mcp.entries[1].detail, '项目');
  await writeFile(
    join(dir, '.pi', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        other: {exposure: 'deferred'},
        missing: {enabled: false},
      },
    }),
  );
  const [overrides] = await collectEnvironmentChoices(dir, []);
  assert.equal(overrides.detail, '配置异常');
  assert.equal(overrides.entries.length, 2);
  assert.equal(overrides.entries[1].detail, '已禁用');
  assert.doesNotMatch(JSON.stringify(choices), /hidden_|已连接|# rules/);
  assert.equal(skills.entries[0].label, 'clean-code');
  assert.match(skills.entries[0].info, /clean things up/);
  assert.equal(extensions.entries[0].label, '/survey');
  assert.match(extensions.entries[0].info, /my-ext.ts/);
  assert.equal(agents.entries[0].label, 'scout');
  assert.match(await environmentDetail(agents.entries[0]), /# scout/);
  await writeFile(join(dir, 'AGENTS.md'), 'updated rules');
  assert.match(await environmentDetail(rules.entries[0]), /updated rules/);
  await writeFile(join(dir, '.pi', 'mcp.json'), '{invalid');
  const partial = await collectEnvironmentChoices(dir, undefined);
  assert.equal(partial[0].detail, '配置异常');
  assert.equal(partial[1].detail, '未知');
  assert.equal(partial[0].entries.length, 2);
  assert.ok(BUILTIN_COMMANDS.has('/inspect') && BUSY_SAFE_COMMANDS.has('/inspect'));
});

test('session details keeps all English category names on narrow terminals', () => {
  const names = ['MCP', 'Skills', 'Extensions', 'Agents', 'Rules'];
  const panel = {
    title: '会话详情',
    variant: 'actions',
    inspectOverview: true,
    options: names.map((label) => ({
      label,
      detail: label === 'Extensions' ? '12 条命令' : '3',
      action: noop,
    })),
  };
  for (const columns of [32, 36, 48, 80]) {
    const metrics = measurePanel(layoutFor(columns, 24), panel, 2);
    const out = cleanText(
      renderToString(
        createElement(
          Box,
          {width: columns, height: 24},
          createElement(DialogPanel, {panel, metrics, selected: 2}),
        ),
        {columns},
      ),
    );
    for (const name of names) assert.ok(out.includes(name), out);
    assert.match(out, /Extensions +12 条命令/);
    assert.ok([0, 5].includes(out.match(/›/g)?.length ?? 0), out);
  }
});

test('Item 6: DialogPanel dashboard variant renders 2-column master-detail and narrow fallback', () => {
  const panel = {
    title: 'Dashboard',
    variant: 'dashboard',
    options: [
      {
        group: '当前会话',
        label: '优化 subagent 面板',
        detail: '刚刚',
        active: true,
        preview: ['优化 subagent 面板', '12 条消息 · 刚刚', '', '最近内容', '已完成 9 项优化'],
        action: noop,
      },
      {
        group: '最近会话',
        label: '修复 RPC 断连',
        detail: '2 小时前',
        preview: ['修复 RPC 断连', '6 条消息 · 2 小时前', '', '最近内容', '清理 exitTimer'],
        action: noop,
      },
    ],
  };
  const wideLayout = layoutFor(100, 28, 1);
  const wideMetrics = measurePanel(wideLayout, panel, 0);
  const wideOut = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 100, height: 26},
        createElement(DialogPanel, {
          panel,
          selected: 0,
          metrics: wideMetrics,
          onClose: noop,
          onChoose: noop,
          onNavigate: noop,
          onSearch: noop,
          onField: noop,
        }),
      ),
      {columns: 100},
    ),
  );
  assert.ok(wideOut.includes('优化 subagent 面板'));
  assert.ok(wideOut.includes('已完成 9 项优化'));

  const narrowLayout = layoutFor(50, 24, 1);
  const narrowMetrics = measurePanel(narrowLayout, panel, 0);
  const narrowOut = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 50, height: 22},
        createElement(DialogPanel, {
          panel,
          selected: 0,
          metrics: narrowMetrics,
          onClose: noop,
          onChoose: noop,
          onNavigate: noop,
          onSearch: noop,
          onField: noop,
        }),
      ),
      {columns: 50},
    ),
  );
  assert.ok(narrowOut.includes('优化 subagent'));
  assert.ok(BUILTIN_COMMANDS.has('/dashboard') && BUSY_SAFE_COMMANDS.has('/dashboard'));

  // Single-session dashboard must still expand enough rows to show full wrapped preview instead of truncating at row 2.
  const singlePanel = {
    title: 'Dashboard',
    variant: 'dashboard',
    options: [
      {
        group: '当前会话',
        label: '唯一会话',
        detail: '刚刚',
        active: true,
        preview: [
          '唯一会话',
          '3 条消息 · 刚刚',
          '',
          '最近内容',
          '这是一段很长的预览摘要文本用于验证右侧栏会自动换行而不会被截断丢失末尾标识TAIL_MARKER',
          '',
          '当前正在查看此会话',
        ],
        action: noop,
      },
    ],
  };
  const singleMetrics = measurePanel(wideLayout, singlePanel, 0);
  assert.ok(singleMetrics.dashboardRows >= 8);
  const singleOut = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 100, height: 26},
        createElement(DialogPanel, {
          panel: singlePanel,
          selected: 0,
          metrics: singleMetrics,
          onClose: noop,
          onChoose: noop,
          onNavigate: noop,
          onSearch: noop,
          onField: noop,
        }),
      ),
      {columns: 100},
    ),
  );
  assert.ok(singleOut.includes('TAIL_MARKER'));
  assert.ok(singleOut.includes('当前正在查看此会话'));
});

test('Item 7: listWorktrees and addWorktree manage isolated Git worktrees safely', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'pi-chat-wt-'));
  t.after(() => rm(parent, {recursive: true, force: true}));
  const repo = join(parent, 'demo');
  await mkdir(repo);
  execFileSync('git', ['init', '-b', 'main'], {cwd: repo, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {cwd: repo});
  execFileSync('git', ['config', 'user.name', 'Test'], {cwd: repo});
  await writeFile(join(repo, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '.'], {cwd: repo});
  execFileSync('git', ['commit', '-m', 'init'], {cwd: repo, stdio: 'ignore'});

  const initial = await listWorktrees(repo);
  assert.equal(initial.length, 1);
  assert.equal(initial[0].branch, 'main');
  assert.equal(initial[0].current, true);

  assert.equal(isValidWorktreeBranchName('feat/ui-panel'), true);
  assert.equal(isValidWorktreeBranchName('bad.lock'), false);
  assert.equal(isValidWorktreeBranchName('a//b'), false);
  assert.equal(isValidWorktreeBranchName('.hidden'), false);
  assert.equal(isValidWorktreeBranchName('trailing/'), false);

  await assert.rejects(() => addWorktree(repo, '--bad-flag'));
  await assert.rejects(() => addWorktree(repo, '../escape'));

  const created = await addWorktree(repo, 'feat-panel');
  assert.ok(created.endsWith('demo-feat-panel'));
  // Colliding slug ('feat/panel' -> 'demo-feat-panel') must be rejected before git runs.
  await assert.rejects(() => addWorktree(repo, 'feat/panel'), /目标目录已存在/);

  const after = await listWorktrees(repo);
  assert.equal(after.length, 2);
  assert.ok(after.some((w) => w.branch === 'feat-panel' && !w.current));

  // Nested worktree inside main repo must mark only the nested worktree as current when queried from inside it.
  const nestedPath = join(repo, '.worktrees', 'nested-wt');
  await mkdir(join(repo, '.worktrees'), {recursive: true});
  execFileSync('git', ['worktree', 'add', '-b', 'nested-wt', '--', nestedPath], {cwd: repo, stdio: 'ignore'});
  const fromNested = await listWorktrees(nestedPath);
  assert.equal(fromNested.filter((w) => w.current).length, 1);
  assert.equal(fromNested.find((w) => w.current)?.branch, 'nested-wt');

  const fromMain = await listWorktrees(repo);
  assert.equal(fromMain.filter((w) => w.current).length, 1);
  assert.equal(fromMain.find((w) => w.current)?.branch, 'main');

  assert.ok(BUILTIN_COMMANDS.has('/worktree') && BUSY_SAFE_COMMANDS.has('/worktree'));
});

test('Items 8 & 9: grouped HELP_CHOICES, Ctrl+X/F2 shortcuts, command parsing, and external editor guard', () => {
  const choices = helpChoices();
  const groups = new Set(choices.map((c) => c.group));
  assert.deepEqual([...groups], ['编辑与发送', '导航与查找', '子代理与工具', '会话与 Git']);
  assert.ok(choices.some((c) => c.detail?.includes('Esc Esc')));
  assert.ok(choices.some((c) => c.detail?.includes('Ctrl+X')));
  assert.ok(choices.some((c) => c.detail?.includes('Ctrl+A/E')));
  assert.ok(choices.some((c) => c.detail?.includes('F2')));
  assert.ok(BUILTIN_COMMANDS.has('/edit') && BUSY_SAFE_COMMANDS.has('/edit'));
  assert.ok(BUILTIN_COMMANDS.has('/quit') && BUSY_SAFE_COMMANDS.has('/quit'));
  assert.ok(BUILTIN_COMMANDS.has('/exit') && BUSY_SAFE_COMMANDS.has('/exit'));
  assert.ok(
    BUILTIN_COMMANDS.has('/clear') && BUILTIN_COMMANDS.has('/clone') && BUILTIN_COMMANDS.has('/reload'),
  );
  assert.ok(BUILTIN_COMMANDS.has('/files') && BUSY_SAFE_COMMANDS.has('/files'));

  assert.deepEqual(
    parseCommandLine('"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --wait'),
    ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', '--wait'],
  );
  assert.deepEqual(parseCommandLine("nvim -c 'set ft=markdown'"), ['nvim', '-c', 'set ft=markdown']);

  // TerminalInput decodes F2 sequences (xterm, vt, kitty press + release) as settings events.
  const fakeTty = Object.assign(new PassThrough(), {setRawMode: noop});
  const term = new TerminalInput(/** @type {any} */ (fakeTty));
  const events = [];
  const leaked = [];
  term.on('data', (chunk) => leaked.push(chunk.toString('utf8')));
  term.listen((ev) => events.push(ev));
  term.setRawMode(true);
  fakeTty.write('\x1bOQ\x1b[12~\x1b[57365;1:1u\x1b[57365;1:3u');
  term.setRawMode(false);
  assert.deepEqual(events, [{kind: 'settings'}, {kind: 'settings'}, {kind: 'settings'}]);
  assert.deepEqual(leaked, []);

  const res = editInExternalEditor('hello', /** @type {any} */ ({setRawMode: noop}));
  assert.ok(typeof res.error === 'string' && res.error.length > 0);
});

test('Daily upgrade 2: mentionAtCursor triggers inline @file fuzzy completion cleanly', () => {
  assert.deepEqual(mentionAtCursor(draft('@app')), {start: 0, query: 'app'});
  assert.deepEqual(mentionAtCursor(draft('查看 @src/app.ts:10-20')), {start: 3, query: 'src/app.ts:10-20'});
  assert.deepEqual(mentionAtCursor(draft('看看@panel')), {start: 2, query: 'panel'});
  assert.equal(mentionAtCursor(draft('user@example.com')), undefined);
  assert.equal(mentionAtCursor(draft('!echo @foo')), undefined);
  assert.equal(mentionAtCursor(draft('@app next')), undefined);
  const folded = pasteDraft(draft('before '), 'line\n'.repeat(20) + '@inside');
  assert.equal(mentionAtCursor({...folded, cursor: folded.fold.start + 5}), undefined);

  // Mid-draft cursor replacement preserves trailing text without doubling spaces.
  const midDraft = {text: '检查 @ap 再说', cursor: 6};
  assert.deepEqual(mentionAtCursor(midDraft), {start: 3, query: 'ap'});
  const replaced = replaceSlash(midDraft, 3, '@src/app.tsx');
  assert.equal(replaced.text, '检查 @src/app.tsx 再说');

  const layout = layoutFor(80, 24, 1);
  // Duplicate basenames (e.g. src/index.ts & tests/index.ts) render cleanly via distinct id keys.
  const popup = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 80, height: 22},
        createElement(SlashPopup, {
          layout,
          selected: 1,
          onChoose: noop,
          items: [
            {id: 'src/index.ts', command: '@index.ts', description: 'src', badge: '文件'},
            {id: 'tests/index.ts', command: '@index.ts', description: 'tests', badge: '文件'},
          ],
        }),
      ),
      {columns: 80},
    ),
  );
  assert.ok(popup.includes('src'));
  assert.ok(popup.includes('tests'));
});

test('Daily upgrades 4 & 6: Chat cloneSession, reload, cycleModel, recentModels, and findModelMatch', async (t) => {
  const models = [
    {provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4'},
    {provider: 'anthropic', id: 'claude-haiku-4', name: 'Claude Haiku 4'},
    {provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek V4'},
  ];
  assert.equal(findModelMatch(models, 'deepseek-chat')?.id, 'deepseek-chat');
  assert.equal(findModelMatch(models, 'sonnet')?.id, 'claude-sonnet-4');
  assert.equal(findModelMatch(models, 'deepseek')?.id, 'deepseek-chat');
  assert.equal(findModelMatch(models, 'nonexistent'), undefined);

  let recent = recordRecentModel([], 'anthropic', 'claude-sonnet-4');
  recent = recordRecentModel(recent, 'deepseek', 'deepseek-chat');
  recent = recordRecentModel(recent, 'anthropic', 'claude-sonnet-4');
  assert.deepEqual(recent, ['anthropic/claude-sonnet-4', 'deepseek/deepseek-chat']);

  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-reload-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
  t.after(() => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  });
  const script = join(dir, 'fake-pi-daily');
  await writeFile(
    script,
    [
      '#!' + process.execPath,
      'const models = [{provider: "anthropic", id: "m1", name: "Model One"}, {provider: "deepseek", id: "m2", name: "Model Two"}];',
      'let idx = 0;',
      'let state = {sessionId: "s-" + process.pid, sessionFile: process.cwd()+"/s.jsonl", model: models[0], thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0};',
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
      '    if (cmd.type === "get_state") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: state});',
      '    else if (cmd.type === "get_entries") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {entries: [], leafId: null}});',
      '    else if (cmd.type === "get_session_stats") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}});',
      '    else if (cmd.type === "get_commands") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {commands: []}});',
      '    else if (cmd.type === "get_available_models") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {models}});',
      '    else if (cmd.type === "set_model") { if (cmd.modelId === "bad") send({id: cmd.id, type: "response", command: cmd.type, success: false, error: "model unavailable"}); else { const found = models.find(m => m.id === cmd.modelId); state = {...state, model: found || state.model}; send({id: cmd.id, type: "response", command: cmd.type, success: true}); } }',
      '    else if (cmd.type === "set_session_name") { state.sessionName = cmd.name; send({id: cmd.id, type:"response", command:cmd.type, success:true}); }',
      '    else if (cmd.type === "clone") { state = {...state, sessionId: "cloned-" + process.pid}; send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {cancelled: false}}); }',
      '    else if (cmd.type === "cycle_model") { idx = (idx + 1) % models.length; state = {...state, model: models[idx]}; send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {model: state.model, thinkingLevel: "off", isScoped: false}}); }',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const chat = new Chat({cwd: dir, executable: script});
  t.after(() => chat.close());
  await chat.start();
  const initialSessionId = chat.snapshot().state.sessionId;
  assert.equal(await chat.setModel('anthropic', 'bad'), false);
  assert.equal(await chat.setModel('deepseek', 'm2'), true);
  assert.equal(chat.snapshot().state.model?.id, 'm2');

  const cycled = await chat.cycleModel();
  assert.equal(cycled?.id, 'm2');

  const clonedOk = await chat.cloneSession();
  assert.equal(clonedOk, true);
  assert.ok(chat.snapshot().state.sessionId.startsWith('cloned-'));
  assert.equal(chat.snapshot().state.sessionName, 'copy-新会话');

  const reloadedOk = await chat.reload();
  assert.equal(reloadedOk, true);
  assert.equal(chat.snapshot().phase, 'ready');
  assert.notEqual(chat.snapshot().state.sessionId, initialSessionId);
});

test('gitDiffIndex prioritizes repository errors even when diff --cached fails first', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'diff-race-'));
  const originalPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = originalPath;
    await rm(dir, {recursive: true, force: true});
  });
  await writeFile(
    join(dir, 'git'),
    `#!/bin/sh
case "$*" in
  *--cached*) echo "error: unknown option 'cached'" >&2; exit 129 ;;
  *ls-files*) sleep 0.1; echo 'fatal: not a git repository' >&2; exit 128 ;;
  *) exit 0 ;;
esac
`,
    {mode: 0o700},
  );
  process.env.PATH = dir + ':' + originalPath;
  await assert.rejects(gitDiffIndex(dir), {message: '当前目录不是 Git 仓库'});
});

test('Daily upgrade 8: gitDiffIndex parses staged/unstaged/untracked counts and renders 2-column diff modal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-diff2-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  execFileSync('git', ['init', '-b', 'main'], {cwd: dir, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {cwd: dir});
  execFileSync('git', ['config', 'user.name', 'Test'], {cwd: dir});
  await writeFile(join(dir, 'a.ts'), 'const x = 1;\nconst y = 2;\n');
  await writeFile(join(dir, 'b.ts'), 'export const b = 1;\n');
  execFileSync('git', ['add', '.'], {cwd: dir});
  execFileSync('git', ['commit', '-m', 'init'], {cwd: dir, stdio: 'ignore'});

  // Unstaged edit on a.ts (+3 -2) including hunk lines starting with '++ b/fake' and '-- ' to verify hunk parser never corrupts path/counts.
  await writeFile(join(dir, 'a.ts'), 'const x = 10;\n++ b/fake-path\nconst y = 2;\nconst z = 3;\n');
  await writeFile(join(dir, 'b.ts'), 'export const b = 2;\n');
  execFileSync('git', ['add', 'b.ts'], {cwd: dir});
  await writeFile(join(dir, 'c.ts'), 'line1\nline2\n');

  const files = await gitDiffIndex(dir);
  const unstagedA = files.find((f) => f.section === 'Unstaged' && f.path === 'a.ts');
  const stagedB = files.find((f) => f.section === 'Staged' && f.path === 'b.ts');
  const untrackedC = files.find((f) => f.section === 'Untracked' && f.path === 'c.ts');
  assert.ok(unstagedA && unstagedA.added === 3 && unstagedA.deleted === 1);
  assert.ok(stagedB && stagedB.added === 1 && stagedB.deleted === 1);
  assert.deepEqual((await diffPage(dir, untrackedC)).lines, ['+line1', '+line2']);
  const preview = (await diffPage(dir, unstagedA)).lines;
  assert.ok(preview.includes('+++ b/fake-path'));

  // Non-git directory returns a friendly Chinese error message.
  const nonGit = await mkdtemp(join(tmpdir(), 'pi-chat-nongit-'));
  t.after(() => rm(nonGit, {recursive: true, force: true}));
  await assert.rejects(() => gitDiffIndex(nonGit), /当前目录不是 Git 仓库/);

  const wideLayout = layoutFor(110, 30, 1);
  const panel = {
    title: 'Git changes',
    variant: 'diff',
    options: files.map((f) => ({
      group: f.section,
      label: f.path,
      detail: `+${f.added} -${f.deleted}`,
      preview: [`${f.path} (+${f.added} -${f.deleted})`, ...(f === unstagedA ? preview.slice(1) : [])],
      action: noop,
    })),
  };
  const metrics = measurePanel(wideLayout, panel, 0);
  assert.ok(metrics.dashboardRows >= 14);
  const out = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 110, height: 28},
        createElement(DialogPanel, {
          panel,
          selected: 0,
          metrics,
          onClose: noop,
          onChoose: noop,
          onNavigate: noop,
          onSearch: noop,
          onField: noop,
        }),
      ),
      {columns: 110},
    ),
  );
  assert.ok(out.includes('a.ts'));
  assert.ok(out.includes('+3 -1'));
  assert.ok(out.includes('const z = 3;'));
});

test('UI upgrades 1 & 2: Plan Review modal and TodoDock extraction + rendering', () => {
  assert.ok(
    BUILTIN_COMMANDS.has('/plan') && BUILTIN_COMMANDS.has('/todos') && BUILTIN_COMMANDS.has('/theme'),
  );
  assert.ok(BUSY_SAFE_COMMANDS.has('/todos') && BUSY_SAFE_COMMANDS.has('/theme'));
  assert.ok(buildPlanPrompt('优化构建速度').includes('只读规划阶段'));

  const wideLayout = layoutFor(104, 28, 1);
  const planPreview = ['实施计划预览', 'a 批准执行 · s 提出修改', '', '1. 拆分模块', '2. 补齐单测'];
  const planPanel = {
    title: 'Plan Review',
    variant: 'plan',
    options: [
      {group: '审阅操作', label: '批准并开始执行', detail: 'a', preview: planPreview, action: noop},
      {group: '审阅操作', label: '提出修改意见', detail: 's', preview: planPreview, action: noop},
    ],
  };
  const metrics = measurePanel(wideLayout, planPanel, 0);
  const planOut = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 104, height: 26},
        createElement(DialogPanel, {
          panel: planPanel,
          selected: 0,
          metrics,
          onClose: noop,
          onChoose: noop,
          onNavigate: noop,
          onSearch: noop,
          onField: noop,
        }),
      ),
      {columns: 104},
    ),
  );
  assert.ok(planOut.includes('批准并开始执行'));
  assert.ok(planOut.includes('1. 拆分模块'));
  assert.ok(planOut.includes('v 全文'));

  // latestTurnAssistantText must never leak a previous turn's assistant reply when the latest turn errored.
  assert.equal(
    latestTurnAssistantText([
      {kind: 'user', id: 'u1', text: 'old'},
      {kind: 'assistant', id: 'a1', text: 'stale old reply'},
      {kind: 'user', id: 'u2', text: 'new plan'},
      {kind: 'error', id: 'e2', text: 'API timeout'},
    ]),
    undefined,
  );
  assert.equal(
    latestTurnAssistantText([
      {kind: 'user', id: 'u1', text: 'old'},
      {kind: 'assistant', id: 'a1', text: 'old'},
      {kind: 'user', id: 'u2', text: 'new plan'},
      {kind: 'assistant', id: 'a2', text: 'fresh plan'},
    ]),
    'fresh plan',
  );

  // Extract todos from structured tool call and markdown checklist fallback (ignoring fenced code blocks).
  const fencedOnly = [
    {kind: 'user', id: 'u0', text: 'show example'},
    {kind: 'assistant', id: 'a0', text: '```md\n- [x] example 1\n- [ ] example 2\n```'},
  ];
  assert.equal(extractTurnTodos(fencedOnly), undefined);

  const longToolItems = [
    {kind: 'user', id: 'u1', text: 'do work'},
    {
      kind: 'tool',
      id: 't1',
      name: 'update_plan',
      status: 'done',
      output: 'ok',
      args: {
        steps: [
          {title: '步骤一', status: 'completed'},
          {title: '步骤二', status: 'completed'},
          {title: '步骤三', status: 'completed'},
          {title: '步骤四进行中', status: 'in_progress'},
          {title: '步骤五待办', status: 'pending'},
        ],
      },
    },
  ];
  const fromTool = extractTurnTodos(longToolItems);
  assert.equal(fromTool?.done, 3);
  assert.equal(fromTool?.total, 5);
  assert.equal(fromTool?.active?.text, '步骤四进行中');
  assert.equal(todoDockHeight(fromTool, false), 1);
  assert.equal(todoDockHeight(fromTool, true), 4);

  const mdItems = [
    {kind: 'user', id: 'u2', text: 'plan'},
    {kind: 'assistant', id: 'a2', text: '- [x] 完成调研\n- [ ] 实现功能\n- [ ] 验证构建'},
  ];
  const fromMd = extractTurnTodos(mdItems);
  assert.equal(fromMd?.done, 1);
  assert.equal(fromMd?.total, 3);
  assert.equal(fromMd?.active?.text, '实现功能');

  // Expanded TodoDock centers its 3-row window on the active step instead of getting stuck on items 0..2.
  const dockOut = cleanText(
    renderToString(
      createElement(TodoDock, {
        summary: fromTool,
        width: 72,
        expanded: true,
        onToggle: noop,
      }),
      {columns: 72},
    ),
  );
  assert.ok(dockOut.includes('▾ 清单 3/5'));
  assert.ok(dockOut.includes('步骤四进行中'));
  assert.ok(dockOut.includes('步骤五待办'));
  assert.ok(dockOut.includes('+2'));
  assert.doesNotMatch(dockOut, /\[收起\]|\[展开\]/);
});

test('UI upgrades 3, 4, 5, 6, 7, 8 & 9: Composer modes/highlighting/counter, diff bg tint, live tokens, modal progress, and themes', (t) => {
  t.after(() => {
    applyThemePreset('default', 'dark');
  });

  // Item 4: prompt syntax tokenizer preserves exact characters and ignores filesystem paths in prose & !shell args
  const tokens = tokenizePromptLine('/plan 检查 @src/app.tsx 和 /usr/local/bin/node 的渲染', true);
  assert.equal(
    tokens.map((tok) => tok.text).join(''),
    '/plan 检查 @src/app.tsx 和 /usr/local/bin/node 的渲染',
  );
  assert.equal(tokens[0]?.kind, 'command');
  assert.ok(tokens.some((tok) => tok.kind === 'mention' && tok.text === '@src/app.tsx'));
  assert.ok(!tokens.some((tok) => tok.kind === 'command' && tok.text.includes('usr')));
  const shellTokens = tokenizePromptLine('!!ls /usr/local/bin @README.md', true);
  assert.equal(shellTokens[0]?.kind, 'shell');
  assert.equal(shellTokens[0]?.text, '!!ls');
  assert.ok(!shellTokens.some((tok) => tok.kind === 'command'));
  assert.ok(shellTokens.some((tok) => tok.kind === 'mention' && tok.text === '@README.md'));

  // Items 3 & 8: Composer mode badges (! Shell, Plan) and multiline draft counter preserve exact lane width and modelOffset
  const layout = layoutFor(90, 28, 3);
  const longText = '第一行\n第二行\n!第三行';
  const multiOut = cleanText(
    renderToString(
      createElement(Composer, {
        layout,
        value: longText,
        view: editorView(draft(longText), layout.lane - 6, 3),
        model: 'Claude Sonnet',
        thinking: 'High',
        ready: true,
        busy: false,
        planMode: true,
        onEdit: noop,
        onModel: noop,
        onThinking: noop,
      }),
      {columns: 90},
    ),
  );
  for (const line of multiOut.split('\n')) assert.equal(widthOf(line), layout.lane);
  assert.ok(multiOut.includes('3 行'));
  assert.ok(multiOut.includes('◇ Plan 只读'));
  const bottomLine = multiOut.split('\n').at(-1);
  const anchors = composerTriggerLayout(layout.lane, 'Claude Sonnet', 'High');
  assert.equal(widthOf(bottomLine.slice(0, bottomLine.indexOf(anchors.modelLabel))), anchors.modelOffset);

  const shellLayout = layoutFor(90, 28, 1);
  const shellOut = cleanText(
    renderToString(
      createElement(Composer, {
        layout: shellLayout,
        value: '!npm test',
        view: editorView(draft('!npm test'), shellLayout.lane - 6, 1),
        model: 'Claude Sonnet',
        thinking: 'High',
        ready: true,
        busy: false,
        onEdit: noop,
        onModel: noop,
        onThinking: noop,
      }),
      {columns: 90},
    ),
  );
  assert.ok(shellOut.includes('! Shell'));

  // Item 5: Diff preview classifies diffAddBg / diffDelBg backgrounds and renders split view cleanly
  const diffPreviewLines = ['src/app.tsx (+2 -1)', '@@ -1,2 +1,3 @@', '-old line', '+new line'];
  const formattedDiff = formatSplitPreview(diffPreviewLines, 40, true);
  assert.equal(formattedDiff[2]?.bg, 'diffDelBg');
  assert.equal(formattedDiff[2]?.tone, 'error');
  assert.equal(formattedDiff[3]?.bg, 'diffAddBg');
  assert.equal(formattedDiff[3]?.tone, 'success');
  const diffLayout = layoutFor(100, 28, 1);
  const diffPanel = {
    title: 'Git changes',
    variant: 'diff',
    options: [
      {
        group: 'Unstaged',
        label: 'src/app.tsx',
        detail: '+2 -1',
        preview: diffPreviewLines,
        action: noop,
      },
    ],
  };
  const diffMetrics = measurePanel(diffLayout, diffPanel, 0);
  const rawDiffOut = renderToString(
    createElement(
      Box,
      {width: 100, height: 26},
      createElement(DialogPanel, {
        panel: diffPanel,
        selected: 0,
        metrics: diffMetrics,
        onClose: noop,
        onChoose: noop,
        onNavigate: noop,
        onSearch: noop,
        onField: noop,
      }),
    ),
    {columns: 100},
  );
  if (rawDiffOut.includes('\x1b[')) {
    assert.match(rawDiffOut, /\x1b\[(?:[0-9;]*;)?(?:4[0-7]|10[0-7]|48;[25];)/);
  }
  assert.ok(cleanText(rawDiffOut).includes('+new line'));

  // Item 6: Live streaming chars & ActivityLine throughput
  const streamItems = [
    {kind: 'user', id: 'u1', text: 'old'},
    {kind: 'assistant', id: 'a1', text: 'x'.repeat(5000)},
    {kind: 'user', id: 'u2', text: 'new'},
    {kind: 'thinking', id: 'th2', text: 't'.repeat(350)},
    {kind: 'assistant', id: 'live', streamIndex: 0, text: 'a'.repeat(700)},
  ];
  assert.equal(streamOutputChars(streamItems), 1050);
  const actOut = cleanText(
    renderToString(
      createElement(ActivityLine, {
        text: 'Responding…',
        width: 60,
        startedAt: Date.now() - 2000,
        streamChars: 1050,
        animating: true,
      }),
      {columns: 60},
    ),
  );
  assert.ok(actOut.includes('↓ ≈300 tok'));
  assert.ok(actOut.includes('/s'));
  const toolActOut = cleanText(
    renderToString(
      createElement(ActivityLine, {
        text: 'Running bash…',
        width: 60,
        startedAt: Date.now() - 20000,
        streamChars: 1050,
        showRate: false,
        animating: true,
      }),
      {columns: 60},
    ),
  );
  assert.ok(toolActOut.includes('↓ ≈300 tok'));
  assert.ok(!toolActOut.includes('/s'));

  // Item 7: Paged DialogPanel shows range indicator in header with exact border width
  const manyOptions = Array.from({length: 25}, (_, i) => ({label: `Item ${i + 1}`, action: noop}));
  const pagedPanel = {title: 'Models', variant: 'picker', options: manyOptions};
  const pagedLayout = layoutFor(80, 24, 1);
  const pagedMetrics = measurePanel(pagedLayout, pagedPanel, 0);
  const pagedOut = cleanText(
    renderToString(
      createElement(
        Box,
        {width: 80, height: 22},
        createElement(DialogPanel, {
          panel: pagedPanel,
          selected: 0,
          metrics: pagedMetrics,
          onClose: noop,
          onChoose: noop,
          onNavigate: noop,
          onSearch: noop,
          onField: noop,
        }),
      ),
      {columns: 80},
    ),
  );
  assert.ok(pagedOut.includes('/25'));
  const pagedTop = pagedOut.split('\n').find((line) => line.includes('┌─'));
  assert.ok(pagedTop && widthOf(pagedTop.trim()) === pagedMetrics.width);

  // Item 9: Theme presets switch palettes and explicit preset stays sticky across applyScheme
  assert.equal(THEME_PRESETS.length, 4);
  const grokPalette = applyThemePreset('grok');
  assert.equal(grokPalette.brand, '#7CC4FA');
  assert.equal(applyScheme('light').brand, '#7CC4FA');
  const paperPalette = applyThemePreset('paper');
  assert.equal(paperPalette.canvas, '#FBF9F5');
  const defaultLight = applyThemePreset('default', 'light');
  assert.equal(defaultLight.canvas, '#FAFAF9');
  assert.equal(themeColor.canvas, '#FAFAF9');
});

test('Creative upgrade 5: parseDraggedPaths & resolvePastedPaths auto-convert workspace files to @mentions and images to attachments', async (t) => {
  assert.deepEqual(parseDraggedPaths('/Users/test/My\\ Folder/shot\\ 1.png'), [
    '/Users/test/My Folder/shot 1.png',
  ]);
  assert.deepEqual(parseDraggedPaths('\'/tmp/a b.ts\' "/tmp/c d.png"'), ['/tmp/a b.ts', '/tmp/c d.png']);
  assert.deepEqual(parseDraggedPaths('file:///tmp/demo%20file.png'), ['/tmp/demo file.png']);
  assert.equal(parseDraggedPaths('normal code const x = 1;'), undefined);
  assert.equal(parseDraggedPaths('README.md'), undefined);
  assert.equal(parseDraggedPaths('/plan'), undefined);
  assert.equal(parseDraggedPaths('/compact'), undefined);
  assert.equal(parseDraggedPaths('"/unclosed/quote.ts'), undefined);

  const root = await mkdtemp(join(tmpdir(), 'pi-chat-paste-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const ws = join(root, 'repo');
  await mkdir(join(ws, 'src', 'my dir'), {recursive: true});
  const wsFile = join(ws, 'src', 'my dir', 'hello.ts');
  await writeFile(wsFile, 'export const ok = true;\n');
  const extImg = join(root, 'shot 1.png');
  await writeFile(extImg, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const extTxt = join(root, 'outside.txt');
  await writeFile(extTxt, 'hello outside\n');

  // Non-existent path returns undefined so normal paste takes over.
  assert.equal(await resolvePastedPaths(join(ws, 'does-not-exist.ts'), ws), undefined);

  // External non-image file alone returns undefined (no unnecessary hijack).
  assert.equal(await resolvePastedPaths(extTxt, ws), undefined);

  // Escaped workspace file (duplicated to verify dedup) + directory + external screenshot (duplicated) + external txt
  const escapedWsFile = wsFile.replace(/ /g, '\\ ');
  const escapedImg = extImg.replace(/ /g, '\\ ');
  const resolved = await resolvePastedPaths(
    `${escapedWsFile} ${escapedWsFile} '${join(ws, 'src')}' ${escapedImg} ${escapedImg} '${extTxt}'`,
    ws,
  );
  assert.ok(resolved);
  assert.deepEqual(resolved.mentions, ['src/my dir/hello.ts', 'src/']);
  assert.deepEqual(resolved.imagePaths, [extImg]);
  assert.deepEqual(resolved.passthrough, [extTxt]);
});

test('Creative upgrade 6: conversationOutline builds turn directory with anchors, files, replies, and error flags', () => {
  assert.ok(BUILTIN_COMMANDS.has('/outline') && BUSY_SAFE_COMMANDS.has('/outline'));
  const items = [
    {kind: 'user', id: 'u1', text: '帮我重构渲染器', timestamp: 1_700_000_000_000},
    {kind: 'tool', id: 't1', name: 'read', args: {path: 'src/views.tsx'}, status: 'done', output: 'ok'},
    {kind: 'tool', id: 't2', name: 'edit', args: {path: 'src/views.tsx'}, status: 'done', output: 'ok'},
    {kind: 'tool', id: 't2c', parentId: 't2', name: 'read', args: {path: 'x'}, status: 'done', output: 'ok'},
    {kind: 'assistant', id: 'a1', text: '已完成渲染器重构，性能提升明显。'},
    {kind: 'user', id: 'u2', text: '跑一下构建测试', timestamp: 1_700_000_060_000},
    {kind: 'tool', id: 't3', name: 'bash', args: {command: 'npm test'}, status: 'failed', output: 'fail'},
    {kind: 'error', id: 'e2', text: 'test failed'},
  ];
  const outline = conversationOutline(items);
  assert.equal(outline.length, 2);
  assert.equal(outline[0].turnIndex, 0);
  assert.equal(outline[0].anchor, 0);
  assert.equal(outline[0].toolCount, 2);
  assert.deepEqual(outline[0].changedFiles, ['src/views.tsx']);
  assert.equal(outline[0].replyPreview, '已完成渲染器重构，性能提升明显。');
  assert.equal(outline[0].hasError, false);

  assert.equal(outline[1].turnIndex, 1);
  assert.equal(outline[1].anchor, 5);
  assert.equal(outline[1].toolCount, 1);
  assert.equal(outline[1].hasError, true);
});
