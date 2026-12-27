import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';

import {attachmentPayload} from '../dist/attachments.js';
import {Chat} from '../dist/chat.js';
import {checkoutBranch, gitDiffIndex, gitStatus, gitSummary} from '../dist/git.js';
import {PiProcess} from '../dist/rpc.js';
import {listSessions, readLocal, searchHistory, writeLocal, writeLocalAsync} from '../dist/sessions.js';
import {openInRex, openWorkspace, rexContext} from '../dist/workspace.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

async function makeFixture(dir, name, lines) {
  const path = join(dir, name);
  await writeFile(path, ['#!' + process.execPath, ...lines].join('\n') + '\n', {mode: 0o700});
  return path;
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail('Timed out waiting for condition');
}

// ============================================================================
// PiProcess (src/rpc.ts)
// ============================================================================

test('PiProcess.close() resolves promptly even when a grandchild keeps stdout/stderr open', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-grandchild-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const script = await makeFixture(dir, 'pi-grandchild', [
    'const {spawn} = require("node:child_process");',
    // Spawn a grandchild inheriting stdout/stderr pipes that sleeps 30s; ignore stdin EOF briefly.
    'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {stdio: ["ignore", 1, 2]});',
    'process.on("SIGTERM", () => { try { g.kill("SIGKILL"); } catch {} process.exit(0); });',
    'process.stdin.resume();',
  ]);
  const rpc = new PiProcess(
    {cwd: dir, executable: script},
    () => {},
    () => {},
  );
  t.after(() => rpc.close());
  rpc.start();
  await new Promise((r) => setTimeout(r, 80));
  const t0 = Date.now();
  await rpc.close();
  assert.ok(Date.now() - t0 < 2500, 'close() must resolve promptly via SIGTERM/exit');
});

test('PiProcess detects crash via exit even when a grandchild keeps pipes open', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-crash-grandchild-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const script = await makeFixture(dir, 'pi-crash-gc', [
    'const {spawn} = require("node:child_process");',
    'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {stdio: ["ignore", 1, 2], detached: true});',
    'g.unref();',
    'process.stderr.write("boom from child\\n");',
    'setTimeout(() => process.exit(42), 30);',
  ]);
  const exits = [];
  const rpc = new PiProcess(
    {cwd: dir, executable: script},
    () => {},
    (err) => exits.push(err),
  );
  t.after(() => rpc.close());
  rpc.start();
  await waitFor(() => exits.length === 1, 1500);
  assert.match(exits[0].message, /42/);
  assert.match(exits[0].message, /boom from child/);
});

test('PiProcess stdin EPIPE does not suppress actual exit code and stderr diagnostics', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-epipe-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const script = await makeFixture(dir, 'pi-epipe', [
    'process.stderr.write("Fatal: corrupt session file\\n");',
    'process.exit(1);',
  ]);
  const exits = [];
  const rpc = new PiProcess(
    {cwd: dir, executable: script},
    () => {},
    (err) => exits.push(err),
  );
  t.after(() => rpc.close());
  rpc.start();
  // Immediately send a large payload to trigger stdin EPIPE while the child exits.
  await assert.rejects(rpc.call({type: 'prompt', message: 'x'.repeat(200_000)}));
  await waitFor(() => exits.length === 1, 1500);
  assert.match(exits[0].message, /Fatal: corrupt session file/);
  assert.match(exits[0].message, /1/);
});

