import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {mkdir, readdir, readFile, rename, writeFile, unlink} from 'node:fs/promises';
import {agentDir} from './agent-dir.js';
import {hash, reviewRoot} from './review-snapshot.js';
import type {Run} from './review-manager.js';
import {sanitized} from './review-protocol.js';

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
  try {
    const attempts = run.attempts?.map(({id, model, status, summary, raw, started, ended, findings}) => ({
      id,
      model,
      status,
      summary,
      raw,
      started,
      ended,
      count: findings.length,
    }));
    await writeFile(
      temp,
      JSON.stringify({
        session,
        model,
        status,
        summary,
        raw: attempts ? undefined : raw,
        id,
        findings,
        attempts,
      }),
      {
        mode: 0o600,
        flag: 'wx',
      },
    );
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  for (const old of (await records(dir)).slice(10)) await unlink(join(dir, old)).catch(() => {});
}
export async function savedReportCount(cwd: string, signal?: AbortSignal, knownRoot?: string) {
  const root = knownRoot ?? (await reviewRoot(cwd, signal));
  return (await records(folder(root)).catch(() => [])).length;
}
export async function recent(cwd: string) {
  const root = await reviewRoot(cwd);
  const dir = folder(root);
  const result = [];
  for (const name of await records(dir).catch(() => [])) {
    try {
      const data = JSON.parse(await readFile(join(dir, name), 'utf8'));
      if (
        typeof data?.model?.id !== 'string' ||
        typeof data.status !== 'string' ||
        !Array.isArray(data.findings) ||
        !data.findings.every(
          (f: Record<string, unknown>) => typeof f?.title === 'string' && typeof f.decision === 'string',
        )
      )
        continue;
      const models = Array.isArray(data.attempts)
        ? new Set(
            data.attempts
              .filter((a: {model?: {provider?: unknown; id?: unknown}}) => typeof a?.model?.id === 'string')
              .map(
                (a: {model: {provider?: string; id: string}}) => (a.model.provider ?? '') + '/' + a.model.id,
              ),
          ).size
        : 1;
      result.push({
        label:
          new Date(Number(name.slice(0, 13))).toLocaleString() +
          ' · ' +
          sanitized(String(data.model.id)) +
          (models > 1 ? ' +' + (models - 1) : '') +
          ' · ' +
          sanitized(String(data.status)),
        text: sanitized(
          [
            data.session,
            data.id,
            data.summary,
            ...data.findings.map((f: Record<string, string>) => f.decision + ' · ' + f.title),
            ...(Array.isArray(data.attempts)
              ? data.attempts.map((a: {model: Run['model']; status: string; summary: string; raw?: string}) =>
                  [a.model.provider + '/' + a.model.id, a.status, a.summary, a.raw].join('\n'),
                )
              : []),
            data.raw,
          ].join('\n'),
        ),
      });
    } catch {
      /* One malformed or concurrently rotated record must not hide the rest. */
    }
  }
  return result;
}
