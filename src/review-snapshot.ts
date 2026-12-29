import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {realpath, lstat, open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {tr} from './locale.js';

export type Scope = 'worktree' | 'staged' | {commit: string; parent?: string};
export type ReviewFile = {
  path: string;
  patch: string;
  excluded?: string;
  optional?: boolean;
  untracked?: boolean;
  deleted?: boolean;
  current?: string;
};
export type Snapshot = {
  root: string;
  scope: Scope;
  base: string;
  files: ReviewFile[];
  id: string;
  context: number;
};
export function defaultReviewFiles(files: ReviewFile[]) {
  return files.filter((f) => !f.optional && !f.untracked && !f.excluded);
}
const exec = promisify(execFile);
export const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const sensitive =
  /(^|\/)(\.env[^/]*|id_(rsa|ed25519).*|[^/]*(secret|credential)[^/]*\.(json|ya?ml|toml|ini|conf|xml|properties|env|txt)|\.?(secrets?|credentials?)|[^/]*\.(pem|key|p12|pfx)|\.npmrc|\.netrc|auth\.json)$/i;
export const secret =
  /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA)[\w-]{12,}|\bBearer\s+[\w.~+/-]{8,}|\b(?:password|api[_-]?key|authorization|access_token|token)["']?[ \t]*[:=][ \t]*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|\x60[^\x60\r\n]{8,}\x60|(?=[a-z0-9_+/-]*\d)[a-z0-9_+/-]{8,}[ \t]*$)/im;
const limit = 512 * 1024;
async function runGit(signal: AbortSignal | undefined, cwd: string, ...args: string[]) {
  signal?.throwIfAborted();
  const {stdout} = await exec(
    'git',
    ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
    {
      env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
      cwd,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15000,
      signal,
      encoding: 'utf8',
    },
  );
  return stdout;
}
const git = runGit.bind(null, undefined);
export async function commits(cwd: string) {
  return (await git(cwd, 'log', '-30', '--format=%H %P%x09%s'))
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [ids, title] = line.split('\t');
      const [commit, ...parents] = ids!.trim().split(' ');
      return {commit: commit!, parents, title: title ?? ''};
    });
}
export async function reviewRoot(cwd: string, signal?: AbortSignal) {
  return realpath((await runGit(signal, cwd, 'rev-parse', '--show-toplevel')).replace(/\r?\n$/, ''));
}
async function reviewHead(root: string, signal?: AbortSignal) {
  try {
    return (await runGit(signal, root, 'rev-parse', '--verify', '--quiet', 'HEAD')).trim();
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 1) throw error;
    await runGit(signal, root, 'symbolic-ref', 'HEAD');
    return '';
  }
}

