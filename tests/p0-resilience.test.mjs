import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';

import {render} from 'ink';
import {createElement, useSyncExternalStore} from 'react';

import {App} from '../dist/app.js';
import {Chat} from '../dist/chat.js';
import {measurePanel} from '../dist/panels.js';
import {cleanText} from '../dist/text.js';
import {useDialogController, useDialogState} from '../dist/use-dialog.js';
import {useDialogLayout} from '../dist/use-dialog-layout.js';
import {Transcript} from '../dist/transcript.js';
import {chatRows, layoutFor} from '../dist/views.js';
import {createRowActions} from '../dist/row-actions.js';
import {attachmentPayload} from '../dist/attachments.js';
import {draft} from '../dist/editor.js';
import {useSessionEditor} from '../dist/use-session-editor.js';
import {renderMarkdown} from '../dist/markdown.js';
import {reflowOffset} from '../dist/app-helpers.js';

test('expanded code stays with its reply across completion, interrupt and the next stream', () => {
  const text = ['```txt', ...Array.from({length: 18}, (_, i) => 'line_' + i), '```'].join('\n');
  for (const mode of ['complete', 'interrupt', 'missing-end']) {
    const tr = new Transcript();
    const update = (part) => tr.update({type: 'message_update', assistantMessageEvent: part});
    const code = (contentIndex) => update({type: 'text_delta', contentIndex, delta: text});
    code(0);
    update({type: 'thinking_end', contentIndex: 1, content: 'second'});
    code(2);
    const open = new Set();
    const rows = (width) => chatRows(tr.snapshot(), width, open);
    const controls = () => rows(40).filter((row) => row.codeEnd && row.tool);
    const ids = controls().map((row) => row.tool);
    assert.equal(new Set(ids).size, 2);
    open.add(ids[1]);
    const check = () => {
      assert.deepEqual(
        controls()
          .slice(0, 2)
          .map((row) => row.tool),
        ids,
      );
      for (const width of [24, 100]) {
        assert.equal(rows(width).filter((row) => row.codeLine === 'line_17').length, 1);
      }
    };
    check();
    if (mode === 'complete') {
      tr.message({
        role: 'assistant',
        content: [
          {type: 'text', text},
          {type: 'thinking', thinking: 'second'},
          {type: 'text', text},
        ],
      });
    } else tr.finish(mode === 'interrupt');
    check();
    tr.message({role: 'user', content: 'next'});
    code(0);
    update({type: 'thinking_end', contentIndex: 1, content: 'new'});
    code(2);
    check();
    assert.equal(new Set(controls().map((row) => row.tool)).size, 4);
    tr.reset([]);
    code(0);
    assert.ok(!ids.includes(controls()[0].tool));
  }
});

test('renumbered reply segments retain code state without giving it to final-only blocks', () => {
  const text = '```txt\n' + 'sample\n'.repeat(16) + '```';
  for (const inserted of [false, true]) {
    const tr = new Transcript();
    const contentIndex = inserted ? 2 : 5;
    tr.update({assistantMessageEvent: {type: 'text_delta', contentIndex, delta: text}});
    const [header] = chatRows(tr.snapshot(), 40, new Set());
    const code = {type: 'text', text};
    const content = inserted ? [code, {type: 'thinking', thinking: 'next'}, code] : [code];
    tr.message({role: 'assistant', content});
    const rows = chatRows(tr.snapshot(), 40, new Set([header.code.id]));
    const folds = rows.filter((row) => row.codeEnd && row.tool);
    assert.equal(folds.at(-1).tool, header.code.id);
    assert.equal(folds.at(-1).marker, '▾');
    if (inserted) assert.equal(folds[0].marker, '▸');
  }
});

test('inserted, moved and deleted blocks keep expansion and time with the original content', (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const code = (id) => ({type: 'text', text: '```txt\n' + (id + '\n').repeat(16) + '```'});
  const pair = (id) => [{type: 'thinking', thinking: 'plan-' + id}, code(id)];
  for (const order of [['X', 'A', 'B'], ['B', 'A'], ['B'], ['B', 'X', 'A'], ['X', 'B']]) {
    const tr = new Transcript();
    for (const [contentIndex, part] of [...pair('A'), ...pair('B')].entries()) {
      if (part.type === 'thinking') {
        tr.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex, delta: part.thinking}});
        now += contentIndex ? 2000 : 1000;
      }
      tr.update({assistantMessageEvent: {type: part.type + '_end', contentIndex, content: part[part.type]}});
    }
    const live = tr.snapshot();
    const firstCode = chatRows(live, 60, new Set()).find((row) => row.code);
    const open = new Set([live[0].id, firstCode.code.id]);
    tr.message({role: 'assistant', content: order.flatMap(pair)});
    const items = tr.snapshot();
    assert.equal(new Set(items.map((item) => item.id)).size, items.length);
    assert.deepEqual(
      items.filter((item) => item.kind === 'thinking').map((item) => [item.text, item.durationMs]),
      order.map((id) => ['plan-' + id, {A: 1000, B: 2000}[id]]),
    );
    const rows = chatRows(items, 60, open);
    assert.deepEqual(
      rows.filter((row) => row.text.startsWith('plan-')).map((row) => row.text),
      order.includes('A') ? ['plan-A'] : [],
    );
    assert.deepEqual(
      rows.filter((row) => row.codeEnd && row.tool).map((row) => row.marker),
      order.map((id) => (id === 'A' ? '▾' : '▸')),
    );
  }
});

test('a code fold follows its block across edits within the same Markdown reply', () => {
  const code = (id) => '```txt\n' + (id + '\n').repeat(18) + '```';
  for (const order of [['B', 'A'], ['X', 'A', 'B'], ['B'], ['C', 'B']]) {
    const tr = new Transcript();
    const delta = [code('A'), code('B')].join('\n\n');
    tr.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta}});
    const first = chatRows(tr.snapshot(), 60, new Set())[0].code.id;
    tr.message({role: 'assistant', content: [{type: 'text', text: order.map(code).join('\n\n')}]});
    const rows = chatRows(tr.snapshot(), 60, new Set([first]));
    assert.deepEqual(
      rows.filter((row) => row.codeEnd && row.tool).map((row) => row.marker),
      order.map((id) => (id === 'A' ? '▾' : '▸')),
    );
  }
});

test('identical fences keep independent fold controls when the stream cache freezes earlier blocks', () => {
  const code = '```ts\n' + 'repeat();\n'.repeat(18) + '```';
  const prefix = code + '\n\nNext\n\n' + code;
  const folds = (text, open) => renderMarkdown(text, 44, 'repeated', open).filter((row) => row.tool);
  const [first, second] = folds(prefix);
  assert.notEqual(first.tool, second.tool);
  const open = new Set([second.tool]);
  for (const suffix of ['', '\n\nmore', '\n\nmore\n\n' + code, '\n\nmore\n\n' + code + '\n\nend']) {
    const rows = folds(prefix + suffix, open);
    assert.equal(rows.length, suffix.includes(code) ? 3 : 2);
    assert.equal(new Set(rows.map((row) => row.tool)).size, rows.length);
    assert.equal(rows[0].tool, first.tool);
    assert.deepEqual(
      rows.filter((row) => row.marker === '▾').map((row) => row.tool),
      [second.tool],
    );
  }
});

test('moved or swapped grown blocks keep timings and folds while empty ended thoughts do not leak', (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const codePrefix = (id) => '```txt\n' + (id + '\n').repeat(16);
  const codeFinal = (id) => codePrefix(id) + 'tail\n```';

  // Swapped + grown thoughts and code blocks with equal counts.
  const swapped = new Transcript();
  swapped.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: 'plan-A'}});
  now += 1000;
  swapped.update({assistantMessageEvent: {type: 'thinking_end', contentIndex: 0, content: 'plan-A'}});
  swapped.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 1, delta: codePrefix('A')}});
  swapped.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex: 2, delta: 'plan-B'}});
  now += 2000;
  swapped.update({assistantMessageEvent: {type: 'thinking_end', contentIndex: 2, content: 'plan-B'}});
  swapped.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 3, delta: codePrefix('B')}});
  const liveSwappedCodes = chatRows(swapped.snapshot(), 60, new Set())
    .filter((row) => row.codeEnd && row.tool)
    .map((row) => row.tool);
  swapped.message({
    role: 'assistant',
    content: [
      {type: 'thinking', thinking: 'plan-B extra'},
      {type: 'text', text: codeFinal('B')},
      {type: 'thinking', thinking: 'plan-A extra'},
      {type: 'text', text: codeFinal('A')},
    ],
  });
  const doneSwapped = swapped.snapshot();
  assert.deepEqual(
    doneSwapped.filter((item) => item.kind === 'thinking').map((item) => [item.text, item.durationMs]),
    [
      ['plan-B extra', 2000],
      ['plan-A extra', 1000],
    ],
  );
  assert.deepEqual(
    chatRows(doneSwapped, 60, new Set([liveSwappedCodes[0]]))
      .filter((row) => row.codeEnd && row.tool)
      .map((row) => row.marker),
    ['▸', '▾'],
  );

  // Shifted + grown code block with a new leading block and dropped whitespace-only delta.
  const shifted = new Transcript();
  shifted.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta: '   '}});
  shifted.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 1, delta: codePrefix('S')}});
  const liveShiftCode = chatRows(shifted.snapshot(), 60, new Set()).find((row) => row.code).code.id;
  shifted.message({
    role: 'assistant',
    content: [
      {type: 'text', text: 'Intro'},
      {type: 'thinking', thinking: 'mid'},
      {type: 'text', text: codeFinal('S')},
    ],
  });
  const shiftFold = chatRows(shifted.snapshot(), 60, new Set([liveShiftCode])).find(
    (row) => row.codeEnd && row.tool,
  );
  assert.equal(shiftFold.marker, '▾');

  // An ended empty thinking block must never attach its timer to an unrelated final-only thought.
  for (const extra of [false, true]) {
    const empty = new Transcript();
    empty.update({assistantMessageEvent: {type: 'thinking_start', contentIndex: 0}});
    now += 3000;
    empty.update({assistantMessageEvent: {type: 'thinking_end', contentIndex: 0, content: '   '}});
    empty.message({
      role: 'assistant',
      content: extra
        ? [
            {type: 'thinking', thinking: 'final-only-1'},
            {type: 'thinking', thinking: 'final-only-2'},
          ]
        : [{type: 'thinking', thinking: 'final-only'}],
    });
    for (const item of empty.snapshot()) assert.equal(item.durationMs, undefined);
  }
});

