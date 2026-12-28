import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {mkdir, readdir, readFile, rename, writeFile, unlink, realpath} from 'node:fs/promises';
import {agentDir} from './agent-dir.js';
import {hash} from './review-snapshot.js';
import type {Run} from './review-manager.js';
import {sanitized} from './review-protocol.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const folder = (root: string) => join(agentDir(), 'pi-chat', 'reviews', hash(root));
async function records(dir: string) {
  return (await readdir(dir))
    .filter((x) => /^\d{13}-[a-f0-9-]+\.json$/.test(x))
    .sort()
    .reverse();
}
export async function saveRun(run: Run) {
  const dir = folder(run.snapshot.root);
  await mkdir(dir, {recursive: true, mode: 0o700});
  const target = join(dir, run.record + '.json');
  const temp = target + '.' + randomUUID() + '.tmp';
  const {session, model, status, summary, raw, id, findings} = run;
  await writeFile(temp, JSON.stringify({session, model, status, summary, raw, id, findings}), {
    mode: 0o600,
    flag: 'wx',
  });
  await rename(temp, target);
  for (const old of (await records(dir)).slice(10)) await unlink(join(dir, old)).catch(() => {});
}
export async function recent(cwd: string) {
  const root = await realpath(
    (await promisify(execFile)('git', ['rev-parse', '--show-toplevel'], {cwd})).stdout.trimEnd(),
  );
  const dir = folder(root);
  const result = [];
  for (const name of await records(dir).catch(() => [])) {
    const data = JSON.parse(await readFile(join(dir, name), 'utf8'));
    result.push({
      label:
        new Date(Number(name.slice(0, 13))).toLocaleString() +
        ' · ' +
        sanitized(String(data.model.id)) +
        ' · ' +
        sanitized(String(data.status)),
      text: sanitized(
        [
          data.session,
          data.id,
          data.summary,
          ...data.findings.map((f: Record<string, string>) => f.decision + ' · ' + f.title),
          data.raw,
        ].join('\n'),
      ),
    });
  }
  return result;
}