test('PiProcess isolates throwing onEvent callbacks, handles chunked large lines, and flushes final partial line on end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-chunked-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const script = await makeFixture(dir, 'pi-chunked', [
    'let buf = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", c => {',
    '  buf += c;',
    '  let idx;',
    '  while ((idx = buf.indexOf("\\n")) !== -1) {',
    '    const req = JSON.parse(buf.slice(0, idx));',
    '    buf = buf.slice(idx + 1);',
    '    if (req.type === "get_state") {',
    '      process.stdout.write(JSON.stringify({type: "agent_start"}) + "\\n");',
    '      const big = JSON.stringify({type: "response", command: "get_state", id: req.id, success: true, data: {sessionId: "s1", pad: "A".repeat(120000)}}) + "\\n";',
    '      for (let i = 0; i < big.length; i += 1024) process.stdout.write(big.slice(i, i + 1024));',
    '    } else if (req.type === "get_commands") {',
    '      // Write final response WITHOUT trailing newline and exit immediately.',
    '      process.stdout.write(JSON.stringify({type: "response", command: "get_commands", id: req.id, success: true, data: {commands: []}}));',
    '      process.exit(0);',
    '    }',
    '  }',
    '});',
  ]);
  const events = [];
  const rpc = new PiProcess(
    {cwd: dir, executable: script},
    (ev) => {
      events.push(ev.type);
      throw new Error('listener boom');
    },
    () => {},
  );
  t.after(() => rpc.close());
  rpc.start();
  const state = await rpc.call({type: 'get_state'});
  assert.equal(state.sessionId, 's1');
  assert.equal(state.pad.length, 120000);
  assert.deepEqual(events, ['agent_start']);
  const cmds = await rpc.call({type: 'get_commands'});
  assert.deepEqual(cmds.commands, []);
  await rpc.close();
  // Post-close respond is a safe no-op and call rejects cleanly.
  rpc.respond({type: 'extension_ui_response', id: 'x', cancelled: true});
  await assert.rejects(rpc.call({type: 'get_state'}), /Pi 未连接/);
});

// ============================================================================
// Chat (src/chat.ts)
// ============================================================================

test('late RPC statistics cannot replace a newer refresh', async () => {
  const chat = new Chat({cwd: REPO_ROOT});
  let release;
  let cost = 1;
  chat.rpc.call = async ({type}) => {
    if (type === 'get_state') return {sessionId: 'one'};
    if (cost === 1)
      return new Promise((resolve) => {
        release = () => resolve({cost: 1});
      });
    return {cost};
  };
  const earlier = chat.refreshState();
  chat.event({type: 'queue_update', steering: [], followUp: []});
  cost = 2;
  await chat.refreshState();
  release();
  await earlier;
  assert.equal(chat.snapshot().stats.cost, 2);
});

test('empty startup defers model and session lists, shares requests and resets metadata on reload', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-chat-lazy-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const file = join(cwd, 'one.jsonl');
  await writeFile(file, JSON.stringify({type: 'session', id: 'one'}) + '\n');
  const log = join(cwd, 'calls');
  const executable = await makeFixture(cwd, 'pi-mock', [
    'const file = ' + JSON.stringify(file) + ';',
    'const log = ' + JSON.stringify(log) + ';',
    'require("node:readline").createInterface({input:process.stdin}).on("line", line=>{',
    '  const {type:command,id} = JSON.parse(line);',
    '  require("node:fs").appendFileSync(log,command+"\\n");',
    '  const data = {get_state:{sessionId:"one",sessionFile:file,model:{id:"current"}},',
    '    get_entries:{entries:[],leafId:null},get_session_stats:{cost:0},get_commands:{commands:[{name:"custom"}]},',
    '    get_available_models:{models:[{id:"other",name:"Other"}]},new_session:{cancelled:false}}[command];',
    '  console.log(JSON.stringify({type:"response",command,id,success:true,data}));',
    '});',
  ]);
  const chat = new Chat({cwd, executable});
  t.after(() => chat.close());
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n');
  await chat.start();
  await waitFor(() => chat.snapshot().commands.length);
  assert.deepEqual(await calls(), ['get_state', 'get_entries', 'get_session_stats', 'get_commands']);
  assert.equal(chat.snapshot().state.model.id, 'current');
  assert.deepEqual(chat.snapshot().sessions, []);
  assert.equal((await chat.sessionCommands())[0].name, 'custom');
  const scan = chat.refreshSessions();
  assert.equal(chat.refreshSessions(), scan);
  await scan;
  assert.equal(chat.snapshot().sessions[0].id, 'one');
  const git = chat.refreshGit();
  assert.equal(chat.refreshGit(), git);
  await git;
  await Promise.all([chat.models(), chat.models()]);
  assert.equal((await chat.models())[0].id, 'other');
  assert.ok(await chat.switchSession());
  await waitFor(() => chat.snapshot().stats);
  const before = await calls();
  assert.equal(before.filter((c) => c === 'get_commands').length, 1);
  assert.equal(before.filter((c) => c === 'get_available_models').length, 1);
  assert.ok(await chat.reload());
  await chat.models();
  const after = await calls();
  assert.equal(after.filter((c) => c === 'get_commands').length, 2);
  assert.equal(after.filter((c) => c === 'get_available_models').length, 2);
});

