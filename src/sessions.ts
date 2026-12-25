import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {tr} from './locale.js';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';

import type {Data} from './rpc.js';
import {agentDir} from './settings.js';
import {contentText, oneLine, promptTitle, userText} from './text.js';

export type PiMessage = Data<'get_messages'>['messages'][number];
export type Session = {id: string; path: string; title: string; customName?: string; modified: number; messages?: number; archived?: boolean; pinned?: boolean; parent?: string; preview?: string};
export type ForkOrigin = {parent: string; at?: number};

export async function readSessionOrigin(file?: string): Promise<ForkOrigin | undefined> {
  if (!file) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, 'r');
    const buf = Buffer.allocUnsafe(4096);
    const {bytesRead} = await handle.read(buf, 0, buf.length, 0);
    if (!bytesRead) return undefined;
    const chunk = buf.toString('utf8', 0, bytesRead);
    const nl = chunk.indexOf('\n');
    const firstLine = (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
    if (!firstLine) return undefined;
    const header: unknown = JSON.parse(firstLine);
    if (!header || typeof header !== 'object' || Array.isArray(header)) return undefined;
    const record = header as Record<string, unknown>;
    if (record.type !== 'session' || typeof record.parentSession !== 'string') return undefined;
    const parentRaw = record.parentSession.trim();
    if (!parentRaw) return undefined;
    const parsedAt = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
    return {
      parent: resolve(dirname(file), parentRaw),
      ...(Number.isFinite(parsedAt) ? {at: parsedAt} : {}),
    };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

const archiveDir = () => join(agentDir(), 'pi-chat', 'archive');
const markerCache = new Map<string, string>();
const marker = (id: string) => {
  const cached = markerCache.get(id);
  if (cached !== undefined) return cached;
  const hash = createHash('sha256').update(id).digest('hex');
  if (markerCache.size >= 1024) markerCache.clear();
  markerCache.set(id, hash);
  return hash;
};

const pinDir = () => join(agentDir(), 'pi-chat', 'pins');

let asyncTempSeq = 0;
const localWriteEpochs = new Map<string, number>();
const localWriteQueues = new Map<string, Promise<unknown>>();

function bumpLocalEpoch(file: string): number {
  const next = (localWriteEpochs.get(file) ?? 0) + 1;
  if (localWriteEpochs.size >= 512 && !localWriteEpochs.has(file)) {
    for (const key of localWriteEpochs.keys()) {
      if (!localWriteQueues.has(key)) {
        localWriteEpochs.delete(key);
        break;
      }
    }
  }
  localWriteEpochs.set(file, next);
  return next;
}

export async function pinSession(id: string, pinned: boolean): Promise<void> {
  const file = join(pinDir(), marker(id));
  if (!pinned) return rm(file, {force: true});
  await mkdir(pinDir(), {recursive: true, mode: 0o700});
  await writeFile(file, '', {mode: 0o600});
}

// Keep simultaneous windows from overwriting one another's scratch drafts.
export function claimScratch(cwd: string) {
  const base = 'draft:' + cwd + ':new';
  for (let slot = 0; slot < 128; slot++) {
    const key = base + (slot ? ':' + slot : '');
    const lock = localFile(key) + '.lock';
    try {
      mkdirSync(dirname(lock), {recursive: true, mode: 0o700});
      try {
        const owner = Number(readFileSync(lock, 'utf8'));
        if (owner > 0) process.kill(owner, 0);
        continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') rmSync(lock);
      }
      writeFileSync(lock, String(process.pid), {flag: 'wx', mode: 0o600});
      process.once('exit', () => { try { rmSync(lock); } catch { /* already released */ } });
      return key;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') break;
    }
  }
  return base + ':' + process.pid;
}
function localFile(key: string) {
  return join(agentDir(), 'pi-chat', 'local', marker(key));
}

export async function readLocalAsync(key: string, signal: AbortSignal) {
  const path = localFile(key);
  await localWriteQueues.get(path);
  return readFile(path,{encoding:'utf8',signal}).catch(()=>'');
}

export function readLocal(key: string): string {
  try { return readFileSync(localFile(key), 'utf8'); } catch { return ''; }
}

export function writeLocal(key: string, value: string): boolean {
  const file = localFile(key);
  bumpLocalEpoch(file);
  const tmp = file + '.' + process.pid;
  try {
    if (!value) rmSync(file, {force: true});
    else {
      mkdirSync(dirname(file), {recursive: true, mode: 0o700});
      writeFileSync(tmp, value, {mode: 0o600});
      renameSync(tmp, file);
    }
    return true;
  } catch {
    try { rmSync(tmp, {force: true}); } catch { /* ignore */ }
    return false;
  }
}

export function writeLocalAsync(key: string, value: string): Promise<boolean> {
  const file = localFile(key);
  const epoch = bumpLocalEpoch(file);
  const prev = localWriteQueues.get(file) ?? Promise.resolve();
  const run = async (): Promise<boolean> => {
    if (localWriteEpochs.get(file) !== epoch) return true;
    const tmp = file + '.' + process.pid + '.' + (++asyncTempSeq);
    try {
      if (!value) {
        if (localWriteEpochs.get(file) !== epoch) return true;
        await rm(file, {force: true});
      } else {
        await mkdir(dirname(file), {recursive: true, mode: 0o700});
        if (localWriteEpochs.get(file) !== epoch) return true;
        await writeFile(tmp, value, {mode: 0o600});
        if (localWriteEpochs.get(file) !== epoch) {
          await rm(tmp, {force: true}).catch(() => undefined);
          return true;
        }
        await rename(tmp, file);
      }
      return true;
    } catch {
      await rm(tmp, {force: true}).catch(() => undefined);
      return false;
    }
  };
  const task = prev.then(run, run);
  const tracked = task.finally(() => {
    if (localWriteQueues.get(file) === tracked) localWriteQueues.delete(file);
  });
  localWriteQueues.set(file, tracked);
  return task;
}

// Pi remains the owner of session files. Archiving only changes this client's index.
export async function archiveSession(id: string, archived: boolean): Promise<void> {
  const file = join(archiveDir(), marker(id));
  if (!archived) return rm(file, {force: true});
  await mkdir(archiveDir(), {recursive: true, mode: 0o700});
  await writeFile(file, '', {mode: 0o600});
}

export function sessionGroup(modified: number, now = new Date()): string {
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const age = (day(now) - day(new Date(modified))) / 86400000;
  return age <= 0 ? tr('今天', 'Today') : age === 1 ? tr('昨天', 'Yesterday') : age < 7 ? tr('最近 7 天', 'Last 7 days') : tr('更早', 'Earlier');
}

export function activeEntries(history: Data<'get_entries'>) {
  const byId = new Map(history.entries.map(entry => [entry.id, entry]));
  const entries: typeof history.entries = [];
  let id = history.leafId;
  while (id) {
    const entry = byId.get(id);
    if (!entry) break;
    byId.delete(id);
    entries.push(entry);
    id = entry.parentId;
  }
  return entries.reverse();
}

export function activeMessages(history: Data<'get_entries'>): PiMessage[] {
  const messages: PiMessage[] = [];
  for (const entry of activeEntries(history)) {
    if (entry.type === 'message') messages.push(entry.message);
    if (entry.type === 'custom_message') {
      messages.push({
        role: 'custom', customType: entry.customType, content: entry.content,
        display: entry.display, timestamp: Date.parse(entry.timestamp),
      });
    }
  }
  return messages;
}

const FAST_ID = /"id"\s*:\s*"([^"\\]+)"/;
const FAST_PARENT = /"parentId"\s*:\s*(null|"([^"\\]+)")/;
const FAST_ROLE = /^"message"\s*:\s*\{\s*"role"\s*:\s*"(assistant|toolResult)"/;

function parseMetaLine(line: string, isLast: boolean): Record<string, unknown> | undefined {
  // Skip full JSON.parse on large completed assistant/toolResult lines when listing session metadata.
  if (!isLast && line.length > 512 && line.endsWith('}')) {
    const msgIdx = line.indexOf('"message"');
    if (msgIdx > 0) {
      const head = line.slice(0, msgIdx);
      if (!head.includes('}') && /"type"\s*:\s*"message"/.test(head)) {
        const roleMatch = FAST_ROLE.exec(line.slice(msgIdx, msgIdx + 96));
        if (roleMatch) {
          const idMatch = FAST_ID.exec(head);
          const parentMatch = FAST_PARENT.exec(head);
          if (idMatch && (parentMatch || !line.includes('"parentId"'))) {
            const record: Record<string, unknown> = {
              type: 'message', id: idMatch[1],
              ...(parentMatch ? {parentId: parentMatch[1] === 'null' ? null : parentMatch[2]} : {}),
              message: {role: roleMatch[1]},
            };
            return record;
          }
        }
      }
    }
  }
  try {
    const record: unknown = JSON.parse(line);
    if (record && typeof record === 'object' && !Array.isArray(record)) {
      return record as Record<string, unknown>;
    }
  } catch {
    // The last entry can be incomplete while Pi is appending to it.
  }
  return undefined;
}

function records(source: string): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  const rawLines = source.split('\n');
  let lastNonEmpty = rawLines.length - 1;
  while (lastNonEmpty >= 0 && !rawLines[lastNonEmpty]!.trim()) lastNonEmpty--;
  for (let i = 0; i <= lastNonEmpty; i++) {
    const line = rawLines[i]!.trim();
    if (!line) continue;
    const record = parseMetaLine(line, i === lastNonEmpty);
    if (record) entries.push(record);
  }
  return entries;
}

