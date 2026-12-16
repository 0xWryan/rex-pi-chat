import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';

import {Box, renderToString} from 'ink';
import {createElement} from 'react';

import {BUILTIN_COMMANDS, BUSY_SAFE_COMMANDS, HELP_CHOICES} from '../dist/app-helpers.js';
import {Chat} from '../dist/chat.js';
import {draft, mentionAtCursor, pasteDraft, replaceSlash} from '../dist/editor.js';
import {addWorktree, gitDiffFiles, isValidWorktreeBranchName, listWorktrees} from '../dist/git.js';
import {collectEnvironmentChoices, contextBreakdown, rewindCheckpoints} from '../dist/inspector.js';
import {DialogPanel, measurePanel, SlashPopup} from '../dist/panels.js';
import {DEFAULT_UI_SETTINGS, findModelMatch, readUiSettings, recordRecentModel, writeUiSettings} from '../dist/settings.js';
import {SubagentPanel, subagentPanelLayout} from '../dist/subagent-panel.js';
import {editInExternalEditor, parseCommandLine, TerminalInput} from '../dist/terminal.js';
import {cleanText, widthOf} from '../dist/text.js';
import {layoutFor} from '../dist/views.js';

const noop = () => {};

test('Item 1: rewindCheckpoints tracks per-turn changed files and tool counts', () => {
  const items = [
    {kind: 'user', id: 'u1', text: 'first prompt', timestamp: 1000},
    {kind: 'tool', id: 't1', name: 'read', args: {path: 'a.ts'}, status: 'done', output: 'ok'},
    {kind: 'tool', id: 't2', name: 'edit', args: {path: 'src/a.ts', oldText: 'a', newText: 'b'}, status: 'done', output: 'ok'},
    {kind: 'tool', id: 't2-child', parentId: 't2', name: 'read', args: {path: 'x'}, status: 'done', output: 'ok'},
    {kind: 'assistant', id: 'a1', text: 'done'},
    {kind: 'user', id: 'u2', text: 'second prompt', timestamp: 2000},
    {kind: 'tool', id: 't3', name: 'write', args: {path: 'src/b.ts', content: 'hi'}, status: 'done', output: 'ok'},
    {kind: 'tool', id: 't4', name: 'edit', args: {path: 'src/b.ts', oldText: 'hi', newText: 'bye'}, status: 'done', output: 'ok'},
  ];
  const cps = rewindCheckpoints(items);
  assert.equal(cps.length, 2);
  assert.deepEqual(cps[0], {turnIndex: 0, text: 'first prompt', timestamp: 1000, toolCount: 2, changedFiles: 1});
  assert.deepEqual(cps[1], {turnIndex: 1, text: 'second prompt', timestamp: 2000, toolCount: 2, changedFiles: 1});
  assert.ok(BUILTIN_COMMANDS.has('/rewind'));
});