test('rename updates the active title and list together even without a Pi change event', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-rename-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const session = join(dir, 'history.jsonl');
  await writeFile(session, JSON.stringify({type: 'session', id: 's1', cwd: dir}) + '\n');
  const fixture = await makeFixture(dir, 'pi-mock', [
    'const file = ' + JSON.stringify(session) + ';',
    'require("node:readline").createInterface({input:process.stdin}).on("line", line=>{',
    '  const req = JSON.parse(line);',
    '  let data;',
    '  if(req.type==="get_state") data={sessionId:"s1",sessionFile:file};',
    '  else if(req.type==="get_entries") data={entries:[],leafId:null};',
    '  else if(req.type==="set_session_name") require("node:fs").appendFileSync(file,JSON.stringify({type:"session_info",name:req.name})+"\\n");',
    '  else return;',
    '  console.log(JSON.stringify({type:"response",id:req.id,command:req.type,success:true,data}));',
    '});',
  ]);
  const chat = new Chat({cwd: dir, executable: fixture});
  t.after(() => chat.close());
  await chat.start();
  await chat.refreshSessions();
  for (const title of ['第一版', '第二版 🚀']) {
    assert.ok(await chat.renameSession(title));
    assert.equal(chat.snapshot().state.sessionName, title);
    assert.equal(chat.snapshot().sessions[0].title, title);
    await chat.refreshSessions();
    assert.equal(chat.snapshot().sessions[0].customName, title);
  }
});

