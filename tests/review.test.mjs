import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp, writeFile, symlink, rm, mkdir, readdir} from 'node:fs/promises';
import {capture, defaultReviewFiles, reviewCounts, verifyWorkingCopy, hash} from '../dist/review-snapshot.js';
import {reviewLineStats} from '../dist/review-protocol.js';
import {report, fixDraft, reviewPrompt, sanitized, patchPreview} from '../dist/review-protocol.js';
import {recent, saveRun} from '../dist/review-store.js';
import {ReviewManager, verify} from '../dist/review-manager.js';
import {aggregate} from '../dist/review-sources.js';
import {reviewChoices, useReview} from '../dist/use-review.js';
import {useDialogState} from '../dist/use-dialog.js';
import {formatSplitPreview} from '../dist/panels.js';
import {render} from 'ink';
import {createElement} from 'react';
import {PassThrough} from 'node:stream';
import {bindRoutes, reviewPi} from '../dist/review-adapters.js';
import {slashItems, commandChoices} from '../dist/command-palette.js';

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'review-git-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=fixture', '-c', 'user.email=a@example.com', '-c', 'commit.gpgSign=false', ...args],
      {cwd: dir, encoding: 'utf8'},
    ).trim();
  git('init', '-q');
  const write = (name, value) => writeFile(join(dir, name), value);
  await write('a.txt', 'old\n');
  git('add', 'a.txt');
  return {dir, git, write};
}
test('review snapshots separate unborn, staged, committed and net changes from nested cwd', async (t) => {
  const {dir, git, write} = await repo(t);
  assert.deepEqual(await reviewCounts(dir), {worktree: 1, staged: 1});
  await mkdir(join(dir, 'sub'));
  assert.match((await capture(dir, 'staged')).files[0].patch, /\+old/);
  assert.match((await capture(dir, 'worktree')).files[0].patch, /\+old/);
  git('commit', '-qm', 'root');
  const commit = git('rev-parse', 'HEAD');
  assert.match((await capture(dir, {commit})).files[0].patch, /\+old/);
  await write('a.txt', 'new\n');
  git('add', 'a.txt');
  await write('a.txt', 'old\n');
  assert.equal((await capture(dir, 'worktree')).files.length, 0);
  assert.deepEqual(await reviewCounts(join(dir, 'sub')), {worktree: 0, staged: 1});
  const staged = await capture(join(dir, 'sub'), 'staged');
  assert.match(staged.files[0].patch, /\+new/);
  await assert.rejects(verifyWorkingCopy(staged, ['a.txt']));
  await write('a.txt', 'new\n');
  await verifyWorkingCopy(staged, ['a.txt']);
  await write('a.txt', 'next\n');
  assert.equal((await capture(dir, 'staged')).id, staged.id);
  git('mv', 'a.txt', 'b.txt');
  await write('b.txt', 'old\n');
  assert.match((await capture(dir, 'worktree')).files[0].patch, /rename from a.txt/);
});
test('review file counts and default selection keep an untracked replacement private', async (t) => {
  const {dir, git, write} = await repo(t);
  git('commit', '-qm', 'base');
  git('rm', '--cached', 'a.txt');
  await write('a.txt', 'private replacement\n');
  const {files} = await capture(dir, 'worktree');
  const selected = new Set(defaultReviewFiles(files).map((f) => f.path));
  assert.doesNotMatch(reviewPrompt(files.filter((f) => selected.has(f.path))), /private replacement/);
  assert.equal(files.length, 1);
  assert.equal(files[0].untracked, true);
  assert.match(files[0].patch, /private replacement/);
  assert.match(files[0].patch, /-old/);
  assert.deepEqual(reviewLineStats(files[0].patch), {added: 1, removed: 1});
  assert.deepEqual(await reviewCounts(dir), {worktree: 1, staged: 1});
});
test('review file summary counts patch lines even when content looks like file headers', () => {
  assert.deepEqual(reviewLineStats('--- a/f\n+++ b/f\n@@ -1 +1,2 @@\n---old\n+++new\n+more\n'), {
    added: 2,
    removed: 1,
  });
  assert.deepEqual(reviewLineStats('@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n'), {
    added: 1,
    removed: 1,
  });
  assert.deepEqual(reviewLineStats('rename from a\nrename to b'), {added: 0, removed: 0});
});
test('review scope toggles cleanly with Enter/A/Space without losing selection or truncating split previews', async (t) => {
  const {dir, git, write} = await repo(t);
  git('commit', '-qm', 'base');
  await write('a.txt', 'changed\n');
  await write('one.txt', '1\n');
  await write('two.txt', '2\n');
  await write('.env', 'SECRET=1\n');
  let api, dlg;
  const chat = {
    options: {cwd: dir},
    snapshot: () => ({state: {sessionId: 's1', model: {provider: 'p', id: 'm'}}}),
    models: async () => [],
  };
  function Harness() {
    dlg = useDialogState();
    api = useReview({
      chat,
      state: {state: {sessionId: 's1'}},
      dialog: dlg,
      sessionEditor: {},
      setFocus: () => {},
      showFeedback: () => {},
    });
    return null;
  }
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  stdout.columns = 100;
  stdout.rows = 30;
  const app = render(createElement(Harness), {
    stdout,
    stdin,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  t.after(async () => {
    await api.close();
    app.unmount();
    app.cleanup();
  });
  const waitFor = async (fn) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.fail('Timed out waiting for review dialog state');
  };

  api.open();
  await waitFor(() => dlg.menu?.options?.length === 4);
  // Every home preview keeps its explanatory text untruncated even at 80-col preview width (31 cols).
  for (const row of dlg.menu.options) {
    const lines = formatSplitPreview(row.preview, 31, false, 10).map((l) => l.text);
    assert.ok(
      lines.every((line) => !line.endsWith('…')),
      'home preview truncated: ' + JSON.stringify(lines),
    );
  }

  // Open current changes (a.txt deleted in worktree + one.txt/two.txt untracked + .env excluded).
  dlg.menu.options[0].action();
  await waitFor(() => dlg.menu?.options?.some((o) => /预览发送内容|Preview request/.test(o.label)));
  // Confirm preview should not truncate its title or subtitle at 31 cols.
  for (const row of dlg.menu.options.filter((o) => o.preview?.length)) {
    const preview = formatSplitPreview(row.preview, 31, false, 10);
    assert.ok(!preview[0].text.endsWith('…'), 'confirm preview title truncated: ' + preview[0].text);
    if (preview[1])
      assert.ok(!preview[1].text.endsWith('…'), 'confirm preview subtitle truncated: ' + preview[1].text);
  }

  // Enter Review scope (blocked or unblocked).
  const scopeRow = dlg.menu.options.find((o) => /审查范围|Review scope/.test(o.label));
  scopeRow.action();
  await waitFor(() => dlg.menu?.options?.some((o) => o.detail === 'A'));
  const toggleIndex = dlg.menu.options.findIndex((o) => o.detail === 'A');
  const applyIndex = toggleIndex + 1;
  assert.ok(dlg.menu.options.some((o) => o.label.startsWith('× .env')));

  // Pressing A from the toggleAll row keeps selection on toggleIndex and never selects excluded .env.
  dlg.setSelection(toggleIndex);
  await waitFor(() => dlg.selection === toggleIndex);
  dlg.menu.reviewKey('a', {}, dlg.menu.options[toggleIndex], 80);
  await waitFor(() => dlg.menu.description.startsWith('3/4'));
  assert.equal(dlg.selection, toggleIndex);
  assert.ok(dlg.menu.options.some((o) => o.label === '× .env'));

  // Pressing Enter on the Clear-all / Select-all row toggles selection instead of exiting.
  dlg.menu.reviewKey('', {return: true}, dlg.menu.options[toggleIndex], 80);
  await waitFor(() => dlg.menu.description.startsWith('0/4'));
  assert.equal(dlg.selection, toggleIndex);
  assert.equal(dlg.menu.options[toggleIndex].detail, 'A');

  // Pressing Space on Apply scope must not accidentally submit.
  dlg.setSelection(applyIndex);
  await waitFor(() => dlg.selection === applyIndex);
  assert.equal(dlg.menu.reviewKey(' ', {}, dlg.menu.options[applyIndex], 80), false);
  assert.equal(dlg.menu.options[toggleIndex].detail, 'A');

  // Pressing Enter on Apply scope applies 0/4 selection and shows 0 B in confirm summary.
  dlg.menu.reviewKey('', {return: true}, dlg.menu.options[applyIndex], 80);
  await waitFor(() => dlg.menu?.options?.some((o) => /预览发送内容|Preview request/.test(o.label)));
  const previewOption = dlg.menu.options.find((o) => /预览发送内容|Preview request/.test(o.label));
  assert.equal(previewOption.detail, '0 B');
});
test('review excludes removed secrets, environment files and symlinks', async (t) => {
  const {dir, git, write} = await repo(t);
  await write('a.txt', '-----BEGIN PRIVATE KEY-----\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  await write('a.txt', 'removed');
  await write('.env.local', 'secret');
  await symlink(join(dir, 'a.txt'), join(dir, 'link'));
  const {files} = await capture(dir, 'worktree');
  assert.equal(files.length, 3);
  assert.ok(files.every((f) => f.excluded && !f.patch));
});
test('strict report validation, terminal sanitization, scoped decisions and stale detection', async (t) => {
  const {dir, write} = await repo(t);
  const snapshot = await capture(dir, 'worktree');
  const f = {
    path: 'a.txt',
    line: 1,
    side: 'new',
    title: '\x1b[31mIssue',
    severity: 'p1',
    description: 'impact',
    evidence: 'old',
  };
  const envelope = (findings) => JSON.stringify({schemaVersion: 1, summary: 'ok', findings});
  const body = envelope([{...f, evidence: 'const literal = "} {"'}]);
  assert.equal(report('Summary\n```json\n' + body + '\n```\nDone', snapshot.files).findings.length, 1);
  assert.equal(report('Result ' + body + ' done', snapshot.files).findings.length, 1);
  for (const line of [0, -1]) assert.throws(() => report(envelope([{...f, line}]), snapshot.files));
  assert.throws(() => report('Result ' + body + '\n```json\n' + body + '\n```', snapshot.files));
  const {findings} = report(envelope([f, {...f, line: 55}]), snapshot.files);
  assert.equal(findings[0].title, 'Issue');
  assert.equal(findings[1].verified, false);
  assert.throws(() => report(envelope([{...f, path: '../other'}]), snapshot.files));
  assert.throws(() => report('{}', snapshot.files));
  assert.throws(() => report(envelope([]) + envelope([]), snapshot.files));
  assert.equal(report(envelope([]), snapshot.files).findings.length, 0);
  assert.throws(() => fixDraft('id', findings));
  findings[0].decision = 'accepted';
  assert.match(fixDraft('id', findings), /Issue/);
  assert.doesNotMatch(fixDraft('id', findings), /"decision"|"verified"/);
  let done;
  const finished = new Promise((resolve) => {
    done = resolve;
  });
  const manager = new ReviewManager(
    () => {
      if (manager.run.status !== 'running') done();
    },
    async (_, prompt) => {
      assert.equal(prompt, reviewPrompt(snapshot.files));
      return envelope([f]);
    },
  );
  manager.start('session', {provider: 'local', id: 'test'}, snapshot, ['a.txt']);
  assert.throws(() => manager.start('other', {}, snapshot, ['a.txt']));
  await finished;
  assert.equal(manager.run.status, 'complete');
  await write('a.txt', 'changed');
  await assert.rejects(verify(manager.run));
});
test('review distinguishes timeout, cancellation and malformed output', async (t) => {
  const {dir} = await repo(t);
  const snap = await capture(dir, 'worktree');
  for (const status of ['timeout', 'cancelled', 'unstructured']) {
    let resolve;
    const done = new Promise((r) => {
      resolve = r;
    });
    const m = new ReviewManager(
      () => {
        if (m.run.status !== 'running') resolve();
      },
      async () => {
        await new Promise((r) => setTimeout(r, 60));
        return 'not JSON';
      },
      status === 'timeout' ? 20 : 3000,
    );
    m.start('A', {provider: 'test', id: 'fixture'}, snap, ['a.txt']);
    if (status === 'cancelled') await m.close();
    await done;
    assert.equal(m.run.status, status);
  }
});
test('review alias preserves a Pi command and waits for discovery', () => {
  const items = (commands, ready) =>
    slashItems(commands, false, ready).filter((x) => x.command === '/review');
  assert.equal(items([], false).length, 0);
  assert.equal(items([], true).length, 1);
  assert.equal(items([{name: 'review', source: 'extension'}], true)[0].fromPi, true);
  // Command palette keeps /code-review and /side-question under workspace without duplicating built-in aliases in extensions.
  const palette = commandChoices(slashItems([], false, true), () => {});
  assert.ok(!palette.some((c) => c.label === '/review' || c.label === '/btw'));
  assert.match(palette.find((c) => c.label === '/code-review')?.search ?? '', /\/review/);
  assert.match(palette.find((c) => c.label === '/side-question')?.search ?? '', /\/btw/);
  const withPi = commandChoices(
    slashItems([{name: 'review', description: 'ext', source: 'extension'}], false, true),
    () => {},
  );
  assert.ok(withPi.some((c) => c.label === '/review'));
});

test('verifyWorkingCopy allows deleted files in staged and commit reviews when still deleted', async (t) => {
  const {dir, git, write} = await repo(t);
  git('commit', '-qm', 'base');
  git('rm', '-q', 'a.txt');
  const staged = await capture(dir, 'staged');
  assert.equal(staged.files[0].deleted, true);
  await verifyWorkingCopy(staged, ['a.txt']);
  await write('a.txt', 'recreated\n');
  await assert.rejects(verifyWorkingCopy(staged, ['a.txt']));
  await rm(join(dir, 'a.txt'));
  git('commit', '-qm', 'delete');
  const commit = git('rev-parse', 'HEAD');
  const committed = await capture(dir, {commit});
  assert.equal(committed.files[0].deleted, true);
  await verifyWorkingCopy(committed, ['a.txt']);
  await write('a.txt', 'recreated\n');
  await assert.rejects(verifyWorkingCopy(committed, ['a.txt']));
});

test('review preserves source references and small changes to large tracked files', async (t) => {
  const {dir, git, write} = await repo(t);
  const path = 'credential-helper.ts';
  const many = '// padding\n'.repeat(55000);
  await write(path, many + 'const x = 0;\n');
  git('add', path);
  git('commit', '-qm', 'large');
  const code =
    'const opts = {apiKey: foo.apiKey, password: bar(), authorization: headerValue, access_token: tokenData};';
  assert.equal(sanitized(code), code);
  await write(path, many + code + '\n');
  await write('secret-scanner.ts', code);
  await write('private.ts', 'const opts = {password: "example-value"};');
  await write('credentials.json', '{}');
  const snapshot = await capture(dir, 'worktree');
  const file = snapshot.files.find((f) => f.path === path);
  assert.ok(file.patch.includes(code) && file.current);
  assert.ok(snapshot.files.find((f) => f.path === 'secret-scanner.ts').patch.includes(code));
  for (const name of ['private.ts', 'credentials.json'])
    assert.ok(snapshot.files.find((f) => f.path === name).excluded);
  git('add', path);
  await verifyWorkingCopy(await capture(dir, 'staged'), [path]);
});
test('review history skips corrupt records and cleans temp files after failed rename', async (t) => {
  const {dir} = await repo(t);
  const snapshot = await capture(dir, 'worktree');
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
  });
  const folder = join(process.env.PI_CODING_AGENT_DIR, 'pi-chat', 'reviews', hash(snapshot.root));
  const run = {
    snapshot,
    model: {id: 'fixture'},
    record: '1700000000000-aaa',
    findings: [],
    status: 'complete',
    summary: 'intact',
  };
  await saveRun(run);
  await writeFile(join(folder, '1700000000001-bbb.json'), '{');
  await writeFile(join(folder, '1700000000002-ccc.json'), '{"model":null}');
  await mkdir(join(folder, '1700000000003-ddd.json'));
  await assert.rejects(saveRun({...run, record: '1700000000003-ddd'}));
  assert.ok(!(await readdir(folder)).some((f) => f.endsWith('.tmp')));
  const rows = await recent(dir);
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, /intact/);
  await saveRun({
    ...run,
    record: '1700000000004-eee',
    attempts: [
      {id: '1', model: {provider: 'p', id: 'fixture'}, status: 'complete', summary: '', findings: []},
      {id: '2', model: {provider: 'p', id: 'second'}, status: 'complete', summary: '', findings: []},
      {id: '3', model: {provider: 'p', id: 'third'}, status: 'failed', summary: '', findings: []},
    ],
  });
  const multi = await recent(dir);
  assert.match(multi[0].label, /fixture \+2/);
});

