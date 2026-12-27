import {tr} from './locale.js';
import {cleanText} from './text.js';
import type {Item, ToolItem} from './transcript.js';

export type TurnFileChange = {
  path: string;
  added: number;
  removed: number;
  writes?: number;
  unknown?: boolean;
};
type Patch = TurnFileChange & {lines: string[]};
const patches = new WeakMap<ToolItem, Patch>();

function linesOf(text: string): string[] {
  return text ? cleanText(text).replace(/\n$/, '').split('\n') : [];
}

// File headers and changes to lines beginning with "-- " or "++ " look identical.
export function createDiffClassifier() {
  let inHunk = false;
  return (line: string) => {
    if (line.startsWith('diff --git ') || line.startsWith('Index: ')) inHunk = false;
    if (line.startsWith('@@')) inHunk = true;
    if (!inHunk && /^(?:--- |\+\+\+ )/.test(line)) return 'header';
    if (line.startsWith('+')) return 'add';
    if (line.startsWith('-')) return 'remove';
    return 'context';
  };
}

// Keep recorded operations in execution order. Never compare against today's working tree.
export function recordedPatch(tool: ToolItem): Patch | undefined {
  if (tool.status !== 'done' || (tool.name !== 'edit' && tool.name !== 'write')) return;
  const cached = patches.get(tool);
  if (cached) return cached;
  const args = tool.args as Record<string, unknown> | undefined;
  const path = args?.path ?? args?.file_path;
  if (!args || typeof path !== 'string' || !path) return;
  const diff = (tool.details as {diff?: unknown} | undefined)?.diff;
  const lines: string[] = [];
  let writes: number | undefined;
  let unknown = false;
  if (typeof diff === 'string' && diff.trim()) {
    const classify = createDiffClassifier();
    for (const line of linesOf(diff)) {
      if (classify(line) === 'header') continue;
      lines.push(line);
    }
  } else if (tool.name === 'write' && typeof args.content === 'string') {
    writes = 1;
    lines.push(tr('@@ 写入内容 · 未记录原文件 @@', '@@ Write · original unavailable @@'));
    for (const line of linesOf(args.content)) lines.push('  ' + line);
  } else {
    for (const edit of Array.isArray(args.edits) ? args.edits : [args]) {
      const before = edit?.oldText ?? edit?.old_string;
      const after = edit?.newText ?? edit?.new_string;
      if (typeof before !== 'string' || typeof after !== 'string') {
        unknown = true;
        lines.push(tr('未记录此次变更的差异', 'No diff recorded'));
        continue;
      }
      const a = linesOf(before),
        b = linesOf(after);
      let start = 0,
        end = 0;
      const limit = Math.min(a.length, b.length);
      while (start < limit && a[start] === b[start]) start++;
      while (end < limit - start && a.at(-end - 1) === b.at(-end - 1)) end++;
      lines.push(tr('@@ 编辑片段 @@', '@@ Edits @@'));
      for (const line of a.slice(0, start)) lines.push('  ' + line);
      for (const line of a.slice(start, a.length - end)) lines.push('- ' + line);
      for (const line of b.slice(start, b.length - end)) lines.push('+ ' + line);
      for (const line of a.slice(a.length - end)) lines.push('  ' + line);
      if (before.endsWith('\n') !== after.endsWith('\n'))
        lines.push(
          after.endsWith('\n')
            ? tr('增加末尾换行', 'Added final newline')
            : tr('删除末尾换行', 'Removed final newline'),
        );
    }
  }
  const patch = {
    path,
    lines,
    added: lines.filter((line) => line.startsWith('+')).length,
    removed: lines.filter((line) => line.startsWith('-')).length,
    writes,
    unknown,
  };
  patches.set(tool, patch);
  return patch;
}

export function turnFileChanges(items: readonly Item[], assistantIndex: number): TurnFileChange[] {
  const files = new Map<string, TurnFileChange>();
  for (let i = assistantIndex - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'user') break;
    if (item.kind !== 'tool') continue;
    const patch = recordedPatch(item);
    if (!patch) continue;
    const file = files.get(patch.path) ?? {path: patch.path, added: 0, removed: 0};
    file.added += patch.added;
    file.removed += patch.removed;
    if (patch.writes) file.writes = (file.writes ?? 0) + patch.writes;
    if (patch.unknown) file.unknown = true;
    files.set(file.path, file);
  }
  return [...files.values()];
}

export function turnPreviews(items: readonly Item[], assistantIndex: number): Map<string, string[]> {
  const previews = new Map<string, string[]>();
  let first = assistantIndex;
  while (first > 0 && items[first - 1]?.kind !== 'user') first--;
  for (const item of items.slice(first, assistantIndex)) {
    if (item.kind !== 'tool') continue;
    const patch = recordedPatch(item);
    if (!patch) continue;
    const lines = previews.get(patch.path) ?? [];
    if (lines.length) lines.push('');
    for (const line of patch.lines) lines.push(line);
    previews.set(patch.path, lines);
  }
  return previews;
}

export function changeStats(files: TurnFileChange[]): string {
  const added = files.reduce((sum, f) => sum + f.added, 0);
  const removed = files.reduce((sum, f) => sum + f.removed, 0);
  const writes = files.reduce((sum, f) => sum + (f.writes ?? 0), 0);
  return (
    [
      added && '+' + added,
      removed && '-' + removed,
      writes && tr('写入 ', 'Writes ') + writes + tr(' 次', ' times'),
      files.some((f) => f.unknown) && tr('缺少差异', 'Missing diff'),
    ]
      .filter(Boolean)
      .join(' ') || tr('无行差异', 'No line changes')
  );
}
