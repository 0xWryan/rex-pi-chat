import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execute = promisify(execFile);
export type GitHead = {name: string; detached: boolean};
export type GitStatus = {
  dirty: boolean;
  staged: number;
  modified: number;
  untracked: number;
  files: string[];
};

async function git(cwd: string, args: string[], timeout = 2500): Promise<string> {
  return (await execute('git', args, {cwd, timeout})).stdout.trimEnd();
}

export async function gitHead(cwd: string): Promise<GitHead | undefined> {
  try {
    const ref = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
    return {name: ref.replace(/^refs\/heads\//, ''), detached: false};
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 1) return;
  }
  const name = await git(cwd, ['rev-parse', '--short', 'HEAD']).catch(() => '');
  if (name) return {name, detached: true};
}

export async function gitStatus(cwd: string): Promise<GitStatus | undefined> {
  try {
    const out = await git(cwd, ['status', '--porcelain=v1', '-uall']);
    if (!out) return {dirty: false, staged: 0, modified: 0, untracked: 0, files: []};
    const lines = out.split('\n').filter(Boolean);
    let staged = 0;
    let modified = 0;
    let untracked = 0;
    for (const line of lines) {
      if (line.startsWith('??')) {
        untracked++;
      } else {
        if (line[0] && line[0] !== ' ') staged++;
        if (line[1] && line[1] !== ' ') modified++;
      }
    }
    return {dirty: lines.length > 0, staged, modified, untracked, files: lines.slice(0, 20)};
  } catch {
    return undefined;
  }
}

export async function localBranches(cwd: string): Promise<string[]> {
  const refs = await git(cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/heads/']);
  return refs.split('\n').filter(Boolean);
}

export async function checkoutBranch(cwd: string, name: string): Promise<void> {
  await git(cwd, ['switch', '--no-guess', '--', name], 0);
}

// Review staged and unstaged changes separately, including before the first commit.
export async function gitReview(cwd: string): Promise<string[]> {
  const sections: string[] = [];
  for (const staged of [false, true]) {
    const flags = staged ? ['--cached'] : [];
    const diff = await git(cwd, ['diff', ...flags, '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--']);
    if (diff) sections.push(staged ? 'Staged' : 'Unstaged', '', ...diff.split('\n'), '');
  }
  const untracked = await git(cwd, ['ls-files', '--others', '--exclude-standard']);
  if (untracked) sections.push('Untracked', '', ...untracked.split('\n'));
  return sections;
}