function sliceChars(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  const code = value.charCodeAt(maxUnits - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? maxUnits - 1 : maxUnits);
}

function activeRawEntries(entries: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (!entries.length || !entries.every(entry => typeof entry.id === 'string')) return entries;
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) byId.set(entry.id as string, entry);
  const active: Array<Record<string, unknown>> = [];
  let id: unknown = entries[entries.length - 1]!.id;
  while (typeof id === 'string' && id) {
    const entry = byId.get(id);
    if (!entry) break;
    byId.delete(id);
    active.push(entry);
    id = entry.parentId;
  }
  return active.reverse();
}

// Only scan conversation text on demand. Keep images, tools and hidden thinking out of search.
type IndexedMessage = {id?: string; text: string};
type HistoryIndex = {stamp: string; rows: IndexedMessage[]; size: number};
const indexes = new Map<string, HistoryIndex>();
let indexSize = 0;
export function clearHistoryIndex() {
  indexes.clear();
  indexSize = 0;
}

const historyBudget = 32 * 1024 * 1024;

// Keep the most recent sessions resident throughout a scan. Cycling the LRU
// on every miss evicts precisely the files the next keystroke will need.
async function searchFile(path: string, signal: AbortSignal, needle: string, priority: Map<string,number>, eviction: string[]) {
  const info = await stat(path);
  if (signal.aborted) return;
  const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/');
  const cache = process.env.PI_CHAT_HISTORY_INDEX !== '0';
  const previous = indexes.get(path);
  const tail = needle.at(-1)!;
  const match = ({id,text}: IndexedMessage) => {
    const lower = text.toLowerCase();
    // Avoid a full substring scan for repetitive logs with a missing suffix.
    if (needle.length > 1 && !lower.includes(tail)) return;
    const pos = lower.indexOf(needle);
    if (pos >= 0) return {id, snippet:oneLine(text.slice(Math.max(0,pos-30),pos+needle.length+65))};
  };
  if (cache && previous?.stamp === stamp) {
    let deadline = performance.now() + 4;
    for (let i=0; i<previous.rows.length; i++) {
      if (i%128 === 0 && performance.now() >= deadline) {
        await new Promise<void>(resolve=>setImmediate(resolve));
        if (signal.aborted) return;
        deadline = performance.now() + 4;
      }
      const hit = match(previous.rows[i]!);
      if (hit) return hit;
    }
    return;
  }
  if (previous) {
    indexSize -= previous.size;
    indexes.delete(path);
  }
  const rank = priority.get(path)!;
  const rows: IndexedMessage[] = [];
  const capacity = () => {
    const key = eviction.at(-1);
    return key && (priority.get(key) ?? Infinity) > rank ? historyBudget : historyBudget - indexSize;
  };
  let size = 128;
  let keep = cache && capacity() >= size;
  let hit: ReturnType<typeof match>;
  const input = createReadStream(path,{signal});
  try {
    for await (const line of createInterface({input, crlfDelay:Infinity})) {
      if (signal.aborted) return;
      if (!line.includes('"message"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type !== 'message') continue;
        const msg = entry.message;
        const text = msg?.role === 'user' ? userText(msg.content) : msg?.role === 'assistant' ? contentText(msg.content) : '';
        if (!text) continue;
        const row = {id:entry.id,text};
        hit ??= match(row);
        if (keep) {
          // V8 uses one-byte storage for Latin-1 strings. Account for row metadata too.
          size += text.length * (/[^\x00-\xff]/.test(text) ? 2 : 1) + 128;
          if (size <= capacity()) rows.push(row);
          else { keep = false; rows.length = 0; }
        }
        if (!keep && hit) return hit;
      } catch { /* partial or malformed JSONL */ }
    }
  } finally { input.destroy(); }
  if (keep && !signal.aborted && !indexes.has(path)) {
    while (indexSize + size > historyBudget && eviction.length) {
      const key = eviction.at(-1)!;
      if ((priority.get(key) ?? Infinity) <= rank) break;
      eviction.pop();
      indexSize -= indexes.get(key)?.size ?? 0;
      indexes.delete(key);
    }
    if (indexSize + size <= historyBudget) {
      indexes.set(path,{stamp,rows,size});
      indexSize += size;
    }
  }
  return hit;
}

export async function searchHistory(sessions: Session[], query: string, signal: AbortSignal,
  snippets?: Map<string,{id?:string; snippet:string}>): Promise<Set<string>> {
  const hits = new Set<string>();
  const needle = query.trim().toLowerCase();
  if (!needle || signal.aborted) return hits;
  const priority = new Map(sessions.map((s,i)=>[s.path,i]));
  const eviction = [...indexes.keys()].sort((a,b)=>(priority.get(a) ?? Infinity)-(priority.get(b) ?? Infinity));
  await mapLimit(sessions, 2, async session => {
    if (signal.aborted || !session.path) return;
    const hit = await searchFile(session.path,signal,needle,priority,eviction).catch(()=>undefined);
    if (!hit || signal.aborted) return;
    hits.add(session.id);
    snippets?.set(session.id,hit);
  });
  return hits;
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

type CachedMeta = {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  valid: boolean;
  id?: string;
  cwd?: string;
  canonicalCwd?: string;
  title?: string;
  customName?: string;
  preview?: string;
  parent?: string;
  messages?: number;
};

const sessionMetaCache = new Map<string, CachedMeta>();
const MAX_CACHE_SIZE = 512;

function cacheSet(path: string, value: CachedMeta): void {
  if (sessionMetaCache.size >= MAX_CACHE_SIZE && !sessionMetaCache.has(path)) {
    const oldest = sessionMetaCache.keys().next().value;
    if (oldest !== undefined) sessionMetaCache.delete(oldest);
  }
  sessionMetaCache.set(path, value);
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function listSessions(cwd: string, file?: string): Promise<Session[]> {
  const project = await canonical(cwd);
  const slug = project.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-');
  const agent = agentDir();
  const [pinsList, archivedList] = await Promise.all([
    readdir(pinDir()).catch(() => []),
    readdir(archiveDir()).catch(() => []),
  ]);
  const pins = new Set(pinsList);
  const archived = new Set(archivedList);
  const directory = file ? dirname(resolve(cwd, file)) : join(agent, 'sessions', '--' + slug + '--');
  const files = await readdir(directory, {withFileTypes: true}).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const candidates = files.filter(item => (item.isFile() || item.isSymbolicLink()) && item.name.endsWith('.jsonl'));
  const parsed = await mapLimit(candidates, 8, async (item): Promise<Session | undefined> => {
    const path = join(directory, item.name);
    const info = await stat(path).catch(() => undefined);
    if (!info || !info.isFile()) return undefined;
    let meta = sessionMetaCache.get(path);
    if (!meta || meta.mtimeMs !== info.mtimeMs || meta.ctimeMs !== info.ctimeMs || meta.size !== info.size || meta.ino !== info.ino) {
      const source = await readFile(path, 'utf8').catch(() => undefined);
      if (!source) return undefined;
      const [header, ...rawEntries] = records(source);
      if (header?.type !== 'session' || typeof header.id !== 'string') {
        cacheSet(path, {mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, ino: info.ino, valid: false});
        return undefined;
      }
      const headerCwd = typeof header.cwd === 'string' ? header.cwd : undefined;
      const canonicalCwd = headerCwd ? await canonical(headerCwd) : undefined;
      const entries = activeRawEntries(rawEntries);
      // Pi names the whole session. Only messages and previews follow the active branch.
      const name = rawEntries.findLast(entry => entry.type === 'session_info')?.name;
      const title = typeof name === 'string' ? oneLine(name) : '';
      let first = '';
      let preview = '';
      let messages = 0;
      for (const entry of entries) {
        if (entry.type === 'message') {
          const message = entry.message;
          if (message && typeof message === 'object' && 'role' in message) {
            if (message.role === 'user' || message.role === 'assistant') messages++;
            if (!preview && message.role === 'user' && 'content' in message) {
              const line = promptTitle(userText(message.content));
              if (!first) first = line;
              else if (line !== first) preview = sliceChars(line, 100);
            }
          }
        }
      }
      const parentRaw = typeof header.parentSession === 'string' ? header.parentSession.trim() : '';
      meta = {
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        size: info.size,
        ino: info.ino,
        valid: true,
        id: header.id,
        cwd: headerCwd,
        canonicalCwd,
        title: title || first || tr('新会话', 'New session'),
        customName: title || undefined,
        preview,
        parent: parentRaw ? resolve(directory, parentRaw) : undefined,
        messages,
      };
      cacheSet(path, meta);
    }
    if (!meta.valid || !meta.id) return undefined;
    if (meta.cwd && meta.cwd !== project && meta.canonicalCwd !== project) return undefined;
    const hash = pins.size || archived.size ? marker(meta.id) : '';
    const session: Session = {
      id: meta.id,
      path,
      title: meta.title || tr('新会话', 'New session'),
      ...(meta.customName ? {customName: meta.customName} : {}),
      preview: meta.preview || '',
      parent: meta.parent,
      pinned: pins.size > 0 && pins.has(hash),
      archived: archived.size > 0 && archived.has(hash),
      modified: info.mtimeMs,
      messages: meta.messages ?? 0,
    };
    return session;
  });
  const sessions = parsed.filter((item): item is Session => item !== undefined);
  return sessions.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
}