test('Chat state machine: prompt boolean return, streaming coalescing, stop abort failure, bash streaming & steer guards, queue recovery, handled session switch, setPinned', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-state-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  const fixture = await makeFixture(dir, 'pi-mock', [
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'let sessionId = "s1";',
    'let sessionFile = ' + JSON.stringify(join(dir, 's1.jsonl')) + ';',
    'let entries = [{type: "message", id: "u0", parentId: null, message: {role: "user", content: "initial"}}];',
    'let failNextAbort = false;',
    'let failNextClearQueue = false;',
    'let queuedSteering = [];',
    'let bashTimer = null;',
    'let bashReqId = null;',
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
    '    switch (req.type) {',
    '      case "get_state":',
    '        ok({sessionId, sessionFile, thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: entries.length, pendingMessageCount: queuedSteering.length});',
    '        break;',
    '      case "get_entries":',
    '        ok({entries, leafId: entries.length ? entries[entries.length - 1].id : null});',
    '        break;',
    '      case "get_session_stats":',
    '        ok({sessionId, sessionFile, userMessages: 1, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: entries.length, tokens: {input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15}, cost: 0});',
    '        break;',
    '      case "get_commands": ok({commands: []}); break;',
    '      case "prompt": {',
    '        if (req.message === "/ext-switch") {',
    '          sessionId = "s2";',
    '          sessionFile = ' + JSON.stringify(join(dir, 's2.jsonl')) + ';',
    '          entries = [{type: "message", id: "u2", parentId: null, message: {role: "user", content: "new session msg"}}];',
    '          ok({disposition: "handled"});',
    '          break;',
    '        }',
    '        if (req.message === "hang-abort") {',
    '          failNextAbort = true;',
    '          ok({disposition: "started"});',
    '          send({type: "agent_start"});',
    '          break;',
    '        }',
    '        if (req.message === "stream-many") {',
    '          ok({disposition: "started"});',
    '          send({type: "agent_start"});',
    '          for (let i = 0; i < 20; i++) {',
    '            send({type: "message_update", usage: {}, assistantMessageEvent: {type: "text_delta", contentIndex: 0, delta: "t" + i + " "}});',
    '          }',
    '          setTimeout(() => {',
    '            send({type: "message_end", message: {role: "assistant", content: [{type: "text", text: "final reply"}]}});',
    '            send({type: "agent_settled", aborted: false});',
    '          }, 40);',
    '          break;',
    '        }',
    '        ok({disposition: "started"});',
    '        send({type: "agent_start"});',
    '        send({type: "agent_settled", aborted: false});',
    '        break;',
    '      }',
    '      case "steer":',
    '        queuedSteering.push(req.message);',
    '        send({type: "queue_update", steering: [...queuedSteering], followUp: []});',
    '        ok({disposition: "queued"});',
    '        break;',
    '      case "clear_queue": {',
    '        if (failNextClearQueue) { failNextClearQueue = false; err("queue locked"); break; }',
    '        const s = queuedSteering.splice(0);',
    '        send({type: "queue_update", steering: [], followUp: []});',
    '        ok({steering: s, followUp: []});',
    '        break;',
    '      }',
    '      case "abort": {',
    '        if (failNextAbort) { failNextAbort = false; err("abort failed"); break; }',
    '        ok();',
    '        send({type: "agent_settled", aborted: true});',
    '        break;',
    '      }',
    '      case "bash": {',
    '        bashReqId = req.id;',
    '        send({type: "bash_execution_update", id: req.id, delta: "line1\\n"});',
    '        bashTimer = setTimeout(() => {',
    '          send({type: "bash_execution_update", id: req.id, delta: "line2\\n"});',
    '          ok({output: "line1\\nline2\\n", exitCode: 0, cancelled: false, truncated: false});',
    '          bashTimer = null;',
    '        }, 80);',
    '        break;',
    '      }',
    '      case "abort_bash": {',
    '        ok();',
    '        // Simulate late bash exit AFTER abort_bash already returned.',
    '        if (bashTimer) {',
    '          clearTimeout(bashTimer);',
    '          const id = bashReqId;',
    '          setTimeout(() => {',
    '            send({type: "response", command: "bash", id, success: true, data: {output: "aborted late", exitCode: 130, cancelled: true, truncated: false}});',
    '          }, 50);',
    '        }',
    '        break;',
    '      }',
    '      case "switch_session":',
    '        sessionId = "s3";',
    '        sessionFile = req.sessionPath;',
    '        entries = [{type: "message", id: "u3", parentId: null, message: {role: "user", content: "switched session"}}];',
    '        ok({cancelled: false});',
    '        break;',
    '      default: ok();',
    '    }',
    '  }',
    '});',
  ]);

  // Seed session file for listSessions + setPinned test
  await writeFile(join(dir, 's1.jsonl'), JSON.stringify({type: 'session', id: 's1', cwd: dir}) + '\n');

  const chat = new Chat({cwd: dir, executable: fixture});
  t.after(() => chat.close());
  await chat.start();
  await waitFor(() => chat.snapshot().phase === 'ready');

  // 1. Empty prompt returns false without mutating state.
  assert.equal(await chat.prompt('   '), false);
  assert.equal(chat.snapshot().phase, 'ready');

  // 2. Streaming coalescing: 20 rapid text_delta events should trigger far fewer than 40 notifications.
  let notifications = 0;
  const unsub = chat.subscribe(() => {
    notifications++;
  });
  assert.equal(await chat.prompt('stream-many'), true);
  await waitFor(() => chat.snapshot().phase === 'ready');
  unsub();
  assert.ok(notifications < 20, `expected coalesced notifications (<20), got ${notifications}`);
  assert.ok(chat.snapshot().items.some((i) => i.kind === 'assistant' && i.text === 'final reply'));

  // 3. Extension slash command returning 'handled' that switches session reloads transcript.
  assert.equal(await chat.prompt('/ext-switch'), true);
  await waitFor(() => chat.snapshot().state?.sessionId === 's2');
  assert.deepEqual(
    chat.snapshot().items.map((i) => i.text),
    ['new session msg'],
  );

  // 4. Steer/followUp rejected during runBash + live bash_execution_update streaming + late bash vs stop/switch race.
  const bashPromise = chat.runBash('slow-cmd');
  assert.equal(chat.snapshot().canGuide, false);
  assert.equal(chat.snapshot().phase, 'working');
  assert.equal(await chat.steer('should be rejected'), false);
  assert.equal(await chat.followUp('also rejected'), false);
  assert.match(chat.snapshot().notice?.text ?? '', /Shell 命令执行期间/);
  await waitFor(() => chat.snapshot().items.some((i) => i.kind === 'tool' && i.output.includes('line1')));
  // Stop bash -> phase becomes ready immediately, then switch session BEFORE late bash response arrives.
  await chat.stop();
  assert.equal(chat.snapshot().phase, 'ready');
  assert.equal(await chat.switchSession(join(dir, 's3.jsonl')), true);
  await bashPromise;
  // Wait past the 50ms late bash response and verify s3 transcript & phase were NOT corrupted!
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(chat.snapshot().state?.sessionId, 's3');
  assert.equal(chat.snapshot().phase, 'ready');
  assert.deepEqual(
    chat.snapshot().items.map((i) => i.text),
    ['switched session'],
  );

  // 5. stop() abort failure does NOT falsely settle to 'ready', AND queue withdrawal recovers text attachments intact.
  assert.equal(await chat.prompt('hang-abort'), true);
  await waitFor(() => chat.snapshot().phase === 'working');
  const textFile = {name: 'notes.txt', size: 11, text: 'hello world'};
  assert.equal(await chat.steer('check this', [textFile]), true);
  assert.equal(chat.snapshot().queuedCount, 1);
  // First stop() hits failing abort -> must stay 'working' and recover draft + textFile attachment!
  await chat.stop();
  assert.equal(chat.snapshot().phase, 'working');
  assert.equal(chat.snapshot().activity, 'Running…');
  assert.equal(chat.snapshot().draft?.text, 'check this');
  assert.equal(chat.snapshot().draft?.files?.[0]?.name, 'notes.txt');
  assert.equal(chat.snapshot().draft?.files?.[0]?.text, 'hello world');
  // Second stop() succeeds cleanly.
  await chat.stop();
  assert.equal(chat.snapshot().phase, 'ready');

  // 6. setPinned optimistically updates sessions in-place and persists pin marker.
  await chat.refreshSessions();
  const pin = chat.setPinned('s1', true);
  const unpin = chat.setPinned('s1', false);
  assert.equal(chat.snapshot().sessions.find((s) => s.id === 's1')?.pinned, false);
  await Promise.all([pin, unpin, chat.refreshSessions()]);
  assert.equal(chat.snapshot().sessions.find((s) => s.id === 's1')?.pinned, false);
  await chat.refreshSessions();
  assert.equal(chat.snapshot().sessions.find((s) => s.id === 's1')?.pinned, false);
  await chat.setPinned({id: 's1', path: join(dir, 's1.jsonl'), title: 's1', modified: 0}, true);
  assert.equal(chat.snapshot().sessions.find((s) => s.id === 's1')?.pinned, true);
  await chat.refreshSessions();
  assert.equal(chat.snapshot().sessions.find((s) => s.id === 's1')?.pinned, true);
});

