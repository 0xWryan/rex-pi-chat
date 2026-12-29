import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {tr} from './locale.js';
import {constants, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';

import type {Data} from './rpc.js';
import {agentDir} from './settings.js';
import {contentText, oneLine, promptTitle, userText} from './text.js';

export type PiMessage = Data<'get_messages'>['messages'][number];
export type Session = {
  id: string;
  path: string;
  title: string;
  customName?: string;
  modified: number;
  messages?: number;
  archived?: boolean;
  pinned?: boolean;
  parent?: string;
  firstPrompt?: string;
  preview?: string;
};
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
        if (owner > 0) {
          process.kill(owner, 0);
          continue;
        }
        // A crash right after creating the lock file can leave an empty/corrupt lock behind.
        // Only reclaim it after a grace period so we never race a window mid-write.
        if (statSync(lock).mtimeMs < Date.now() - 1000) rmSync(lock, {force: true});
        else continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') rmSync(lock, {force: true});
      }
      writeFileSync(lock, String(process.pid), {flag: 'wx', mode: 0o600});
      process.once('exit', () => {
        try {
          rmSync(lock);
        } catch {
          /* already released */
        }
      });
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
  return readFile(path, {encoding: 'utf8', signal}).catch(() => '');
}

export function readLocal(key: string): string {
  try {
    return readFileSync(localFile(key), 'utf8');
  } catch {
    return '';
  }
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
    try {
      rmSync(tmp, {force: true});
    } catch {
      /* ignore */
    }
    return false;
  }
}

export function writeLocalAsync(key: string, value: string): Promise<boolean> {
  const file = localFile(key);
  const epoch = bumpLocalEpoch(file);
  const prev = localWriteQueues.get(file) ?? Promise.resolve();
  const run = async (): Promise<boolean> => {
    if (localWriteEpochs.get(file) !== epoch) return true;
    const tmp = file + '.' + process.pid + '.' + ++asyncTempSeq;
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
  return age <= 0
    ? tr('今天', 'Today')
    : age === 1
      ? tr('昨天', 'Yesterday')
      : age < 7
        ? tr('最近 7 天', 'Last 7 days')
        : tr('更早', 'Earlier');
}

export function activeEntries(history: Data<'get_entries'>) {
  const byId = new Map(history.entries.map((entry) => [entry.id, entry]));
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
        role: 'custom',
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        timestamp: Date.parse(entry.timestamp),
      });
    }
  }
  return messages;
}