test('resize retains the visible logical line when streamed rows accumulated during selection', () => {
  const layout = (width, count) =>
    chatRows(
      [
        {
          kind: 'assistant',
          id: 'resize',
          streamIndex: 0,
          text: Array.from({length: count}, (_, i) => 'row-' + i + ' 中文 and English '.repeat(4)).join('\n'),
        },
      ],
      width,
      new Set(),
    );
  const before = layout(96, 40);
  const after = layout(36, 60);
  const top = before.findIndex((row) => row.text.startsWith('row-16 '));
  const next = reflowOffset(before, after, top, after.length - 20);
  assert.match(after[next].text, /^row-16 /);

  // Narrowing wraps list items and inserts dynamic blank spacers between them.
  const list = [
    '> quote-line alpha beta gamma delta epsilon zeta eta theta iota kappa',
    '',
    '- bullet-1 alpha beta gamma delta epsilon zeta eta theta iota kappa',
    '- bullet-2 alpha beta gamma delta epsilon zeta eta theta iota kappa',
    '',
    'tail '.repeat(40),
  ].join('\n');
  const listBefore = chatRows([{kind: 'assistant', id: 'list', streamIndex: 0, text: list}], 96, new Set());
  const listAfter = chatRows([{kind: 'assistant', id: 'list', streamIndex: 0, text: list}], 36, new Set());
  const bulletTop = listBefore.findIndex((row) => row.text.includes('bullet-2'));
  const bulletNext = reflowOffset(listBefore, listAfter, bulletTop, Math.max(0, listAfter.length - 5));
  assert.ok(listAfter[bulletNext].text.includes('bullet-2'));
});

test('late tool frames cannot end the next thought or replace its activity', (t) => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1000});
  const chat = new Chat({cwd: process.cwd(), executable: 'pi'});
  const toolCall = {type: 'toolCall', id: 'old', name: 'read', arguments: {path: 'old.txt'}};
  chat.event({type: 'agent_start'});
  chat.event({type: 'message_end', message: {role: 'assistant', content: [toolCall], stopReason: 'toolUse'}});
  chat.event({type: 'tool_execution_end', toolCallId: 'old', toolName: 'read', result: {content: []}});
  const update = (assistantMessageEvent) => {
    chat.event({type: 'message_update', assistantMessageEvent});
    t.mock.timers.tick(100);
  };
  update({type: 'thinking_delta', contentIndex: 0, delta: 'next'});
  for (const frame of [
    {type: 'toolcall_end', contentIndex: 0, toolCall},
    {type: 'toolcall_start', contentIndex: 0, partial: {content: [toolCall]}},
    {type: 'toolcall_start', contentIndex: 0, id: 'old'},
  ]) {
    update(frame);
    assert.equal(chat.snapshot().activity, 'Thinking…');
    assert.equal(chat.snapshot().items[1].streaming, true);
  }
  update({type: 'toolcall_end', contentIndex: 1, toolCall: {...toolCall, id: 'new'}});
  assert.equal(chat.snapshot().activity, 'Preparing…');
  assert.equal(chat.snapshot().items[1].durationMs, 400);
});

test('tool completion reveals preceding thinking even without start and thinking_end', (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const tr = new Transcript();
  tr.update({assistantMessageEvent: {type: 'thinking_delta', contentIndex: 0, delta: '思路'}});
  assert.equal(tr.snapshot()[0].streaming, true);
  now += 1500;
  const toolCall = {type: 'toolCall', id: 'a', name: 'read', arguments: {}};
  tr.update({assistantMessageEvent: {type: 'toolcall_end', contentIndex: 1, toolCall}});
  const items = tr.snapshot();
  assert.equal(items[0].streaming, false);
  assert.equal(items[0].durationMs, 1500);
  for (const width of [40, 100]) {
    const rows = chatRows(items, width, new Set([items[0].id]));
    assert.equal(rows[0].text, '已思考 1.5s');
    assert.ok(rows.some((row) => row.text === '思路'));
  }
});

test('early tool results stay after streamed text through completion or interruption', () => {
  const bigOutput = 'x'.repeat(150_000);
  const expectedOmitted = String(150_000 - 128 * 1024);
  for (const abort of [false, true]) {
    const tr = new Transcript();
    const toolCall = {type: 'toolCall', id: 'a', name: 'read', arguments: {path: 'big.txt'}};
    tr.update({assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta: 'before'}});
    tr.update({assistantMessageEvent: {type: 'toolcall_end', contentIndex: 1, toolCall}});
    tr.tool('a', {status: 'done', output: bigOutput});
    const check = () => {
      const items = tr.snapshot();
      assert.deepEqual(
        items.map((item) => item.text ?? item.id),
        ['before', 'a'],
      );
      assert.equal(items[1].name, 'read');
      assert.deepEqual(items[1].args, {path: 'big.txt'});
      assert.equal(items[1].status, 'done');
      assert.ok(items[1].output.includes(expectedOmitted));
    };
    check();
    tr.update({assistantMessageEvent: {type: 'toolcall_start', contentIndex: 1, id: 'a', toolName: ''}});
    tr.update({
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 1,
        toolCall: {type: 'toolCall', id: 'a', name: '', arguments: undefined},
      },
    });
    check();
    if (abort) tr.finish(true);
    else tr.message({role: 'assistant', content: [{type: 'text', text: 'before'}, toolCall]});
    check();
    // Late toolcall_start after finalization must not revert a finished tool back to waiting.
    tr.update({assistantMessageEvent: {type: 'toolcall_start', contentIndex: 1, id: 'a', toolName: ''}});
    check();
    tr.reset([]);
    assert.deepEqual(tr.snapshot(), []);
  }
});

async function makeFixture(dir, name, lines) {
  const path = join(dir, name);
  await writeFile(path, ['#!' + process.execPath, ...lines].join('\n') + '\n', {mode: 0o700});
  return path;
}

test('P0-10: losing the PTY before SIGHUP cannot crash the last terminal write', () => {
  const probe = String.raw`
import os, pathlib, select, signal, subprocess, tempfile, time
with tempfile.TemporaryDirectory(dir='/tmp') as home:
    env = dict(PATH=os.environ['PATH'], HOME=home, TERM='xterm-256color', PI_OFFLINE='1',
               PI_CHAT_PEERS_DIR=home+'/peers', NODE_DISABLE_COMPILE_CACHE='1')
    master, slave = os.openpty()
    args = ['sh', os.path.abspath('scripts/start.sh'), '--lang', 'en', '--no-listen']
    proc = subprocess.Popen(args, cwd=home, env=env, stdin=slave, stdout=slave,
                            stderr=subprocess.PIPE, start_new_session=True)
    os.close(slave)
    try:
        output = bytearray()
        deadline = time.monotonic() + 12
        while b'\x1b[?1006h' not in output:
            assert select.select([master], [], [], max(0, deadline-time.monotonic()))[0]
            chunk = os.read(master, 65536)
            assert chunk
            output.extend(chunk)
        os.close(master)
        master = None
        os.kill(proc.pid, signal.SIGHUP)
        _, err = proc.communicate(timeout=6)
        assert proc.returncode == 129, (proc.returncode, err)
        assert b'Unhandled' not in err and b'EIO' not in err, err
        assert not list(pathlib.Path(home+'/peers').glob('*.json'))
    finally:
        if master is not None: os.close(master)
        if proc.poll() is None:
            proc.kill()
            proc.wait()
`;
  execFileSync('python3', ['-c', probe], {timeout: 22000, stdio: 'pipe'});
});

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail('Timed out waiting for condition');
}