// The home page only needs names. Do not read patches or untracked file bodies here.
export async function reviewCounts(cwd: string, signal = AbortSignal.timeout(1500), knownRoot?: string) {
  const root = knownRoot ?? (await reviewRoot(cwd, signal));
  const head = await reviewHead(root, signal);
  const names = async (...args: string[]) =>
    (await runGit(signal, root, ...args)).split('\0').filter(Boolean);
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '-M', '--name-only', '-z'];
  const [tracked, staged, others] = await Promise.all([
    head ? names(...diff, head, '--') : names('ls-files', '--cached', '-z'),
    names(...diff, '--cached', '--'),
    names('ls-files', '--others', '--exclude-standard', '-z'),
  ]);
  return {worktree: new Set([...tracked, ...others]).size, staged: staged.length};
}
async function regular(root: string, path: string, mode: 'body', signal?: AbortSignal): Promise<Buffer>;
async function regular(
  root: string,
  path: string,
  mode: 'digest' | 'sha1' | 'sha256',
  signal?: AbortSignal,
): Promise<string>;
async function regular(
  root: string,
  path: string,
  mode: 'body' | 'digest' | 'sha1' | 'sha256',
  signal?: AbortSignal,
): Promise<Buffer | string> {
  const file = join(root, path);
  if ((await realpath(file)) !== file) throw Error('symlink');
  const stat = await lstat(file);
  if (!stat.isFile() || (mode === 'body' && stat.size > limit)) throw Error('large');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const now = await handle.stat();
    if (now.ino !== stat.ino || now.dev !== stat.dev || now.size !== stat.size) throw Error('changed');
    if (mode !== 'body') {
      const digest = createHash(mode === 'digest' ? 'sha256' : mode);
      if (mode !== 'digest') digest.update('blob ' + now.size + '\0');
      for await (const chunk of handle.createReadStream({autoClose: false, signal})) {
        if (chunk.includes(0)) throw Error('binary');
        digest.update(chunk);
      }
      const end = await handle.stat();
      if (end.size !== now.size || end.mtimeMs !== now.mtimeMs) throw Error('changed');
      return digest.digest('hex');
    }
    const data = await handle.readFile({signal});
    if (data.includes(0) || data.length > limit) throw Error('binary');
    return data;
  } finally {
    await handle.close();
  }
}
export async function capture(
  cwd: string,
  scope: Scope,
  context = 10,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const git = runGit.bind(null, signal);
  const root = await reviewRoot(cwd, signal);
  const history = typeof scope === 'object';
  const head = history ? scope.commit : await reviewHead(root, signal);
  if (head && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw Error('Invalid commit');
  let base = head;
  if (history) {
    const parents = (await git(root, 'show', '-s', '--format=%P', head)).trim().split(' ').filter(Boolean);
    base = scope.parent ?? parents[0] ?? '';
    if ((parents.length > 1 && !scope.parent) || (base && !parents.includes(base)))
      throw Error('Select a parent commit');
  } else if (await git(root, 'ls-files', '-u', '-z'))
    throw Error(tr('请先解决 Git 冲突', 'Resolve Git conflicts first'));
  const diff = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '-M',
    ...(scope === 'staged' ? ['--cached'] : []),
  ];
  if (base) diff.push(base);
  else if (history) diff.splice(0, 1, 'diff-tree', '--root', '--no-commit-id', '-r');
  if (history) diff.push(head);
  const unborn = !base && scope === 'worktree';
  const raw = unborn ? [] : (await git(root, ...diff, '--raw', '-z', '--')).split('\0');
  const entries: {paths: string[]; meta: string}[] = [];
  if (unborn)
    for (const path of (await git(root, 'ls-files', '--cached', '-z')).split('\0').filter(Boolean))
      entries.push({paths: [path], meta: 'new'});
  for (let i = 0; raw[i]; ) {
    const meta = raw[i++]!,
      paths = [raw[i++]!];
    if (/ R\d+$/.test(meta)) paths.push(raw[i++]!);
    entries.push({paths, meta});
  }
  if (scope === 'worktree')
    for (const path of (await git(root, 'ls-files', '--others', '--exclude-standard', '-z'))
      .split('\0')
      .filter(Boolean))
      entries.push({paths: [path], meta: '?'});
  if (entries.length > 400)
    throw Error(tr('范围超过 400 个文件，请缩小范围', 'Over 400 files. Narrow the scope.'));
  const byPath = new Map<string, ReviewFile>();
  let total = 0;
  for (const {paths, meta} of entries) {
    signal?.throwIfAborted();
    const path = paths.at(-1)!;
    const row: ReviewFile = {
      path,
      patch: '',
      ...(meta === '?' ? {untracked: true} : {}),
      optional: meta === '?' || paths.some((p) => /(?:lock\.json|\.lock|\.min\.js|pnpm-lock.yaml)$/i.test(p)),
      ...(meta.endsWith(' D') ? {deleted: true} : {}),
    };
    // git rm --cached can produce both a deletion and an untracked copy at the same path.
    // Selection is path-based, so the pair must be a single opt-in change.
    const prior = byPath.get(path);
    byPath.set(path, row);
    if (prior?.excluded) {
      row.excluded = prior.excluded;
      continue;
    }
    if (
      paths.some((p) => !p || /[\x00-\x1f\x7f-\x9f\ufffd]/.test(p) || sensitive.test(p) || secret.test(p)) ||
      /120000|160000/.test(meta.slice(0, 14))
    ) {
      if (prior) total -= Buffer.byteLength(prior.patch);
      row.excluded = tr('敏感路径或链接', 'Sensitive path or link');
      continue;
    }
    try {
      if (meta === '?' || meta === 'new') {
        const body = (await regular(root, path, 'body', signal)).toString('utf8');
        row.current = hash(body);
        const lines = body.replace(/\n$/, '').split('\n');
        row.patch =
          '--- /dev/null\n+++ b/' +
          path +
          '\n@@ -0,0 +1,' +
          lines.length +
          ' @@\n' +
          lines.map((l) => '+' + l).join('\n') +
          '\n';
      } else row.patch = await git(root, ...diff, '-U' + context, '--', ...paths);
      if (prior) row.patch = prior.patch + row.patch;
      if (
        !row.patch ||
        Buffer.byteLength(row.patch) > limit ||
        /^Binary files /m.test(row.patch) ||
        row.patch.includes('\ufffd') ||
        secret.test(row.patch)
      )
        throw Error('excluded');
      if (scope === 'worktree' && !meta.endsWith(' D') && !row.current) {
        row.current = await regular(root, path, 'digest', signal);
      }
      total += Buffer.byteLength(row.patch) - (prior ? Buffer.byteLength(prior.patch) : 0);
    } catch {
      signal?.throwIfAborted();
      if (prior) total -= Buffer.byteLength(prior.patch);
      row.excluded = tr(
        '疑似密钥、二进制、超限或读取失败',
        'Possible secret, binary, oversized or unreadable',
      );
      row.patch = '';
    }
    if (total > 12 * 1024 * 1024) throw Error('Review exceeds 12 MiB');
  }
  signal?.throwIfAborted();
  const files = [...byPath.values()];
  return {
    root,
    scope,
    base,
    files,
    context,
    id: hash(JSON.stringify([root, scope, base, head, context, files])),
  };
}

// A commit and the index can be stable even while the editor changes the working copy.
export async function verifyWorkingCopy(snapshot: Snapshot, paths: string[]) {
  const {root, scope} = snapshot;
  if (scope === 'worktree') return;
  for (const path of new Set(paths)) {
    const file = snapshot.files.find((f) => f.path === path);
    if (!file || file.excluded) throw Error('Unknown file');
    if (file.deleted) {
      try {
        await lstat(join(root, path));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw e;
      }
      throw Error(
        tr('工作树与审查版本不同，请重新审查工作区', 'Working copy differs. Review the working tree.'),
      );
    }
    const revision = scope === 'staged' ? '' : scope.commit;
    const oid = (await git(root, 'rev-parse', '--verify', '--end-of-options', revision + ':' + path)).trim();
    if (!/^[a-f0-9]{40,64}$/.test(oid)) throw Error('Invalid object');
    if (oid !== (await regular(root, path, oid.length === 40 ? 'sha1' : 'sha256')))
      throw Error(
        tr('工作树与审查版本不同，请重新审查工作区', 'Working copy differs. Review the working tree.'),
      );
  }
}