const FAST_ID = /"id"\s*:\s*"([^"\\]+)"/;
const FAST_PARENT = /"parentId"\s*:\s*(null|"([^"\\]+)")/;
const FAST_ROLE = /^"message"\s*:\s*\{\s*"role"\s*:\s*"(assistant|toolResult)"/;

type MetaEntry = {
  type: string;
  id?: string;
  parentId?: string | null;
  role?: string;
  prompt?: string;
  name?: string;
  cwd?: string;
  parentSession?: string;
};

// Pi puts the entry IDs and role before the payload. When that layout is
// present a long answer/tool result needs no JSON string or object allocation.
function messageHeader(head: string): MetaEntry | undefined {
  const pos = head.search(/"message"\s*:\s*\{/);
  if (pos < 0) return;
  const prefix = head.slice(0, pos);
  if (prefix.includes('}') || !/"type"\s*:\s*"message"/.test(prefix)) return;
  const role = FAST_ROLE.exec(head.slice(pos))?.[1];
  const id = FAST_ID.exec(prefix)?.[1];
  const parent = FAST_PARENT.exec(prefix);
  if (role && id && parent) return {type: 'message', id, parentId: parent[2] ?? null, role};
}

function parseMetaLine(line: string): MetaEntry | undefined {
  try {
    const entry = JSON.parse(line);
    if (!entry || typeof entry.type !== 'string') return;
    const {type, id, parentId} = entry;
    if (type === 'session') return {type, id, cwd: entry.cwd, parentSession: entry.parentSession};
    if (type === 'session_info') return {type, id, parentId, name: entry.name};
    if (type !== 'message') return {type, id, parentId};
    const role = entry.message?.role;
    const prompt =
      role === 'user' && 'content' in entry.message ? userText(entry.message.content) : undefined;
    return {type, id, parentId, role, prompt};
  } catch {
    return;
  } // Pi may still be writing the last entry.
}

const CHUNK = 64 * 1024;
const SEAM = 256;
type SessionHandle = Awaited<ReturnType<typeof open>>;

async function readMetadata(handle: SessionHandle, start: number, size: number, previousTail?: Buffer) {
  const entries: MetaEntry[] = [];
  const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - start));
  let parts: Buffer[] = [];
  let fast: MetaEntry | undefined;
  let incomplete = false;
  let last = 0;
  let tail: Buffer = previousTail ?? Buffer.alloc(0);
  const consume = (part: Buffer, complete: boolean) => {
    for (let i = part.length - 1; i >= 0; i--) {
      if (part[i]! > 32) {
        last = part[i]!;
        break;
      }
    }
    if (!fast && part.length >= 512 && (!parts.length || (parts.length === 1 && parts[0]!.length < 512))) {
      const head = (parts[0]?.toString('utf8') ?? '') + part.toString('utf8', 0, 512);
      fast = messageHeader(head);
    }
    if (!complete) {
      if (!fast) parts.push(Buffer.from(part));
      return;
    }
    if (fast) {
      if (last === 0x7d) /* closing brace */ entries.push(fast);
      else incomplete = true;
    } else if (part.length || parts.length) {
      const entry = parseMetaLine((parts.length ? Buffer.concat([...parts, part]) : part).toString('utf8'));
      if (entry) entries.push(entry);
      else if (last) incomplete = true;
    }
    fast = undefined;
    parts = [];
    last = 0;
  };
  for (let pos = start; pos < size; ) {
    const {bytesRead} = await handle.read(buf, 0, Math.min(buf.length, size - pos), pos);
    if (!bytesRead) throw new Error('Session truncated during read');
    pos += bytesRead;
    const chunk = buf.subarray(0, bytesRead);
    if (size >= CHUNK && size - pos < SEAM) {
      tail =
        chunk.length >= SEAM
          ? Buffer.from(chunk.subarray(-SEAM))
          : Buffer.concat([tail.subarray(chunk.length - SEAM), chunk]);
    }
    let from = 0;
    while (from < bytesRead) {
      const lf = chunk.indexOf(10, from);
      if (lf === -1) {
        consume(chunk.subarray(from), pos === size);
        break;
      }
      const end = lf > from && chunk[lf - 1] === 13 ? lf - 1 : lf;
      consume(chunk.subarray(from, end), true);
      from = lf + 1;
    }
  }
  return {entries, tail, incomplete};
}

function sliceChars(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  const code = value.charCodeAt(maxUnits - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? maxUnits - 1 : maxUnits);
}

