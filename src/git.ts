import {createReadStream} from 'node:fs';
import {tr} from './locale.js';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {basename, dirname, join, resolve, sep} from 'node:path';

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

export async function gitLineStats(cwd: string): Promise<string | undefined> {
  try {
    const result = await git(cwd, [...SAFE_READ_FLAGS, 'diff', '--no-ext-diff', '--numstat', 'HEAD', '--']);
    let added = 0, removed = 0;
    for (const line of result.split('\n')) {
      const match = /^(\d+)\t(\d+)\t/.exec(line);
      if (!match) continue;
      added += Number(match[1]);
      removed += Number(match[2]);
    }
    return added || removed ? '+' + added + ' -' + removed : undefined;
  } catch {
    return undefined;
  }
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
  const untracked = await git(cwd, [...SAFE_READ_FLAGS, 'ls-files', '--others', '--exclude-standard','-z'], 10_000);
  if (untracked) sections.push('Untracked', '', ...untracked.split('\0').filter(Boolean));
  return sections;
}

export type GitDiffFile = {
  path: string;
  section: 'Unstaged' | 'Staged' | 'Untracked';
  added: number;
  deleted: number;
  lines: string[];
};

function parseUnifiedDiffBlocks(raw: string, section: 'Unstaged' | 'Staged'): GitDiffFile[] {
  if (!raw.trim()) return [];
  const blocks: string[][] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      blocks.push([line]);
    } else if (blocks.length) {
      blocks[blocks.length - 1]!.push(line);
    }
  }
  const files: GitDiffFile[] = [];
  for (const lines of blocks) {
    let filePath = '';
    let added = 0;
    let deleted = 0;
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith('@@')) {
        inHunk = true;
        continue;
      }
      if (!inHunk) {
        if (line.startsWith('+++ b/')) filePath = line.slice('+++ b/'.length);
        else if (!filePath && line.startsWith('--- a/')) filePath = line.slice('--- a/'.length);
      } else {
        if (line.startsWith('+')) added++;
        else if (line.startsWith('-')) deleted++;
      }
    }
    if (!filePath) {
      const header = lines[0] ?? '';
      const bIdx = header.lastIndexOf(' b/');
      filePath = bIdx >= 0 ? header.slice(bIdx + 3) : header.slice('diff --git '.length);
    }
    files.push({path: filePath, section, added, deleted, lines});
  }
  return files;
}