test('cross review limits concurrency, isolates failures, retries a single source and keeps decisions', async (t) => {
  const {dir} = await repo(t);
  const snapshot = await capture(dir, 'worktree');
  const models = ['a', 'b', 'c'].map((id) => ({provider: 'fixture', id}));
  const calls = [];
  let concurrent = 0,
    peak = 0,
    fail = true;
  const issue = {
    severity: 'P2',
    path: 'a.txt',
    line: 1,
    side: 'new',
    title: 'Index bug',
    description: 'off by one',
    evidence: 'old',
  };
  let finish;
  const wait = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const manager = new ReviewManager(
    () => {
      if (manager.run.status !== 'running') finish();
    },
    async (model, packet) => {
      calls.push({id: model.id, packet});
      peak = Math.max(peak, ++concurrent);
      await new Promise((resolve) => setTimeout(resolve, 15));
      concurrent--;
      if (model.id === 'c' && fail) throw Error('offline');
      const findings =
        model.id === 'a'
          ? [issue, issue]
          : model.id === 'b'
            ? [
                {...issue, severity: 'P1'},
                {...issue, title: 'Slow path', description: 'unnecessary pass'},
              ]
            : [];
      return JSON.stringify({schemaVersion: 1, summary: 'mock', findings});
    },
  );
  let done = wait();
  manager.start('A', [...models, models[0]], snapshot, ['a.txt']);
  await done;
  const run = manager.run;
  assert.equal(peak, 2);
  assert.equal(run.status, 'partial');
  assert.equal(run.attempts.length, 3);
  assert.equal(run.findings.length, 2);
  assert.equal(run.findings[0].severity, 'P1');
  assert.equal(run.findings[0].sources.length, 2);
  assert.equal(run.findings[0].possibleDuplicate, true);
  run.findings[0].decision = 'accepted';
  assert.throws(() => manager.retry(run, run.attempts[0].id));
  fail = false;
  done = wait();
  manager.retry(run, run.attempts[2].id);
  await done;
  assert.equal(run.status, 'complete');
  assert.deepEqual(
    calls.map((c) => c.id),
    ['a', 'b', 'c', 'c'],
  );
  assert.equal(new Set(calls.map((c) => c.packet)).size, 1);
  assert.equal(run.findings[0].decision, 'accepted');
  assert.equal(run.findings[0].sources.length, 2);
  assert.notEqual(run.attempts[2].id, run.attempts[3].id);
  assert.throws(() => manager.retry(run, run.attempts[2].id));
  assert.equal(
    JSON.parse(fixDraft(run.id, run.findings).split('\n').slice(1).join('\n')).findings[0].sources.length,
    2,
  );
});

