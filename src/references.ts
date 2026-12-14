import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, readdir, realpath, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {delimiter, isAbsolute, join, relative, resolve, sep} from 'node:path';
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

export function matchPaths(paths: string[], input: string): string[] {
  const prefix = input.match(/:\d+(?:-\d+)?$/)?.[0] ?? '';
  const needle = input.slice(0, input.length - prefix.length).toLowerCase();
  if (!needle) return paths.slice(0, 100).map(path => path + prefix);
  const matches: {path: string; rank: number}[] = [];
  for (const path of paths) {
    const key = path.toLowerCase();
    const name = key.slice(key.lastIndexOf('/') + 1);
    let index = -1;
    for (const ch of needle) {
      index = key.indexOf(ch, index + 1);
      if (index < 0) break;
    }
    if (index < 0) continue;
    const rank = name.startsWith(needle) ? 0 : name.includes(needle) ? 1 : key.includes(needle) ? 2 : 3;
    matches.push({path: path + prefix, rank});
  }
  return matches.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length).slice(0, 100).map(m => m.path);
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

export async function openProjectFile(cwd: string, target: string): Promise<void> {
  const lineMatch = target.match(/:(\d+)(?::(\d+)|-\d+)?$/);
  const suffix = lineMatch?.[0] ?? '';
  const gotoLine = lineMatch ? `:${lineMatch[1]}${lineMatch[2] ? ':' + lineMatch[2] : ''}` : '';
  const file = await realpath(resolve(cwd, target.slice(0, target.length - suffix.length)));
  const path = relative(await realpath(cwd), file);
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path) || !(await stat(file)).isFile()) {
    throw new Error('仅可打开项目内的文件');
  }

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