test('queue never carries send focus to a replacement item or a reopened panel', () => {
  const sent = [];
  let item = 1;
  const h = mountHook(() => {
    const dialog = useDialogState();
    const id = item;
    const inlineActions = [
      {id: 'edit', action() {}},
      {id: 'send', action: () => sent.push(id)},
    ];
    const ctrl = useDialogController(dialog, {
      panel: {options: [{label: 'same', queueItemId: id, inlineActions}]},
      safeSelection: 0,
      tab: 0,
      filter: '',
    });
    return {dialog, ctrl};
  });
  try {
    const open = () => {
      const {dialog} = h.get();
      dialog.setMenu({id: ++dialog.serial.current, kind: 'queue'});
      h.rerender();
    };
    const press = (key) => {
      h.get().ctrl.handleDialogKey('', key, {});
      h.rerender();
    };
    open();
    press({rightArrow: true});
    press({return: true});
    item++;
    h.rerender();
    press({return: true});
    assert.deepEqual(sent, [1]);
    press({rightArrow: true});
    open();
    press({return: true});
    assert.deepEqual(sent, [1]);
    press({rightArrow: true});
    press({return: true, eventType: 'repeat'});
    assert.deepEqual(sent, [1]);
  } finally {
    h.unmount();
  }
});

test('task log search settles when the live row objects are rebuilt', async () => {
  let renders = 0;
  const h = mountHook(() => {
    const dialog = useDialogState();
    const choices = [{label: 'target', logLineId: 7}];
    useDialogLayout({
      chat: {options: {cwd: process.cwd()}},
      state: {},
      items: [],
      dialog,
      viewport: {layout: layoutFor(80, 24, 1), editor: {cursor: {x: 0, y: 0}}},
      completions: {preferredFiles: []},
      choices: ++renders < 20 ? choices : [],
      filter: '',
      tab: 0,
    });
    return dialog;
  });
  try {
    h.get().setMenu({kind: 'taskLog', id: 1, jobFollow: false});
    h.get().setViewer({id: 1, query: draft('target'), index: 0});
    h.rerender();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.get().menu.jobAnchorId, 7);
    assert.ok(renders < 20, 'search continually triggered fresh renders');
  } finally {
    h.unmount();
  }
});

function mountHook(renderHook, cwd) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  stdout.columns = 80;
  stdout.rows = 24;
  let latest;
  function Probe() {
    latest = renderHook();
    return null;
  }
  const view = render(createElement(Probe), {
    stdout,
    stdin,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  return {
    get: () => latest,
    rerender: () => view.rerender(createElement(Probe)),
    unmount: () => {
      view.unmount();
      view.cleanup();
    },
    cwd,
  };
}

function mountEditor(chat, cwd) {
  return mountHook(() => {
    const state = useSyncExternalStore(chat.subscribe, chat.snapshot, chat.snapshot);
    return useSessionEditor(
      chat,
      state,
      () => {},
      () => {},
    );
  }, cwd);
}

test('P0-1: session switch desync (history failure and state failure) blocks sending until reload reconciles target session and draft', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-p0-switch-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  const sessionA = join(dir, 'A.jsonl');
  const sessionB = join(dir, 'B.jsonl');
  const logFile = join(dir, 'rpc.log');
  const modeFile = join(dir, 'fail-mode');

  const fixture = await makeFixture(dir, 'pi-p0-switch', [
    'const fs = require("node:fs");',
    'const sessionA = ' + JSON.stringify(sessionA) + ';',
    'const sessionB = ' + JSON.stringify(sessionB) + ';',
    'const logFile = ' + JSON.stringify(logFile) + ';',
    'const modeFile = ' + JSON.stringify(modeFile) + ';',
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'const sIdx = process.argv.indexOf("--session");',
    'const initialFile = sIdx >= 0 ? process.argv[sIdx + 1] : sessionA;',
    'let current = initialFile === sessionB ? "B" : "A";',
    'const currentFile = () => (current === "B" ? sessionB : sessionA);',
    'const log = (line) => fs.appendFileSync(logFile, line + "\\n");',
    'const mode = () => (fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() : "");',
    'let buf = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", c => {',
    '  buf += c;',
    '  let nl;',
    '  while ((nl = buf.indexOf("\\n")) !== -1) {',
    '    const req = JSON.parse(buf.slice(0, nl));',
    '    buf = buf.slice(nl + 1);',
    '    const ok = (data) => send(data === undefined ? {type: "response", command: req.type, id: req.id, success: true} : {type: "response", command: req.type, id: req.id, success: true, data});',
    '    const err = (msg) => send({type: "response", command: req.type, id: req.id, success: false, error: msg});',
    '    log(current + ":" + req.type + (req.message ? " " + req.message : ""));',
    '    switch (req.type) {',
    '      case "get_state":',
    '        if (current === "B" && mode() === "fail-state") { err("state unreadable"); break; }',
    '        ok({sessionId: current, sessionFile: currentFile(), thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 1, pendingMessageCount: 0});',
    '        break;',
    '      case "get_entries":',
    '        if (current === "B" && mode() === "fail-history") { err("entries unreadable"); break; }',
    '        ok({entries: [{type: "message", id: current + "-m1", parentId: null, message: {role: "user", content: "history-" + current}}], leafId: current + "-m1"});',
    '        break;',
    '      case "get_messages":',
    '        if (current === "B" && mode() === "fail-history") { err("messages unreadable"); break; }',
    '        ok({messages: [{role: "user", content: "history-" + current}]});',
    '        break;',
    '      case "switch_session":',
    '        if (mode() === "cancel") { ok({cancelled: true}); break; }',
    '        current = req.sessionPath === sessionB ? "B" : "A";',
    '        ok({cancelled: false});',
    '        break;',
    '      case "get_session_stats": ok({sessionId: current, userMessages: 1, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 1, tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}); break;',
    '      case "get_commands": ok({commands: []}); break;',
    '      case "prompt":',
    '        ok({disposition: "started"});',
    '        send({type: "agent_start"});',
    '        send({type: "message_end", message: {role: "assistant", stopReason: "stop", content: [{type: "text", text: "reply-" + current}]}});',
    '        send({type: "agent_settled", aborted: false});',
    '        break;',
    '      default: ok();',
    '    }',
    '  }',
    '});',
  ]);

  const chat = new Chat({cwd: dir, executable: fixture, session: sessionA});
  t.after(() => chat.close());
  const editor = mountEditor(chat, dir);
  t.after(() => editor.unmount());

  await chat.start();
  await waitFor(() => chat.snapshot().phase === 'ready' && chat.snapshot().state?.sessionId === 'A');
  await waitFor(() => editor.get().editorSessionId === 'A');
  editor.get().setValue(draft('draft-in-A'));
  await new Promise((r) => setTimeout(r, 30));

  // Explicit cancellation stays ready on A.
  await writeFile(modeFile, 'cancel');
  assert.equal(await chat.switchSession(sessionB), false);
  assert.equal(chat.snapshot().phase, 'ready');
  assert.equal(chat.snapshot().state?.sessionId, 'A');

  // Case 1: switch_session moves backend to B, but get_entries + get_messages fail.
  await writeFile(modeFile, 'fail-history');
  assert.equal(await chat.switchSession(sessionB), false);
  assert.equal(chat.snapshot().phase, 'offline', 'must block sending instead of resuming ready on A');
  assert.equal(await chat.prompt('A-only'), false);
  assert.equal(await chat.steer('A-steer'), false);
  assert.equal(await chat.followUp('A-follow'), false);
  let lines = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.equal(
    lines.filter((l) => l.includes(':prompt')).length,
    0,
    'backend must receive zero prompts before recovery',
  );

  // Clear fault and reload -> reconnects cleanly to B, preserving A draft separately.
  await writeFile(modeFile, '');
  assert.equal(await chat.reload(), true);
  assert.equal(chat.snapshot().phase, 'ready');
  assert.equal(chat.snapshot().state?.sessionId, 'B');
  assert.ok(chat.snapshot().items.some((i) => i.text === 'history-B'));
  await waitFor(() => editor.get().editorSessionId === 'B');
  assert.equal(editor.get().value.text, '', 'A draft must not leak into B');
  editor.get().setValue(draft('draft-in-B'));
  await new Promise((r) => setTimeout(r, 30));

  // Switch back to A cleanly, then test Case 2: get_state fails after switch_session moves backend to B.
  assert.equal(await chat.switchSession(sessionA), true);
  await waitFor(() => editor.get().editorSessionId === 'A');
  assert.equal(editor.get().value.text, 'draft-in-A');

  await writeFile(modeFile, 'fail-state');
  assert.equal(await chat.switchSession(sessionB), false);
  assert.equal(chat.snapshot().phase, 'offline');
  assert.equal(await chat.prompt('A-only-2'), false);
  lines = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.equal(
    lines.filter((l) => l.includes(':prompt')).length,
    0,
    'backend must receive zero prompts when get_state failed after switch',
  );

  await writeFile(modeFile, '');
  assert.equal(await chat.reload(), true);
  assert.equal(chat.snapshot().state?.sessionId, 'B');
  await waitFor(() => editor.get().editorSessionId === 'B');
  assert.equal(editor.get().value.text, 'draft-in-B', 'reloaded target session must match B draft');
  assert.equal(await chat.prompt('B-only'), true);
  await waitFor(() => chat.snapshot().phase === 'ready');
  lines = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.deepEqual(
    lines.filter((l) => l.includes(':prompt')),
    ['B:prompt B-only'],
  );
});

