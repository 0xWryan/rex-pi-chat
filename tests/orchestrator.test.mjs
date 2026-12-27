import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createConnection} from 'node:net';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';

import {renderToString} from 'ink';
import {createElement} from 'react';

import {
  buildMentionCandidates,
  BUILTIN_COMMANDS,
  BUSY_SAFE_COMMANDS,
  isPeerOnlyMentionContext,
  MENU_NAMES,
  splitCommand,
} from '../dist/app-helpers.js';
import {Chat} from '../dist/chat.js';
import {rewindCheckpoints} from '../dist/inspector.js';
import {
  applyClaudeStreamEvent,
  applyCodexStreamEvent,
  createClaudeStreamState,
  createCodexStreamState,
  directActivity,
  buildOrchestrationDetails,
  OrchestratorWidgetTracker,
  parseDirectWorkerArgs,
  runClaudeCli,
  runCodexCli,
  runPeerTask,
} from '../dist/orchestrator.js';
import orchestratorExtension from '../dist/orchestrator-extension.js';
import {
  buildHandoffPacket,
  callPeer,
  createChatPeerServer,
  createPeerReader,
  findPeer,
  isAbortError,
  listPeers,
  PeerServer,
} from '../dist/peer-bus.js';
import {SubagentPanel, subagentPanelLayout} from '../dist/subagent-panel.js';
import {
  formatRunSummary,
  indexSubagents,
  isOrchestratedPanelRun,
  parseAsyncWidgetSnapshot,
  readSubagentTrace,
  runCounts,
} from '../dist/subagents.js';
import {cleanText, widthOf} from '../dist/text.js';
import {Transcript} from '../dist/transcript.js';

const noop = () => {};

test('initial widget distinguishes independent Pi from a peer before the first update', () => {
  const tracker = new OrchestratorWidgetTracker();
  tracker.startRun(
    'initial',
    'batch',
    ['pi', 'peer'].map((kind) => ({id: kind, agent: kind, kind})),
  );
  const [pi, peer] = tracker.snapshot().runs[0].children;
  assert.match(pi.progressText, /独立 Pi|independent Pi/);
  assert.match(peer.progressText, /伙伴|peer/);
});