async function readUntrackedPreview(cwd: string, relPath: string): Promise<{added: number; lines: string[]}> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const fullPath = join(cwd, relPath);
    const info = await lstat(fullPath);
    if (!info.isFile()) return {added: 0, lines: [tr('(非普通文件)', '(not a regular file)')]};
    fh = await open(fullPath, 'r');
    const buf = Buffer.alloc(32 * 1024);
    const {bytesRead} = await fh.read(buf, 0, buf.length, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return {added: 0, lines: [tr('(二进制新文件)', '(new binary file)')]};
    const text = slice.toString('utf8').replace(/\r\n?/g, '\n');
    const rawLines = text.split('\n');
    if (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop();
    const preview = rawLines.slice(0, 160).map(line => '+' + line);
    if (info.size > buf.length) preview.push(tr('… 文件较大，仅预览前 32 KiB', '… First 32 KiB only'));
    else if (rawLines.length > 160) preview.push(tr(`… 其余 ${rawLines.length - 160} 行已省略`, `… ${rawLines.length - 160} lines omitted`));
    return {added: rawLines.length, lines: [`diff --git a/${relPath} b/${relPath}`, 'new file (untracked)', ...preview]};
  } catch {
    return {added: 0, lines: [tr('(无法读取文件内容)', '(cannot read)')]};
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export async function gitDiffIndex(cwd: string): Promise<GitDiffFile[]> {
  const flags = [...SAFE_READ_FLAGS, 'diff','--relative','--no-ext-diff','--no-textconv','--no-renames','--numstat','-z'];
  const untracked = await git(cwd, [...SAFE_READ_FLAGS,'ls-files','--others','--exclude-standard','-z'],10000)
    .catch(err => { if (/not a git repository/i.test(err.stderr)) throw new Error(tr('当前目录不是 Git 仓库','Not a Git repository')); throw err; });
  const result: GitDiffFile[] = [];
  for (const section of ['Unstaged','Staged'] as const) {
    const raw = await git(cwd, [...flags, ...(section === 'Staged' ? ['--cached'] : []), '--'],10000);
    for (const row of raw.split('\0')) {
      const match = /^([^\t]+)\t([^\t]+)\t(.+)$/s.exec(row);
      if (match) result.push({section,path:match[3]!,added:Number(match[1])||0,deleted:Number(match[2])||0,lines:[]});
    }
  }
  for (const path of untracked.split('\0')) if (path) result.push({section:'Untracked',path,added:0,deleted:0,lines:[]});
  return result;
}

// Bookmarks live only as long as the diff picker. Never reuse them after a write.
const bookmarks = new WeakMap<GitDiffFile,{stamp:string; offsets:Map<number,number>}>();

export async function diffPage(cwd: string, file: GitDiffFile, skip = 0, limit = 1500, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const fresh = file.section === 'Untracked';
  const path = join(cwd,file.path);
  let offsets: Map<number,number> | undefined;
  if (fresh) {
    const info = await lstat(path);
    signal?.throwIfAborted();
    if (!info.isFile()) return {lines:['(not a regular file)'],more:false,first:0};
    const stamp = [path,info.ino,info.size,info.mtimeMs,info.ctimeMs].join('/');
    const cached = bookmarks.get(file);
    offsets = cached?.stamp === stamp ? cached.offsets : new Map();
    bookmarks.set(file,{stamp,offsets});
  }
  const child = fresh ? undefined : spawn('git',[...SAFE_READ_FLAGS,'--literal-pathspecs','diff','--relative','--no-color','--no-ext-diff','--no-textconv','--no-renames',
    ...(file.section === 'Staged' ? ['--cached'] : []),'--',file.path],{cwd,stdio:['ignore','pipe','ignore']});
  const start = offsets?.get(skip) ?? 0;
  const stream = child?.stdout ?? createReadStream(path,{start});
  const done = child && new Promise<boolean>(resolve => {
    child.on('error',()=>resolve(false));
    child.on('close',code=>resolve(code===0));
  });
  const abort = () => { stream.destroy(new Error('Diff cancelled')); child?.kill(); };
  signal?.addEventListener('abort',abort,{once:true});
  const timer = setTimeout(()=>stream.destroy(new Error('Diff timeout')),15000);
  const lines: string[] = [];
  let count = start ? skip : 0, bytes = 0, lineNo = fresh ? count + 1 : 0, first = 0;
  // Limit before decoding. readline would buffer an entire minified file
  // before giving the caller a chance to truncate the first line.
  const head = Buffer.allocUnsafe(8192);
  let used = 0, length = 0, offset = start;
  const finishLine = () => {
    const line = head.toString('utf8',0,used).replace(/\r$/,'') + (length > used ? '…' : '');
    if (count++ >= skip) {
      if (!lines.length) first = lineNo;
      lines.push((fresh ? '+' : '') + line);
      bytes += used;
    }
    const hunk = !fresh && /^@@ .*?\+(\d+)/.exec(line);
    if (hunk) lineNo = Number(hunk[1]);
    else if (fresh || (lineNo && /^[ +]/.test(line))) lineNo++;
    length = used = 0;
  };
  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer;
      if (fresh && chunk.includes(0)) throw new Error(tr('二进制文件','Binary file'));
      let pos = 0;
      while (pos < chunk.length) {
        if (!length && (lines.length >= limit || bytes >= 512000)) {
          offsets?.set(count,offset + pos);
          return {lines,more:true,first};
        }
        const lf = chunk.indexOf(10,pos);
        const end = lf < 0 ? chunk.length : lf;
        if (used < head.length) used += chunk.copy(head,used,pos,Math.min(end,pos+head.length-used));
        length += end-pos;
        if (lf < 0) break;
        finishLine();
        pos = lf+1;
      }
      offset += chunk.length;
    }
    if (length) finishLine();
    if (done && !await done) throw new Error('Git diff failed');
    return {lines,more:false,first};
  } finally {
    signal?.removeEventListener('abort',abort);
    clearTimeout(timer);
    stream.destroy();
    child?.kill();
  }
}