test('P0-2: late steer/followUp failure and success from session A never contaminate session B draft, attachments, or queue count', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-p0-draft-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  const sessionA = join(dir, 'A.jsonl');
  const sessionB = join(dir, 'B.jsonl');
  const releaseGate = join(dir, 'release-gate');
  const finishTurnGate = join(dir, 'finish-turn');

  const fixture = await makeFixture(dir, 'pi-p0-draft', [
    'const fs = require("node:fs");',
    'const sessionA = ' + JSON.stringify(sessionA) + ';',
    'const sessionB = ' + JSON.stringify(sessionB) + ';',
    'const releaseGate = ' + JSON.stringify(releaseGate) + ';',
    'const finishTurnGate = ' + JSON.stringify(finishTurnGate) + ';',
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'let current = "A";',
    'const pending = [];',
    'const flushGates = setInterval(() => {',
    '  if (fs.existsSync(finishTurnGate)) {',
    '    fs.unlinkSync(finishTurnGate);',
    '    send({type: "agent_settled", aborted: false});',
    '  }',
    '  if (fs.existsSync(releaseGate) && pending.length) {',
    '    const mode = fs.readFileSync(releaseGate, "utf8").trim();',
    '    fs.unlinkSync(releaseGate);',
    '    while (pending.length) {',
    '      const req = pending.shift();',
    '      if (mode === "ok") send({type: "response", command: req.type, id: req.id, success: true, data: {disposition: "queued"}});',
    '      else send({type: "response", command: req.type, id: req.id, success: false, error: "late " + req.type + " failed"});',
    '    }',
    '  }',
    '}, 10);',
    'flushGates.unref();',
    'let buf = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", c => {',
    '  buf += c;',
    '  let nl;',
    '  while ((nl = buf.indexOf("\\n")) !== -1) {',
    '    const req = JSON.parse(buf.slice(0, nl));',
    '    buf = buf.slice(nl + 1);',
    '    const ok = (data) => send(data === undefined ? {type: "response", command: req.type, id: req.id, success: true} : {type: "response", command: req.type, id: req.id, success: true, data});',
    '    switch (req.type) {',
    '      case "get_state": ok({sessionId: current, sessionFile: current === "B" ? sessionB : sessionA, thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0}); break;',
    '      case "get_entries": ok({entries: [], leafId: null}); break;',
    '      case "get_session_stats": ok({sessionId: current, userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}); break;',
    '      case "get_commands": ok({commands: []}); break;',
    '      case "switch_session": current = req.sessionPath === sessionB ? "B" : "A"; ok({cancelled: false}); break;',
    '      case "prompt": ok({disposition: "started"}); send({type: "agent_start"}); break;',
    '      case "steer":',
    '      case "follow_up":',
    '        pending.push(req);',
    '        break;',
    '      default: ok();',
    '    }',
    '  }',
    '});',
  ]);

  const chat = new Chat({cwd: dir, executable: fixture, session: sessionA});
  t.after(() => chat.close());
  const editor = mountEditor(chat, dir);
  t.after(() => editor.unmount());

  await chat.start();
  await waitFor(() => chat.snapshot().phase === 'ready' && editor.get().editorSessionId === 'A');

  // Test both steer and followUp late failures with attachments.
  for (const kind of ['steer', 'followUp']) {
    const fileA = {name: `${kind}-A.txt`, text: `payload-${kind}`, size: 12};
    const fileB = {name: `${kind}-B.txt`, text: 'keep-in-B', size: 9};

    assert.equal(await chat.prompt(`work-${kind}`), true);
    await waitFor(() => chat.snapshot().phase === 'working');
    const reqPromise =
      kind === 'steer' ? chat.steer(`A-only-${kind}`, [fileA]) : chat.followUp(`A-only-${kind}`, [fileA]);

    // Turn finishes in A, user switches to B, sets B's own draft and attachment.
    await writeFile(finishTurnGate, '1');
    await waitFor(() => chat.snapshot().phase === 'ready');
    assert.equal(await chat.switchSession(sessionB), true);
    await waitFor(() => editor.get().editorSessionId === 'B');
    editor.get().setValue(draft(`B-draft-${kind}`));
    editor.get().setAttachments((old) => new Map(old).set(editor.get().fileKey, [fileB]));
    await waitFor(() => editor.get().files.some((f) => f.name === fileB.name));

    // Release delayed failure from A while viewing B.
    await writeFile(releaseGate, 'fail');
    assert.equal(await reqPromise, false);
    await new Promise((r) => setTimeout(r, 40));

    // Session B must remain completely clean.
    assert.equal(chat.snapshot().draft?.sessionId, 'A');
    assert.equal(editor.get().value.text, `B-draft-${kind}`);
    assert.deepEqual(
      editor.get().files.map((f) => f.name),
      [fileB.name],
    );

    // Switch back to A -> A's text and attachment are restored exactly once.
    assert.equal(await chat.switchSession(sessionA), true);
    await waitFor(() => editor.get().editorSessionId === 'A');
    assert.equal(editor.get().value.text, `A-only-${kind}`);
    assert.deepEqual(
      editor.get().files.map((f) => f.name),
      [fileA.name],
    );
    editor.get().setValue(draft(''));
    editor.get().setAttachments((old) => {
      const next = new Map(old);
      next.delete(editor.get().fileKey);
      return next;
    });
    await new Promise((r) => setTimeout(r, 25));
  }

  // Late queued success from A must NOT increment B's queuedCount even if B is working.
  assert.equal(await chat.prompt('work-late-ok'), true);
  await waitFor(() => chat.snapshot().phase === 'working');
  const lateSteerOk = chat.steer('late-ok-steer');
  const lateFollowOk = chat.followUp('late-ok-follow');
  await writeFile(finishTurnGate, '1');
  await waitFor(() => chat.snapshot().phase === 'ready');
  assert.equal(await chat.switchSession(sessionB), true);
  await waitFor(() => chat.snapshot().state?.sessionId === 'B');
  assert.equal(await chat.prompt('work-in-B'), true);
  await waitFor(() => chat.snapshot().phase === 'working');
  assert.equal(chat.snapshot().queuedCount, 0);

  await writeFile(releaseGate, 'ok');
  assert.equal(await lateSteerOk, true);
  assert.equal(await lateFollowOk, true);
  assert.equal(chat.snapshot().queuedCount, 0, 'late queued ack from A must never bump B queuedCount');
});

