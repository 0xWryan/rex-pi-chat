import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {attachmentTools} from '../dist/attachments.js';
import {diagnose, executable, formatDiagnosis} from '../dist/doctor.js';
import {helpChoices} from '../dist/app-helpers.js';

test('doctor respects executable overrides and excludes private values', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'private project '));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  symlinkSync(process.execPath, join(dir, 'git'));
  symlinkSync(process.execPath, join(dir, 'codex'));
  writeFileSync(join(dir, 'pi'), 'not executable', {mode: 0o600});
  const env = {
    PATH: dir,
    PI_CHAT_CLAUDE_BIN: process.execPath,
    PI_CHAT_CODEX_BIN: dir,
    REX_BLOCK: 'sensitive-id',
  };
  const report = diagnose('pi', env);
  assert.equal(report.ok, false);
  assert.deepEqual(report.runtime, {pi: false, git: true});
  assert.deepEqual(report.optional, {rexContext: true, claude: true, codex: false});
  for (const output of [formatDiagnosis(report), JSON.stringify(report)]) {
    for (const value of [dir, process.execPath, env.REX_BLOCK]) assert.ok(!output.includes(value));
  }
  assert.equal(diagnose(process.execPath, {PATH: dir}).ok, true);
  assert.equal(diagnose(process.execPath, {PATH: join(dir, 'missing')}).ok, false);
});

test('doctor works without a TTY and optional tools, and fails for missing Pi', () => {
  const run = (...args) =>
    spawnSync('sh', ['scripts/start.sh', 'doctor', ...args], {
      encoding: 'utf8',
      timeout: 15000,
      env: {...process.env, PI_CHAT_CLAUDE_BIN: '/missing/claude', PI_CHAT_CODEX_BIN: '/missing/codex'},
    });
  const result = run('--json');
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.ok);
  assert.equal(data.interactive, false);
  assert.equal(data.optional.claude, false);
  assert.equal(data.optional.codex, false);
  const failed = run('--json', '--pi', '/missing/private-path');
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).runtime.pi, false);
  assert.doesNotMatch(failed.stdout + failed.stderr, /private-path/);
  assert.equal(run('--unknown').status, 1);
});

test('help advertises clipboard image actions only with clipboard support', async () => {
  const choices = helpChoices();
  const shortcut = choices.find((choice) => choice.detail?.includes('Ctrl+G'));
  assert.ok(shortcut);
  const {tools} = await import('../dist/attachments.js');
  assert.equal(
    choices.some((entry) => entry.detail === 'Ctrl+V'),
    Boolean(tools.clipboard),
  );
});

test('empty PATH segments never discover project tools, explicit paths still work', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'path-test-'));
  const original = process.cwd();
  t.after(() => {
    process.chdir(original);
    rmSync(dir, {recursive: true, force: true});
  });
  for (const name of ['git', 'pi', 'xclip', 'zenity']) symlinkSync(process.execPath, join(dir, name));
  process.chdir(dir);
  assert.equal(executable('./git', ''), true);
  assert.equal(executable('', dir), false);
  for (const PATH of [undefined, '', ':', ':/missing', '/missing:', '/missing::/missing']) {
    assert.deepEqual(diagnose('pi', {PATH}).runtime, {pi: false, git: false});
    assert.deepEqual(attachmentTools('linux', {PATH, DISPLAY: ':1'}), {
      disk: undefined,
      clipboard: undefined,
      preview: undefined,
    });
  }
});