test('delegation checks every permission override before launching the batch', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'delegation-permissions-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const bin = join(cwd, 'fixture');
  await writeFile(
    bin,
    [
      '#!' + process.execPath,
      'require("node:fs").appendFileSync("calls", JSON.stringify(process.argv.slice(2))+"\\n");',
      'console.log(JSON.stringify(process.argv.includes("-p") ? {type:"result", result:"ok"} : {type:"turn.completed"}));',
    ].join('\n'),
    {mode: 0o700},
  );
  for (const [key, value] of Object.entries({
    PI_CHAT_CLAUDE_BIN: bin,
    PI_CHAT_CODEX_BIN: bin,
    PI_CODING_AGENT_DIR: cwd,
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const tools = new Map();
  orchestratorExtension({registerTool: (tool) => tools.set(tool.name, tool)});
  const execute = (args, confirm, signal) =>
    tools.get('orchestrate_agents').execute('permissions', args, signal, undefined, {
      cwd,
      hasUI: Boolean(confirm),
      ui: {confirm, setWidget: noop},
    });
  const tasks = [
    {target: 'claude', permissionMode: 'bypassPermissions', task: 'task one token=hidden'},
    {target: 'codex', sandbox: 'danger-full-access', task: 'task two'},
  ];
  const denied = /未获批准|Permission denied/;
  await assert.rejects(execute(tasks[0]), denied);
  const titles = [];
  await assert.rejects(
    execute({tasks}, async (title, message, opts) => {
      titles.push(title);
      assert.equal(opts.timeout, 25000);
      assert.doesNotMatch(message, /hidden/);
      return titles.length === 1;
    }),
    denied,
  );
  assert.deepEqual(titles, ['bypassPermissions · claude', 'danger-full-access · codex']);
  const unexpectedApproval = () => assert.fail('invalid batches must not prompt');
  await assert.rejects(
    execute({tasks: [tasks[0], {...tasks[1], sandbox: 'unknown'}]}, unexpectedApproval),
    /权限模式|permission mode/,
  );
  await assert.rejects(
    execute({tasks: [tasks[0], {...tasks[1], resumeId: '--option'}]}, unexpectedApproval),
    /标识|identifier/,
  );
  await assert.rejects(
    execute({...tasks[1], sandbox: 'unknown'}, () => true),
    /权限模式|permission mode/,
  );
  await assert.rejects(
    execute({...tasks[1], resumeId: '--option'}, () => true),
    /标识|identifier/,
  );
  const ac = new AbortController();
  await assert.rejects(
    execute(
      tasks[1],
      () => {
        ac.abort();
        return true;
      },
      ac.signal,
    ),
    {name: 'AbortError'},
  );
  await assert.rejects(readFile(join(cwd, 'calls')), {code: 'ENOENT'});
  const approved = await execute({tasks}, () => true);
  assert.ok(approved.details.results.every((r) => r.status === 'done'));
  await execute({
    tasks: [
      {...tasks[0], permissionMode: 'plan'},
      {...tasks[1], sandbox: 'read-only'},
    ],
  });
  const calls = (await readFile(join(cwd, 'calls'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(calls.length, 4);
  for (const flag of ['bypassPermissions', 'danger-full-access', 'plan', 'read-only']) {
    assert.equal(calls.filter((args) => args.includes(flag)).length, 1);
  }
});

test('Codex refreshes active summaries and counts completion-only tools across all kinds', () => {
  const state = createCodexStreamState();
  const send = (type, item) => applyCodexStreamEvent(state, JSON.stringify({type, item}));
  const edit = {type: 'file_change', id: 'edit'};
  send('item.started', {...edit, changes: []});
  send('item.updated', {...edit, changes: [{path: 'src/app.tsx'}]});
  send('item.updated', {...edit, status: 'in_progress'});
  assert.equal(state.activeTools.get(edit.id), 'Edit src/app.tsx');
  assert.equal(state.progressText, 'Edit src/app.tsx');
  assert.equal(directActivity(state, 'Codex'), 'Editing src/app.tsx · Codex');
  send('item.completed', edit);
  assert.equal(state.toolCount, 1);
  for (const type of ['command_execution', 'file_change', 'web_search', 'mcp_tool_call']) {
    send('item.completed', {type, id: type});
  }
  assert.equal(state.toolCount, 5);
  assert.equal(state.activeTools.size, 0);
});

test('Codex parallel commands without IDs match by summary before falling back to start order', () => {
  const state = createCodexStreamState();
  const send = (type, command) =>
    applyCodexStreamEvent(
      state,
      JSON.stringify({
        type,
        item: {type: 'command_execution', command},
      }),
    );
  send('item.started', 'npm test');
  send('item.started', 'npm run build');
  send('item.completed', 'npm run build');
  assert.equal(directActivity(state, 'Codex'), 'Running npm test · Codex');
  send('item.completed');
  assert.equal(directActivity(state, 'Codex'), 'Processing… · Codex');
  assert.equal(state.toolCount, 2);
});

test('direct CLI activity stays on the remaining tool in either completion order', () => {
  for (const [first, last] of [
    ['a', 'b'],
    ['b', 'a'],
  ]) {
    const codex = createCodexStreamState();
    const command = (type, id) =>
      applyCodexStreamEvent(
        codex,
        JSON.stringify({
          type,
          item: {type: 'command_execution', id, command: 'npm run ' + id},
        }),
      );
    command('item.started', 'a');
    command('item.started', 'b');
    command('item.completed', first);
    assert.equal(directActivity(codex, 'Codex'), 'Running npm run ' + last + ' · Codex');
    command('item.completed', last);
    assert.equal(directActivity(codex, 'Codex'), 'Processing… · Codex');

    const claude = createClaudeStreamState();
    const send = (type, content) =>
      applyClaudeStreamEvent(claude, JSON.stringify({type, message: {content}}));
    send(
      'assistant',
      ['a', 'b'].map((id) => ({type: 'tool_use', id, name: 'Read', input: {file_path: id + '.ts'}})),
    );
    send('user', [{type: 'tool_result', tool_use_id: first}]);
    assert.equal(directActivity(claude, 'Claude'), 'Reading ' + last + '.ts · Claude');
    send('user', [{type: 'tool_result', tool_use_id: last}]);
    assert.equal(directActivity(claude, 'Claude'), 'Processing… · Claude');
  }
});

test('direct CLI status follows structured events without copying panel previews or model text', () => {
  const codex = createCodexStreamState();
  const send = (event) => applyCodexStreamEvent(codex, JSON.stringify(event));
  assert.equal(directActivity(codex, 'Codex'), 'Starting Codex…');
  send({type: 'turn.started'});
  assert.equal(directActivity(codex, 'Codex'), 'Thinking… · Codex');
  const item = {type: 'command_execution', command: 'npm test'};
  send({type: 'item.started', item});
  assert.equal(directActivity(codex, 'Codex'), 'Running npm test · Codex');
  send({type: 'item.completed', item});
  assert.equal(directActivity(codex, 'Codex'), 'Processing… · Codex');
  send({type: 'item.completed', item: {type: 'agent_message', text: '用户原文'}});
  assert.equal(directActivity(codex, 'Codex'), 'Responding… · Codex');
  assert.equal(codex.output, '用户原文');

  const claude = createClaudeStreamState();
  const assistant = (block) =>
    applyClaudeStreamEvent(claude, JSON.stringify({type: 'assistant', message: {content: [block]}}));
  assistant({type: 'thinking', thinking: '检查目录'});
  assert.equal(directActivity(claude, 'Claude Code'), 'Thinking… · Claude Code');
  assert.match(claude.progressText, /检查目录/);
  assistant({type: 'tool_use', name: 'Read', input: {file_path: 'src/app.tsx'}});
  assert.equal(directActivity(claude, 'Claude Code'), 'Reading src/app.tsx · Claude Code');
  assistant({type: 'tool_use', name: 'Bash', input: {command: 'echo token=secret'}});
  assert.doesNotMatch(directActivity(claude, 'Claude Code'), /secret/);
});

test('orchestrator cancels queued progress when a worker rejects before launch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'orch-reject-'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    await rm(dir, {recursive: true, force: true});
  });
  const tools = new Map();
  orchestratorExtension({registerTool: (tool) => tools.set(tool.name, tool)});
  let calls = 0;
  const record = () => {
    calls++;
  };
  const ctx = {cwd: dir, hasUI: true, ui: {setWidget: record}};
  // runCli checks cancellation immediately after queuing its initial progress.
  const signal = {
    get aborted() {
      throw new Error('test rejection');
    },
  };
  await assert.rejects(
    tools.get('orchestrate_agents').execute('reject', {target: 'codex', task: 'test'}, signal, record, ctx),
    /test rejection/,
  );
  const before = calls;
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(calls, before);
});

test('a pending peer update cannot overwrite a synchronous rename', async (t) => {
  const peersDir = await mkdtemp(join(tmpdir(), 'peer-rename-'));
  const peer = new PeerServer({cwd: peersDir, peersDir, name: 'old'}, {});
  t.after(async () => {
    await peer.close();
    await rm(peersDir, {recursive: true, force: true});
  });
  await peer.start();
  peer.update({phase: 'ready'});
  await Promise.resolve(); // Let the queued writer take its snapshot.
  peer.setName('new');
  await peer.metaWriteChain;
  const info = JSON.parse(await readFile(peer.metaPath, 'utf8'));
  assert.equal(info.name, 'new');
  assert.equal(info.phase, 'ready');
});

test('CLI rejects oversized events and drains large traces without losing messages', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'cli-events-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const executable = join(cwd, 'fake-codex');
  await writeFile(
    executable,
    [
      '#!' + process.execPath,
      'const big = process.argv.at(-1) === "overflow";',
      'const text = "x".repeat(big ? 17 * 1024 * 1024 : 128 * 1024);',
      'for (let i = 0; i < (big ? 1 : 8); i++) console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:text+i}}));',
      'console.log(JSON.stringify({type:"turn.completed"}));',
    ].join('\n'),
    {mode: 0o700},
  );
  const options = {cwd, executable, tracePath: join(cwd, 'trace')};
  const overflow = await runCodexCli({...options, task: 'overflow'});
  assert.equal(overflow.status, 'failed');
  assert.match(overflow.error, /单行事件超过/);
  const valid = await runCodexCli({...options, task: 'valid'});
  assert.equal(valid.status, 'done');
  assert.ok(valid.output.endsWith('7'));
  const lines = (await readFile(options.tracePath, 'utf8')).trim().split('\n');
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).message.content[0].text.at(-1)),
    [...'01234567'],
  );
});

test('Direct commands preserve code, apply sandbox on resume, and require a complete Codex turn', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'direct-args-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const executable = join(cwd, 'fake-codex');
  await writeFile(
    executable,
    [
      '#!' + process.execPath,
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'const task = args.at(-1) === "-" ? fs.readFileSync(0, "utf8") : args.at(-1);',
      'fs.writeFileSync("received", JSON.stringify({args, task}));',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"progress"}}));',
      'if (task !== "partial") console.log(JSON.stringify({type:"turn.completed"}));',
    ].join('\n'),
    {mode: 0o700},
  );
  const code = '检查以下代码\n\ndef check():\n    return "a  b"';
  const {cmd, arg} = splitCommand('/CODEX --resume session1 --sandbox read-only ' + code);
  assert.equal(cmd, '/codex');
  const options = {cwd, executable, tracePath: join(cwd, 'trace')};
  assert.equal((await runCodexCli({...options, ...parseDirectWorkerArgs(arg)})).status, 'done');
  const received = JSON.parse(await readFile(join(cwd, 'received'), 'utf8'));
  assert.deepEqual(received.args.slice(0, 4), ['exec', '-s', 'read-only', 'resume']);
  assert.equal(received.task, code);
  const long = code.repeat(4000);
  assert.equal((await runCodexCli({...options, task: long})).status, 'done');
  assert.equal(JSON.parse(await readFile(join(cwd, 'received'), 'utf8')).task, long);
  const partial = await runCodexCli({...options, task: 'partial'});
  assert.equal(partial.status, 'failed');
  assert.match(partial.error, /turn.completed/);
});

