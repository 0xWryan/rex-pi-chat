import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('dist/main.js keeps TUI modules lazy and preserves CLI validation and error redaction', (t) => {
  const compiled = readFileSync('dist/main.js', 'utf8');
  for (const heavy of ['react', 'ink', './app.js', './interactive.js', './chat.js', './text.js']) {
    assert.doesNotMatch(compiled, new RegExp(`^import\\b.*['"]${heavy.replace('.', '\\.')}`, 'm'));
  }

  const run = (...args) =>
    spawnSync(process.execPath, ['dist/main.js', ...args], {
      encoding: 'utf8',
      env: {...process.env, PI_CHAT_LANG: 'en'},
    });

  const ver = run('--version');
  assert.equal(ver.status, 0, ver.stderr);
  assert.match(ver.stdout, /^pi-chat \d+\.\d+\.\d+/);

  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage\s+pi-chat/);

  const docHelp = run('doctor', '--help');
  assert.equal(docHelp.status, 0, docHelp.stderr);
  assert.match(docHelp.stdout, /Usage\s+pi-chat doctor/);

  const badPolicy = run('--peer-policy', 'bogus');
  assert.equal(badPolicy.status, 1);
  assert.match(badPolicy.stderr, /--peer-policy must be confirm or auto/);

  const badLang = run('--lang', 'fr');
  assert.equal(badLang.status, 1);
  assert.match(badLang.stderr, /--lang: en \| zh-CN/);

  const dir = mkdtempSync(join(tmpdir(), 'pi-startup-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'not-a-dir');
  writeFileSync(file, 'x');
  const badCwd = run('--cwd', file);
  assert.equal(badCwd.status, 1);
  assert.match(badCwd.stderr, /Invalid working directory/);

  // Non-TTY interactive launch fails cleanly before loading Ink.
  const noTty = run('--cwd', dir);
  assert.equal(noTty.status, 1);
  assert.match(noTty.stderr, /Run in an interactive terminal/);
});

test('start.sh validates Node.js version with node -v in POSIX sh without spawning node -e', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-node-ver-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const root = join(dir, 'pkg');
  const bin = join(dir, 'bin');
  for (const sub of ['scripts', 'dist']) mkdirSync(join(root, sub), {recursive: true});
  mkdirSync(bin, {recursive: true});
  const script = join(root, 'scripts', 'start.sh');
  copyFileSync('scripts/start.sh', script);
  writeFileSync(join(root, 'dist', 'main.js'), 'console.log("ok");\n');
  // Fake node: answers -v with $FAKE_NODE_VERSION, fails loudly if -e is used for version check.
  writeFileSync(
    join(bin, 'node'),
    [
      '#!/bin/sh',
      'if [ "$1" = "-v" ]; then printf "%s\\n" "$FAKE_NODE_VERSION"; exit "${FAKE_NODE_EXIT:-0}"; fi',
      'if [ "$1" = "-e" ]; then echo "unexpected node -e" >&2; exit 99; fi',
      'echo "launched:$*"',
    ].join('\n') + '\n',
    {mode: 0o755},
  );

  const check = (version, exitCode = 0) =>
    spawnSync('sh', [script, '--version'], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        FAKE_NODE_VERSION: version,
        FAKE_NODE_EXIT: String(exitCode),
      },
    });

  for (const valid of ['v22.19.0', 'v22.19', 'v22.19.0-rc.1', 'v22.20.0', 'v23.0.0', 'v24.24.0']) {
    const res = check(valid);
    assert.equal(res.status, 0, `${valid}: ${res.stderr}`);
    assert.match(res.stdout, /launched:.*dist\/main\.js --version/);
  }

  for (const invalid of [
    'v22.18.9',
    'v22.0.0',
    'v20.19.0',
    'v9.99.0',
    'v22',
    'v22.',
    'v.19',
    'v22.x.0',
    '22.19.0',
    '',
  ]) {
    const res = check(invalid);
    assert.equal(res.status, 1, `expected rejection for "${invalid}"`);
    assert.doesNotMatch(res.stderr, /unexpected node -e/);
  }

  const errored = check('v24.0.0', 1);
  assert.equal(errored.status, 1);
  assert.doesNotMatch(errored.stderr, /unexpected node -e/);
});

test('attachments and helpChoices defer tool detection until accessed and memoize the result', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-lazy-tools-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const emptyDir = join(dir, 'empty');
  const toolsDir = join(dir, 'tools');
  mkdirSync(emptyDir);
  mkdirSync(toolsDir);
  writeFileSync(join(toolsDir, 'zenity'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  writeFileSync(join(toolsDir, 'xclip'), '#!/bin/sh\nexit 0\n', {mode: 0o755});

  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      Object.defineProperty(process, 'platform', {value: 'linux'});
      process.env.DISPLAY = ':1';
      process.env.WAYLAND_DISPLAY = '';
      process.env.PATH = process.env.EMPTY_DIR;

      // Importing must not probe PATH yet.
      const attachments = await import('./dist/attachments.js');
      const helpers = await import('./dist/app-helpers.js');

      // Populate PATH after import; lazy detection sees the updated PATH on first access.
      process.env.PATH = process.env.TOOLS_DIR;
      assert.equal(attachments.tools.disk, 'zenity');
      assert.equal(attachments.tools.clipboard, 'xclip');

      // Memoized after first access even if PATH changes later.
      process.env.PATH = process.env.EMPTY_DIR;
      assert.equal(attachments.tools.disk, 'zenity');
      assert.equal(attachments.tools.clipboard, 'xclip');

      const c1 = helpers.helpChoices();
      const c2 = helpers.helpChoices();
      assert.strictEqual(c1, c2);
      assert.ok(c1.some((entry) => entry.detail === 'Ctrl+V'));
      console.log('ok');
      `,
    ],
    {
      encoding: 'utf8',
      env: {...process.env, EMPTY_DIR: emptyDir, TOOLS_DIR: toolsDir},
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});
