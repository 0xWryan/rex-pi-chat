import {access, stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {delimiter, isAbsolute, join} from 'node:path';
import {type ReviewModel} from './review-adapters.js';
import {type Finding} from './review-protocol.js';

export const modelKey = ({provider, id}: ReviewModel) => JSON.stringify([provider, id]);
export const modelLabel = ({provider, id}: ReviewModel) => provider + '/' + id;

export function uniqueModels(models: ReviewModel[]) {
  const unique = new Map<string, ReviewModel>();
  for (const {provider, id} of models) {
    if (
      typeof provider !== 'string' ||
      typeof id !== 'string' ||
      !provider ||
      !id ||
      /[\x00-\x1f\x7f-\x9f]/.test(provider + id)
    )
      continue;
    unique.set(modelKey({provider, id}), {provider, id});
  }
  return [...unique.values()];
}

// Discovery never executes binaries found on PATH.
export async function externalSources(path = process.env.PATH ?? '') {
  return Promise.all(
    ['claude', 'codex'].map(async (name) => {
      for (const dir of path.split(delimiter).filter(isAbsolute)) {
        const file = join(dir, name);
        try {
          await access(file, constants.X_OK);
          if ((await stat(file)).isFile()) return {name, installed: true};
        } catch {
          /* continue searching */
        }
      }
      return {name, installed: false};
    }),
  );
}

export type Attempt = {
  id: string;
  model: ReviewModel;
  status: 'queued' | 'running' | 'complete' | 'timeout' | 'cancelled' | 'failed' | 'unstructured';
  summary: string;
  raw?: string;
  findings: Finding[];
  started?: number;
  ended?: number;
};
export function currentAttempts(attempts: Attempt[]) {
  const current = new Map<string, Attempt>();
  for (const attempt of attempts) current.set(modelKey(attempt.model), attempt);
  return [...current.values()];
}

export type Group = Finding & {
  sources: {model: ReviewModel; finding: Finding}[];
  possibleDuplicate?: boolean;
};
const normalize = (s: string) => s.trim().replace(/\s+/gu, ' ');
function identity(f: Finding) {
  return JSON.stringify([
    f.path,
    f.side,
    f.line,
    normalize(f.title),
    normalize(f.description),
    f.evidence.trim(),
  ]);
}
export function aggregate(attempts: Attempt[], previous: Group[] = []) {
  const decisions = new Map(previous.map((group) => [identity(group), group.decision]));
  const groups: Group[] = [];
  const seen = new Map<string, Group>();
  for (const attempt of currentAttempts(attempts)) {
    if (attempt.status !== 'complete') continue;
    for (const f of attempt.findings) {
      const key = identity(f);
      const existing = f.verified ? seen.get(key) : undefined;
      if (existing) {
        if (!existing.sources.some((s) => modelKey(s.model) === modelKey(attempt.model)))
          existing.sources.push({model: attempt.model, finding: f});
        if (f.severity < existing.severity) existing.severity = f.severity;
        continue;
      }
      const group: Group = {
        ...f,
        decision: decisions.get(key) ?? 'pending',
        sources: [{model: attempt.model, finding: f}],
      };
      if (f.verified) {
        for (const other of groups) {
          if (
            other.verified &&
            other.path === f.path &&
            other.side === f.side &&
            Math.abs(other.line - f.line) <= 5 &&
            (other.evidence.trim() === f.evidence.trim() || normalize(other.title) === normalize(f.title))
          ) {
            other.possibleDuplicate = group.possibleDuplicate = true;
          }
        }
        seen.set(key, group);
      }
      groups.push(group);
    }
  }
  return groups.sort(
    (a, b) => a.severity.localeCompare(b.severity) || a.path.localeCompare(b.path) || a.line - b.line,
  );
}