test('review cancellation ignores late results, skips queued work and leaves the other source running', async (t) => {
  const {dir} = await repo(t);
  const snapshot = await capture(dir, 'worktree');
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  const calls = [];
  const m = new ReviewManager(
    () => {
      if (m.run.status !== 'running') finish();
    },
    async ({id}) => {
      calls.push(id);
      if (id === 'a') m.cancel(m.run.attempts[0].id);
      return '{"schemaVersion":1,"summary":"ok","findings":[]}';
    },
  );
  m.start(
    'A',
    ['a', 'b', 'c'].map((id) => ({provider: 'mock', id})),
    snapshot,
    ['a.txt'],
  );
  m.cancel(m.run.attempts[2].id);
  await done;
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(m.run.status, 'partial');
  assert.deepEqual(
    m.run.attempts.map((a) => a.status),
    ['cancelled', 'complete', 'cancelled'],
  );
  assert.equal(m.run.attempts[0].raw, undefined);
});

test('retry cannot silently extend accepted groups or overwrite separate unverified decisions', () => {
  const issue = {
    severity: 'P2',
    path: 'a.txt',
    line: 1,
    side: 'new',
    title: 'issue',
    description: 'bug',
    evidence: 'old',
    verified: true,
  };
  const unknown = {...issue, line: 100, verified: false};
  const source = (id, findings) => ({id, model: {provider: 'mock', id}, status: 'complete', findings});
  const first = [source('a', [issue, unknown]), source('b', [unknown])];
  const previous = aggregate(first);
  previous[0].decision = 'accepted';
  previous[1].decision = 'ignored';
  const next = aggregate([...first, source('c', [{...issue, severity: 'P0'}])], previous);
  assert.equal(next[0].severity, 'P0');
  assert.equal(next[0].reconsider, true);
  assert.deepEqual(
    next.map((f) => f.decision),
    ['pending', 'ignored', 'pending'],
  );
  assert.throws(() => fixDraft('id', next));
  assert.equal(aggregate([...first, source('c', [issue])], previous)[0].decision, 'pending');
});