test('Item 2: UiSettings persists locally and Chat RPC setting mutators update state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-settings-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'settings.json');
  assert.deepEqual(readUiSettings(file), DEFAULT_UI_SETTINGS);
  writeUiSettings({notifications: false, autoOpenSubagents: false, confirmQuitBusy: true, autoRetry: false, recentModels: ['anthropic/claude-sonnet']}, file);
  assert.deepEqual(readUiSettings(file), {notifications: false, autoOpenSubagents: false, confirmQuitBusy: true, autoRetry: false, recentModels: ['anthropic/claude-sonnet']});

  const script = join(dir, 'fake-pi-settings');
  await writeFile(script, [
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
  ].join('\n') + '\n', {mode: 0o700});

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
  assert.equal(segments.find(s => s.id === 'tool').percent, 50);
  assert.equal(segments.find(s => s.id === 'user').percent, 10);

  const layout = layoutFor(90, 30, 1);
  const panel = {
    title: 'Context',
    variant: 'context',
    gauge: {icon: '◑', label: '45%', tone: '#8E8D88', tokens: '90k / 200k'},
    breakdown: segments,
    metrics: [['Input', '10,000'], ['Output', '2,000']],
    options: [{label: 'Compact context', action: noop}],
  };
  const metrics = measurePanel(layout, panel, 0);
  assert.equal(metrics.showBreakdown, true);
  const out = cleanText(renderToString(createElement(Box, {width: 90, height: 28},
    createElement(DialogPanel, {panel, selected: 0, metrics, onClose: noop, onChoose: noop, onNavigate: noop, onSearch: noop, onField: noop}),
  ), {columns: 90}));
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
    phases: [{
      id: 'p1', index: 1, title: 'Parallel', status: 'running',
      agents: [
        {id: 'a1', toolId: 't1', runId: 'r1', name: 'standby-1', task: 'wait', status: 'running', inputTokens: 3200, outputTokens: 800, activities: [], output: ''},
        {id: 'a2', toolId: 't2', runId: 'r2', name: 'standby-2', task: 'check', status: 'done', durationMs: 4200, inputTokens: 1000, outputTokens: 300, activities: [], output: 'ok'},
      ],
    }],
    agents: [
      {id: 'a1', toolId: 't1', runId: 'r1', name: 'standby-1', task: 'wait', status: 'running', inputTokens: 3200, outputTokens: 800, activities: [], output: ''},
      {id: 'a2', toolId: 't2', runId: 'r2', name: 'standby-2', task: 'check', status: 'done', durationMs: 4200, inputTokens: 1000, outputTokens: 300, activities: [], output: 'ok'},
    ],
    toolIds: ['t1', 't2'],
    anchor: 1,
  };
  const metrics = subagentPanelLayout(run, 88, 13);
  const out = cleanText(renderToString(createElement(SubagentPanel, {
    run, runIndex: 0, runCount: 1, width: 88, maxHeight: metrics.totalHeight,
    focused: true, column: 'left', selectedPhase: 0, selectedAgent: 0, busy: true,
    pendingSupervisorRunIds: new Set(['r1']),
    onFocus: noop, onClose: noop, onSelectPhase: noop, onSelectAgent: noop, onInspectAgent: noop,
  }), {columns: 88}));
  for (const line of out.split('\n')) assert.equal(widthOf(line), 88);
  assert.ok(out.includes('待决策'));
  assert.ok(out.includes('↑4.2k ↓1.1k'));
  assert.ok(out.includes('s steer'));
});

test('Item 5: collectEnvironmentChoices discovers project rules, agents, extensions, and commands', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-inspect-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent-home');
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  await mkdir(join(dir, 'agent-home', 'agents'), {recursive: true});
  await mkdir(join(dir, 'agent-home', 'extensions'), {recursive: true});
  await writeFile(join(dir, 'agent-home', 'agents', 'scout.md'), '# scout');
  await writeFile(join(dir, 'agent-home', 'extensions', 'my-ext.ts'), 'export default {}');
  await writeFile(join(dir, 'AGENTS.md'), '# rules');

  const snapshot = {
    phase: 'ready', activity: '', modelNames: new Map(), items: [], sessions: [], commands: [], queuedCount: 0, widgets: [],
    state: {sessionId: 'sess-99', thinkingLevel: 'high', isStreaming: false, isCompacting: false, steeringMode: 'all', followUpMode: 'all', autoCompactionEnabled: true, messageCount: 4, pendingMessageCount: 0},
  };
  const choices = await collectEnvironmentChoices(dir, snapshot, [
    {name: 'survey', source: 'extension', description: 'run survey', sourceInfo: {source: 'extension'}},
    {name: 'clean-code', source: 'skill', description: 'skill', sourceInfo: {source: 'skill'}},
  ]);
  assert.ok(choices.some(c => c.label === 'Session ID' && c.detail === 'sess-99'));
  assert.ok(choices.some(c => c.label === 'Agent 定义' && c.detail.includes('scout (user)')));
  assert.ok(choices.some(c => c.label === '项目规则文件' && c.detail.includes('AGENTS.md')));
  assert.ok(choices.some(c => c.label === '已发现扩展文件' && c.detail.includes('my-ext.ts')));
  assert.ok(BUILTIN_COMMANDS.has('/inspect') && BUSY_SAFE_COMMANDS.has('/inspect'));
});

