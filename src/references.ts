import {execFile} from 'node:child_process';
import {access, readdir, realpath, stat} from 'node:fs/promises';
import {isAbsolute, join, relative, resolve} from 'node:path';
import {promisify} from 'node:util';

import {cleanText, oneLine, widthOf} from './text.js';

// Only enumerate names, one directory at a time. Pi decides when to read a reference.
export async function projectEntries(cwd: string, relative: string) {
  const entries = await readdir(join(cwd, relative), {withFileTypes: true});
  return entries.filter(e => (e.isFile() || e.isDirectory()) && !e.name.startsWith('.')
    && e.name !== 'node_modules' && oneLine(e.name) === e.name)
    .map(e => ({name: e.name, directory: e.isDirectory(), path: join(relative, e.name)}))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
}

// Browse the current folder immediately. Only walk subfolders while filtering.
export async function projectFiles(cwd: string, relative: string, signal: AbortSignal): Promise<string[]> {
  const dirs = [relative], paths: string[] = [];
  for (let i = 0; i < dirs.length && i < 3000 && !signal.aborted; i++) {
    const entries = await projectEntries(cwd, dirs[i]!).catch(() => []);
    for (const entry of entries) {
      if (entry.directory) dirs.push(entry.path);
      else paths.push(entry.path);
      if (paths.length >= 15000) return paths;
    }
  }
  return paths;
}

export function matchPaths(paths: string[], input: string): string[] {
  const prefix = input.match(/:\d+(?:-\d+)?$/)?.[0] ?? '';
  const needle = input.slice(0, input.length - prefix.length).toLowerCase();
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
  return matches.sort((a,b) => a.rank - b.rank || a.path.length - b.path.length).slice(0,100).map(m => m.path);
}

export function targetAt(text: string, column: number): string | undefined {
  const plain = cleanText(text);
  const pattern = /https?:\/\/[^\s<>"'）），。；！？]+|(?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[a-zA-Z0-9]+(?::\d+(?::\d+)?)?/g;
  for (const match of plain.matchAll(pattern)) {
    const label = match[0].replace(/[),.;]+$/, '');
    const left = widthOf(plain.slice(0, match.index));
    if (column >= left && column < left + widthOf(label)) return label;
  }
}

const exec = promisify(execFile);
export async function openProjectFile(cwd: string, target: string): Promise<void> {
  const line = target.match(/:\d+(?::\d+)?$/)?.[0] ?? '';
  const file = await realpath(resolve(cwd, target.slice(0, target.length - line.length)));
  const path = relative(await realpath(cwd), file);
  if (!path || path.startsWith('..') || isAbsolute(path) || !(await stat(file)).isFile()) throw new Error('仅可打开项目内的文件');
  const vscode = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
  const cursor = '/Applications/Cursor.app/Contents/Resources/app/bin/cursor';
  for (const bin of [vscode, cursor]) {
    if (await access(bin).then(() => true, () => false)) {
      await exec(bin, line ? ['--goto', file + line] : [file]);
      return;
    }
  }
  if (process.platform === 'darwin') await exec('/usr/bin/open', ['-t', file]);
  else await exec('code', line ? ['--goto', file + line] : [file]);
}
