import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, rm, writeFile, appendFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Chat} from '../dist/chat.js';
import guard from '../dist/orchestrator-extension.js';
import {gitDiffIndex, diffPage} from '../dist/git.js';
import {chatActivity} from '../dist/app-helpers.js';
import {listSessions, searchHistory, clearHistoryIndex} from '../dist/sessions.js';
import {matchPaths, projectFiles, referencePreview, searchPaths} from '../dist/references.js';
import {recoverDraftFiles} from '../dist/attachments.js';
import {Jobs} from '../dist/jobs.js';
import {parseControls, defaultControls} from '../dist/shortcuts.js';
import {matchingSlashItems, slashItems} from '../dist/command-palette.js';

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-chat-review-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const git = (args, input) => execFileSync('git', args, {cwd, input, encoding: 'utf8'}).trim();
  git(['init', '-q']);
  return {cwd, git};
}

test('chat activity follows running tools and unresolved supervisor requests', () => {
  const pending = {kind: 'supervisor', runId: 'one'};
  const latest = {kind: 'supervisor'};
  const resolved = {...pending, resolved: true};
  const waiting = {kind: 'tool', status: 'waiting'};
  const activity = chatActivity([pending, waiting, latest, resolved]);
  assert.equal(activity.pendingSupervisorByRun.get('one'), pending);
  assert.equal(activity.latestUnresolvedSupervisor, latest);
  assert.equal(activity.hasActiveTool, true);
  assert.equal(activity.hasRunningTool, false);
  assert.equal(activity.lastToolIndex, 1);
  assert.equal(chatActivity([{...waiting, status: 'running'}]).hasRunningTool, true);
  assert.equal(chatActivity([resolved]).pendingSupervisorByRun.size, 0);
});

test('session list caches over 512 files and reads only a linear append on large sessions', async (t) => {
  const {cwd} = await workspace(t);
  const line = (entry) => JSON.stringify(entry) + '\n';
  const file = join(cwd, 'big.jsonl');
  const list = () => listSessions(cwd, file);
  for (let i = 0; i < 520; i++)
    await writeFile(join(cwd, i + '.jsonl'), line({type: 'session', id: String(i)}));
  const header = line({type: 'session', id: 'big'});
  const prompt = line({
    type: 'message',
    id: 'u',
    parentId: null,
    message: {role: 'user', content: 'First question'},
  });
  const answer = line({
    type: 'message',
    id: 'a',
    parentId: 'u',
    message: {role: 'assistant', content: 'x'.repeat(200000)},
  });
  await writeFile(file, header + prompt + answer);
  assert.equal((await list()).length, 521);
  const fs = (await import('node:fs/promises')).default;
  const {syncBuiltinESMExports} = await import('node:module');
  const {open, readFile} = fs;
  let bytes = 0;
  const paths = [];
  try {
    fs.readFile = (path, ...args) => {
      paths.push(path);
      return readFile(path, ...args);
    };
    fs.open = async (path, ...args) => {
      paths.push(path);
      const handle = await open(path, ...args);
      const read = handle.read.bind(handle);
      handle.read = async (...params) => {
        const result = await read(...params);
        bytes += result.bytesRead;
        return result;
      };
      return handle;
    };
    syncBuiltinESMExports();
    assert.equal((await list()).length, 521);
    assert.deepEqual(paths, []);
    await appendFile(file, line({type: 'session_info', id: 'n', parentId: 'a', name: '改名'}));
    const renamed = (await list()).find((s) => s.id === 'big');
    assert.equal(renamed.title, '改名');
    assert.equal(renamed.messages, 2);
    assert.deepEqual(paths, [file]);
    assert.ok(bytes > 0 && bytes < 4096);
    await appendFile(
      file,
      line({type: 'message', id: 'fork', parentId: 'u', message: {role: 'user', content: 'Branch'}}),
    );
    const branch = (await list()).find((s) => s.id === 'big');
    assert.equal(branch.messages, 2);
    assert.equal(branch.preview, 'Branch');
    assert.equal(branch.title, '改名');
    await appendFile(file, line({type: 'session_info', id: 'clear', parentId: 'fork', name: ''}));
    assert.equal((await list()).find((s) => s.id === 'big').title, 'First question');
  } finally {
    fs.open = open;
    fs.readFile = readFile;
    syncBuiltinESMExports();
  }
});