test('Chat handles compaction steer guard, aborted compaction_end without transcript error, preflight stop, and preserves queuedCount on get_state failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-edge-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, {recursive: true, force: true});
  });

  const fixture = await makeFixture(dir, 'pi-edge', [
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'let failState = false;',
    'let abortCalls = 0;',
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
    '    switch (req.type) {',
    '      case "get_state":',
    '        if (failState) { err("temporary state error"); break; }',
    '        ok({sessionId: "e1", sessionFile: ' +
      JSON.stringify(join(dir, 'e1.jsonl')) +
      ', thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0});',
    '        break;',
    '      case "get_entries": ok({entries: [], leafId: null}); break;',
    '      case "get_session_stats": ok({sessionId: "e1", userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}, cost: 0}); break;',
    '      case "get_commands": ok({commands: []}); break;',
    '      case "compact":',
    '        send({type: "compaction_start", reason: "manual"});',
    '        setTimeout(() => {',
    '          failState = true;',
    '          send({type: "queue_update", steering: ["keep-me"], followUp: []});',
    '          send({type: "compaction_end", reason: "manual", aborted: true, willRetry: false, errorMessage: "Compaction cancelled"});',
    '          err("Compaction cancelled");',
    '        }, 60);',
    '        break;',
    '      case "prompt":',
    '        if (req.message === "slow-preflight") {',
    '          // Delay preflight disposition while client presses stop().',
    '          setTimeout(() => {',
    '            ok({disposition: "started"});',
    '            send({type: "agent_start"});',
    '          }, 80);',
    '          break;',
    '        }',
    '        ok({disposition: "handled"});',
    '        break;',
    '      case "clear_queue": ok({steering: [], followUp: []}); break;',
    '      case "abort":',
    '        abortCalls++;',
    '        ok();',
    '        if (abortCalls >= 2) send({type: "agent_settled", aborted: true});',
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

  // 1. Steer/followUp rejected during compact(); aborted compaction_end does NOT append error item;
  //    failed get_state in refresh() does NOT clobber queuedCount to 0.
  const compactPromise = chat.compact();
  assert.equal(chat.snapshot().canGuide, false);
  assert.equal(chat.snapshot().phase, 'working');
  assert.equal(await chat.steer('blocked during compact'), false);
  assert.match(chat.snapshot().notice?.text ?? '', /上下文压缩期间/);
  assert.equal(await compactPromise, false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    chat.snapshot().items.some((i) => i.kind === 'error'),
    false,
    'aborted compaction must not add transcript error item',
  );
  assert.equal(chat.snapshot().queuedCount, 1, 'failed get_state must not reset queuedCount to 0');

  // 2. Stopping during prompt preflight holds stopping until preflight resolves and aborts the started run cleanly.
  const promptPromise = chat.prompt('slow-preflight');
  const working = chat.snapshot();
  assert.equal(working.canGuide, true);
  assert.equal(chat.snapshot().phase, 'working');
  await chat.stop();
  assert.equal(chat.snapshot().canGuide, false);
  assert.equal(working.canGuide, true);
  assert.equal(chat.snapshot().phase, 'stopping');
  await promptPromise;
  await waitFor(() => chat.snapshot().phase === 'ready');
});