test('Item 6: DialogPanel dashboard variant renders 2-column master-detail and narrow fallback', () => {
  const panel = {
    title: 'Dashboard',
    variant: 'dashboard',
    options: [
      {group: '当前会话', label: '优化 subagent 面板', detail: '刚刚', active: true, preview: ['优化 subagent 面板', '12 条消息 · 刚刚', '', '最近内容', '已完成 9 项优化'], action: noop},
      {group: '最近会话', label: '修复 RPC 断连', detail: '2 小时前', preview: ['修复 RPC 断连', '6 条消息 · 2 小时前', '', '最近内容', '清理 exitTimer'], action: noop},
    ],
  };
  const wideLayout = layoutFor(100, 28, 1);
  const wideMetrics = measurePanel(wideLayout, panel, 0);
  const wideOut = cleanText(renderToString(createElement(Box, {width: 100, height: 26},
    createElement(DialogPanel, {panel, selected: 0, metrics: wideMetrics, onClose: noop, onChoose: noop, onNavigate: noop, onSearch: noop, onField: noop}),
  ), {columns: 100}));
  assert.ok(wideOut.includes('优化 subagent 面板'));
  assert.ok(wideOut.includes('已完成 9 项优化'));

  const narrowLayout = layoutFor(50, 24, 1);
  const narrowMetrics = measurePanel(narrowLayout, panel, 0);
  const narrowOut = cleanText(renderToString(createElement(Box, {width: 50, height: 22},
    createElement(DialogPanel, {panel, selected: 0, metrics: narrowMetrics, onClose: noop, onChoose: noop, onNavigate: noop, onSearch: noop, onField: noop}),
  ), {columns: 50}));
  assert.ok(narrowOut.includes('优化 subagent'));
  assert.ok(BUILTIN_COMMANDS.has('/dashboard') && BUSY_SAFE_COMMANDS.has('/dashboard'));

  // Single-session dashboard must still expand enough rows to show full wrapped preview instead of truncating at row 2.
  const singlePanel = {
    title: 'Dashboard',
    variant: 'dashboard',
    options: [{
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
    }],
  };
  const singleMetrics = measurePanel(wideLayout, singlePanel, 0);
  assert.ok(singleMetrics.dashboardRows >= 8);
  const singleOut = cleanText(renderToString(createElement(Box, {width: 100, height: 26},
    createElement(DialogPanel, {panel: singlePanel, selected: 0, metrics: singleMetrics, onClose: noop, onChoose: noop, onNavigate: noop, onSearch: noop, onField: noop}),
  ), {columns: 100}));
  assert.ok(singleOut.includes('TAIL_MARKER'));
  assert.ok(singleOut.includes('当前正在查看此会话'));
});

test('Item 7: listWorktrees and addWorktree manage isolated Git worktrees safely', async t => {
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
  assert.ok(after.some(w => w.branch === 'feat-panel' && !w.current));

  // Nested worktree inside main repo must mark only the nested worktree as current when queried from inside it.
  const nestedPath = join(repo, '.worktrees', 'nested-wt');
  await mkdir(join(repo, '.worktrees'), {recursive: true});
  execFileSync('git', ['worktree', 'add', '-b', 'nested-wt', '--', nestedPath], {cwd: repo, stdio: 'ignore'});
  const fromNested = await listWorktrees(nestedPath);
  assert.equal(fromNested.filter(w => w.current).length, 1);
  assert.equal(fromNested.find(w => w.current)?.branch, 'nested-wt');

  const fromMain = await listWorktrees(repo);
  assert.equal(fromMain.filter(w => w.current).length, 1);
  assert.equal(fromMain.find(w => w.current)?.branch, 'main');

  assert.ok(BUILTIN_COMMANDS.has('/worktree') && BUSY_SAFE_COMMANDS.has('/worktree'));
});

