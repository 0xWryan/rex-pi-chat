import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp, writeFile, symlink, rm, mkdir} from 'node:fs/promises';
import {capture, verifyWorkingCopy} from '../dist/review-snapshot.js';
import {report, fixDraft, reviewPrompt} from '../dist/review-protocol.js';
import {ReviewManager, verify} from '../dist/review-manager.js';
import {slashItems} from '../dist/command-palette.js';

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
    m.start('A', {}, snap, ['a.txt']);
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
});