// ============================================================================
// sessions (src/sessions.ts)
// ============================================================================

test('sessions: tilde PI_CODING_AGENT_DIR, symlinks, active branch filtering, surrogate-safe preview, caching, writeLocalAsync, searchHistory', async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'pi-home-'));
  const project = await mkdtemp(join(tmpdir(), 'pi-proj-'));
  const oldHome = process.env.HOME;
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.PI_CODING_AGENT_DIR = '~/.pi-custom';
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    await rm(fakeHome, {recursive: true, force: true});
    await rm(project, {recursive: true, force: true});
  });

  // writeLocal / writeLocalAsync write under expanded ~/ (NOT literal ./~/)
  assert.equal(writeLocal('k1', 'v1'), true);
  assert.equal(readLocal('k1'), 'v1');
  assert.equal(await writeLocalAsync('k2', 'v2'), true);
  assert.equal(readLocal('k2'), 'v2');
  assert.equal(await writeLocalAsync('k2', ''), true);
  assert.equal(readLocal('k2'), '');

  const realProj = await realpath(project);
  const slug = realProj.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-');
  const sessDir = join(fakeHome, '.pi-custom', 'sessions', '--' + slug + '--');
  await mkdir(sessDir, {recursive: true});

  // Tree session with abandoned branch + emoji right at preview index 119/120 boundary
  const emojiPreview = 'a'.repeat(119) + '🚀tail';
  const treeLines = [
    {type: 'session', id: 'tree-1', cwd: realProj},
    {type: 'message', id: 'e1', parentId: null, message: {role: 'user', content: 'Root question'}},
    {type: 'message', id: 'e2', parentId: 'e1', message: {role: 'assistant', content: 'Abandoned answer'}},
    {type: 'session_info', id: 'e3', parentId: 'e2', name: 'Session-wide Title'},
    {type: 'message', id: 'e4', parentId: 'e1', message: {role: 'assistant', content: 'Active answer'}},
    {type: 'message', id: 'e5', parentId: 'e4', message: {role: 'user', content: emojiPreview}},
  ];
  const realFile = join(project, 'external-session.jsonl');
  await writeFile(realFile, treeLines.map((x) => JSON.stringify(x)).join('\n') + '\n');
  // Symlinked .jsonl inside session dir must be discovered
  await symlink(realFile, join(sessDir, 'linked.jsonl'));

  const list1 = await listSessions(project);
  assert.equal(list1.length, 1);
  assert.equal(list1[0].id, 'tree-1');
  assert.equal(list1[0].title, 'Session-wide Title'); // Pi keeps the name across branches.
  assert.equal(list1[0].messages, 3); // e1 + e4 + e5 (NOT e2)
  assert.equal(list1[0].preview, 'a'.repeat(119)); // Did NOT leave a lone high surrogate!

  // Second call hits cache and matches identically
  const list2 = await listSessions(project);
  assert.deepEqual(list2, list1);
  const clear = {type: 'session_info', id: 'e6', parentId: 'e5', name: ''};
  await writeFile(realFile, JSON.stringify(clear) + '\n', {flag: 'a'});
  const [cleared] = await listSessions(project);
  assert.equal(cleared.title, 'Root question');
  assert.equal(cleared.customName, undefined);

  // searchHistory finds active text & handles quotes/special chars cleanly
  const ctrl = new AbortController();
  const hits = await searchHistory(list1, 'Active answer', ctrl.signal);
  assert.ok(hits.has('tree-1'));
});