test('P0-3 & P1-4: stop() recovers cleanly when prompt ack is missing, isolates late responses, and ignores orphaned agent_settled', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-p0-stop-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  const logFile = join(dir, 'stop.log');
  const modeFile = join(dir, 'stop-mode');
  const lateGate = join(dir, 'late-gate');

  const fixture = await makeFixture(dir, 'pi-p0-stop', [
    'const fs = require("node:fs");',
    'const logFile = ' + JSON.stringify(logFile) + ';',
    'const modeFile = ' + JSON.stringify(modeFile) + ';',
    'const lateGate = ' + JSON.stringify(lateGate) + ';',
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'const log = (line) => fs.appendFileSync(logFile, line + "\\n");',
    'const mode = () => (fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() : "");',
    'let heldPrompt = null;',
    'let startedAfterHold = false;',
    'const poll = setInterval(() => {',
    '  if (!heldPrompt || !fs.existsSync(lateGate)) return;',
    '  const action = fs.readFileSync(lateGate, "utf8").trim();',
    '  fs.unlinkSync(lateGate);',
    '  const req = heldPrompt;',
    '  heldPrompt = null;',
    '  if (action === "late-ack") send({type: "response", command: "prompt", id: req.id, success: true, data: {disposition: "started"}});',
    '  else if (action === "late-err") send({type: "response", command: "prompt", id: req.id, success: false, error: "late prompt boom"});',
    '  else if (action === "late-start") { startedAfterHold = true; send({type: "agent_start"}); }',
    '  else if (action === "exit") process.exit(1);',
    '}, 10);',
    'poll.unref();',
    'let buf = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", c => {',
    '  buf += c;',
    '  let nl;',
    '  while ((nl = buf.indexOf("\\n")) !== -1) {',
    '    const req = JSON.parse(buf.slice(0, nl));',
    '    buf = buf.slice(nl + 1);',
    '    const ok = (data) => send(data === undefined ? {type: "response", command: req.type, id: req.id, success: true} : {type: "response", command: req.type, id: req.id, success: true, data});',
    '    const err = (msg) => send({type: "response", command: req.type, id: req.id, success: false, error: msg});',
    '    log(req.type + (req.message ? ":" + req.message : ""));',
    '    switch (req.type) {',
    '      case "get_state":',
    '        if (mode() === "state-fail") { err("state hung"); break; }',
    '        ok({sessionId: "S1", sessionFile: ' +
      JSON.stringify(join(dir, 'S1.jsonl')) +
      ', thinkingLevel: "medium", isStreaming: mode() === "still-streaming", isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0});',
    '        break;',
    '      case "get_entries": ok({entries: [], leafId: null}); break;',
    '      case "get_session_stats": ok({sessionId: "S1", userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}); break;',
    '      case "get_commands": ok({commands: []}); break;',
    '      case "clear_queue": ok({steering: [], followUp: []}); break;',
    '      case "abort":',
    '        ok();',
    '        if (mode() === "settle-on-abort" && startedAfterHold) {',
    '          startedAfterHold = false;',
    '          send({type: "agent_settled", aborted: true});',
    '        }',
    '        break;',
    '      case "abort_bash": ok(); break;',
    '      case "prompt":',
    '        if (req.message.startsWith("never-ack")) {',
    '          heldPrompt = req;',
    '          break;',
    '        }',
    '        ok({disposition: "started"});',
    '        send({type: "agent_start"});',
    '        if (req.message === "after-missing-settle") send({type: "agent_settled", aborted: true});',
    '        break;',
    '      default: ok();',
    '    }',
    '  }',
    '});',
  ]);

  const chat = new Chat({cwd: dir, executable: fixture, stopTimeoutMs: 60});
  t.after(() => chat.close());
  await chat.start();
  await waitFor(() => chat.snapshot().phase === 'ready');

  // Case A: never-ack prompt + stop() -> get_state confirms idle -> recovers to ready, preserves draft once,
  // never auto-resends, and late ack from turn 1 cannot corrupt or abort turn 2.
  const p1 = chat.prompt('never-ack-1');
  await waitFor(() => chat.snapshot().phase === 'working');
  await chat.stop();
  await waitFor(() => chat.snapshot().phase === 'ready');
  assert.equal(chat.snapshot().draft?.text, 'never-ack-1');
  assert.equal(chat.snapshot().draft?.sequence, 1);
  assert.match(chat.snapshot().notice?.text ?? '', /发送结果未知|outcome unknown/);

  // Start Turn 2, then deliver Turn 1's late ack while Turn 2 is running.
  assert.equal(await chat.prompt('turn-2'), true);
  await waitFor(() => chat.snapshot().phase === 'working');
  const abortsBefore = (await readFile(logFile, 'utf8')).split('\n').filter((l) => l === 'abort').length;
  await writeFile(lateGate, 'late-ack');
  await p1;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(chat.snapshot().phase, 'working', 'late ack must not overwrite Turn 2');
  const abortsAfter = (await readFile(logFile, 'utf8')).split('\n').filter((l) => l === 'abort').length;
  assert.equal(abortsAfter, abortsBefore, 'late ack must not send abort to Turn 2');
  // Never auto-resent never-ack-1.
  const sentPrompts = (await readFile(logFile, 'utf8')).split('\n').filter((l) => l.startsWith('prompt:'));
  assert.deepEqual(sentPrompts, ['prompt:never-ack-1', 'prompt:turn-2']);

  // Stop Turn 2 (now runStarted=true, settles immediately and records 1 orphanedSettled).
  await chat.stop();
  assert.equal(chat.snapshot().phase, 'ready');

  // P1-4: Start Turn 3 and inject Turn 2's late agent_settled(aborted: true) -> must NOT kill Turn 3!
  assert.equal(await chat.prompt('turn-3'), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(chat.snapshot().phase, 'working');
  chat.event({type: 'agent_settled', aborted: true});
  assert.equal(chat.snapshot().phase, 'working', 'orphaned aborted agent_settled must not clear Turn 3');
  chat.event({type: 'agent_settled', aborted: false});
  assert.equal(chat.snapshot().phase, 'ready');

  // Case B: never-ack prompt + stop() + late error arriving during Turn 4 does not double-restore draft or clobber Turn 4.
  const pErr = chat.prompt('never-ack-err');
  await waitFor(() => chat.snapshot().phase === 'working');
  await chat.stop();
  await waitFor(() => chat.snapshot().phase === 'ready');
  const seqAfterRecover = chat.snapshot().draft?.sequence;
  assert.equal(chat.snapshot().draft?.text, 'never-ack-err');
  assert.equal(await chat.prompt('turn-4'), true);
  await waitFor(() => chat.snapshot().phase === 'working');
  await writeFile(lateGate, 'late-err');
  await pErr;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(chat.snapshot().phase, 'working');
  assert.equal(chat.snapshot().draft?.sequence, seqAfterRecover, 'late error must not double-restore draft');
  await chat.stop();
  assert.equal(chat.snapshot().phase, 'ready');

  // Case C: late agent_start arrives while still stopping -> aborts and settles cleanly.
  await writeFile(modeFile, 'settle-on-abort');
  const pLateStart = chat.prompt('never-ack-late-start');
  await waitFor(() => chat.snapshot().phase === 'working');
  await chat.stop();
  await writeFile(lateGate, 'late-start');
  await waitFor(() => chat.snapshot().phase === 'ready');
  await writeFile(modeFile, '');
  void pLateStart;

  // A late ack or start can arrive after abort was acknowledged, with no final event.
  for (const signal of ['late-ack', 'late-start']) {
    assert.equal(await chat.reload(), true);
    void chat.prompt('never-ack-no-settle-' + signal);
    await chat.stop();
    assert.equal(chat.snapshot().phase, 'stopping');
    await writeFile(lateGate, signal);
    await waitFor(() => chat.snapshot().phase === 'ready', 1000);
    assert.match(chat.snapshot().notice?.text ?? '', /结束事件|completion event/);
    await chat.prompt('after-missing-settle');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(chat.snapshot().phase, 'working');
    await chat.stop();
  }

  // Case D: get_state cannot confirm idle (fails or still streaming) -> enters offline with draft preserved and reload() recovers.
  for (const fault of ['state-fail', 'still-streaming']) {
    await writeFile(modeFile, fault);
    const pOffline = chat.prompt('never-ack-' + fault);
    await waitFor(() => chat.snapshot().phase === 'working');
    await chat.stop();
    await waitFor(() => chat.snapshot().phase === 'offline');
    assert.equal(chat.snapshot().draft?.text, 'never-ack-' + fault);
    await writeFile(modeFile, '');
    assert.equal(await chat.reload(), true);
    assert.equal(chat.snapshot().phase, 'ready');
    await pOffline;
  }

  // Case E: backend exits while stopping -> enters offline and reload() recovers.
  const pExit = chat.prompt('never-ack-exit');
  await waitFor(() => chat.snapshot().phase === 'working');
  await chat.stop();
  await writeFile(lateGate, 'exit');
  await waitFor(() => chat.snapshot().phase === 'offline');
  assert.equal(await chat.reload(), true);
  assert.equal(chat.snapshot().phase, 'ready');
  await pExit;

  // Case F: direct reload() while in stopping recovers cleanly without losing user text.
  const chatSlow = new Chat({cwd: dir, executable: fixture, stopTimeoutMs: 10_000});
  t.after(() => chatSlow.close());
  await chatSlow.start();
  await waitFor(() => chatSlow.snapshot().phase === 'ready');
  const pSlow = chatSlow.prompt('never-ack-reload');
  await waitFor(() => chatSlow.snapshot().phase === 'working');
  await chatSlow.stop();
  assert.equal(chatSlow.snapshot().phase, 'stopping');
  assert.equal(await chatSlow.reload(), true);
  assert.equal(chatSlow.snapshot().phase, 'ready');
  assert.equal(chatSlow.snapshot().draft?.text, 'never-ack-reload');
  await pSlow;
});

test('failed prompt menu resends original content once in place and rejects stale actions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-retry-'));
  const log = join(dir, 'requests');
  const fixture = await makeFixture(dir, 'pi', [
    'const send = obj => console.log(JSON.stringify(obj));',
    'require("node:readline").createInterface({input: process.stdin}).on("line", line => {',
    '  const req = JSON.parse(line);',
    '  require("node:fs").appendFileSync(' + JSON.stringify(log) + ', line + "\\n");',
    '  const ok = data => send({type:"response", command:req.type, id:req.id, success:true, data});',
    '  if (req.type === "get_state") return ok({sessionId:"A",messageCount:0});',
    '  if (req.type === "get_entries") return ok({entries:[],leafId:null});',
    '  if (req.type === "get_commands") return ok({commands:[]});',
    '  if (req.type !== "prompt") return ok();',
    '  ok({disposition:"started"});',
    '  send({type:"agent_start"});',
    '  send({type:"message_end",message:{role:"user",content:[{type:"text",text:req.message},...req.images]}});',
    '  send({type:"message_end",message:{role:"assistant",stopReason:"error",content:[],errorMessage:"failed"}});',
    '  send({type:"agent_settled",aborted:false});',
    '});',
  ]);
  const chat = new Chat({cwd: dir, executable: fixture});
  t.after(async () => {
    await chat.close();
    await rm(dir, {recursive: true, force: true});
  });
  await chat.start();
  const files = [
    {name: 'a.txt', text: 'content', size: 7},
    {name: 'a.png', image: {type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo='}, size: 8},
  ];
  const text = '原文\n第二行  \n';
  await chat.prompt(text, files);
  await waitFor(() => chat.snapshot().phase === 'ready' && chat.snapshot().items.some((i) => i.failed));
  const state = chat.snapshot();
  let menu;
  const rows = createRowActions(
    {
      chat,
      state,
      items: state.items,
      dialog: {
        showOptions: (kind, options) => {
          menu = options;
        },
      },
      setOffset: () => {},
      viewport: {},
      sessionEditor: {},
      guardReady: () => chat.snapshot().phase === 'ready',
      showFeedback: () => {},
    },
    {},
  );
  await rows.onRowAction({bubble: {turn: 0}, anchor: state.items.findIndex((i) => i.failed)}, 'info');
  const retry = menu.find((o) => o.label === '重试');
  retry.action();
  assert.deepEqual(
    menu.map((o) => o.label),
    ['取消', '在当前会话重发原文', '分叉并重新发送'],
  );
  menu[0].action();
  retry.action();
  const resend = menu[1].action;
  resend();
  resend();
  await waitFor(
    () => chat.snapshot().phase === 'ready' && chat.snapshot().items.filter((i) => i.failed).length === 2,
  );
  assert.equal(chat.snapshot().state.sessionId, 'A');
  assert.equal(chat.snapshot().draft, undefined);
  retry.action();
  const stale = menu;
  retry.action();
  const staleFork = menu;
  await chat.reload();
  stale[1].action();
  staleFork[2].action();
  assert.equal(chat.snapshot().phase, 'ready');
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(!calls.some((c) => c.type === 'fork'));
  const payload = attachmentPayload(text, files);
  assert.deepEqual(
    calls.filter((c) => c.type === 'prompt').map(({message, images}) => ({message, images})),
    [payload, payload],
  );
});