test('Items 8 & 9: grouped HELP_CHOICES, Ctrl+X/F2 shortcuts, command parsing, and external editor guard', () => {
  const groups = new Set(HELP_CHOICES.map(c => c.group));
  assert.deepEqual([...groups], ['编辑与发送', '导航与查找', '子代理与工具', '会话与 Git']);
  assert.ok(HELP_CHOICES.some(c => c.detail?.includes('Esc Esc')));
  assert.ok(HELP_CHOICES.some(c => c.detail?.includes('Ctrl+X')));
  assert.ok(HELP_CHOICES.some(c => c.detail?.includes('Ctrl+A/E')));
  assert.ok(HELP_CHOICES.some(c => c.detail?.includes('F2')));
  assert.ok(BUILTIN_COMMANDS.has('/edit') && BUSY_SAFE_COMMANDS.has('/edit'));
  assert.ok(BUILTIN_COMMANDS.has('/quit') && BUSY_SAFE_COMMANDS.has('/quit'));
  assert.ok(BUILTIN_COMMANDS.has('/exit') && BUSY_SAFE_COMMANDS.has('/exit'));
  assert.ok(BUILTIN_COMMANDS.has('/clear') && BUILTIN_COMMANDS.has('/clone') && BUILTIN_COMMANDS.has('/reload'));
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
  term.on('data', chunk => leaked.push(chunk.toString('utf8')));
  term.listen(ev => events.push(ev));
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
  const popup = cleanText(renderToString(createElement(Box, {width: 80, height: 22},
    createElement(SlashPopup, {
      layout,
      selected: 1,
      onChoose: noop,
      items: [
        {id: 'src/index.ts', command: '@index.ts', description: 'src', badge: '文件'},
        {id: 'tests/index.ts', command: '@index.ts', description: 'tests', badge: '文件'},
      ],
    }),
  ), {columns: 80}));
  assert.ok(popup.includes('src'));
  assert.ok(popup.includes('tests'));
});

test('Daily upgrades 4 & 6: Chat cloneSession, reload, cycleModel, recentModels, and findModelMatch', async t => {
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
  const script = join(dir, 'fake-pi-daily');
  await writeFile(script, [
    '#!' + process.execPath,
    'const models = [{provider: "anthropic", id: "m1", name: "Model One"}, {provider: "deepseek", id: "m2", name: "Model Two"}];',
    'let idx = 0;',
    'let state = {sessionId: "s-" + process.pid, sessionFile: "/tmp/s.jsonl", model: models[0], thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0};',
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
    '    else if (cmd.type === "clone") { state = {...state, sessionId: "cloned-" + process.pid}; send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {cancelled: false}}); }',
    '    else if (cmd.type === "cycle_model") { idx = (idx + 1) % models.length; state = {...state, model: models[idx]}; send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {model: state.model, thinkingLevel: "off", isScoped: false}}); }',
    '  }',
    '});',
  ].join('\n') + '\n', {mode: 0o700});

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

  const reloadedOk = await chat.reload();
  assert.equal(reloadedOk, true);
  assert.equal(chat.snapshot().phase, 'ready');
  assert.notEqual(chat.snapshot().state.sessionId, initialSessionId);
});

test('Daily upgrade 8: gitDiffFiles parses staged/unstaged/untracked counts and renders 2-column diff modal', async t => {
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

  const files = await gitDiffFiles(dir);
  const unstagedA = files.find(f => f.section === 'Unstaged' && f.path === 'a.ts');
  const stagedB = files.find(f => f.section === 'Staged' && f.path === 'b.ts');
  const untrackedC = files.find(f => f.section === 'Untracked' && f.path === 'c.ts');
  assert.ok(unstagedA && unstagedA.added === 3 && unstagedA.deleted === 1);
  assert.ok(stagedB && stagedB.added === 1 && stagedB.deleted === 1);
  assert.ok(untrackedC && untrackedC.added === 2 && untrackedC.deleted === 0);

  // Non-git directory returns a friendly Chinese error message.
  const nonGit = await mkdtemp(join(tmpdir(), 'pi-chat-nongit-'));
  t.after(() => rm(nonGit, {recursive: true, force: true}));
  await assert.rejects(() => gitDiffFiles(nonGit), /当前目录不是 Git 仓库/);

  const wideLayout = layoutFor(110, 30, 1);
  const panel = {
    title: 'Git changes',
    variant: 'diff',
    options: files.map(f => ({
      group: f.section,
      label: f.path,
      detail: `+${f.added} -${f.deleted}`,
      preview: [`${f.path} (+${f.added} -${f.deleted})`, ...f.lines.slice(1)],
      action: noop,
    })),
  };
  const metrics = measurePanel(wideLayout, panel, 0);
  assert.ok(metrics.dashboardRows >= 14);
  const out = cleanText(renderToString(createElement(Box, {width: 110, height: 28},
    createElement(DialogPanel, {panel, selected: 0, metrics, onClose: noop, onChoose: noop, onNavigate: noop, onSearch: noop, onField: noop}),
  ), {columns: 110}));
  assert.ok(out.includes('a.ts'));
  assert.ok(out.includes('+3 -1'));
  assert.ok(out.includes('const z = 3;'));
});