test('Bundled Pi persists direct-only sessions, aligns mixed turns and isolates new sessions', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'direct-pi-'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
  t.after(async () => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    await rm(cwd, {recursive: true, force: true});
  });
  const options = {
    cwd,
    executable: resolve('node_modules/.bin/pi'),
    extensions: [resolve('dist/orchestrator-extension.js')],
    env: {HOME: cwd, PI_OFFLINE: '1'},
  };
  const executable = join(cwd, 'fake-codex');
  const workerOutput = '测试'.repeat(5000) + 'worker result';
  await writeFile(
    executable,
    [
      '#!' + process.execPath,
      `console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:${JSON.stringify(workerOutput)}}}));`,
      'console.log(JSON.stringify({type:"turn.completed"}));',
    ].join('\n'),
    {mode: 0o700},
  );
  const first = new Chat(options);
  let session;
  try {
    await first.start();
    assert.equal(first.snapshot().phase, 'ready');
    const result = await first.runDirectWorker('codex', {task: 'first', executable});
    assert.equal(result.status, 'done');
    assert.equal(first.snapshot().notice, undefined);
    session = first.snapshot().state.sessionFile;
    assert.match(await readFile(session, 'utf8'), /pi-chat-direct-worker/);
  } finally {
    await first.close();
  }
  const {SessionManager} = await import('@earendil-works/pi-coding-agent');
  const manager = SessionManager.open(session);
  assert.deepEqual(
    manager
      .getBranch()
      .filter((e) => e.type === 'message')
      .map((e) => e.message.role),
    ['user'],
  );
  manager.appendMessage({role: 'user', content: 'ordinary', timestamp: Date.now()});
  const chat = new Chat({...options, session});
  try {
    await chat.start();
    assert.equal(
      chat.snapshot().items.filter((i) => i.kind === 'assistant' && i.text === workerOutput).length,
      1,
    );
    assert.equal(
      chat.snapshot().items.find((i) => i.kind === 'tool').details.results[0].output,
      workerOutput,
    );
    await chat.runDirectWorker('codex', {task: 'last', executable});
    const checkpoints = rewindCheckpoints(chat.snapshot().items);
    assert.deepEqual(
      checkpoints.map((c) => c.text),
      ['/codex first', 'ordinary', '/codex last'],
    );
    const native = await chat.forkMessages();
    for (const cp of checkpoints) assert.equal(native[cp.turnIndex].text, cp.text);
    assert.equal(await chat.switchSession(), true);
    const failed = await chat.runDirectWorker('claude', {task: 'bad launch', executable: 'invalid\0path'});
    assert.equal(failed.status, 'failed');
    assert.equal(chat.snapshot().phase, 'ready');
    assert.equal(chat.snapshot().asyncSubagents.runs.length, 1);
    assert.equal(chat.snapshot().asyncSubagents.runs[0].label, 'claude');
    assert.equal(await chat.switchSession(session), true);
    assert.ok(await chat.renameSession('项目审查'));
    await chat.refreshSessions();
    await chat.revisit(1, false);
    assert.equal(chat.snapshot().draft?.text, 'ordinary');
    assert.equal(chat.snapshot().state.sessionName, 'fork-项目审查');
    assert.equal(chat.snapshot().sessions.find((s) => s.path === session).title, '项目审查');
    const fork = chat.snapshot().state.sessionFile;
    assert.ok(await chat.forkFromTurn(0));
    assert.equal(chat.snapshot().state.sessionName, 'fork(2)-项目审查');
    assert.ok(await chat.cloneSession());
    assert.equal(chat.snapshot().state.sessionName, 'copy-项目审查');
    assert.ok(await chat.switchSession(fork));
    assert.equal(chat.snapshot().state.sessionName, 'fork-项目审查');
    assert.ok(await chat.renameSession('手动标题'));
    assert.ok(await chat.cloneSession());
    assert.equal(chat.snapshot().state.sessionName, 'copy-手动标题');
    assert.ok(await chat.switchSession(session));
    assert.equal(chat.snapshot().state.sessionName, '项目审查');
  } finally {
    await chat.close();
  }
  const withoutExtension = new Chat({...options, extensions: []});
  try {
    await withoutExtension.start();
    await withoutExtension.runDirectWorker('codex', {task: 'local', executable});
    assert.match(withoutExtension.snapshot().notice.text, /未加载直连记录扩展/);
    assert.deepEqual(await withoutExtension.forkMessages(), []);
  } finally {
    await withoutExtension.close();
  }
});

test('Stale metadata cannot delete regular files inside or outside the peer directory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-clean-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const root = join(dir, 'peers');
  await mkdir(root);
  for (const [id, socketPath] of [
    ['outside', join(dir, 'keep')],
    ['inside', join(root, 'inside.sock')],
  ]) {
    await writeFile(socketPath, 'keep');
    const meta = join(root, id + '.json');
    await writeFile(meta, JSON.stringify({id, socketPath, pid: 999999}));
    await listPeers({peersDir: root});
    assert.equal(await readFile(socketPath, 'utf8'), 'keep');
    await assert.rejects(readFile(meta), {code: 'ENOENT'});
  }
});

test('Peer shutdown closes incomplete connections immediately', {timeout: 3000}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-close-'));
  const chat = new Chat({cwd: dir, executable: 'pi'});
  const peer = createChatPeerServer(chat, {confirm: false, cwd: dir, peersDir: dir});
  t.after(async () => {
    await peer.dispose();
    await rm(dir, {recursive: true, force: true});
  });
  await peer.server.start();
  const socket = createConnection(peer.server.socketPath);
  await once(socket, 'connect');
  // Linux can reset the stream when the server closes with unread input.
  const closed = new Promise((resolve, reject) => {
    socket.once('close', resolve);
    socket.on('error', (error) => {
      if (error.code !== 'ECONNRESET') reject(error);
    });
  });
  socket.write('{');
  await peer.dispose();
  await closed;
});

test('Claude signal exits and incomplete streams fail even without a result error', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-exit-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  for (const [name, body, expected] of [
    ['killed', 'kill -TERM $$', /SIGTERM/],
    ['incomplete', 'exit 0', /result/],
  ]) {
    const executable = join(cwd, name);
    await writeFile(executable, '#!/bin/sh\n' + body + '\n', {mode: 0o700});
    const result = await runClaudeCli({cwd, executable, task: 'test', tracePath: join(cwd, 'trace')});
    assert.equal(result.status, 'failed');
    assert.notEqual(result.exitCode, 0);
    assert.match(result.error, expected);
  }
});

test('Parallel panel matches live widget children before final results arrive', () => {
  const tracker = new OrchestratorWidgetTracker();
  tracker.startRun('batch', 'workers', [
    {id: 'batch-0', agent: 'claude', kind: 'claude'},
    {id: 'batch-1', agent: 'peer · coder', kind: 'peer'},
  ]);
  tracker.updateChild('batch', 'batch-0', {model: 'sonnet', turnCount: 3, currentTool: 'Read file'});
  tracker.updateChild('batch', 'batch-1', {state: 'completed', progressText: 'done'});
  const tasks = [
    {target: 'claude', task: 'review'},
    {target: 'peer', peer: 'coder', task: 'write'},
  ];
  const {runs} = indexSubagents(
    [
      {
        kind: 'tool',
        id: 'batch',
        name: 'orchestrate_agents',
        args: {tasks},
        status: 'running',
        output: '',
        details: {mode: 'parallel', progress: 'Read file'},
      },
    ],
    parseAsyncWidgetSnapshot(tracker.widgetLines()),
  );
  assert.equal(runs.length, 1);
  const [first, second] = runs[0].agents;
  assert.equal(first.model, 'sonnet');
  assert.equal(first.turns, 3);
  assert.equal(first.activities[0].label, 'Read file');
  assert.equal(second.name, 'peer · coder');
  assert.equal(second.status, 'done');
});

