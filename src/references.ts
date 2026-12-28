import {tr} from './locale.js';
import {execFile, spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {access, open, opendir, readdir, realpath, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {delimiter, extname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {cleanText, widthOf} from './text.js';

const CONTROL_CHARS = /[\r\n\t\u0000-\u001f\u007f-\u009f]/;
const SKIP_WALK_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__']);
const BFS_CONCURRENCY = 8;

const exec = promisify(execFile);

// Only enumerate names, one directory at a time. Pi decides when to read a reference.
// Skip hidden entries, symlinks, node_modules, and control characters in names.
export async function projectEntries(cwd: string, rel: string) {
  const entries = await readdir(join(cwd, rel), {withFileTypes: true});
  return entries
    .filter(
      (e) =>
        (e.isFile() || e.isDirectory()) &&
        !e.name.startsWith('.') &&
        e.name !== 'node_modules' &&
        !CONTROL_CHARS.test(e.name),
    )
    .map((e) => ({name: e.name, directory: e.isDirectory(), path: join(rel, e.name)}))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
}

function isVisibleProjectPath(path: string): boolean {
  if (!path || CONTROL_CHARS.test(path)) return false;
  for (const part of path.split('/')) {
    if (!part || part.startsWith('.') || part === 'node_modules') return false;
  }
  return true;
}

async function gitProjectFiles(cwd: string, rel: string, signal: AbortSignal): Promise<string[] | undefined> {
  if (signal.aborted) return [];
  try {
    const child = spawn(
      'git',
      ['--no-optional-locks', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {cwd: join(cwd, rel), signal, stdio: ['ignore', 'pipe', 'ignore']},
    );
    const ok = new Promise<boolean>((resolve) => {
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
    });
    const paths: string[] = [];
    let partial = '';
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      const names = (partial + chunk).split('\0');
      partial = names.pop()!;
      for (const raw of names) if (isVisibleProjectPath(raw)) paths.push(rel ? join(rel, raw) : raw);
    }
    return signal.aborted ? [] : (await ok) ? paths : undefined;
  } catch {
    return undefined;
  }
}

// Browse the current folder immediately. Only walk subfolders while filtering.
export async function projectFiles(cwd: string, rel: string, signal: AbortSignal): Promise<string[]> {
  if (signal.aborted) return [];
  const fromGit = await gitProjectFiles(cwd, rel, signal);
  if (fromGit !== undefined) return fromGit;

  const dirs = [rel];
  const paths: string[] = [];
  while (dirs.length && !signal.aborted) {
    const batch = dirs.splice(-BFS_CONCURRENCY);
    await Promise.all(
      batch.map(async (dir) => {
        try {
          const entries = await opendir(join(cwd, dir));
          for await (const entry of entries) {
            if (signal.aborted) return;
            const name = entry.name;
            if (name.startsWith('.') || name === 'node_modules' || CONTROL_CHARS.test(name)) continue;
            if (entry.isDirectory() && !SKIP_WALK_DIRS.has(name)) dirs.push(join(dir, name));
            else if (entry.isFile()) paths.push(join(dir, name));
          }
        } catch {
          /* directory removed or unreadable */
        }
      }),
    );
  }
  return signal.aborted ? [] : paths;
}

// Both pickers need only the first 100 results. Yield periodically so a new
// keystroke can cancel a scan without waiting for the whole repository.
function* rankedPaths(paths: readonly string[], input: string, priority: readonly string[]) {
  const preferred = new Set(priority);
  const prefix = input.match(/(?::\d+(?:-\d+)?|#[\p{L}\d_$.-]+)$/u)?.[0] ?? '';
  const needle = input.slice(0, input.length - prefix.length).toLowerCase();
  if (!needle) {
    const found = new Set<string>();
    if (preferred.size) {
      for (let i = 0; i < paths.length; i++) {
        if (i && i % 2048 === 0) yield;
        if (preferred.has(paths[i]!)) found.add(paths[i]!);
        if (found.size === preferred.size) break;
      }
    }
    const slice = [...new Set([...priority.filter((p) => found.has(p)), ...paths.slice(0, 100)])].slice(
      0,
      100,
    );
    return prefix ? slice.map((path) => path + prefix) : slice;
  }
  const needleChars = Array.from(needle);
  const needleLen = needleChars.length;
  const firstChar = needleChars[0]!;
  const matches: {path: string; rank: number}[] = [];
  for (let p = 0; p < paths.length; p++) {
    if (p && p % 2048 === 0) yield;
    const key = paths[p]!.toLowerCase();
    let index = key.indexOf(firstChar);
    if (index < 0) continue;
    for (let i = 1; i < needleLen; i++) {
      index = key.indexOf(needleChars[i]!, index + 1);
      if (index < 0) break;
    }
    if (index < 0) continue;
    const ns = key.lastIndexOf('/') + 1;
    let rank: number;
    if (key.startsWith(needle, ns)) rank = 0;
    else if (key.indexOf(needle, ns) >= 0) rank = 1;
    else if (key.includes(needle)) rank = 2;
    else rank = 3;
    if (preferred.has(paths[p]!)) rank -= 0.5;
    const path = paths[p]!;
    const last = matches[99];
    if (last && (rank > last.rank || (rank === last.rank && path.length >= last.path.length))) continue;
    let lo = 0,
      hi = matches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const other = matches[mid]!;
      if (rank < other.rank || (rank === other.rank && path.length < other.path.length)) hi = mid;
      else lo = mid + 1;
    }
    matches.splice(lo, 0, {path, rank});
    if (matches.length > 100) matches.pop();
  }
  return matches.map((m) => m.path + prefix);
}

export function matchPaths(paths: readonly string[], input: string, priority: readonly string[] = []) {
  const scan = rankedPaths(paths, input, priority);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value;
}

export async function searchPaths(
  paths: readonly string[],
  input: string,
  priority: readonly string[],
  signal: AbortSignal,
) {
  const scan = rankedPaths(paths, input, priority);
  let deadline = performance.now() + 4;
  while (!signal.aborted) {
    const step = scan.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      deadline = performance.now() + 4;
    }
  }
  return [];
}

function trimUrl(raw: string): string {
  let s = raw;
  const pairs: Record<string, string> = {')': '(', ']': '[', '}': '{'};
  while (s.length) {
    const last = s[s.length - 1]!;
    if (',.;:!?'.includes(last)) {
      s = s.slice(0, -1);
      continue;
    }
    const open = pairs[last];
    if (open) {
      let opens = 0,
        closes = 0;
      for (const ch of s) {
        if (ch === open) opens++;
        else if (ch === last) closes++;
      }
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

const TARGET_PATTERN =
  /https?:\/\/[^\s<>"'）），。；！？]+|(?:\.{0,2}\/)?(?:(?:[\p{L}\p{N}_@.\[\]-]+|\([\p{L}\p{N}_@.-]+\))\/)*[\p{L}\p{N}_@\[\]-][\p{L}\p{N}_@.\[\]-]*\.[a-zA-Z0-9]+(?::\d+(?:-\d+|:\d+)?)?/gu;
const HAS_TARGET_QUICK = /[./]/;
const HAS_TARGET_PATTERN = new RegExp(TARGET_PATTERN.source, 'u');

export function hasTarget(text: string): boolean {
  if (!HAS_TARGET_QUICK.test(text)) return false;
  return HAS_TARGET_PATTERN.test(cleanText(text));
}

export function* textTargets(plain: string) {
  for (const match of plain.matchAll(TARGET_PATTERN)) {
    const raw = match[0];
    const label = /^https?:\/\//.test(raw) ? trimUrl(raw) : raw.replace(/[),.;]+$/, '');
    yield {label, start: match.index};
  }
}
export function targetAt(text: string, column: number): string | undefined {
  const plain = cleanText(text);
  for (const {label, start} of textTargets(plain)) {
    const left = widthOf(plain.slice(0, start));
    if (column >= left && column < left + widthOf(label)) return label;
  }
}

async function isExecutable(bin: string): Promise<boolean> {
  return access(bin, constants.X_OK).then(
    () => true,
    () => false,
  );
}

async function findInPath(name: string): Promise<string | undefined> {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
}

export async function projectFilePath(cwd: string, target: string): Promise<string> {
  const file = await realpath(resolve(cwd, target));
  const path = relative(await realpath(cwd), file);
  if (
    !path ||
    path === '..' ||
    path.startsWith('..' + sep) ||
    isAbsolute(path) ||
    !(await stat(file)).isFile()
  ) {
    throw new Error(tr('仅可打开项目内的文件', 'Only project files can be opened'));
  }
  return file;
}

export async function openProjectFile(cwd: string, target: string): Promise<void> {
  const lineMatch = target.match(/:(\d+)(?::(\d+)|-\d+)?$/);
  const suffix = lineMatch?.[0] ?? '';
  const gotoLine = lineMatch ? `:${lineMatch[1]}${lineMatch[2] ? ':' + lineMatch[2] : ''}` : '';
  const file = await projectFilePath(cwd, target.slice(0, target.length - suffix.length));

  const gotoArgs = gotoLine ? ['--goto', file + gotoLine] : [file];
  if (process.platform === 'darwin') {
    const home = homedir();
    const macBins = [
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      join(home, 'Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'),
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      join(home, 'Applications/Cursor.app/Contents/Resources/app/bin/cursor'),
    ];
    for (const bin of macBins) {
      if (await isExecutable(bin)) {
        await exec(bin, gotoArgs);
        return;
      }
    }
    for (const name of ['code', 'cursor']) {
      const found = await findInPath(name);
      if (found) {
        await exec(found, gotoArgs);
        return;
      }
    }
    await exec('/usr/bin/open', ['-t', file]);
    return;
  }

  for (const name of ['code', 'cursor']) {
    const found = await findInPath(name);
    if (found) {
      await exec(found, gotoArgs);
      return;
    }
  }
  const xdgOpen = await findInPath('xdg-open');
  if (xdgOpen) {
    await exec(xdgOpen, [file]);
    return;
  }
  const editor = (process.env.VISUAL || process.env.EDITOR || '').trim().split(/\s+/)[0];
  if (editor) {
    await exec(editor, [file]);
    return;
  }
  await exec('code', gotoArgs);
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

// Parse one or more local file paths pasted or dragged from Finder / terminal (supports quotes, backslash escapes, and file:// URLs).
export function parseDraggedPaths(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return undefined;
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === '\\' && i + 1 < trimmed.length && (trimmed[i + 1] === '"' || trimmed[i + 1] === '\\')) {
        current += trimmed[++i]!;
      } else current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        if (tokens.length > 12) return undefined;
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < trimmed.length) {
      current += trimmed[++i]!;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) return undefined;
  if (hasToken) tokens.push(current);
  if (!tokens.length || tokens.length > 12) return undefined;

  const paths: string[] = [];
  for (const token of tokens) {
    let candidate = token;
    if (candidate.startsWith('file://')) {
      try {
        candidate = fileURLToPath(candidate);
      } catch {
        return undefined;
      }
    } else if (candidate === '~' || candidate.startsWith('~/')) {
      candidate = candidate === '~' ? homedir() : join(homedir(), candidate.slice(2));
    } else if (!isAbsolute(candidate) && !candidate.startsWith('./') && !candidate.startsWith('../')) {
      return undefined;
    }
    // Single-segment POSIX paths such as '/plan' or '/help' are almost always pasted slash commands, not dragged files.
    if (candidate.startsWith('/') && !candidate.slice(1).includes('/')) return undefined;
    if (!candidate || CONTROL_CHARS.test(candidate)) return undefined;
    paths.push(candidate);
  }
  return paths;
}

export type PastedPathResolution = {
  mentions: string[];
  imagePaths: string[];
  passthrough: string[];
};

export async function resolvePastedPaths(
  raw: string,
  cwd: string,
): Promise<PastedPathResolution | undefined> {
  const candidates = parseDraggedPaths(raw);
  if (!candidates) return undefined;
  const realCwd = await realpath(cwd).catch(() => resolve(cwd));
  const mentions: string[] = [];
  const imagePaths: string[] = [];
  const passthrough: string[] = [];
  const seenMentions = new Set<string>();
  const seenImages = new Set<string>();

  for (const candidate of candidates) {
    const abs = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(abs);
    } catch {
      return undefined;
    }
    if (info.isFile() && IMAGE_EXTENSIONS.has(extname(abs).toLowerCase())) {
      if (!seenImages.has(abs)) {
        seenImages.add(abs);
        imagePaths.push(abs);
      }
      continue;
    }
    const realTarget = await realpath(abs).catch(() => abs);
    const rel = relative(realCwd, realTarget);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      const normalized = rel.split(sep).join('/') + (info.isDirectory() ? '/' : '');
      if (!seenMentions.has(normalized)) {
        seenMentions.add(normalized);
        mentions.push(normalized);
      }
    } else {
      passthrough.push(candidate);
    }
  }
  if (!mentions.length && !imagePaths.length) return undefined;
  return {mentions, imagePaths, passthrough};
}

export async function referencePreview(cwd: string, target: string) {
  const [, path, from, to, symbol] = /^(.*?)(?::(\d+)(?:-(\d+))?|#([\p{L}\d_$.-]+))?$/u.exec(target) ?? [];
  if (!path) return [];
  const file = await open(await projectFilePath(cwd, path), 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    const {bytesRead} = await file.read(buf, 0, buf.length, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return ['(binary)'];
    const lines = slice.toString().split(/\r?\n/);
    const index = symbol
      ? lines.findIndex((line) => line.includes(symbol))
      : Math.max(0, Number(from ?? 1) - 1);
    if (index < 0 || index >= lines.length) return [tr('预览范围内无匹配', 'No match in preview')];
    const requestedEnd = Number(to ?? Infinity);
    const end = Math.min(index + 14, requestedEnd);
    const preview = lines
      .slice(index, end)
      .map(
        (line, i) => index + i + 1 + '  ' + cleanText(line.slice(0, 200)) + (line.length > 200 ? '…' : ''),
      );
    if (
      (requestedEnd > end && lines.length > end) ||
      (bytesRead === buf.length && requestedEnd >= lines.length)
    )
      preview.push(tr('… 预览已截断', '… Preview truncated'));
    return preview;
  } finally {
    await file.close();
  }
}
