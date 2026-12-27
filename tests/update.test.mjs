import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('update preserves the installation channel and rejects linked or unknown installs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-chat update '));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const root = join(dir, 'rex-pi-chat');
  const script = join(root, 'scripts', 'start.sh');
  mkdirSync(join(root, 'scripts'), {recursive: true});
  copyFileSync('scripts/start.sh', script);
  writeFileSync(join(root, 'scripts', 'install.sh'), 'echo "source $*"\n');
  writeFileSync(
    join(dir, 'npm'),
    '#!/bin/sh\nif [ "$1" = root ]; then echo "$MODULES"; else echo "npm $*"; fi\n',
    {mode: 0o755},
  );
  const run = (piChatChannel, modules = dir) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({piChatChannel}));
    return spawnSync('sh', [script, 'update'], {
      env: {...process.env, MODULES: modules, PATH: dir + ':' + process.env.PATH},
      encoding: 'utf8',
    });
  };
  assert.equal(run().stdout.trim(), 'source update');
  assert.equal(
    run('stable').stdout.trim(),
    'npm install --global --ignore-scripts --no-audit --no-fund rex-pi-chat@latest',
  );
  assert.equal(run('unexpected').status, 1);
  const linked = join(dir, 'linked');
  mkdirSync(linked);
  symlinkSync(root, join(linked, 'rex-pi-chat'));
  assert.equal(run('stable', linked).status, 1);
});