test('P0-01: prompt with attachments recovers original text and files on both explicit rejection and mid-flight disconnect without auto-resending', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-p0-send-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  const logFile = join(dir, 'send.log');
  const fixture = await makeFixture(dir, 'pi-p0-send', [
    'const fs = require("node:fs");',
    'const logFile = ' + JSON.stringify(logFile) + ';',
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'let buf = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", c => {',
    '  buf += c;',
    '  let nl;',
    '  while ((nl = buf.indexOf("\\n")) !== -1) {',
    '    const req = JSON.parse(buf.slice(0, nl));',
    '    buf = buf.slice(nl + 1);',
    '    const ok = (data) => send(data === undefined ? {type: "response", command: req.type, id: req.id, success: true} : {type: "response", command: req.type, id: req.id, success: true, data});',
    '    const err = (msg) => send({type: "response", command: req.type, id: req.id, success: false, error: msg});',
    '    if (req.type === "prompt") fs.appendFileSync(logFile, req.message + "\\n");',
    '    switch (req.type) {',
    '      case "get_state": ok({sessionId: "S1", sessionFile: ' +
      JSON.stringify(join(dir, 'S1.jsonl')) +
      ', thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0}); break;',
    '      case "get_entries": ok({entries: [], leafId: null}); break;',
    '      case "get_session_stats": ok({sessionId: "S1", userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}); break;',
    '      case "get_commands": ok({commands: []}); break;',
    '      case "prompt":',
    '        if (req.message.includes("reject-me")) { err("explicit reject"); break; }',
    '        if (req.message.includes("crash-me")) { process.exit(1); break; }',
    '        ok({disposition: "started"});',
    '        send({type: "agent_start"});',
    '        send({type: "agent_settled", aborted: false});',
    '        break;',
    '      default: ok();',
    '    }',
    '  }',
    '});',
  ]);

  const chat = new Chat({cwd: dir, executable: fixture});
  t.after(() => chat.close());
  await chat.start();
  await waitFor(() => chat.snapshot().phase === 'ready');

  const fileA = {name: 'spec.txt', text: 'important content', size: 17};

  // 1. Explicit rejection recovers text and attachments once.
  await chat.prompt('reject-me', [fileA]);
  assert.equal(chat.snapshot().phase, 'ready');
  assert.equal(chat.snapshot().draft?.text, 'reject-me');
  assert.equal(chat.snapshot().draft?.sessionId, 'S1');
  assert.deepEqual(
    chat.snapshot().draft?.files?.map((f) => f.name),
    ['spec.txt'],
  );

  // 2. Mid-flight disconnect (process crash before ack) MUST recover text and attachments once and never auto-resend on reload.
  const seqBeforeCrash = chat.snapshot().draft?.sequence ?? 0;
  await chat.prompt('crash-me', [fileA]);
  await waitFor(() => chat.snapshot().phase === 'offline');
  assert.equal(chat.snapshot().draft?.sequence, seqBeforeCrash + 1);
  assert.equal(chat.snapshot().draft?.text, 'crash-me');
  assert.equal(chat.snapshot().draft?.sessionId, 'S1');
  assert.deepEqual(
    chat.snapshot().draft?.files?.map((f) => f.name),
    ['spec.txt'],
  );

  assert.equal(await chat.reload(), true);
  assert.equal(chat.snapshot().phase, 'ready');
  const sent = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.equal(sent.filter((l) => l.includes('crash-me')).length, 1, 'reload must never auto-resend');
});

function stepFixture(t, timeout = 30000) {
  const chat = new Chat({cwd: process.cwd(), executable: 'pi', stepTimeoutMs: timeout, stopTimeoutMs: 20});
  const session = {sessionId: 'plan-A', isStreaming: false, pendingMessageCount: 0};
  chat.value = {...chat.value, phase: 'ready', state: session};
  const requests = [];
  const backend = {
    state: async () => session,
    prompt: async () => ({disposition: 'started'}),
  };
  chat.rpc = {
    close: async () => {},
    call: async (request) => {
      if (request.type === 'get_state') return backend.state();
      if (request.type === 'clear_queue') return {steering: [], followUp: []};
      if (request.type === 'prompt') {
        requests.push(request.message);
        return backend.prompt();
      }
    },
  };
  chat.refresh = async () => {};
  t.after(() => chat.close());
  const plan = {sessionId: 'plan-A', text: '- [ ] first\n- [ ] second', steps: ['first', 'second'], done: 0};
  const start = () => chat.event({type: 'agent_start'});
  const reply = (text, stopReason = 'stop') =>
    chat.event({
      type: 'message_end',
      message: {role: 'assistant', content: [{type: 'text', text}], stopReason},
    });
  const settle = (aborted = false) => chat.event({type: 'agent_settled', aborted});
  const receipt = () => requests.at(-1).match(/\[step-ok:[0-9a-f]+\]$/)[0];
  return {chat, session, backend, requests, plan, start, reply, settle, receipt};
}

test('P0-09 plan advances once only after a matching final receipt, settlement and same-session idle check', async (t) => {
  const {chat, plan, requests, start, reply, settle, receipt, backend, session} = stepFixture(t);
  assert.ok(chat.startPlan(plan));
  assert.equal(chat.startPlan(plan), false);
  assert.match(requests[0], /first/);
  assert.doesNotMatch(requests[0], /second/);
  assert.equal(await chat.steer('interrupt'), false);
  let resolve;
  backend.state = () =>
    new Promise((r) => {
      resolve = r;
    });
  start();
  const first = receipt();
  reply('verified\n' + first);
  assert.equal(requests.length, 1);
  settle();
  settle();
  assert.equal(requests.length, 1);
  resolve(session);
  await waitFor(() => requests.length === 2);
  assert.equal(chat.snapshot().stepPlan.done, 1);
  assert.match(requests[1], /second/);
  settle();
  assert.equal(chat.snapshot().phase, 'working');
  start();
  reply(first);
  settle();
  assert.equal(chat.snapshot().stepPlan.status, 'paused');
  assert.equal(chat.snapshot().stepPlan.done, 1);
  const paused = chat.snapshot().stepPlan;
  backend.state = async () => session;
  assert.ok(chat.startPlan(paused, true));
  assert.match(requests[2], /second/);
  assert.notEqual(requests[2], requests[1]);
  start();
  reply(receipt());
  settle();
  await waitFor(() => chat.snapshot().phase === 'ready');
  assert.equal(chat.snapshot().stepPlan.done, 2);
  assert.equal(chat.snapshot().stepPlan.status, 'completed');
  assert.equal(requests.length, 3);
  assert.equal(chat.startPlan(paused, true), false);
});

test('P0-01 plan requires explicit guard release before dispatch', async (t) => {
  const {chat, plan, requests} = stepFixture(t);
  chat.guarded = true;
  const call = chat.rpc.call;
  chat.rpc.call = async (request) =>
    request.type === 'get_commands'
      ? {commands: [{source: 'extension', name: '__pi_chat_plan'}]}
      : call(request);
  assert.ok(chat.startPlan(plan));
  await waitFor(() => chat.snapshot().phase === 'ready');
  assert.deepEqual(requests, ['/__pi_chat_plan off']);
  assert.equal(chat.snapshot().stepPlan.status, 'paused');
  chat.clearPlan();
  assert.equal(chat.snapshot().stepPlan, undefined);
});