test('sessions: relative PI_CODING_AGENT_DIR resolves consistently against process.cwd(), and writeLocalAsync never clobbers newer sync/async writes', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'pi-rel-work-'));
  const otherCwd = await mkdtemp(join(tmpdir(), 'pi-rel-cwd-'));
  const oldCwd = process.cwd();
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  process.chdir(work);
  process.env.PI_CODING_AGENT_DIR = './rel-agent';
  t.after(async () => {
    process.chdir(oldCwd);
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    await rm(work, {recursive: true, force: true});
    await rm(otherCwd, {recursive: true, force: true});
  });

  // 1. Relative PI_CODING_AGENT_DIR resolves against process.cwd(), matching pinDir/archiveDir/localFile even for a different --cwd.
  const realOther = await realpath(otherCwd);
  const slug = realOther.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-');
  const sessDir = join(work, 'rel-agent', 'sessions', '--' + slug + '--');
  await mkdir(sessDir, {recursive: true});
  await writeFile(
    join(sessDir, 'rel.jsonl'),
    JSON.stringify({type: 'session', id: 'rel-1', cwd: realOther}) + '\n',
  );
  const listed = await listSessions(otherCwd);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'rel-1');

  // 2. Sync writeLocal() supersedes an already-started writeLocalAsync() (no stale overwrite).
  const staleAsync = writeLocalAsync('race-key', 'stale-async-value');
  assert.equal(writeLocal('race-key', 'fresh-sync-value'), true);
  await staleAsync;
  assert.equal(readLocal('race-key'), 'fresh-sync-value');

  // 3. Concurrent writeLocalAsync() calls serialize per key so the last caller always wins.
  const writes = [];
  for (let i = 0; i < 10; i++) writes.push(writeLocalAsync('seq-key', 'v' + i));
  await Promise.all(writes);
  assert.equal(readLocal('seq-key'), 'v9');
});

// ============================================================================
// git (src/git.ts)
// ============================================================================

test('gitSummary & gitStatus handle Chinese paths, unmerged conflicts without double-counting, non-git dirs, and checkoutBranch does not hang on stdin hooks', async (t) => {
  const nonGit = await mkdtemp(join(tmpdir(), 'pi-nongit-'));
  const repo = await mkdtemp(join(tmpdir(), 'pi-git-core-'));
  t.after(async () => {
    await rm(nonGit, {recursive: true, force: true});
    await rm(repo, {recursive: true, force: true});
  });

  assert.deepEqual(await gitSummary(nonGit), {});

  const run = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    ).trim();

  run('init', '-b', 'main');
  await writeFile(join(repo, '中文文件.txt'), 'line1\n');
  const s1 = await gitSummary(repo);
  assert.deepEqual(s1.branch, {name: 'main', detached: false});
  assert.equal(s1.git?.untracked, 1);
  assert.ok(
    s1.git?.files.some((f) => f.includes('中文文件.txt')),
    'Chinese filename should not be octal-escaped',
  );

  run('add', '中文文件.txt');
  run('commit', '--no-gpg-sign', '-m', 'base');
  run('switch', '-c', 'other');
  await writeFile(join(repo, '中文文件.txt'), 'from other\n');
  run('commit', '--no-gpg-sign', '-am', 'other');
  run('switch', 'main');
  await writeFile(join(repo, '中文文件.txt'), 'from main\n');
  run('commit', '--no-gpg-sign', '-am', 'main');

  // Create a genuine UU merge conflict and verify it is NOT double-counted as both staged & modified
  try {
    run('merge', 'other');
  } catch {
    /* expected conflict */
  }
  const summaryConflict = await gitSummary(repo);
  const statusConflict = await gitStatus(repo);
  assert.equal(summaryConflict.git?.staged, 0);
  assert.equal(summaryConflict.git?.modified, 1);
  assert.equal(statusConflict?.staged, 0);
  assert.equal(statusConflict?.modified, 1);
  run('merge', '--abort');

  // Verify gitDiffIndex shows unescaped Chinese filename
  await writeFile(join(repo, '中文文件.txt'), 'edited\n');
  const review = (await gitDiffIndex(repo)).map((f) => f.path);
  assert.ok(review.includes('中文文件.txt'));
  run('restore', '中文文件.txt');

  // Verify checkoutBranch closes stdin so a post-checkout hook trying to read stdin never hangs
  const hooksDir = join(repo, '.test-hooks');
  await mkdir(hooksDir, {recursive: true});
  await writeFile(join(hooksDir, 'post-checkout'), '#!/bin/sh\nread -r line || true\nexit 0\n', {
    mode: 0o755,
  });
  run('config', 'core.hooksPath', hooksDir);
  await checkoutBranch(repo, 'other');
  assert.deepEqual((await gitSummary(repo)).branch, {name: 'other', detached: false});
});