test('Claude Code CLI runner streams live events, writes trace, and renders in SubagentPanel', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-claude-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent-home');
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  const fakeClaude = join(dir, 'fake-claude');
  await writeFile(
    fakeClaude,
    [
      '#!' + process.execPath,
      'const out = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'out({type: "system", subtype: "init", session_id: "cl-sess-42", model: "claude-sonnet-4-6"});',
      'out({type: "assistant", session_id: "cl-sess-42", message: {model: "claude-sonnet-4-6", usage: {input_tokens: 1200, output_tokens: 300}, content: [{type: "thinking", thinking: "Inspecting app.tsx layout"}, {type: "tool_use", id: "tu-1", name: "Read", input: {file_path: "src/app.tsx"}}]}});',
      'out({type: "user", session_id: "cl-sess-42", message: {content: [{type: "tool_result", tool_use_id: "tu-1", content: "ok", is_error: false}]}});',
      'out({type: "assistant", session_id: "cl-sess-42", message: {model: "claude-sonnet-4-6", usage: {input_tokens: 800, output_tokens: 250}, content: [{type: "text", text: "已完成分析：所有检查通过。"}]}});',
      'out({type: "result", subtype: "success", session_id: "cl-sess-42", is_error: false, num_turns: 2, total_cost_usd: 0.0125, usage: {input_tokens: 2000, output_tokens: 550, cache_read_input_tokens: 400}, result: "已完成分析：所有检查通过。"});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const progressTools = [];
  const res = await runClaudeCli({
    task: '检查 src/app.tsx',
    cwd: dir,
    name: 'reviewer',
    executable: fakeClaude,
    onProgress: (st) => {
      if (st.currentTool) progressTools.push(st.currentTool);
    },
  });

  assert.equal(res.status, 'done');
  assert.equal(res.agent, 'claude · reviewer');
  assert.equal(res.claudeSessionId, 'cl-sess-42');
  assert.equal(res.model, 'claude-sonnet-4-6');
  assert.equal(res.output, '已完成分析：所有检查通过。');
  assert.equal(res.usage?.input, 2000);
  assert.equal(res.usage?.output, 550);
  assert.equal(res.usage?.cost, 0.0125);
  assert.ok(progressTools.some((tool) => tool.includes('Read src/app.tsx')));
  assert.ok(res.sessionFile);

  // SubagentPanel trace viewer reads Claude's JSONL trace seamlessly.
  const traceLines = await readSubagentTrace({
    id: res.runId,
    toolId: 't1',
    name: res.agent,
    task: res.task,
    status: 'done',
    activities: [],
    output: res.output,
    sessionFile: res.sessionFile,
  });
  const traceText = traceLines.map((l) => l.label).join('\n');
  assert.ok(traceText.includes('Inspecting app.tsx layout'));
  assert.ok(traceText.includes('Read'));

  // Live widget snapshot feeds directly into indexSubagents -> SubagentPanel without duplicating runs.
  const tracker = new OrchestratorWidgetTracker();
  tracker.startRun('tc-1', 'claude · reviewer', [
    {id: res.runId, agent: 'claude · reviewer', kind: 'claude', model: 'claude-sonnet-4-6'},
  ]);
  tracker.updateChild('tc-1', res.runId, {
    state: 'running',
    currentTool: 'Read src/app.tsx',
    progressText: 'Read src/app.tsx',
    turnCount: 1,
    toolCount: 1,
  });
  const parsedSnap = parseAsyncWidgetSnapshot(tracker.widgetLines());
  assert.ok(parsedSnap);
  const details = buildOrchestrationDetails([res]);
  const indexed = indexSubagents(
    [
      {
        kind: 'tool',
        id: 'tc-1',
        name: 'orchestrate_agents',
        args: {target: 'claude', name: 'reviewer', task: '检查'},
        status: 'running',
        output: '',
        details,
      },
    ],
    parsedSnap,
  );
  assert.equal(indexed.runs.length, 1);
  assert.equal(isOrchestratedPanelRun(indexed.runs[0]), true);

  const metrics = subagentPanelLayout(indexed.runs[0], 88, 12);
  const rendered = cleanText(
    renderToString(
      createElement(SubagentPanel, {
        run: indexed.runs[0],
        runIndex: 0,
        runCount: 1,
        width: 88,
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
      }),
      {columns: 88},
    ),
  );
  assert.ok(rendered.includes('claude'));
  assert.ok(rendered.includes('reviewer'));
});

test('Dual pi-chat Peer Bus supports Unix socket discovery, live prompt/wait, handoff, and stale pruning', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-peers-'));
  const peersRoot = join(dir, 'peers');
  await mkdir(peersRoot, {recursive: true});
  t.after(() => rm(dir, {recursive: true, force: true}));

  // Plant a dead PID peer file to verify automatic stale cleanup.
  await writeFile(
    join(peersRoot, 'dead-peer.json'),
    JSON.stringify({
      id: 'dead-peer',
      name: 'ghost',
      pid: 999999,
      cwd: dir,
      socketPath: join(peersRoot, 'dead-peer.sock'),
      phase: 'ready',
      startedAt: 1,
      updatedAt: 1,
    }),
  );

  const fakePi = join(dir, 'fake-pi-peer');
  await writeFile(
    fakePi,
    [
      '#!' + process.execPath,
      'let state = {sessionId: "s-" + process.pid, model: {provider: "anthropic", id: "claude-sonnet", name: "Sonnet"}, thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0};',
      'let entries = [];',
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
      '    else if (cmd.type === "get_entries") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {entries, leafId: null}});',
      '    else if (cmd.type === "get_session_stats") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}});',
      '    else if (cmd.type === "get_commands") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {commands: []}});',
      '    else if (cmd.type === "get_available_models") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {models: []}});',
      '    else if (cmd.type === "clear_queue") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {steering: [], followUp: []}});',
      '    else if (cmd.type === "abort_bash") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {}});',
      '    else if (cmd.type === "prompt" && cmd.message.endsWith("REJECT")) send({id: cmd.id, type: "response", command: cmd.type, success: false, error: "rejected"});',
      '    else if (cmd.type === "prompt") {',
      '      send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {disposition: "started"}});',
      '      const userMsg = {role: "user", content: [{type: "text", text: cmd.message}], timestamp: Date.now()};',
      '      const replyText = "PEER_ACK: " + cmd.message.split("\\n").at(-1);',
      '      const asstMsg = {role: "assistant", content: [{type: "text", text: replyText}], timestamp: Date.now()};',
      '      entries.push({id: "e" + entries.length, type: "message", message: userMsg});',
      '      entries.push({id: "e" + entries.length, type: "message", message: asstMsg});',
      '      send({type: "agent_start"});',
      '      send({type: "message_start", message: userMsg});',
      '      send({type: "message_end", message: userMsg});',
      '      send({type: "message_start", message: {role: "assistant", content: []}});',
      '      send({type: "message_update", assistantMessageEvent: {type: "text_delta", contentIndex: 0, delta: replyText}});',
      '      send({type: "message_end", message: asstMsg});',
      '      send({type: "agent_end", messages: [userMsg, asstMsg]});',
      '    }',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const chatA = new Chat({cwd: dir, executable: fakePi});
  const chatB = new Chat({cwd: dir, executable: fakePi});
  const incomingB = [];
  const peerA = createChatPeerServer(chatA, {
    confirm: false,
    id: 'peer-a',
    name: 'architect',
    cwd: dir,
    peersDir: peersRoot,
  });
  const peerB = createChatPeerServer(chatB, {
    confirm: false,
    id: 'peer-b',
    name: 'coder',
    cwd: dir,
    peersDir: peersRoot,
    onIncoming: (note) => incomingB.push(note),
  });
  t.after(async () => {
    await peerA.dispose();
    await peerB.dispose();
    await chatA.close();
    await chatB.close();
  });

  await Promise.all([chatA.start(), chatB.start(), peerA.server.start(), peerB.server.start()]);

  // Peer A discovers Peer B and stale ghost peer is pruned.
  const discovered = await listPeers({peersDir: peersRoot, excludeId: 'peer-a', verifySocket: true});
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].name, 'coder');
  assert.equal(discovered[0].phase, 'ready');
  assert.equal((await findPeer('@coder', {peersDir: peersRoot, excludeId: 'peer-a'}))?.id, 'peer-b');

  // Peer A delegates a task to Peer B via runPeerTask (wait=true) and receives Peer B's live reply.
  const result = await runPeerTask({
    peerRef: '@coder',
    task: '实现单元测试',
    fromName: 'architect',
    excludePeerId: 'peer-a',
    peersDir: peersRoot,
    wait: true,
    timeoutMs: 10_000,
  });
  assert.equal(result.status, 'done');
  assert.equal(result.agent, 'peer · coder');
  assert.ok(result.output.includes('PEER_ACK: 实现单元测试'));
  assert.ok(incomingB.some((note) => note.includes('@architect')));

  for (const wait of [true, false]) {
    const rejected = await callPeer(peerB.server.socketPath, {type: 'prompt', message: 'REJECT', wait});
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /rejected/);
    assert.equal(rejected.reply, undefined);
    assert.equal(chatB.snapshot().draft, undefined);
  }

  peerA.server.setName('coder-web');
  await assert.rejects(findPeer('cod', {peersDir: peersRoot}), /不唯一/);
  peerA.server.setName('coder');
  const ambiguous = await runPeerTask({peerRef: 'coder', task: 'do not send', peersDir: peersRoot});
  assert.equal(ambiguous.status, 'failed');
  assert.match(ambiguous.error, /不唯一/);
  assert.equal((await findPeer('peer-b', {peersDir: peersRoot})).id, 'peer-b');

  // Peer A hands off context to Peer B with autoSend=false -> Peer B's composer draft is prefilled.
  const handoffRes = await callPeer(peerB.server.socketPath, {
    type: 'handoff',
    summary: '已完成架构设计，涉及 src/peer-bus.ts',
    goal: '继续写集成测试',
    from: 'architect',
    autoSend: false,
  });
  assert.equal(handoffRes.ok, true);
  assert.ok(chatB.snapshot().draft?.text.includes('已完成架构设计'));
  assert.ok(chatB.snapshot().draft?.text.includes('继续写集成测试'));
  const existing = chatB.snapshot().draft;
  peerB.server.isComposerBusy = () => true;
  const conflict = await callPeer(peerB.server.socketPath, {
    type: 'handoff',
    summary: 'another',
    autoSend: false,
  });
  assert.equal(conflict.ok, false);
  assert.equal(chatB.snapshot().draft, existing);
});