test('P0-06 plan never advances on missing receipt, tool failure, abort or incomplete output', async (t) => {
  for (const outcome of ['missing', 'error', 'length', 'abort', 'tool']) {
    const {chat, plan, requests, start, reply, receipt, settle} = stepFixture(t);
    chat.startPlan(plan);
    start();
    if (outcome === 'tool')
      chat.event({
        type: 'tool_execution_end',
        toolCallId: 't',
        toolName: 'bash',
        isError: true,
        result: {content: []},
      });
    reply(
      outcome === 'missing' ? 'blocked' : receipt(),
      ['error', 'length'].includes(outcome) ? outcome : 'stop',
    );
    settle(outcome === 'abort');
    await waitFor(() => chat.snapshot().phase === 'ready');
    assert.equal(chat.snapshot().stepPlan.status, 'paused', outcome);
    assert.equal(chat.snapshot().stepPlan.done, 0);
    assert.equal(requests.length, 1);
  }
});

test('P0-07 step state check rejects mismatched session and ignores late success after disconnect', async (t) => {
  for (const mode of ['other', 'late', 'failure', 'stop']) {
    const {chat, backend, session, plan, requests, start, reply, receipt, settle} = stepFixture(t);
    let resolve;
    backend.state = () =>
      new Promise((r) => {
        resolve = r;
      });
    chat.startPlan(plan);
    start();
    reply(receipt());
    settle();
    if (mode === 'late') chat.offline(new Error('disconnect'));
    if (mode === 'stop') {
      const stopping = chat.stop();
      settle(true);
      await stopping;
    }
    resolve(mode === 'other' ? {...session, sessionId: 'plan-B'} : mode === 'failure' ? undefined : session);
    await waitFor(() => chat.snapshot().phase !== 'working');
    await new Promise((r) => setImmediate(r));
    assert.equal(chat.snapshot().phase, mode === 'stop' ? 'ready' : 'offline');
    assert.equal(chat.snapshot().stepPlan.status, 'paused');
    assert.equal(requests.length, 1);
    chat.set({state: {sessionId: 'plan-B'}});
    assert.equal(chat.snapshot().stepPlan, undefined);
    chat.set({state: session});
    assert.equal(chat.snapshot().stepPlan.done, 0);
  }
});

test('P0-01 plan dispatch rejection and missing ack or settlement do not overwrite drafts or repeat', async (t) => {
  for (const mode of ['reject', 'no-ack', 'no-settle']) {
    const {chat, backend, plan, requests, start, reply, receipt} = stepFixture(t, 40);
    const saved = {sequence: 1, text: 'private draft', mode: 'replace'};
    chat.value = {...chat.value, draft: saved};
    if (mode === 'reject')
      backend.prompt = async () => {
        throw new Error('denied');
      };
    if (mode === 'no-ack') backend.prompt = () => new Promise(() => {});
    chat.startPlan(plan);
    if (mode === 'no-settle') {
      start();
      reply(receipt());
    }
    await waitFor(() => chat.snapshot().phase !== 'working');
    assert.equal(chat.snapshot().phase, mode === 'reject' ? 'ready' : 'offline');
    assert.equal(chat.snapshot().stepPlan.status, 'paused');
    assert.equal(chat.snapshot().draft, saved);
    assert.equal(requests.length, 1);
  }
});

test('P0-09 unrelated tool successes cannot clear failed plan checks', async (t) => {
  for (const [name, args, other] of [
    ['bash', {command: 'npm test'}, {command: 'pwd'}],
    ['read', {path: 'a'}, {path: 'b'}],
    ['edit', {path: 'a.ts', oldText: 'x', newText: 'y'}, {path: 'b.ts', oldText: 'x', newText: 'y'}],
  ]) {
    const {chat, plan, requests, start, reply, receipt, settle} = stepFixture(t);
    chat.startPlan(plan);
    start();
    for (const [id, input] of [
      ['failed', args],
      ['other', other],
    ]) {
      chat.event({type: 'tool_execution_start', toolCallId: id, toolName: name, args: input});
      chat.event({
        type: 'tool_execution_end',
        toolCallId: id,
        toolName: name,
        isError: id === 'failed',
        result: {},
      });
    }
    reply(receipt());
    settle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
    assert.equal(chat.snapshot().stepPlan.status, 'paused');
  }
});

