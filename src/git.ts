import {spawn} from 'node:child_process';

export type GitHead = {name: string; detached: boolean};
export type GitStatus = {
  dirty: boolean;
  staged: number;
  modified: number;
  untracked: number;
  files: string[];
};
export type GitSummary = {branch?: GitHead; git?: GitStatus};

type GitExecError = Error & {code?: number | string | null; signal?: NodeJS.Signals | null; stderr: string};

const MAX_BUFFER = 16 * 1024 * 1024;
const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const SAFE_READ_FLAGS = ['--no-optional-locks', '-c', 'core.quotepath=false'] as const;

function git(cwd: string, args: string[], timeout = 2500): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (err?: GitExecError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (err) reject(err);
      else resolve(Buffer.concat(outChunks).toString('utf8').replace(/[\r\n]+$/, ''));
    };

    const abort = (message: string, code: string) => {
      if (settled) return;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 300);
      killTimer.unref();
      const error = new Error(message) as GitExecError;
      error.code = code;
      error.stderr = Buffer.concat(errChunks).toString('utf8');
      finish(error);
    };

    if (timeout > 0) {
      timer = setTimeout(() => abort(`git ${args[0] ?? ''} timed out after ${timeout}ms`, 'ETIMEDOUT'), timeout);
      timer.unref();
    }

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_BUFFER) {
        abort('git stdout maxBuffer length exceeded', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes <= 65_536) errChunks.push(chunk);
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      const wrapped = error as GitExecError;
      wrapped.stderr = Buffer.concat(errChunks).toString('utf8');
      finish(wrapped);
    });

    child.once('close', (code, signal) => {
      if (code === 0) {
        finish();
        return;
      }
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const error = new Error(stderr.trim() || `git exited with ${code ?? signal ?? 'unknown'}`) as GitExecError;
      error.code = code;
      error.signal = signal;
      error.stderr = stderr;
      finish(error);
    });
  });
}

export async function gitSummary(cwd: string): Promise<GitSummary> {
  try {
    const out = await git(cwd, [...SAFE_READ_FLAGS, 'status', '--porcelain=v2', '--branch', '-unormal']);
    let headName = '';
    let headOid = '';
    let staged = 0;
    let modified = 0;
    let untracked = 0;
    const files: string[] = [];
    for (const line of out.split('\n')) {
      if (!line) continue;
      if (line.startsWith('# branch.oid ')) {
        headOid = line.slice('# branch.oid '.length).trim();
      } else if (line.startsWith('# branch.head ')) {
        headName = line.slice('# branch.head '.length).trim();
      } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
        const xy = line.slice(2, 4);
        if (xy[0] && xy[0] !== '.') staged++;
        if (xy[1] && xy[1] !== '.') modified++;
        if (files.length < 20) {
          const path = extractPorcelainV2Path(line);
          files.push((xy[0] === '.' ? ' ' : xy[0]!) + (xy[1] === '.' ? ' ' : xy[1]!) + ' ' + path);
        }
      } else if (line.startsWith('u ')) {
        // Count unmerged conflicts once instead of double-counting as both staged and modified.
        const xy = line.slice(2, 4);
        modified++;
        if (files.length < 20) {
          const path = extractPorcelainV2UnmergedPath(line);
          files.push(xy + ' ' + path);
        }
      } else if (line.startsWith('? ')) {
        untracked++;
        if (files.length < 20) files.push('?? ' + line.slice(2));
      }
    }
    let branch: GitHead | undefined;
    if (headName === '(detached)') {
      if (headOid && headOid !== '(initial)') branch = {name: headOid.slice(0, 7), detached: true};
    } else if (headName) {
      branch = {name: headName, detached: false};
    }
    const dirty = staged > 0 || modified > 0 || untracked > 0;
    return {branch, git: {dirty, staged, modified, untracked, files}};
  } catch {
    return {};
  }
}

function extractPorcelainV2Path(line: string): string {
  // Format: `1 XY sub mH mI mW hH hI path` (8 space-separated fields before path)
  // or `2 XY sub mH mI mW hH hI Xscore path\torigPath` (9 fields before path).
  const fieldsBeforePath = line.startsWith('2 ') ? 9 : 8;
  let index = 0;
  for (let count = 0; count < fieldsBeforePath; count++) {
    const next = line.indexOf(' ', index);
    if (next < 0) return line.slice(index);
    index = next + 1;
  }
  const rest = line.slice(index);
  const tab = rest.indexOf('\t');
  return tab >= 0 ? rest.slice(0, tab) + ' <- ' + rest.slice(tab + 1) : rest;
}

function extractPorcelainV2UnmergedPath(line: string): string {
  // Format: `u XY sub m1 m2 m3 mW h1 h2 h3 path` (10 space-separated fields before path).
  let index = 0;
  for (let count = 0; count < 10; count++) {
    const next = line.indexOf(' ', index);
    if (next < 0) return line.slice(index);
    index = next + 1;
  }
  return line.slice(index);
}

export async function gitHead(cwd: string): Promise<GitHead | undefined> {
  try {
    const ref = await git(cwd, ['--no-optional-locks', 'symbolic-ref', '--quiet', 'HEAD']);
    return {name: ref.replace(/^refs\/heads\//, ''), detached: false};
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 1) return;
  }
  const name = await git(cwd, ['--no-optional-locks', 'rev-parse', '--short', 'HEAD']).catch(() => '');
  if (name) return {name, detached: true};
}

export async function gitStatus(cwd: string): Promise<GitStatus | undefined> {
  try {
    const out = await git(cwd, [...SAFE_READ_FLAGS, 'status', '--porcelain=v1', '-unormal']);
    if (!out) return {dirty: false, staged: 0, modified: 0, untracked: 0, files: []};
    const lines = out.split('\n').filter(Boolean);
    let staged = 0;
    let modified = 0;
    let untracked = 0;
    for (const line of lines) {
      if (line.startsWith('??')) {
        untracked++;
      } else if (UNMERGED_CODES.has(line.slice(0, 2))) {
        modified++;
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
  const refs = await git(cwd, ['--no-optional-locks', 'for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/heads/']);
  return refs.split('\n').filter(Boolean);
}

export async function checkoutBranch(cwd: string, name: string): Promise<void> {
  await git(cwd, ['switch', '--no-guess', '--', name], 30_000);
}

// Review staged and unstaged changes separately, including before the first commit.
export async function gitReview(cwd: string): Promise<string[]> {
  const sections: string[] = [];
  for (const staged of [false, true]) {
    const flags = staged ? ['--cached'] : [];
    const diff = await git(cwd, [...SAFE_READ_FLAGS, 'diff', ...flags, '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--'], 10_000);
    if (diff) sections.push(staged ? 'Staged' : 'Unstaged', '', ...diff.split('\n'), '');
  }
  const untracked = await git(cwd, [...SAFE_READ_FLAGS, 'ls-files', '--others', '--exclude-standard'], 10_000);
  if (untracked) sections.push('Untracked', '', ...untracked.split('\n'));
  return sections;
}