test('session metadata handles split headers, interrupted appends and truncation', async (t) => {
  const {cwd} = await workspace(t);
  const file = join(cwd, 'split.jsonl');
  const list = async () => (await listSessions(cwd, file))[0];
  const header = JSON.stringify({type: 'session', id: 'split'});
  const answer = JSON.stringify({
    type: 'message',
    id: 'a',
    parentId: null,
    message: {role: 'assistant', content: 'x'.repeat(150000)},
  });
  await writeFile(file, header.padEnd(65520) + '\n' + answer + '\r\n');
  assert.equal((await list()).messages, 1);
  const name = JSON.stringify({type: 'session_info', id: 'n', parentId: 'a', name: '新标题'});
  await appendFile(file, name.slice(0, -1));
  assert.equal((await list()).customName, undefined);
  await appendFile(file, '}\n');
  assert.equal((await list()).title, '新标题');
  await writeFile(file, header + '\n');
  assert.equal((await list()).messages, 0);
  assert.equal((await list()).customName, undefined);
});

test('plan blocks shell, edits and arbitrary extension tools until explicitly released', async () => {
  const hooks = {};
  guard({
    registerTool() {},
    on(name, fn) {
      hooks[name] = fn;
    },
    registerCommand(name, cmd) {
      hooks[name] = cmd.handler;
    },
  });
  const call = (toolName) => hooks.tool_call({toolName});
  assert.equal(call('bash'), undefined);
  await hooks.__pi_chat_plan('on');
  for (const name of ['read', 'grep', 'find', 'ls']) assert.equal(call(name), undefined);
  for (const name of ['write', 'edit', 'bash', 'subagent', 'custom']) assert.equal(call(name).block, true);
  await hooks.__pi_chat_plan('off');
  assert.equal(call('edit'), undefined);
});

test('Git lists untracked files after 50 and pages literal paths', async (t) => {
  const {cwd, git} = await workspace(t);
  for (let i = 0; i < 61; i++) await writeFile(join(cwd, 'file' + i), 'test');
  await writeFile(join(cwd, '[literal]'), 'a\n'.repeat(1520));
  await writeFile(join(cwd, 'binary'), Buffer.from([0, 1, 2]));
  await writeFile(join(cwd, '中文.txt'), 'one\n');
  git(['add', '中文.txt']);
  await appendFile(join(cwd, '中文.txt'), 'two\n');
  const files = await gitDiffIndex(cwd);
  assert.equal(files.length, 65);
  assert.equal(files.filter((f) => f.section === 'Untracked').length, 63);
  assert.ok(files.every((f) => !('lines' in f)));
  const literal = files.find((f) => f.path === '[literal]');
  const page = await diffPage(cwd, literal);
  assert.equal((await diffPage(cwd, literal, 0, Infinity, undefined, true)).lines.length, 1520);
  assert.ok(page.more);
  assert.equal((await diffPage(cwd, literal, page.lines.length)).lines.length, 20);
  await assert.rejects(
    diffPage(
      cwd,
      files.find((f) => f.path === 'binary'),
    ),
    /二进制|Binary/,
  );
  assert.ok(
    (
      await diffPage(
        cwd,
        files.find((f) => f.section === 'Unstaged'),
      )
    ).lines.includes('+two'),
  );
  assert.ok(
    (
      await diffPage(
        cwd,
        files.find((f) => f.section === 'Staged'),
      )
    ).lines.includes('+one'),
  );
});