test('Orchestrator extension registers unified tools and buildHandoffPacket summarizes context', () => {
  assert.ok(BUILTIN_COMMANDS.has('/peers') && BUSY_SAFE_COMMANDS.has('/peers'));
  assert.ok(BUILTIN_COMMANDS.has('/peer') && BUSY_SAFE_COMMANDS.has('/peer'));
  assert.ok(
    BUILTIN_COMMANDS.has('/peer-to-peer') &&
      !BUILTIN_COMMANDS.has('/handoff') &&
      BUILTIN_COMMANDS.has('/claude') &&
      BUILTIN_COMMANDS.has('/codex'),
  );

  const registered = [];
  orchestratorExtension(
    /** @type {any} */ ({
      registerTool: (def) => registered.push(def.name),
    }),
  );
  assert.deepEqual(registered.sort(), [
    'handoff_to_peer',
    'list_peers',
    'message_peer',
    'orchestrate_agents',
  ]);

  const packet = buildHandoffPacket(
    [
      {kind: 'user', id: 'u1', text: '优化子代理面板'},
      {
        kind: 'tool',
        id: 't1',
        name: 'edit',
        args: {path: 'src/subagent-panel.tsx'},
        status: 'done',
        output: 'ok',
      },
      {kind: 'assistant', id: 'a1', text: '- [x] 完成面板\n- [ ] 补单测\n\n面板渲染已就绪。'},
    ],
    /** @type {any} */ ({
      phase: 'ready',
      branch: {name: 'main'},
      git: {dirty: true},
      state: {model: {id: 'sonnet', name: 'Sonnet'}},
    }),
    '/repo/demo',
    '补齐回归测试',
    'architect',
  );
  assert.ok(packet.includes('来自 @architect'));
  assert.ok(packet.includes('src/subagent-panel.tsx'));
  assert.ok(packet.includes('补齐回归测试'));
  assert.ok(packet.includes('当前任务清单 (1/2)'));
});