export async function gitDiffFiles(cwd: string): Promise<GitDiffFile[]> {
  const results = await Promise.allSettled([
    git(cwd, [...SAFE_READ_FLAGS, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--'], 10_000),
    git(cwd, [...SAFE_READ_FLAGS, 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--'], 10_000),
    git(cwd, [...SAFE_READ_FLAGS, 'ls-files', '--others', '--exclude-standard','-z'], 10_000),
  ]);
  // Outside a repository, diff --cached can report an option error before ls-files fails.
  if (results.some(r => r.status === 'rejected' && /not a git repository/i.test(r.reason?.stderr ?? ''))) {
    throw new Error(tr('当前目录不是 Git 仓库', 'Not a Git repository'));
  }
  const [unstagedDiff, stagedDiff, untrackedRaw] = results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  const files: GitDiffFile[] = [];
  if (unstagedDiff) files.push(...parseUnifiedDiffBlocks(unstagedDiff, 'Unstaged'));
  if (stagedDiff) files.push(...parseUnifiedDiffBlocks(stagedDiff, 'Staged'));
  const untrackedList = untrackedRaw ? untrackedRaw.split('\0').filter(Boolean) : [];
  const CONCURRENCY = 8;
  for (let i = 0; i < untrackedList.length; i += CONCURRENCY) {
    const batch = untrackedList.slice(i, i + CONCURRENCY);
    const previews = await Promise.all(batch.map(async relPath => {
      const {added, lines} = await readUntrackedPreview(cwd, relPath);
      return {path: relPath, section: 'Untracked' as const, added, deleted: 0, lines};
    }));
    files.push(...previews);
  }
  return files;
}

export type GitWorktree = {
  path: string;
  branch: string;
  head: string;
  detached: boolean;
  bare: boolean;
  current: boolean;
};

export async function listWorktrees(cwd: string): Promise<GitWorktree[]> {
  const out = await git(cwd, [...SAFE_READ_FLAGS, 'worktree', 'list', '--porcelain'], 5000);
  if (!out) return [];
  let realCwd = resolve(cwd);
  try { realCwd = await realpath(cwd); } catch { /* ignore */ }
  const rawEntries: Array<{wt: GitWorktree; realWt: string}> = [];
  for (const block of out.split(/\n\n+/)) {
    let wtPath = '';
    let head = '';
    let branch = '';
    let detached = false;
    let bare = false;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim().slice(0, 7);
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      else if (line === 'detached') detached = true;
      else if (line === 'bare') bare = true;
    }
    if (!wtPath) continue;
    let realWt = resolve(wtPath);
    try { realWt = await realpath(wtPath); } catch { /* ignore */ }
    rawEntries.push({
      realWt,
      wt: {
        path: wtPath,
        branch: branch || (bare ? '(bare)' : head || 'HEAD'),
        head,
        detached,
        bare,
        current: false,
      },
    });
  }
  // Pick the single worktree with the longest matching path prefix so nested worktrees
  // (e.g. <repo>/.worktrees/feat) do not mark both the parent repo and child worktree as current.
  let bestIdx = -1;
  let bestLen = -1;
  for (let i = 0; i < rawEntries.length; i++) {
    const candidate = rawEntries[i]!.realWt;
    const matches = realCwd === candidate || realCwd.startsWith(candidate.endsWith(sep) ? candidate : candidate + sep);
    if (matches && candidate.length > bestLen) {
      bestIdx = i;
      bestLen = candidate.length;
    }
  }
  if (bestIdx >= 0) rawEntries[bestIdx]!.wt.current = true;
  return rawEntries.map(entry => entry.wt);
}

export function isValidWorktreeBranchName(name: string): boolean {
  if (!name || name === '@' || name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.startsWith('.') || name.endsWith('.')) {
    return false;
  }
  if (/[\x00-\x1f\x7f\s~^:?*[\]\\]|\.\.|\/\/|@\{/.test(name)) {
    return false;
  }
  for (const segment of name.split('/')) {
    if (!segment || segment.startsWith('.') || segment.endsWith('.lock')) return false;
  }
  return true;
}

export async function addWorktree(cwd: string, rawName: string): Promise<string> {
  const name = rawName.trim();
  if (!isValidWorktreeBranchName(name)) {
    throw new Error(tr('分支/Worktree 名称不合法', 'Invalid branch or worktree name'));
  }
  const top = await git(cwd, [...SAFE_READ_FLAGS, 'rev-parse', '--show-toplevel']);
  const safeSlug = name.replace(/\//g, '-');
  const target = join(dirname(top), `${basename(top)}-${safeSlug}`);
  if (existsSync(target)) {
    throw new Error(tr(`目标目录已存在: ${target}`, `Directory exists: ${target}`));
  }
  const branches = await localBranches(cwd).catch((): string[] => []);
  if (branches.includes(name)) {
    await git(cwd, ['worktree', 'add', '--', target, name], 30_000);
  } else {
    await git(cwd, ['worktree', 'add', '-b', name, '--', target], 30_000);
  }
  return target;
}