test('file beyond 15k is searchable, with ranges, symbol hints and preference', async (t) => {
  const {cwd, git} = await workspace(t);
  const hash = git(['hash-object', '-w', '--stdin'], 'abc');
  git(
    ['update-index', '--index-info'],
    Array.from({length: 15010}, (_, i) => '100644 ' + hash + '\tf' + String(i).padStart(5, '0') + '\n').join(
      '',
    ),
  );
  const files = await projectFiles(cwd, '', new AbortController().signal);
  assert.equal(files.length, 15010);
  assert.equal(matchPaths(files, 'f15009:2-4')[0], 'f15009:2-4');
  assert.equal(matchPaths(files, 'f#test', ['f15009'])[0], 'f15009#test');
  await writeFile(join(cwd, 'f15009'), 'one\ntest\ntail');
  assert.deepEqual(await referencePreview(cwd, 'f15009:2-2'), ['2  test']);
  assert.equal((await referencePreview(cwd, 'f15009#test'))[0], '2  test');
  await writeFile(join(cwd, 'f15009'), 'x'.repeat(210) + '\nline'.repeat(16));
  const preview = await referencePreview(cwd, 'f15009');
  assert.match(preview[0], /…$/);
  assert.match(preview.at(-1), /预览已截断/);
});

test('history hit metadata, changes, cancellation and private content', async (t) => {
  const {cwd} = await workspace(t);
  const path = join(cwd, 'history');
  const entry = (role, content) =>
    JSON.stringify({type: 'message', id: 'm1', message: {role, content}}) + '\n';
  await writeFile(
    path,
    entry('user', '历史消息') +
      entry('assistant', [{type: 'thinking', thinking: 'private'}]) +
      entry('toolResult', 'private'),
  );
  const snippets = new Map();
  const search = (q, signal = new AbortController().signal) =>
    searchHistory([{path, id: 's'}], q, signal, snippets);
  assert.ok((await search('历史')).has('s'));
  assert.equal(snippets.get('s').id, 'm1');
  assert.equal((await search('private')).size, 0);
  await appendFile(path, entry('assistant', [{type: 'text', text: '新增内容'}]));
  assert.ok((await search('新增')).has('s'));
  assert.equal((await search('新增', AbortSignal.abort())).size, 0);
  clearHistoryIndex();
});

test('jobs cap logs, remove escape sequences, report exits and stop process groups', async (t) => {
  const {cwd} = await workspace(t);
  const jobs = new Jobs(cwd, () => {});
  t.after(() => jobs.close());
  const job = jobs.start("printf '%70000s\\033[31mend\\033[0m' x");
  for (let n = 0; n < 100 && !job.end; n++) await delay(20);
  assert.equal(job.status, 'exit 0');
  assert.equal(job.log.length, 65536);
  assert.ok(job.log.endsWith('end'));
  const slow = jobs.start('sleep 60');
  jobs.stop(slow.id);
  for (let n = 0; n < 100 && !slow.end; n++) await delay(20);
  assert.equal(slow.status, 'stopped');
});

test('validated attachment restore, control defaults and exact aliases', () => {
  assert.deepEqual(recoverDraftFiles('[{"name":"note.txt","text":"abc","size":1}]'), [
    {name: 'note.txt', text: 'abc', size: 3},
  ]);
  assert.deepEqual(recoverDraftFiles('invalid'), []);
  assert.deepEqual(parseControls(['invalid']), defaultControls);
  const commands = slashItems([], true);
  assert.ok(!matchingSlashItems(commands, '/').some((c) => c.command === '/fork'));
  assert.equal(matchingSlashItems(commands, '/fork')[0].command, '/fork');
});