test('review page setup does not evaluate unselected preview getters', () => {
  let reads = 0;
  const rows = reviewChoices(
    Array.from({length: 400}, (_, i) => ({
      label: String(i),
      get preview() {
        reads++;
        return [String(i)];
      },
    })),
  );
  assert.equal(reads, 0);
  assert.ok(rows.every((r) => r.keepOpen));
  assert.deepEqual(rows[200].preview, ['200']);
  assert.equal(reads, 1);
});
test('duplicate severity matches the single source in the draft', () => {
  const issue = {
    severity: 'P2',
    path: 'a',
    line: 1,
    side: 'new',
    title: 'bug',
    description: 'off',
    evidence: 'line',
    verified: true,
  };
  const [group] = aggregate([
    {
      id: 'run',
      model: {provider: 'test', id: 'a'},
      status: 'complete',
      findings: [issue, {...issue, severity: 'P1'}],
    },
  ]);
  group.decision = 'accepted';
  const entry = JSON.parse(fixDraft('id', [group]).split('\n').slice(1).join('\n')).findings[0];
  assert.equal(entry.severity, 'P1');
  assert.deepEqual(entry.sources, [{provider: 'test', model: 'a', severity: 'P1'}]);
});
test('review previews index once per snapshot file and focus on the correct diff side', () => {
  let reads = 0;
  const file = {
    get patch() {
      reads++;
      return (
        '@@ -50,40 +90,40 @@\n' +
        Array.from({length: 40}, (_, i) => '-old' + i + '\n').join('') +
        Array.from({length: 40}, (_, i) => '+new' + i + '\n').join('')
      );
    },
  };
  for (let i = 0; i < 400; i++) {
    const side = i % 2 ? 'old' : 'new';
    const lines = patchPreview(file, {verified: true, side, line: side === 'old' ? 70 : 110});
    assert.equal(lines[11], side === 'old' ? '-old20' : '+new20');
    assert.equal(lines.length, 23);
  }
  assert.equal(patchPreview(file).length, 82);
  assert.equal(reads, 1);
});