test('P0-06 plan advances after recovered tool retries and formatted receipts, but blocks unrecovered tool errors and inline receipt mentions', async (t) => {
  // Case 1: TDD red->green (bash error -> edit ok -> bash ok) + backtick-wrapped receipt advances.
  {
    const {chat, plan, requests, start, reply, receipt, settle} = stepFixture(t);
    assert.ok(chat.startPlan(plan));
    start();
    chat.event({
      type: 'tool_execution_start',
      toolCallId: 't1',
      toolName: 'bash',
      args: {command: 'npm test'},
    });
    chat.event({type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', isError: true, result: {}});
    chat.event({type: 'tool_execution_end', toolCallId: 't2', toolName: 'edit', isError: false, result: {}});
    chat.event({
      type: 'tool_execution_start',
      toolCallId: 't3',
      toolName: 'bash',
      args: {command: 'npm test'},
    });
    chat.event({type: 'tool_execution_end', toolCallId: 't3', toolName: 'bash', isError: false, result: {}});
    reply('tests pass now\n`' + receipt() + '`\n');
    settle();
    await waitFor(() => requests.length === 2);
    assert.equal(chat.snapshot().stepPlan.done, 1);
    // Step 2: edit retry with corrected oldText on same path + paginated read probe recovered by write on same path.
    start();
    chat.event({
      type: 'tool_execution_start',
      toolCallId: 't3b',
      toolName: 'edit',
      args: {path: 'src/a.ts', oldText: 'mismatch', newText: 'fixed'},
    });
    chat.event({type: 'tool_execution_end', toolCallId: 't3b', toolName: 'edit', isError: true, result: {}});
    chat.event({
      type: 'tool_execution_start',
      toolCallId: 't3c',
      toolName: 'edit',
      args: {path: 'src/a.ts', oldText: 'exact match', newText: 'fixed'},
    });
    chat.event({type: 'tool_execution_end', toolCallId: 't3c', toolName: 'edit', isError: false, result: {}});
    chat.event({
      type: 'tool_execution_start',
      toolCallId: 't4',
      toolName: 'read',
      args: {path: 'new.ts', offset: 1, limit: 50},
    });
    chat.event({type: 'tool_execution_end', toolCallId: 't4', toolName: 'read', isError: true, result: {}});
    chat.event({
      type: 'tool_execution_start',
      toolCallId: 't5',
      toolName: 'write',
      args: {path: 'new.ts', content: 'ok'},
    });
    chat.event({type: 'tool_execution_end', toolCallId: 't5', toolName: 'write', isError: false, result: {}});
    reply('done\n**' + receipt() + '**.');
    settle();
    await waitFor(() => chat.snapshot().phase === 'ready');
    assert.equal(chat.snapshot().stepPlan.status, 'completed');
    assert.equal(chat.snapshot().stepPlan.done, 2);
  }

  // Case 2: bash fails and only read follows (no bash retry) -> MUST still pause.
  {
    const {chat, plan, requests, start, reply, receipt, settle} = stepFixture(t);
    assert.ok(chat.startPlan(plan));
    start();
    chat.event({type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', isError: true, result: {}});
    chat.event({type: 'tool_execution_end', toolCallId: 't2', toolName: 'read', isError: false, result: {}});
    reply('looks fine\n' + receipt());
    settle();
    await waitFor(() => chat.snapshot().phase === 'ready');
    assert.equal(chat.snapshot().stepPlan.status, 'paused');
    assert.equal(chat.snapshot().stepPlan.done, 0);
    assert.equal(requests.length, 1);
  }

  // Case 3: inline prose mentioning receipt or receipt not on final non-empty line -> MUST pause.
  for (const text of [(r) => 'failed before ' + r, (r) => r + '\nstill blocked']) {
    const {chat, plan, requests, start, reply, receipt, settle} = stepFixture(t);
    assert.ok(chat.startPlan(plan));
    start();
    reply(text(receipt()));
    settle();
    await waitFor(() => chat.snapshot().phase === 'ready');
    assert.equal(chat.snapshot().stepPlan.status, 'paused');
    assert.equal(chat.snapshot().stepPlan.done, 0);
    assert.equal(requests.length, 1);
  }
});

test('P0-09 skipPlanStep advances paused step once, completes final step without prompting, and clearPlan works offline', async (t) => {
  const {chat, plan, requests, start, reply, settle} = stepFixture(t);
  assert.ok(chat.startPlan(plan));
  start();
  reply('did step 1 without receipt');
  settle();
  await waitFor(() => chat.snapshot().phase === 'ready');
  const paused1 = chat.snapshot().stepPlan;
  assert.equal(paused1.status, 'paused');
  assert.equal(paused1.done, 0);

  // Skip step 1 -> starts step 2 with fresh non-retry prompt; duplicate skip on stale plan fails.
  assert.equal(chat.skipPlanStep(paused1), 'advanced');
  assert.equal(chat.skipPlanStep(paused1), false);
  assert.equal(requests.length, 2);
  assert.match(requests[1], /second/);
  assert.doesNotMatch(requests[1], /unconfirmed|未确认/);

  // Step 2 also pauses -> skipping final step marks plan completed with zero extra prompts.
  start();
  reply('did step 2 without receipt');
  settle();
  await waitFor(() => chat.snapshot().phase === 'ready');
  const paused2 = chat.snapshot().stepPlan;
  assert.equal(paused2.done, 1);
  assert.equal(chat.skipPlanStep(paused2), 'completed');
  assert.equal(chat.snapshot().stepPlan.status, 'completed');
  assert.equal(chat.snapshot().stepPlan.done, 2);
  assert.equal(requests.length, 2);

  // clearPlan also works after an offline timeout while no step is running.
  const offlineFx = stepFixture(t, 30);
  offlineFx.backend.prompt = () => new Promise(() => {});
  assert.ok(offlineFx.chat.startPlan(offlineFx.plan));
  await waitFor(() => offlineFx.chat.snapshot().phase === 'offline');
  assert.equal(offlineFx.chat.snapshot().stepPlan.status, 'paused');
  offlineFx.chat.clearPlan();
  assert.equal(offlineFx.chat.snapshot().stepPlan, undefined);

  // Legacy Pi emitting agent_end without agent_settled pauses with a clear version notice.
  const legacyFx = stepFixture(t);
  assert.ok(legacyFx.chat.startPlan(legacyFx.plan));
  legacyFx.start();
  legacyFx.reply(legacyFx.receipt());
  legacyFx.chat.event({type: 'agent_end'});
  await waitFor(() => legacyFx.chat.snapshot().phase === 'ready');
  assert.equal(legacyFx.chat.snapshot().stepPlan.status, 'paused');
  assert.match(legacyFx.chat.snapshot().notice?.text ?? '', /升级 Pi|upgrade Pi/);
});

function mountRealApp(t, cwd, overrides = {}, {columns = 100, rows = 30} = {}) {
  const listeners = new Set();
  const state = {
    phase: 'ready',
    items: [
      {kind: 'user', id: 'u1', text: 'hello'},
      {kind: 'assistant', id: 'a1', text: 'world'},
    ],
    sessions: [],
    commands: [],
    commandsReady: true,
    queuedCount: 0,
    canGuide: true,
    activity: '',
    title: '',
    widgets: [],
    modelNames: new Map(),
    state: {
      sessionId: 'app-frame-' + Math.random().toString(36).slice(2, 8),
      model: {provider: 'local', id: 'mock', name: 'Mock Model', input: ['text']},
      thinkingLevel: 'off',
    },
    ...overrides,
  };
  const chat = {
    options: {cwd},
    planning: false,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    snapshot: () => state,
    models: async () => [state.state?.model].filter(Boolean),
    refreshSessions: async () => {},
    setAutoCompaction: async () => {},
    setSteeringMode: async () => {},
    setFollowUpMode: async () => {},
    setAutoRetry: async () => {},
    clearPlan() {},
    startPlan: () => true,
    prompt: async () => true,
    stop: async () => {},
    reload: async () => {},
    close: async () => {},
  };
  const listener = {
    override: undefined,
    initial: {invalid: false},
    snapshot: () => ({status: 'disabled', policy: 'off', temporary: false, server: undefined}),
    preference: () => ({firstRun: false, policy: 'off', invalid: false}),
    getName: () => 'test-win',
    rename: (n) => n,
    save: async () => ({saved: true, state: {status: 'disabled', policy: 'off', temporary: false}}),
  };
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  stdout.columns = columns;
  stdout.rows = rows;
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  let latestFrame = '';
  const frames = [];
  stdout.on('data', (chunk) => {
    const text = cleanText(chunk.toString('utf8'));
    if (text.trim()) {
      latestFrame = text;
      frames.push(text);
    }
  });
  const app = render(createElement(App, {chat, terminal: {listen: () => () => {}}, listener}), {
    stdout,
    stdin,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  t.after(() => {
    app.unmount();
    app.cleanup();
  });
  return {
    send: (text) => stdin.write(text),
    frame: () => latestFrame,
    frames: () => frames,
  };
}

test('P0-08: real App frames show modal warnings in place, stay height-stable, and keep /btw safe under repeated Enter', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'p0-modal-frame-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let releaseServer;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    await new Promise((resolve) => {
      releaseServer = resolve;
      setTimeout(resolve, 4000);
    });
    if (!res.writableEnded) {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.end('data: [DONE]\n\n');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await writeFile(
    join(dir, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
          api: 'openai-completions',
          apiKey: 'dummy',
          models: [{id: 'mock', name: 'Mock Model', contextWindow: 32000, maxTokens: 4096}],
        },
      },
    }),
  );
  t.after(async () => {
    releaseServer?.();
    server.closeAllConnections();
    server.close();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  // 1. /btw loading never prints "没有匹配项", repeated Enter after send never cancels, explicit ↓+Enter cancels.
  const btw = mountRealApp(t, dir);
  await waitFor(() => /Mock Model/.test(btw.frame()));
  const beforeBtw = btw.frames().length;
  btw.send('/btw why?');
  await waitFor(() => /why\?/.test(btw.frame()));
  btw.send('\r');
  await waitFor(() => /发送追问|Ask separately/.test(btw.frame()));
  const loadingFrames = btw
    .frames()
    .slice(beforeBtw)
    .filter((f) => /正在准备|Preparing/.test(f));
  assert.ok(loadingFrames.every((f) => !/没有匹配项|No matches/.test(f)));
  btw.send('\r'); // Start running
  await waitFor(() => /追问中|Asking/.test(btw.frame()));
  for (let i = 0; i < 4; i++) {
    btw.send('\r');
    await new Promise((r) => setTimeout(r, 35));
  }
  assert.match(btw.frame(), /追问中|Asking/);
  assert.doesNotMatch(btw.frame(), /已取消|Cancelled/);
  btw.send('\x1b[B');
  await new Promise((r) => setTimeout(r, 30));
  btw.send('\r');
  await waitFor(() => /已取消|Cancelled/.test(btw.frame()));

  // 2. /btw >96 KiB warning must be rendered visibly in the actual App screen while the modal stays open.
  const btwBig = mountRealApp(t, dir);
  await waitFor(() => /Mock Model/.test(btwBig.frame()));
  btwBig.send('/btw');
  await waitFor(() => /\/btw/.test(btwBig.frame()));
  btwBig.send('\r');
  await waitFor(() => /Enter 预览|Enter preview/.test(btwBig.frame()));
  btwBig.send('\x1b[200~' + 'A'.repeat(105 * 1024) + '\x1b[201~');
  await new Promise((r) => setTimeout(r, 80));
  btwBig.send('\r');
  await waitFor(() => /发送追问|Ask separately/.test(btwBig.frame()));
  btwBig.send('\r');
  await waitFor(() => /96 KiB/.test(btwBig.frame()));
  assert.match(btwBig.frame(), /发送追问|Ask separately/);

  // 3. /settings busy warning must be visible inside the modal; stale pre-modal feedback must not bleed in.
  const settings = mountRealApp(t, dir, {phase: 'working', activity: 'Thinking…'});
  await waitFor(() => /Thinking/.test(settings.frame()));
  settings.send('/todos');
  await waitFor(() => /\/todos/.test(settings.frame()));
  settings.send('\r');
  await waitFor(() => /暂无任务清单|No tasks/.test(settings.frame()));
  settings.send('/settings');
  await waitFor(() => /\/settings/.test(settings.frame()));
  settings.send('\r');
  await waitFor(() => /自动压缩上下文|Auto-compact/.test(settings.frame()));
  assert.doesNotMatch(settings.frame(), /暂无任务清单|No tasks/);
  for (let i = 0; i < 3; i++) {
    settings.send('\x1b[B');
    await new Promise((r) => setTimeout(r, 20));
  }
  settings.send('\r');
  await waitFor(() => /这轮结束后|After this turn/.test(settings.frame()));
  assert.match(settings.frame(), /自动压缩上下文|Auto-compact/);

  // 4. /plan review blocked approve warning must be visible inside the modal.
  const plan = mountRealApp(t, dir, {
    queuedCount: 2,
    items: [
      {kind: 'user', id: 'u1', text: 'plan'},
      {kind: 'assistant', id: 'a1', text: '# Plan\n- [ ] step one\n- [ ] step two'},
    ],
  });
  await waitFor(() => /Mock Model/.test(plan.frame()));
  plan.send('/plan review');
  await waitFor(() => /\/plan review/.test(plan.frame()));
  plan.send('\r');
  await waitFor(() => /审阅计划|Review plan/.test(plan.frame()));
  plan.send('a');
  await waitFor(() => /队列非空|Check pending/.test(plan.frame()));
  assert.match(plan.frame(), /审阅计划|Review plan/);

  // 5. MeasurePanel keeps modal height unchanged when footer is present, and adds 1 row cleanly when compact/short.
  const layout = layoutFor(100, 30, 1);
  const basePanel = {title: 'Test', options: [{label: 'Row 1'}, {label: 'Row 2'}]};
  const withNotice = {...basePanel, notice: {text: 'Notice', kind: 'warning'}};
  assert.equal(measurePanel(layout, basePanel, 0).height, measurePanel(layout, withNotice, 0).height);
  const compactPanel = {title: 'Compact', compact: true, options: [{label: 'Off'}, {label: 'Low'}]};
  assert.equal(
    measurePanel(layout, {...compactPanel, notice: {text: 'Notice', kind: 'warning'}}, 0).height,
    measurePanel(layout, compactPanel, 0).height + 1,
  );
});