function activeRawEntries(entries: MetaEntry[]): MetaEntry[] {
  if (!entries.length || !entries.every((entry) => typeof entry.id === 'string')) return entries;
  if (entries.every((entry, i) => i === 0 || entry.parentId === entries[i - 1]!.id)) return entries;
  const byId = new Map<string, MetaEntry>();
  for (const entry of entries) byId.set(entry.id as string, entry);
  const active: MetaEntry[] = [];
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
async function searchFile(
  path: string,
  signal: AbortSignal,
  needle: string,
  priority: Map<string, number>,
  eviction: string[],
) {
  const info = await stat(path);
  if (signal.aborted) return;
  const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/');
  const cache = process.env.PI_CHAT_HISTORY_INDEX !== '0';
  const previous = indexes.get(path);
  const tail = needle.at(-1)!;
  const match = ({id, text}: IndexedMessage) => {
    const lower = text.toLowerCase();
    // Avoid a full substring scan for repetitive logs with a missing suffix.
    if (needle.length > 1 && !lower.includes(tail)) return;
    const pos = lower.indexOf(needle);
    if (pos >= 0) return {id, snippet: oneLine(text.slice(Math.max(0, pos - 30), pos + needle.length + 65))};
  };
  if (cache && previous?.stamp === stamp) {
    let deadline = performance.now() + 4;
    for (let i = 0; i < previous.rows.length; i++) {
      if (i % 128 === 0 && performance.now() >= deadline) {
        await new Promise<void>((resolve) => setImmediate(resolve));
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
  const input = createReadStream(path, {signal});
  try {
    for await (const line of createInterface({input, crlfDelay: Infinity})) {
      if (signal.aborted) return;
      if (!line.includes('"message"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type !== 'message') continue;
        const msg = entry.message;
        const text =
          msg?.role === 'user'
            ? userText(msg.content)
            : msg?.role === 'assistant'
              ? contentText(msg.content)
              : '';
        if (!text) continue;
        const row = {id: entry.id, text};
        hit ??= match(row);
        if (keep) {
          // V8 uses one-byte storage for Latin-1 strings. Account for row metadata too.
          size += text.length * (/[^\x00-\xff]/.test(text) ? 2 : 1) + 128;
          if (size <= capacity()) rows.push(row);
          else {
            keep = false;
            rows.length = 0;
          }
        }
        if (!keep && hit) return hit;
      } catch {
        /* partial or malformed JSONL */
      }
    }
  } finally {
    input.destroy();
  }
  if (keep && !signal.aborted && !indexes.has(path)) {
    while (indexSize + size > historyBudget && eviction.length) {
      const key = eviction.at(-1)!;
      if ((priority.get(key) ?? Infinity) <= rank) break;
      eviction.pop();
      indexSize -= indexes.get(key)?.size ?? 0;
      indexes.delete(key);
    }
    if (indexSize + size <= historyBudget) {
      indexes.set(path, {stamp, rows, size});
      indexSize += size;
    }
  }
  return hit;
}

export async function searchHistory(
  sessions: Session[],
  query: string,
  signal: AbortSignal,
  snippets?: Map<string, {id?: string; snippet: string}>,
): Promise<Set<string>> {
  const hits = new Set<string>();
  const needle = query.trim().toLowerCase();
  if (!needle || signal.aborted) return hits;
  const priority = new Map(sessions.map((s, i) => [s.path, i]));
  const eviction = [...indexes.keys()].sort(
    (a, b) => (priority.get(a) ?? Infinity) - (priority.get(b) ?? Infinity),
  );
  await mapLimit(sessions, 2, async (session) => {
    if (signal.aborted || !session.path) return;
    const hit = await searchFile(session.path, signal, needle, priority, eviction).catch(() => undefined);
    if (!hit || signal.aborted) return;
    hits.add(session.id);
    snippets?.set(session.id, hit);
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
  firstPrompt?: string;
  firstTitle?: string;
  leaf?: string;
  incomplete?: boolean;
  tail?: Buffer;
  id?: string;
  cwd?: string;
  canonicalCwd?: string;
  title?: string;
  customName?: string;
  preview?: string;
  parent?: string;
  messages?: number;
};

// One compact snapshot per directory. Evict whole inactive projects, never
// the first files in the directory currently being scanned.
const pendingMetadata = new Map<string, Promise<CachedMeta>>();
const directories = new Map<string, Map<string, CachedMeta>>();
function directoryCache(directory: string) {
  const cache = directories.get(directory) ?? new Map<string, CachedMeta>();
  directories.delete(directory);
  directories.set(directory, cache);
  if (directories.size > 4) directories.delete(directories.keys().next().value!);
  return cache;
}

async function loadMetadata(
  path: string,
  project: string,
  stamp: Pick<CachedMeta, 'mtimeMs' | 'ctimeMs' | 'size' | 'ino'>,
  previous?: CachedMeta,
): Promise<CachedMeta> {
  const handle = await open(path, 'r');
  try {
    // Only reuse a linear extension of the previous leaf. A new branch,
    // truncation or different file needs a fresh ancestry walk.
    let base: CachedMeta | undefined;
    if (
      previous?.valid &&
      previous.leaf &&
      previous.tail?.at(-1) === 10 &&
      stamp.ino === previous.ino &&
      stamp.size > previous.size &&
      previous.size >= CHUNK
    ) {
      const seam = Buffer.alloc(previous.tail.length);
      await handle.read(seam, 0, seam.length, previous.size - seam.length);
      if (seam.equals(previous.tail)) base = previous;
    }
    let {entries, tail, incomplete} = await readMetadata(handle, base?.size ?? 0, stamp.size, base?.tail);
    if (
      base &&
      !entries.every(
        (e, i) => typeof e.id === 'string' && e.parentId === (i ? entries[i - 1]!.id : base?.leaf),
      )
    ) {
      base = undefined;
      ({entries, tail, incomplete} = await readMetadata(handle, 0, stamp.size));
    }
    if (!base) {
      const header = entries.shift();
      if (header?.type !== 'session' || typeof header.id !== 'string') return {...stamp, valid: false};
      const cwd = typeof header.cwd === 'string' ? header.cwd : undefined;
      const parent = typeof header.parentSession === 'string' ? header.parentSession.trim() : '';
      base = {
        ...stamp,
        valid: true,
        id: header.id,
        cwd,
        canonicalCwd: cwd && cwd !== project ? await canonical(cwd) : cwd,
        parent: parent ? resolve(dirname(path), parent) : undefined,
      };
    }
    // A name applies to the whole session, while the preview follows the active branch.
    const named = entries.findLast((e) => e.type === 'session_info');
    const customName = named
      ? oneLine(typeof named.name === 'string' ? named.name : '') || undefined
      : base.customName;
    let {firstPrompt = '', firstTitle = '', preview = '', messages = 0} = base;
    for (const entry of activeRawEntries(entries)) {
      if (entry.role === 'user' || entry.role === 'assistant') messages++;
      if (entry.prompt) {
        const summary = oneLine(sliceChars(entry.prompt.trimStart(), 120));
        if (!firstPrompt && summary) {
          firstPrompt = summary;
          firstTitle = promptTitle(entry.prompt);
        }
        preview = summary === firstPrompt ? '' : summary;
      }
    }
    return {
      ...base,
      ...stamp,
      firstPrompt,
      firstTitle,
      customName,
      preview,
      messages,
      title: customName || firstTitle || tr('新会话', 'New session'),
      incomplete: base.incomplete || incomplete || entries.some((e) => typeof e.id !== 'string' || !e.id),
      leaf: entries.at(-1)?.id ?? base.leaf,
      tail: stamp.size >= CHUNK ? tail : undefined,
    };
  } finally {
    await handle.close();
  }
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
  return scanSessions(cwd, file, false);
}

async function scanSessions(cwd: string, file: string | undefined, forNaming: boolean): Promise<Session[]> {
  const project = await canonical(cwd);
  const slug = project.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-');
  const agent = agentDir();
  // A name lookup covers all sessions regardless of pin or archive markers.
  const [pinsList, archivedList] = forNaming
    ? [[], []]
    : await Promise.all([readdir(pinDir()).catch(() => []), readdir(archiveDir()).catch(() => [])]);
  const pins = new Set(pinsList);
  const archived = new Set(archivedList);
  const directory = file ? dirname(resolve(cwd, file)) : join(agent, 'sessions', '--' + slug + '--');
  const files = await readdir(directory, {withFileTypes: true}).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const candidates = files.filter(
    (item) => (item.isFile() || item.isSymbolicLink()) && item.name.endsWith('.jsonl'),
  );
  const cache = directoryCache(directory);
  const present = new Set(candidates.map((item) => item.name));
  for (const key of cache.keys()) if (!present.has(key)) cache.delete(key);
  const parsed = await mapLimit(candidates, 8, async (item): Promise<Session | undefined> => {
    // Avoid parsing a potentially large, just-cloned transcript before naming it.
    if (forNaming && file && item.name === basename(file)) return undefined;
    const path = join(directory, item.name);
    const info = await stat(path).catch(() => undefined);
    if (!info || !info.isFile()) return undefined;
    let meta = cache.get(item.name);
    const {mtimeMs, ctimeMs, size, ino} = info;
    if (
      !meta ||
      meta.mtimeMs !== mtimeMs ||
      meta.ctimeMs !== ctimeMs ||
      meta.size !== size ||
      meta.ino !== ino
    ) {
      const previous = meta;
      const key = JSON.stringify([path, mtimeMs, ctimeMs, size, ino]);
      let pending = pendingMetadata.get(key);
      if (!pending) {
        pending = loadMetadata(path, project, {mtimeMs, ctimeMs, size, ino}, previous).finally(() =>
          pendingMetadata.delete(key),
        );
        pendingMetadata.set(key, pending);
      }
      meta = await pending.catch(() => undefined);
      if (!meta) return undefined;
      if (cache.get(item.name) === previous) cache.set(item.name, meta);
    }
    if (!meta.valid || !meta.id) return undefined;
    if (meta.cwd && meta.cwd !== project && meta.canonicalCwd !== project) return undefined;
    const hash = pins.size || archived.size ? marker(meta.id) : '';
    const session: Session = {
      id: meta.id,
      path,
      title: meta.title || tr('新会话', 'New session'),
      ...(meta.customName ? {customName: meta.customName} : {}),
      firstPrompt: meta.firstPrompt,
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

export type BranchKind = 'fork' | 'copy';
const branchPattern = /^(fork|copy)(?:\(([1-9]\d*)\))?-(.+)$/;

// Pi can keep an empty branch in memory until its first message. Reserve the
// number atomically across windows, even when there is no JSONL file yet.
export async function reserveBranchName(
  cwd: string,
  kind: BranchKind,
  source: {id: string; title: string},
  child: {id: string; file?: string},
) {
  const project = await canonical(cwd);
  const series = (prefix: string, title: string) =>
    join(agentDir(), 'pi-chat', 'branch-names', marker(JSON.stringify([project, prefix, title])));
  let base = source.title;
  const match = branchPattern.exec(base);
  if (match) {
    // A user-chosen title beginning with "fork-" must remain intact.
    const owner = await readFile(join(series(match[1]!, match[3]!), match[2] ?? '1'), 'utf8').catch(() => '');
    if (owner === source.id) base = match[3]!;
  }
  const dir = series(kind, base);
  await mkdir(dir, {recursive: true, mode: 0o700});
  const [reserved, sessions] = await Promise.all([readdir(dir), scanSessions(project, child.file, true)]);
  let next = 1;
  const include = (value: string) => {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n < Number.MAX_SAFE_INTEGER) next = Math.max(next, n + 1);
  };
  for (const file of reserved) include(file);
  for (const session of sessions) {
    if (session.id === child.id) continue;
    const parsed = branchPattern.exec(session.title);
    if (parsed?.[1] === kind && parsed[3] === base) include(parsed[2] ?? '1');
  }
  for (; Number.isSafeInteger(next); next++) {
    const path = join(dir, String(next));
    try {
      await writeFile(path, child.id, {flag: 'wx', mode: 0o600});
      const title = kind + (next === 1 ? '' : '(' + next + ')') + '-' + base;
      return {title, release: () => rm(path, {force: true})};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(tr('会话编号已达上限', 'Session number limit reached'));
}

// Use Pi's append-only session_info format for an inactive history entry.
// Refuse changed files instead of attaching a rename to a stale branch.
export async function renameStoredSession(session: Session, value: string) {
  const name = oneLine(value);
  const path = resolve(session.path);
  const meta = directories.get(dirname(path))?.get(basename(path));
  const changed = () => new Error(tr('会话已变化，请刷新后重试', 'Session changed. Refresh and retry.'));
  if (
    !name ||
    !meta?.valid ||
    meta.incomplete ||
    meta.id !== session.id ||
    !meta.size ||
    meta.mtimeMs !== session.modified
  )
    throw changed();
  const handle = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, meta.size - 1);
    const info = await handle.stat();
    if (
      !info.isFile() ||
      last[0] !== 10 ||
      info.ino !== meta.ino ||
      info.size !== meta.size ||
      info.ctimeMs !== meta.ctimeMs ||
      info.mtimeMs !== meta.mtimeMs
    )
      throw changed();
    const entry = {
      type: 'session_info',
      id: randomUUID(),
      parentId: meta.leaf ?? null,
      timestamp: new Date().toISOString(),
      name,
    };
    await handle.appendFile(JSON.stringify(entry) + '\n');
  } finally {
    await handle.close();
  }
}