test('plan preflight fails closed, restores original text and denies peers', async (t) => {
  const {cwd} = await workspace(t);
  const chat = new Chat({cwd, executable: 'pi'});
  t.after(() => chat.close());
  const requests = [];
  chat.snapshot().phase = 'ready';
  chat.rpc.call = async (req) => {
    requests.push(req);
    return {commands: []};
  };
  chat.planning = true;
  assert.equal(await chat.prompt('from peer', [], 'peer'), false);
  assert.equal(await chat.prompt('/__pi_chat_plan off'), false);
  await chat.runBash('echo blocked');
  assert.equal(requests.length, 0);
  await chat.prompt('wrapped instructions', [], 'local', 'original request');
  assert.deepEqual(
    requests.map((r) => r.type),
    ['get_commands'],
  );
  assert.equal(chat.snapshot().draft.text, 'original request');
  assert.equal(chat.snapshot().phase, 'ready');
  assert.ok(chat.snapshot().notice.error);
});

test('large path searches preserve ranking, yield and can be cancelled', async () => {
  const paths = Array.from({length: 80000}, (_, i) => 'src/' + i + '/app.ts');
  const preferred = paths.slice(-3);
  const expected = matchPaths(paths, 'app:1-2', preferred);
  assert.equal(expected.length, 100);
  assert.deepEqual(
    expected.slice(0, 3),
    preferred.map((p) => p + ':1-2'),
  );
  const controller = new AbortController();
  assert.deepEqual(await searchPaths(paths, 'app:1-2', preferred, controller.signal), expected);
  const scan = searchPaths(paths, 'app', preferred, controller.signal);
  controller.abort();
  assert.deepEqual(await scan, []);
});

test('diff pages cap long lines, preserve UTF-8 and invalidate offsets on write', async (t) => {
  const {cwd} = await workspace(t);
  const file = {path: 'bundle.js', section: 'Untracked'};
  const path = join(cwd, file.path);
  await writeFile(path, 'a'.repeat(2 ** 20) + '\r\n第二行\nthird');
  const page = await diffPage(cwd, file, 0, 1);
  assert.ok(page.more);
  assert.equal(page.lines[0].length, 8194);
  const full = await diffPage(cwd, file, 0, Infinity, undefined, true);
  assert.equal(full.lines[0].length, 1 + 2 ** 20);
  assert.deepEqual(full.lines.slice(1), ['+第二行', '+third']);
  assert.deepEqual((await diffPage(cwd, file, 1)).lines, ['+第二行', '+third']);
  await writeFile(path, 'new\nreplacement');
  assert.deepEqual((await diffPage(cwd, file, 1)).lines, ['+replacement']);
  await assert.rejects(diffPage(cwd, file, 0, 80, AbortSignal.abort()), {name: 'AbortError'});
});

test('history search keeps recent sessions cached under pressure and respects changes', async (t) => {
  const {cwd} = await workspace(t);
  clearHistoryIndex();
  t.after(clearHistoryIndex);
  const sessions = Array.from({length: 10}, (_, i) => ({id: String(i), path: join(cwd, String(i))}));
  const body = JSON.stringify({type: 'message', message: {role: 'user', content: 'x'.repeat(4000)}}) + '\n';
  for (const session of sessions) await writeFile(session.path, body.repeat(900));
  const search = (query) => searchHistory(sessions, query, new AbortController().signal);
  await search('absent');
  const fs = (await import('node:fs')).default;
  const {syncBuiltinESMExports} = await import('node:module');
  const reads = [];
  const original = fs.createReadStream;
  try {
    fs.createReadStream = (path, ...args) => {
      reads.push(path);
      return original(path, ...args);
    };
    syncBuiltinESMExports();
    await search('missing');
    assert.ok(reads.length > 0 && reads.length < 5);
    assert.ok(!reads.includes(sessions[0].path));
    await appendFile(sessions[0].path, body.replace('xxxx', 'hit!'));
    assert.ok((await search('hit!')).has('0'));
  } finally {
    fs.createReadStream = original;
    syncBuiltinESMExports();
  }
});