test('Peer Bus & Orchestrator regression: no delta disk churn, abortable peer tasks, aborted turns, live peer rename, no duplicate handoff headers, bounded tracker, isListening', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-reg-'));
  const peersRoot = join(dir, 'peers');
  await mkdir(peersRoot, {recursive: true});
  const oldPeerId = process.env.PI_CHAT_PEER_ID;
  const oldPeerName = process.env.PI_CHAT_PEER_NAME;
  const oldPeersDir = process.env.PI_CHAT_PEERS_DIR;
  t.after(async () => {
    if (oldPeerId === undefined) delete process.env.PI_CHAT_PEER_ID;
    else process.env.PI_CHAT_PEER_ID = oldPeerId;
    if (oldPeerName === undefined) delete process.env.PI_CHAT_PEER_NAME;
    else process.env.PI_CHAT_PEER_NAME = oldPeerName;
    if (oldPeersDir === undefined) delete process.env.PI_CHAT_PEERS_DIR;
    else process.env.PI_CHAT_PEERS_DIR = oldPeersDir;
    await rm(dir, {recursive: true, force: true});
  });

  // Fake pi that supports slow/abortable prompts and multi-chunk text streaming.
  const fakePi = join(dir, 'fake-pi-reg');
  await writeFile(
    fakePi,
    [
      '#!' + process.execPath,
      'let state = {sessionId: "s-reg", model: {provider: "anthropic", id: "sonnet", name: "Sonnet"}, thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0};',
      'let entries = [];',
      'let buf = "";',
      'let activeTimer = null;',
      'let currentUser = null;',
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
      '    else if (cmd.type === "get_entries") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {entries, leafId: null}});',
      '    else if (cmd.type === "get_session_stats") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}});',
      '    else if (cmd.type === "get_commands") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {commands: []}});',
      '    else if (cmd.type === "get_available_models") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {models: []}});',
      '    else if (cmd.type === "clear_queue") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {steering: [], followUp: []}});',
      '    else if (cmd.type === "abort_bash") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {}});',
      '    else if (cmd.type === "abort") {',
      '      if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }',
      '      send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {}});',
      '      send({type: "agent_end", messages: currentUser ? [currentUser] : []});',
      '    }',
      '    else if (cmd.type === "prompt") {',
      '      send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {disposition: "started"}});',
      '      const userMsg = {role: "user", content: [{type: "text", text: cmd.message}], timestamp: Date.now()};',
      '      currentUser = userMsg;',
      '      send({type: "agent_start"});',
      '      send({type: "message_start", message: userMsg});',
      '      send({type: "message_end", message: userMsg});',
      '      send({type: "message_start", message: {role: "assistant", content: []}});',
      '      if (cmd.message.includes("SLOW_TASK")) {',
      '        send({type: "message_update", assistantMessageEvent: {type: "text_delta", contentIndex: 0, delta: "chunk1"}});',
      '        activeTimer = setTimeout(() => {',
      '          const asstMsg = {role: "assistant", content: [{type: "text", text: "chunk1-done"}], timestamp: Date.now()};',
      '          send({type: "message_end", message: asstMsg});',
      '          send({type: "agent_end", messages: [userMsg, asstMsg]});',
      '        }, 5000);',
      '      } else {',
      '        let i = 0;',
      '        const pump = () => {',
      '          i += 1;',
      '          send({type: "message_update", assistantMessageEvent: {type: "text_delta", contentIndex: 0, delta: "d" + i + " "}});',
      '          if (i < 4) { activeTimer = setTimeout(pump, 15); return; }',
      '          const asstMsg = {role: "assistant", content: [{type: "text", text: "d1 d2 d3 d4 "}], timestamp: Date.now()};',
      '          send({type: "message_end", message: asstMsg});',
      '          send({type: "agent_end", messages: [userMsg, asstMsg]});',
      '        };',
      '        activeTimer = setTimeout(pump, 15);',
      '      }',
      '    }',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const chat = new Chat({cwd: dir, executable: fakePi});
  const peer = createChatPeerServer(chat, {
    confirm: false,
    id: 'peer-reg',
    name: 'worker',
    cwd: dir,
    peersDir: peersRoot,
  });
  t.after(async () => {
    await peer.dispose();
    await chat.close();
  });

  // 1. PeerServer.isListening() accurately tracks lifecycle.
  assert.equal(peer.server.isListening(), false);
  await Promise.all([chat.start(), peer.server.start()]);
  assert.equal(peer.server.isListening(), true);

  // 2. syncFromSnapshot does NOT call server.update during streaming text deltas when metadata is unchanged.
  let updateCallsDuringStream = 0;
  const origUpdate = peer.server.update.bind(peer.server);
  peer.server.update = (patch) => {
    updateCallsDuringStream += 1;
    return origUpdate(patch);
  };
  const streamRes = await runPeerTask({
    peerRef: '@worker',
    task: 'STREAM_DELTAS',
    peersDir: peersRoot,
    wait: true,
    timeoutMs: 5000,
  });
  peer.server.update = origUpdate;
  assert.equal(streamRes.status, 'done');
  // Only phase transitions (ready -> working -> ready) should trigger update, NOT the 4 text deltas.
  assert.ok(updateCallsDuringStream <= 2, `expected <=2 metadata updates, got ${updateCallsDuringStream}`);

  await t.test('wait:false reports delivery while the peer is still working', async () => {
    process.env.PI_CHAT_PEER_ID = 'sender';
    process.env.PI_CHAT_PEERS_DIR = peersRoot;
    const tools = new Map();
    orchestratorExtension({registerTool: (tool) => tools.set(tool.name, tool)});
    let snapshot;
    const ctx = {
      cwd: dir,
      hasUI: true,
      ui: {
        setWidget: (_, lines) => {
          snapshot = parseAsyncWidgetSnapshot(lines);
        },
      },
    };
    for (const [name, args] of [
      ['orchestrate_agents', {target: 'peer', peer: '@worker', task: 'SLOW_TASK', wait: false}],
      ['message_peer', {peer: '@worker', message: 'SLOW_TASK', wait: false}],
    ]) {
      const id = 'async-' + name;
      const {details, content} = await tools.get(name).execute(id, args, undefined, undefined, ctx);
      assert.equal(chat.snapshot().phase, 'working');
      assert.equal(details.results[0].status, 'delivered');
      assert.match(content[0].text, /已投递/);
      const batch = snapshot.runs.find((r) => r.id === id);
      assert.equal(batch.state, 'delivered');
      assert.equal(batch.children[0].state, 'delivered');
      assert.match(batch.children[0].progressText, /已投递/);
      const item = {kind: 'tool', id, name, args, status: 'done', output: '', details};
      for (const widget of [snapshot, undefined]) {
        const run = indexSubagents([item], widget).runs.find((r) => r.toolIds.includes(id));
        assert.equal(run.status, 'delivered');
        assert.equal(runCounts(run).done, 0);
        assert.equal(runCounts(run).delivered, 1);
        assert.match(formatRunSummary(run), /已投递/);
        if (widget) {
          const panel = cleanText(
            renderToString(
              createElement(SubagentPanel, {
                run,
                runIndex: 0,
                runCount: 1,
                width: 88,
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
              }),
              {columns: 88},
            ),
          );
          assert.match(panel, /0\/1 agents · 1 已投递/);
          assert.doesNotMatch(panel, /✓/);
        }
      }
      await chat.stop();
    }
    const sync = await tools
      .get('orchestrate_agents')
      .execute('sync', {target: 'peer', peer: '@worker', task: 'STREAM_DELTAS'}, undefined, undefined, ctx);
    assert.equal(sync.details.results[0].status, 'done');
    assert.equal(snapshot.runs.at(-1).state, 'completed');
  });

  // 3. callPeer & runPeerTask honor AbortSignal immediately and return status='stopped'.
  const ac = new AbortController();
  const slowPromise = runPeerTask({
    peerRef: '@worker',
    task: 'SLOW_TASK',
    peersDir: peersRoot,
    wait: true,
    timeoutMs: 10_000,
    signal: ac.signal,
    onPeerResolved: () => {
      setTimeout(() => ac.abort(), 50);
    },
  });
  const abortedRes = await slowPromise;
  assert.equal(abortedRes.status, 'stopped');
  assert.equal(abortedRes.exitCode, 130);
  await assert.rejects(callPeer(peer.server.socketPath, {type: 'ping'}, 5000, ac.signal), (err) =>
    isAbortError(err),
  );

  // Cleanly abort the peer's slow turn so chat returns to ready, and verify aborted turn returns ok=false.
  await chat.stop();
  const abortTurnPromise = callPeer(peer.server.socketPath, {
    type: 'prompt',
    message: 'SLOW_TASK',
    wait: true,
    timeoutMs: 10_000,
  });
  await new Promise((r) => setTimeout(r, 80));
  await chat.stop();
  const abortTurnRes = await abortTurnPromise;
  assert.equal(abortTurnRes.ok, false);
  assert.ok(abortTurnRes.error?.includes('中断'));

  // 4. onHandoff does NOT duplicate [任务交接 or ## 下一步目标 when passed buildHandoffPacket output.
  const packet = buildHandoffPacket([], chat.snapshot(), dir, '完成回归校验', 'lead');
  const handoffRes = await callPeer(peer.server.socketPath, {
    type: 'handoff',
    summary: packet,
    goal: '完成回归校验',
    from: 'lead',
    autoSend: false,
  });
  assert.equal(handoffRes.ok, true);
  const draftText = chat.snapshot().draft?.text ?? '';
  assert.equal(draftText.match(/\[任务交接/g)?.length, 1);
  assert.equal(draftText.match(/## 下一步目标/g)?.length, 1);

  // 5. Extension reads live peer rename from metadata file without reloading.
  process.env.PI_CHAT_PEER_ID = 'peer-reg';
  process.env.PI_CHAT_PEER_NAME = 'worker';
  process.env.PI_CHAT_PEERS_DIR = peersRoot;
  peer.server.setName('reviewer-live');
  const tools = new Map();
  orchestratorExtension(
    /** @type {any} */ ({
      registerTool: (def) => tools.set(def.name, def),
    }),
  );
  const listRes = await tools
    .get('list_peers')
    .execute('tc-list', {}, undefined, undefined, {cwd: dir, hasUI: false});
  assert.equal(listRes.details.selfName, 'reviewer-live');

  // 6. OrchestratorWidgetTracker bounds stored runs to 12.
  const tracker = new OrchestratorWidgetTracker();
  for (let i = 0; i < 20; i++) {
    tracker.startRun(`r-${i}`, `run-${i}`, [{id: `c-${i}`, agent: 'claude', kind: 'claude'}]);
  }
  assert.equal(tracker.runCount, 12);

  // 7. isListening() becomes false after dispose/close.
  await peer.dispose();
  assert.equal(peer.server.isListening(), false);
});

test('mixed batches count only finished workers and preserve failures', () => {
  const tracker = new OrchestratorWidgetTracker();
  tracker.startRun('batch', 'mixed', [
    {id: 'writer', kind: 'peer', agent: 'writer'},
    {id: 'other', kind: 'peer', agent: 'other'},
  ]);
  tracker.updateChild('batch', 'writer', {state: 'delivered'});
  for (const state of ['completed', 'failed']) {
    tracker.updateChild('batch', 'other', {state});
    tracker.finishRun('batch', state === 'failed');
    const snapshot = tracker.snapshot();
    const expected = state === 'failed' ? 'failed' : 'delivered';
    assert.equal(snapshot.runs[0].state, expected);
    const run = indexSubagents([], snapshot).runs[0];
    assert.equal(run.status, expected);
    assert.equal(runCounts(run).delivered, 1);
    assert.equal(runCounts(run).done, state === 'completed' ? 1 : 0);
  }
});

test('Inline @ mention surfaces online peers (idle & working) above files, handles duplicate names, and isolates /peer-to-peer @', () => {
  const peers = [
    {
      id: 'p1',
      name: 'coder',
      pid: 101,
      cwd: '/repo/app',
      socketPath: '/tmp/p1.sock',
      phase: 'working',
      branch: 'feat/bus',
      model: 'Sonnet',
      startedAt: 1,
      updatedAt: 20,
    },
    {
      id: 'p2',
      name: 'reviewer',
      pid: 102,
      cwd: '/repo/app',
      socketPath: '/tmp/p2.sock',
      phase: 'ready',
      branch: 'main',
      model: 'Opus',
      startedAt: 1,
      updatedAt: 10,
    },
  ];
  const files = ['src/coder-helper.ts', 'src/app.tsx'];

  // Normal chat (方式 C): online peers -> built-in CLI workers (@claude/@codex) -> workspace files.
  assert.equal(isPeerOnlyMentionContext('请让 @', 3), false);
  const mixed = buildMentionCandidates(peers, files, '', false);
  assert.equal(mixed.length, 7);
  assert.equal(mixed[0].kind, 'peer');
  assert.equal(mixed[0].value, 'coder');
  assert.equal(mixed[0].item.badge, '窗口·运行中');
  assert.equal(mixed[1].kind, 'peer');
  assert.equal(mixed[1].value, 'reviewer');
  assert.equal(mixed[1].item.badge, '窗口·空闲');
  assert.deepEqual(
    mixed.slice(2, 5).map((item) => item.value),
    ['pi', 'claude', 'codex'],
  );
  assert.ok(mixed.slice(2, 5).every((item) => item.kind === 'worker'));
  assert.equal(mixed[5].kind, 'file');
  assert.equal(mixed[5].item.badge, '文件');
  const reserved = buildMentionCandidates([{...peers[0], name: 'pi'}], [], 'pi', false);
  assert.deepEqual(
    reserved.map((item) => item.value),
    ['pi', 'p1'],
  );

  // Filtering by query narrows peers, CLI workers, and files cleanly.
  const filtered = buildMentionCandidates(peers, ['src/coder-helper.ts'], 'cod', false);
  assert.deepEqual(
    filtered.map((c) => `${c.kind}:${c.value}`),
    ['peer:coder', 'worker:codex', 'file:src/coder-helper.ts'],
  );

  // /peer-to-peer @ context shows ONLY online peers, never workspace files.
  assert.equal(isPeerOnlyMentionContext('/peer-to-peer @co', 14), true);
  const peerOnly = buildMentionCandidates(peers, files, '', true);
  assert.equal(peerOnly.length, 2);
  assert.ok(peerOnly.every((c) => c.kind === 'peer'));

  // Duplicate peer names fall back to unambiguous peer.id insertion token.
  const dupPeers = [
    {
      id: 'p10',
      name: 'rex-pi-chat',
      pid: 201,
      cwd: '/repo/rex-pi-chat',
      socketPath: '/tmp/p10.sock',
      phase: 'working',
      startedAt: 1,
      updatedAt: 30,
    },
    {
      id: 'p11',
      name: 'rex-pi-chat',
      pid: 202,
      cwd: '/repo/rex-pi-chat',
      socketPath: '/tmp/p11.sock',
      phase: 'ready',
      startedAt: 1,
      updatedAt: 20,
    },
  ];
  const dupCandidates = buildMentionCandidates(dupPeers, [], '', true);
  assert.deepEqual(
    dupCandidates.map((c) => c.value),
    ['p10', 'p11'],
  );
  assert.ok(dupCandidates[0].item.command.includes('(p10)'));
});

test('Codex CLI runner streams JSONL events, writes trace, parses direct flags, and runs directly via Chat.runDirectWorker', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-codex-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent-home');
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  // 1. parseDirectWorkerArgs extracts leading flags while preserving flags inside the task prompt.
  assert.deepEqual(
    parseDirectWorkerArgs('--model o3 --sandbox read-only -w feat-cx --resume thr-9 修复 --help 报错'),
    {model: 'o3', sandbox: 'read-only', worktree: 'feat-cx', resumeId: 'thr-9', task: '修复 --help 报错'},
  );
  assert.deepEqual(parseDirectWorkerArgs('-- --weird-leading-dash 任务'), {
    task: '--weird-leading-dash 任务',
  });

  // 2. Fake Codex CLI emitting authentic `codex exec --json` events.
  const fakeCodex = join(dir, 'fake-codex');
  await writeFile(
    fakeCodex,
    [
      '#!' + process.execPath,
      'const out = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'const args = process.argv.slice(2);',
      'const isSlow = args.some(a => a.includes("SLOW_CODEX"));',
      'out({type: "thread.started", thread_id: "thr-codex-77"});',
      'out({type: "turn.started"});',
      'out({type: "item.completed", item: {id: "i1", type: "reasoning", text: "Checking peer-bus tests"}});',
      'out({type: "item.started", item: {id: "i2", type: "command_execution", command: "npm test", status: "in_progress"}});',
      'if (isSlow) { setTimeout(() => process.exit(0), 10000); } else {',
      '  out({type: "item.completed", item: {id: "i2", type: "command_execution", command: "npm test", aggregated_output: "130 passed", exit_code: 0, status: "completed"}});',
      '  out({type: "item.completed", item: {id: "i3", type: "file_change", changes: [{path: "src/peer-bus.ts", kind: "update"}], status: "completed"}});',
      '  out({type: "item.completed", item: {id: "i4", type: "agent_message", text: "Codex 已完成检查并更新 src/peer-bus.ts。", phase: "final_answer"}});',
      '  out({type: "turn.completed", usage: {input_tokens: 3000, cached_input_tokens: 500, output_tokens: 120}});',
      '}',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const progressTools = [];
  const res = await runCodexCli({
    task: '检查 src/peer-bus.ts',
    cwd: dir,
    name: 'auditor',
    model: 'o3',
    sandbox: 'read-only',
    executable: fakeCodex,
    onProgress: (st) => {
      if (st.currentTool) progressTools.push(st.currentTool);
    },
  });
  assert.equal(res.status, 'done');
  assert.equal(res.target, 'codex');
  assert.equal(res.agent, 'codex · auditor');
  assert.equal(res.codexSessionId, 'thr-codex-77');
  assert.equal(res.model, 'o3');
  assert.equal(res.output, 'Codex 已完成检查并更新 src/peer-bus.ts。');
  assert.equal(res.usage?.input, 3000);
  assert.equal(res.usage?.cacheRead, 500);
  assert.equal(res.usage?.output, 120);
  assert.ok(progressTools.some((tool) => tool.includes('Bash npm test')));

  // Trace viewer reads Codex JSONL trace cleanly, and single Codex run opens SubagentPanel.
  const traceLines = await readSubagentTrace({
    id: res.runId,
    toolId: 't-cx',
    name: res.agent,
    task: res.task,
    status: 'done',
    activities: [],
    output: res.output,
    sessionFile: res.sessionFile,
  });
  const traceText = traceLines.map((l) => l.label).join('\n');
  assert.ok(traceText.includes('Checking peer-bus tests'));
  assert.ok(traceText.includes('Bash'));
  assert.ok(traceText.includes('Edit'));

  const indexed = indexSubagents([
    {
      kind: 'tool',
      id: 'tc-cx',
      name: 'orchestrate_agents',
      args: {target: 'codex', name: 'auditor', task: '检查'},
      status: 'done',
      output: res.output,
      details: buildOrchestrationDetails([res]),
    },
  ]);
  assert.equal(indexed.runs.length, 1);
  assert.equal(isOrchestratedPanelRun(indexed.runs[0]), true);

  // 3. Direct Chat.runDirectWorker skips main LLM, silently calls /__orch_record, and supports instant chat.stop().
  const fakePi = join(dir, 'fake-pi-direct');
  const recordedPrompts = join(dir, 'prompts.log');
  await writeFile(
    fakePi,
    [
      '#!' + process.execPath,
      'const fs = require("node:fs");',
      'const logPath = ' + JSON.stringify(recordedPrompts) + ';',
      'const state = {sessionId: "s-dir", model: {provider: "anthropic", id: "sonnet", name: "Sonnet"}, thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0};',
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
      '    else if (cmd.type === "get_commands") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {commands: [{name: "__orch_record", description: "internal", source: "extension"}]}});',
      '    else if (cmd.type === "get_available_models") send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {models: []}});',
      '    else if (cmd.type === "prompt") {',
      '      fs.appendFileSync(logPath, cmd.message + "\\n");',
      '      send({id: cmd.id, type: "response", command: cmd.type, success: true, data: {disposition: "handled"}});',
      '    }',
      '  }',
      '});',
    ].join('\n') + '\n',
    {mode: 0o700},
  );

  const chat = new Chat({cwd: dir, executable: fakePi});
  t.after(() => chat.close());
  await chat.start();

  const directRes = await chat.runDirectWorker('codex', {
    task: '快速核对 src/peer-bus.ts',
    rawCommand: '/codex 快速核对 src/peer-bus.ts',
    executable: fakeCodex,
  });
  assert.equal(directRes?.status, 'done');
  assert.equal(chat.snapshot().phase, 'ready');
  assert.ok(chat.snapshot().items.some((i) => i.kind === 'assistant' && i.text.includes('Codex 已完成检查')));
  assert.ok(chat.snapshot().asyncSubagents?.runs.length === 1);

  // A fake "handled" response without a corresponding session entry must surface a warning.
  assert.match(chat.snapshot().notice.text, /未确认保存/);
  assert.equal(rewindCheckpoints(chat.snapshot().items).length, 0);
  const logged = await readFile(recordedPrompts, 'utf8');
  assert.ok(logged.startsWith('/__orch_record '));

  // Verify instant abort via chat.stop() on a slow direct worker.
  const slowPromise = chat.runDirectWorker('codex', {
    task: 'SLOW_CODEX',
    rawCommand: '/codex SLOW_CODEX',
    executable: fakeCodex,
  });
  assert.equal(chat.snapshot().canGuide, false);
  await new Promise((r) => setTimeout(r, 120));
  await chat.stop();
  const stoppedRes = await slowPromise;
  assert.equal(stoppedRes?.status, 'stopped');
  assert.equal(chat.snapshot().phase, 'ready');

  // Verify Transcript replays persisted pi-chat-direct-worker custom_message on reload without duplicating live items.
  const tr = new Transcript();
  const details = {
    toolId: 'direct-codex-replay-1',
    command: '/codex 核对测试',
    target: 'codex',
    task: '核对测试',
    agent: 'codex',
    status: 'done',
    model: 'o3',
    durationMs: 1200,
    output: '全部通过',
    orchestration: buildOrchestrationDetails([res]),
  };
  tr.message({
    role: 'custom',
    customType: 'pi-chat-direct-worker',
    content: 'summary',
    display: false,
    details,
    timestamp: Date.now(),
  });
  tr.message({
    role: 'custom',
    customType: 'pi-chat-direct-worker',
    content: 'summary',
    display: false,
    details,
    timestamp: Date.now(),
  });
  const replayed = tr.snapshot();
  assert.equal(replayed.filter((i) => i.kind === 'tool').length, 1);
  assert.equal(replayed.filter((i) => i.kind === 'assistant').length, 1);
  tr.message({role: 'user', content: 'native', timestamp: Date.now()});
  assert.deepEqual(
    rewindCheckpoints(tr.snapshot()).map((c) => [c.turnIndex, c.text]),
    [[0, 'native']],
  );
});

test('peer views share verified scans, refresh changed windows and retry on failure', async (t) => {
  t.mock.timers.enable({apis: ['Date'], now: 10000});
  const calls = [];
  let phase = 'ready';
  const read = createPeerReader('self', async (options) => {
    calls.push(options);
    if (phase === 'error') throw new Error('scan failed');
    return phase ? [{id: 'peer', phase}] : [];
  });
  const first = read();
  assert.equal(read(), first);
  const windows = await first;
  assert.equal(await read(true), windows);
  assert.deepEqual(calls, [{excludeId: 'self', verifySocket: true, pingTimeoutMs: 500}]);
  t.mock.timers.tick(3000);
  assert.equal(await read(), windows);
  assert.equal(calls.length, 2);
  phase = 'working';
  t.mock.timers.tick(3000);
  assert.equal((await read())[0].phase, 'working');
  phase = 'error';
  t.mock.timers.tick(3000);
  await assert.rejects(read(), /scan failed/);
  phase = '';
  assert.deepEqual(await read(), []);
  phase = 'ready';
  assert.equal((await read(true)).length, 1);
  assert.equal(calls.at(-1).pingTimeoutMs, 1500);
});

test('Collaboration remains available via /collab', () => {
  assert.equal(MENU_NAMES.collab, '协作中心');
  assert.ok(BUILTIN_COMMANDS.has('/collab'));
  assert.ok(!BUILTIN_COMMANDS.has('/orch'));
});
