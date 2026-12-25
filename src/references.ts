import {tr} from './locale.js';
import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, readdir, realpath, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {delimiter, extname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {cleanText, widthOf} from './text.js';

const CONTROL_CHARS = /[\r\n\t\u0000-\u001f\u007f-\u009f]/;
const SKIP_WALK_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__']);
const MAX_DIRS = 3000;
const MAX_FILES = 15000;
const BFS_CONCURRENCY = 8;

const exec = promisify(execFile);

// Only enumerate names, one directory at a time. Pi decides when to read a reference.
// Skip hidden entries, symlinks, node_modules, and control characters in names.
export async function projectEntries(cwd: string, rel: string) {
  const entries = await readdir(join(cwd, rel), {withFileTypes: true});
  return entries.filter(e => (e.isFile() || e.isDirectory()) && !e.name.startsWith('.')
    && e.name !== 'node_modules' && !CONTROL_CHARS.test(e.name))
    .map(e => ({name: e.name, directory: e.isDirectory(), path: join(rel, e.name)}))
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
    const {stdout} = await exec(
      'git',
      ['--no-optional-locks', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {cwd: join(cwd, rel), signal, maxBuffer: 16 * 1024 * 1024},
    );
    if (signal.aborted) return [];
    const paths: string[] = [];
    for (const raw of stdout.split('\0')) {
      if (!raw || !isVisibleProjectPath(raw)) continue;
      paths.push(rel ? join(rel, raw) : raw);
      if (paths.length >= MAX_FILES) break;
    }
    return paths;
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
  let cursor = 0;
  let scannedDirs = 0;

  while (cursor < dirs.length && scannedDirs < MAX_DIRS && paths.length < MAX_FILES && !signal.aborted) {
    const batch: string[] = [];
    while (batch.length < BFS_CONCURRENCY && cursor < dirs.length && scannedDirs < MAX_DIRS) {
      batch.push(dirs[cursor++]!);
      scannedDirs++;
    }
    const results = await Promise.all(batch.map(dir => projectEntries(cwd, dir).catch(() => [])));
    if (signal.aborted) break;
    for (const entries of results) {
      for (const entry of entries) {
        if (entry.directory) {
          if (!SKIP_WALK_DIRS.has(entry.name) && dirs.length < MAX_DIRS) dirs.push(entry.path);
        } else {
          paths.push(entry.path);
          if (paths.length >= MAX_FILES) return paths;
        }
      }
    }
  }
  return paths;
}

type PathIndex = {len: number; lower: string[]; nameStart: Int32Array};
// The cache uses array identity. Replace the array when paths change.
const pathIndexCache = new WeakMap<readonly string[], PathIndex>();

function indexPaths(paths: readonly string[]): PathIndex {
  const cached = pathIndexCache.get(paths);
  if (cached && cached.len === paths.length) return cached;
  const len = paths.length;
  const lower = new Array<string>(len);
  const nameStart = new Int32Array(len);
  for (let i = 0; i < len; i++) {
    const key = paths[i]!.toLowerCase();
    lower[i] = key;
    nameStart[i] = key.lastIndexOf('/') + 1;
  }
  const idx: PathIndex = {len, lower, nameStart};
  pathIndexCache.set(paths, idx);
  return idx;
}

export function matchPaths(paths: readonly string[], input: string): string[] {
  const prefix = input.match(/:\d+(?:-\d+)?$/)?.[0] ?? '';
  const needle = input.slice(0, input.length - prefix.length).toLowerCase();
  if (!needle) {
    const slice = paths.slice(0, 100);
    return prefix ? slice.map(path => path + prefix) : slice;
  }
  const {lower, nameStart} = indexPaths(paths);
  const needleChars = Array.from(needle);
  const needleLen = needleChars.length;
  const firstChar = needleChars[0]!;
  const matches: {path: string; rank: number}[] = [];
  for (let p = 0; p < paths.length; p++) {
    const key = lower[p]!;
    let index = key.indexOf(firstChar);
    if (index < 0) continue;
    for (let i = 1; i < needleLen; i++) {
      index = key.indexOf(needleChars[i]!, index + 1);
      if (index < 0) break;
    }
    if (index < 0) continue;
    const ns = nameStart[p]!;
    let rank: number;
    if (key.startsWith(needle, ns)) rank = 0;
    else if (key.indexOf(needle, ns) >= 0) rank = 1;
    else if (key.includes(needle)) rank = 2;
    else rank = 3;
    matches.push({path: paths[p]!, rank});
  }
  matches.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length);
  const top = matches.length > 100 ? matches.slice(0, 100) : matches;
  return prefix ? top.map(m => m.path + prefix) : top.map(m => m.path);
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
      let opens = 0, closes = 0;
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

const TARGET_PATTERN = /https?:\/\/[^\s<>"'）），。；！？]+|(?:\.{0,2}\/)?(?:(?:[\p{L}\p{N}_@.\[\]-]+|\([\p{L}\p{N}_@.-]+\))\/)*[\p{L}\p{N}_@\[\]-][\p{L}\p{N}_@.\[\]-]*\.[a-zA-Z0-9]+(?::\d+(?:-\d+|:\d+)?)?/gu;
const HAS_TARGET_QUICK = /[./]/;
const HAS_TARGET_PATTERN = new RegExp(TARGET_PATTERN.source, 'u');

export function hasTarget(text: string): boolean {
  if (!HAS_TARGET_QUICK.test(text)) return false;
  return HAS_TARGET_PATTERN.test(cleanText(text));
}

export function targetAt(text: string, column: number): string | undefined {
  const plain = cleanText(text);
  for (const match of plain.matchAll(TARGET_PATTERN)) {
    const raw = match[0];
    const label = /^https?:\/\//.test(raw) ? trimUrl(raw) : raw.replace(/[),.;]+$/, '');
    const left = widthOf(plain.slice(0, match.index));
    if (column >= left && column < left + widthOf(label)) return label;
  }
}

async function isExecutable(bin: string): Promise<boolean> {
  return access(bin, constants.X_OK).then(() => true, () => false);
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
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path) || !(await stat(file)).isFile()) {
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
  let quote: '"' | '\'' | undefined;
  let hasToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote === '\'') {
      if (ch === '\'') quote = undefined;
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
    if (ch === '\'' || ch === '"') {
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

export async function resolvePastedPaths(raw: string, cwd: string): Promise<PastedPathResolution | undefined> {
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