// ============================================================================
// workspace (src/workspace.ts)
// ============================================================================

test('openWorkspace uses context.session (never block) for client ls -s, and openInRex guards leading-dash targets', async () => {
  const calls = [];
  await openWorkspace(rexContext({REX_BLOCK: 'block:1', REX_SESSION: 'sess:9'}), async (args) => {
    calls.push(args);
    if (args[0] === 'block') return '{}'; // no owner -> triggers client ls fallback
    if (args[0] === 'client') return JSON.stringify({clients: [{client_id: 'app:1', info: {kind: 'app'}}]});
    return '';
  });
  assert.deepEqual(calls, [
    ['block', 'call', 'size', '-b', 'block:1'],
    ['client', 'ls', '-s', 'sess:9', '--json'],
    ['-C', 'app:1', 'do', 'session.switch', '-b', 'block:1'],
  ]);

  const blockOnlyCalls = [];
  await openWorkspace(rexContext({REX_BLOCK: 'block:2'}), async (args) => {
    blockOnlyCalls.push(args);
    if (args[0] === 'block') throw new Error('unavailable');
    if (args[0] === 'client') return JSON.stringify({clients: [{client_id: 'app:2', info: {kind: 'app'}}]});
    return '';
  });
  assert.deepEqual(blockOnlyCalls[1], ['client', 'ls', '--json']);

  const openCalls = [];
  await openInRex({client: 'c1'}, '-leading-dash.md', async (args) => {
    openCalls.push(args);
    return '';
  });
  await openInRex({client: 'c1'}, '/normal/file.md', async (args) => {
    openCalls.push(args);
    return '';
  });
  assert.deepEqual(openCalls, [
    ['-C', 'c1', 'open', '--', '-leading-dash.md'],
    ['-C', 'c1', 'open', '/normal/file.md'],
  ]);
});

// ============================================================================
// Packaging, scripts, CLI & attachment payload roundtrip check
// ============================================================================

test('scripts/start.sh, scripts/install.sh, and .gitignore hygiene', async () => {
  await access(join(REPO_ROOT, 'scripts/install.sh'), constants.X_OK);
  await access(join(REPO_ROOT, 'scripts/start.sh'), constants.X_OK);
  assert.equal(spawnSync('sh', ['-n', join(REPO_ROOT, 'scripts/start.sh')]).status, 0);
  assert.equal(spawnSync('sh', ['-n', join(REPO_ROOT, 'scripts/install.sh')]).status, 0);

  // Missing node prints clean error without raw "command not found" noise
  const noNode = spawnSync('sh', [join(REPO_ROOT, 'scripts/start.sh'), '--version'], {
    env: {PATH: '/usr/bin:/bin'},
    encoding: 'utf8',
  });
  assert.equal(noNode.status, 1);
  assert.doesNotMatch(noNode.stderr, /command not found/i);
  assert.match(noNode.stderr, /当前为 未安装。/);

  const gitignore = await readFile(join(REPO_ROOT, '.gitignore'), 'utf8');
  assert.ok(gitignore.split('\n').includes('npm-shrinkwrap.json'));

  // Sanity-check attachmentPayload roundtrip shape used by Chat.restoreQueuedDraft
  const payload = attachmentPayload('hi', [{name: 'a.txt', size: 3, text: 'abc'}]);
  assert.ok(payload.message.includes('a.txt'));
});