test('closing during shared verification aborts capture and never starts a reviewer', async (t) => {
  const {dir} = await repo(t);
  const snapshot = await capture(dir, 'worktree');
  const controller = new AbortController();
  const pending = capture(dir, 'worktree', 10, controller.signal);
  controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  let calls = 0;
  const manager = new ReviewManager(
    () => {},
    async () => {
      calls++;
    },
  );
  manager.start(
    'a',
    ['a', 'b'].map((id) => ({provider: 'mock', id})),
    snapshot,
    ['a.txt'],
  );
  const signal = manager.verification.signal;
  manager.cancel(manager.run.attempts[0].id);
  assert.equal(signal.aborted, false);
  await manager.close();
  assert.equal(signal.aborted, true);
  assert.equal(manager.run.status, 'cancelled');
  assert.equal(calls, 0);
});

test('queued and retried reviewers keep their original route even after the provider changes', async (t) => {
  const {dir} = await repo(t);
  const old = process.env.PI_CODING_AGENT_DIR;
  const config = await mkdtemp(join(tmpdir(), 'review-config-'));
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(config, {recursive: true, force: true});
  });
  process.env.PI_CODING_AGENT_DIR = config;
  const setRoute = (path) =>
    writeFile(
      join(config, 'models.json'),
      JSON.stringify({providers: {third: {baseUrl: 'http://127.0.0.1:1/' + path}}}),
    );
  await setRoute('A');
  const sources = await bindRoutes(
    ['first', 'second', 'third'].map((provider) => ({provider, id: 'fixture'})),
  );
  const snap = await capture(dir, 'worktree');
  let finish;
  const wait = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  let changed;
  const manager = new ReviewManager(
    () => {
      if (manager.run.status !== 'running') finish();
    },
    async (model, packet, signal) => {
      if (model.provider === 'third') return reviewPi(model, packet, signal);
      changed ??= setRoute('B');
      await changed;
      return '{"schemaVersion":1,"summary":"ok","findings":[]}';
    },
  );
  let done = wait();
  manager.start('a', sources, snap, ['a.txt']);
  await done;
  const run = manager.run;
  assert.equal(run.status, 'partial');
  assert.match(run.attempts[2].summary, /配置已变化|configuration changed/);
  done = wait();
  manager.retry(run, run.attempts[2].id);
  await done;
  assert.match(run.attempts[3].summary, /配置已变化|configuration changed/);
  assert.equal(run.status, 'partial');
});

test('review probe is explicit and does not send a snapshot', async () => {
  const calls = [];
  const manager = new ReviewManager(
    () => {},
    async (model, prompt) => {
      calls.push([model.id, prompt]);
      return 'OK';
    },
  );
  assert.equal(calls.length, 0);
  await manager.probe({provider: 'mock', id: 'a'});
  assert.deepEqual(calls, [['a', 'Reply with OK only.']]);
  assert.equal(manager.run, undefined);
});
