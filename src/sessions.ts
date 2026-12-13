import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {mkdir, readdir, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

import type {Data} from './rpc.js';
import {contentText, oneLine, promptTitle, userText} from './text.js';

export type PiMessage = Data<'get_messages'>['messages'][number];
export type Session = {id: string; path: string; title: string; modified: number; messages?: number; archived?: boolean; pinned?: boolean; parent?: string; preview?: string};

const agentDir = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
const archiveDir = () => join(agentDir(), 'pi-chat', 'archive');
const marker = (id: string) => createHash('sha256').update(id).digest('hex');

const pinDir = () => join(agentDir(), 'pi-chat', 'pins');

export async function pinSession(id: string, pinned: boolean): Promise<void> {
  const file = join(pinDir(), marker(id));
  if (!pinned) return rm(file, {force: true});
  await mkdir(pinDir(), {recursive: true, mode: 0o700});
  await writeFile(file, '', {mode: 0o600});
}

// Small local preferences and unsent text only. Never cache attachments or credentials from Pi.
function localFile(key: string) {
  return join(agentDir(), 'pi-chat', 'local', marker(key));
}

export function readLocal(key: string): string {
  try { return readFileSync(localFile(key), 'utf8'); } catch { return ''; }
}

export function writeLocal(key: string, value: string): boolean {
  const file = localFile(key);
  try {
    if (!value) rmSync(file, {force: true});
    else {
      mkdirSync(dirname(file), {recursive: true, mode: 0o700});
      const tmp = file + '.' + process.pid;
      writeFileSync(tmp, value, {mode: 0o600});
      renameSync(tmp, file);
    }
    return true;
  } catch { return false; }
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
  return age <= 0 ? '今天' : age === 1 ? '昨天' : age < 7 ? '最近 7 天' : '更早';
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

function records(source: string): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  for (const line of source.split('\n')) {
    try {
      const record: unknown = JSON.parse(line);
      if (record && typeof record === 'object') entries.push(record as Record<string, unknown>);
    } catch {
      // The last entry can be incomplete while Pi is appending to it.
    }
  }
  return entries;
}

// Only scan conversation text on demand. Keep images, tools and hidden thinking out of search.
export async function searchHistory(sessions: Session[], query: string, signal: AbortSignal): Promise<Set<string>> {
  const hits = new Set<string>();
  const needle = query.trim().toLowerCase();
  if (!needle) return hits;
  for (const session of sessions) {
    if (signal.aborted) break;
    if (!session.path) continue;
    const source = await readFile(session.path, {encoding: 'utf8', signal}).catch(() => '');
    for (const entry of records(source)) {
      const msg = entry.message;
      if (entry.type !== 'message' || !msg || typeof msg !== 'object' || !('role' in msg) || !('content' in msg)) continue;
      const text = msg.role === 'user' ? userText(msg.content) : msg.role === 'assistant' ? contentText(msg.content) : '';
      if (text.toLowerCase().includes(needle)) {
        hits.add(session.id);
        break;
      }
    }
  }
  return hits;
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

export async function listSessions(cwd: string, file?: string): Promise<Session[]> {
  const project = await canonical(cwd);
  const slug = project.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-');
  const agent = agentDir();
  const pins = new Set(await readdir(pinDir()).catch(() => []));
  const archived = new Set(await readdir(archiveDir()).catch(() => []));
  const directory = file ? dirname(resolve(cwd, file)) : resolve(cwd, agent, 'sessions', '--' + slug + '--');
  const files = await readdir(directory, {withFileTypes: true}).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const sessions: Session[] = [];
  for (const item of files) {
    if (!item.isFile() || !item.name.endsWith('.jsonl')) continue;
    const path = join(directory, item.name);
    const source = await readFile(path, 'utf8').catch(() => undefined);
    if (!source) continue;
    const [header, ...entries] = records(source);
    if (header?.type !== 'session' || typeof header.id !== 'string') continue;
    if (typeof header.cwd === 'string' && header.cwd !== project && await canonical(header.cwd) !== project) continue;
    let title = '';
    let first = '';
    let preview = '';
    let messages = 0;
    for (const entry of entries) {
      if (entry.type === 'session_info') title = typeof entry.name === 'string' ? oneLine(entry.name) : '';
      if (entry.type === 'message') {
        const message = entry.message;
        if (message && typeof message === 'object' && 'role' in message) {
          if (message.role === 'user' || message.role === 'assistant') messages++;
          if (!preview && message.role === 'user' && 'content' in message) {
            const line = promptTitle(userText(message.content));
            if (!first) first = line;
            else if (line !== first) preview = line.slice(0, 100);
          }
        }
      }
    }
    sessions.push({id: header.id, path, title: title || first || '新会话', preview,
      parent: typeof header.parentSession === 'string' ? resolve(directory, header.parentSession) : undefined,
      pinned: pins.has(marker(header.id)), archived: archived.has(marker(header.id)),
      modified: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0, messages});
  }
  return sessions.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
}
