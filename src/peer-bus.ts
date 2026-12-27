import {tr} from './locale.js';
import {isDeepStrictEqual} from 'node:util';
import {randomBytes} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {lstat, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createConnection, createServer, type Server, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';

import type {Chat, Snapshot} from './chat.js';
import {extractTurnTodos, latestTurnAssistantText} from './inspector.js';
import {agentDir} from './settings.js';
import {errorText, modelName, oneLine} from './text.js';
import type {Item} from './transcript.js';

export type PeerInfo = {
  id: string;
  name: string;
  pid: number;
  cwd: string;
  socketPath: string;
  branch?: string;
  title?: string;
  phase: Snapshot['phase'];
  model?: string;
  sessionId?: string;
  startedAt: number;
  updatedAt: number;
};

export function peerPhaseLabel(phase: PeerInfo['phase']) {
  switch (phase) {
    case 'working':
      return tr('运行中', 'Running');
    case 'ready':
      return tr('空闲', 'Idle');
    case 'connecting':
      return tr('连接中', 'Connecting');
    case 'switching':
      return tr('切换中', 'Switching');
    case 'stopping':
      return tr('停止中', 'Stopping');
    case 'offline':
      return tr('离线', 'Offline');
    default:
      return phase;
  }
}

export type PeerRequest =
  | {type: 'ping'}
  | {type: 'status'}
  | {
      type: 'prompt';
      message: string;
      from?: string;
      wait?: boolean;
      steerIfBusy?: boolean;
      timeoutMs?: number;
    }
  | {type: 'steer'; message: string; from?: string}
  | {
      type: 'handoff';
      summary: string;
      goal?: string;
      from?: string;
      newSession?: boolean;
      autoSend?: boolean;
    };

export type PeerResponse = {
  ok: boolean;
  error?: string;
  peer?: PeerInfo;
  accepted?: boolean;
  reply?: string;
  lastReply?: string;
  itemsCount?: number;
  durationMs?: number;
};

export type PeerHandlers = {
  authorize?: (req: Exclude<PeerRequest, {type: 'ping'}>, signal?: AbortSignal) => Promise<boolean>;
  getInfo: () => PeerInfo;
  getLastReply: () => string | undefined;
  getItemsCount: () => number;
  onPrompt: (req: Extract<PeerRequest, {type: 'prompt'}>, signal?: AbortSignal) => Promise<PeerResponse>;
  onSteer: (req: Extract<PeerRequest, {type: 'steer'}>) => Promise<PeerResponse>;
  onHandoff: (req: Extract<PeerRequest, {type: 'handoff'}>) => Promise<PeerResponse>;
};

function makeAbortError(): Error {
  const err = new Error(tr('Peer 请求已取消', 'Peer request cancelled'));
  err.name = 'AbortError';
  return err;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

const MAX_SOCKET_MSG_BYTES = 4 * 1024 * 1024;
const UNIX_SOCK_MAX_BYTES = 96;

export function peersDir(override?: string): string {
  const raw = override?.trim() || process.env.PI_CHAT_PEERS_DIR?.trim();
  if (raw) return raw;
  return join(agentDir(), 'pi-chat', 'peers');
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function makePeerId(): string {
  return `p${process.pid}-${randomBytes(2).toString('hex')}`;
}

function chooseSocketPath(dir: string, id: string): string {
  const inDir = join(dir, `${id}.sock`);
  if (Buffer.byteLength(inDir, 'utf8') < UNIX_SOCK_MAX_BYTES) return inDir;
  return join(tmpdir(), 'pi-chat-' + process.getuid!(), id + '.sock');
}

// Validate the same private directory before binding, discovery and stale cleanup.
// Do not follow a pre-existing symlink or repair a directory owned by someone else.
function checkSocketPath(dir: string, path: string, create: boolean): boolean {
  if (Buffer.byteLength(path, 'utf8') >= UNIX_SOCK_MAX_BYTES) return false;
  const parent = dirname(path);
  if (resolve(parent) === resolve(dir)) return true;
  try {
    if (create) {
      try {
        mkdirSync(parent, {mode: 0o700});
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const stat = lstatSync(parent);
    return stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

export class PeerServer {
  readonly id: string;
  readonly dir: string;
  readonly socketPath: string;
  readonly metaPath: string;
  private info: PeerInfo;
  private server?: Server;
  private closed = false;
  private readonly connections = new Set<Socket>();
  private metaWriteChain: Promise<void> = Promise.resolve();
  private metaWriteQueued = false;
  private metaWriteSeq = 0;
  isComposerBusy?: () => boolean;

  constructor(
    options: {id?: string; name?: string; cwd: string; peersDir?: string},
    private readonly handlers: PeerHandlers,
  ) {
    this.id = options.id ?? makePeerId();
    if (!/^[\w-]+$/.test(this.id)) throw new Error(tr('无效的 Peer ID', 'Invalid peer ID'));
    this.dir = peersDir(options.peersDir);
    this.socketPath = chooseSocketPath(this.dir, this.id);
    this.metaPath = join(this.dir, `${this.id}.json`);
    const now = Date.now();
    this.info = {
      id: this.id,
      name: oneLine(options.name || basename(options.cwd) || this.id),
      pid: process.pid,
      cwd: options.cwd,
      socketPath: this.socketPath,
      phase: 'connecting',
      startedAt: now,
      updatedAt: now,
    };
  }

  getInfo(): PeerInfo {
    return this.info;
  }

  isListening(): boolean {
    return Boolean(this.server?.listening && !this.closed);
  }

  setName(name: string): PeerInfo {
    const clean = oneLine(name).replace(/^@+/, '').trim();
    if (clean) {
      this.info = {...this.info, name: clean, updatedAt: Date.now()};
      this.writeMetaSync();
    }
    return this.info;
  }

  update(patch: Partial<Omit<PeerInfo, 'id' | 'pid' | 'socketPath' | 'startedAt'>>): void {
    this.info = {...this.info, ...patch, updatedAt: Date.now()};
    this.scheduleMetaWrite();
  }

  private writeMetaSync(): void {
    if (this.closed) return;
    const tmpPath = `${this.metaPath}.${++this.metaWriteSeq}.tmp`;
    try {
      mkdirSync(this.dir, {recursive: true, mode: 0o700});
      writeFileSync(tmpPath, JSON.stringify(this.info, null, 2) + '\n', {mode: 0o600});
      renameSync(tmpPath, this.metaPath);
    } catch {
      try {
        rmSync(tmpPath, {force: true});
      } catch {
        /* ignore */
      }
      // Best-effort peer discovery metadata.
    }
  }

  private scheduleMetaWrite(): void {
    if (this.closed || this.metaWriteQueued) return;
    this.metaWriteQueued = true;
    this.metaWriteChain = this.metaWriteChain.then(async () => {
      this.metaWriteQueued = false;
      if (this.closed) return;
      const payload = JSON.stringify(this.info, null, 2) + '\n';
      const seq = ++this.metaWriteSeq;
      const tmpPath = `${this.metaPath}.${seq}.tmp`;
      try {
        await mkdir(this.dir, {recursive: true, mode: 0o700});
        if (this.closed) return;
        await writeFile(tmpPath, payload, {mode: 0o600});
        // setName publishes synchronously. Keep the version check and rename indivisible.
        if (this.closed || seq !== this.metaWriteSeq) {
          await rm(tmpPath, {force: true}).catch(() => undefined);
          return;
        }
        renameSync(tmpPath, this.metaPath);
      } catch {
        await rm(tmpPath, {force: true}).catch(() => undefined);
        // Best-effort peer discovery metadata.
      }
    });
  }

  async start(): Promise<void> {
    if (this.closed || this.server) return;
    mkdirSync(this.dir, {recursive: true, mode: 0o700});
    if (!checkSocketPath(this.dir, this.socketPath, true)) {
      throw new Error(
        tr('Socket 路径过长或临时目录权限不安全', 'Socket path too long or unsafe temporary directory'),
      );
    }

    const server = createServer((socket) => this.handleConnection(socket));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.socketPath, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      this.server = undefined;
      throw error;
    }
    try {
      chmodSync(this.socketPath, 0o600);
    } catch (error) {
      await this.close();
      throw error;
    }
    this.writeMetaSync();
  }

  private handleConnection(socket: Socket): void {
    this.connections.add(socket);
    socket.setTimeout(15_000, () => socket.destroy());
    socket.setEncoding('utf8');
    let buf = '';
    let bufBytes = 0;
    let handled = false;
    let responded = false;
    const ac = new AbortController();
    const reply = (res: PeerResponse) => {
      responded = true;
      if (socket.destroyed) return;
      try {
        socket.end(JSON.stringify(res) + '\n');
      } catch {
        // Ignore broken peer pipe.
      }
    };
    socket.on('error', () => {
      /* ignore client reset */
    });
    socket.once('close', () => {
      this.connections.delete(socket);
      if (!responded) ac.abort();
    });
    socket.on('data', (chunk: string) => {
      if (handled) return;
      bufBytes += Buffer.byteLength(chunk, 'utf8');
      if (bufBytes > MAX_SOCKET_MSG_BYTES) {
        handled = true;
        buf = '';
        reply({ok: false, error: tr('消息超过 4 MiB 上限', 'Message exceeds 4 MiB')});
        return;
      }
      const nlInChunk = chunk.indexOf('\n');
      if (nlInChunk < 0) {
        buf += chunk;
        return;
      }
      handled = true;
      socket.setTimeout(0);
      const line = (buf + chunk.slice(0, nlInChunk)).trim();
      buf = '';
      let req: PeerRequest;
      try {
        req = JSON.parse(line) as PeerRequest;
      } catch {
        reply({ok: false, error: tr('无效的 Peer JSON 请求', 'Invalid peer JSON')});
        return;
      }
      void this.dispatch(req, ac.signal).then(reply, (error) => reply({ok: false, error: errorText(error)}));
    });
  }

  private async dispatch(req: PeerRequest, signal?: AbortSignal): Promise<PeerResponse> {
    if (!req || typeof req !== 'object' || typeof req.type !== 'string') {
      return {ok: false, error: tr('无效的 Peer 请求类型', 'Invalid peer request')};
    }
    if (req.type === 'prompt' && !req.steerIfBusy && this.handlers.getInfo().phase === 'working') {
      return {
        ok: false,
        error: tr('伙伴正在运行任务，请稍候或设置 steerIfBusy=true', 'Peer busy · Wait or use steerIfBusy'),
      };
    }
    if (req.type !== 'ping' && this.handlers.authorize) {
      if (!(await this.handlers.authorize(req, signal)) || signal?.aborted || this.closed) {
        return {ok: false, error: tr('接收窗口未批准请求或请求已取消', 'Request declined or cancelled')};
      }
    }
    switch (req.type) {
      case 'ping':
        return {ok: true, peer: this.handlers.getInfo()};
      case 'status':
        return {
          ok: true,
          peer: this.handlers.getInfo(),
          lastReply: this.handlers.getLastReply(),
          itemsCount: this.handlers.getItemsCount(),
        };
      case 'prompt':
        if (typeof req.message !== 'string' || !req.message.trim()) {
          return {ok: false, error: tr('prompt 消息不能为空', 'Empty prompt')};
        }
        return this.handlers.onPrompt(req, signal);
      case 'steer':
        if (typeof req.message !== 'string' || !req.message.trim()) {
          return {ok: false, error: tr('steer 消息不能为空', 'Empty steering message')};
        }
        return this.handlers.onSteer(req);
      case 'handoff':
        if (typeof req.summary !== 'string' || !req.summary.trim()) {
          return {ok: false, error: tr('handoff 摘要不能为空', 'Empty summary')};
        }
        return this.handlers.onHandoff(req);
      default:
        return {ok: false, error: tr('不支持的 Peer 指令', 'Unsupported peer request')};
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(fallback);
          resolve();
        };
        const fallback = setTimeout(done, 1000);
        fallback.unref();
        try {
          server.close(done);
        } catch {
          done();
        }
        for (const socket of this.connections) socket.destroy();
        this.connections.clear();
      });
    }
    await this.metaWriteChain.catch(() => undefined);
    try {
      rmSync(this.metaPath, {force: true});
    } catch {
      /* ignore */
    }
    // Node unlinks the Unix socket it owns when the server closes.
  }
}

export function callPeer(
  socketPath: string,
  request: PeerRequest,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<PeerResponse> {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buf = '';
    let bufBytes = 0;
    let settled = false;
    const onAbort = () => {
      socket.destroy();
      finish(() => reject(makeAbortError()));
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            socket.destroy();
            finish(() =>
              reject(
                new Error(
                  tr(
                    `Peer 响应超时 (${Math.round(timeoutMs / 1000)}s)`,
                    `Peer timeout (${Math.round(timeoutMs / 1000)}s)`,
                  ),
                ),
              ),
            );
          }, timeoutMs)
        : undefined;
    timer?.unref?.();
    signal?.addEventListener('abort', onAbort, {once: true});

    socket.once('connect', () => {
      if (settled) return;
      socket.write(JSON.stringify(request) + '\n');
    });
    socket.on('data', (chunk: string) => {
      if (settled) return;
      bufBytes += Buffer.byteLength(chunk, 'utf8');
      if (bufBytes > MAX_SOCKET_MSG_BYTES) {
        buf = '';
        socket.destroy();
        finish(() => reject(new Error(tr('Peer 响应超过 4 MiB 上限', 'Reply exceeds 4 MiB'))));
        return;
      }
      const nlInChunk = chunk.indexOf('\n');
      if (nlInChunk < 0) {
        buf += chunk;
        return;
      }
      const line = (buf + chunk.slice(0, nlInChunk)).trim();
      buf = '';
      socket.destroy();
      finish(() => {
        try {
          resolve(JSON.parse(line) as PeerResponse);
        } catch {
          reject(new Error(tr('Peer 返回了无效 JSON', 'Invalid peer JSON')));
        }
      });
    });
    socket.once('error', (error) => {
      finish(() => reject(error));
    });
    socket.once('end', () => {
      if (settled) return;
      const line = buf.trim();
      finish(() => {
        if (!line) reject(new Error(tr('Peer 连接已提前关闭', 'Peer disconnected')));
        else {
          try {
            resolve(JSON.parse(line) as PeerResponse);
          } catch {
            reject(new Error(tr('Peer 返回了无效 JSON', 'Invalid peer JSON')));
          }
        }
      });
    });
  });
}

export async function listPeers(options?: {
  peersDir?: string;
  excludeId?: string;
  verifySocket?: boolean;
  pingTimeoutMs?: number;
}): Promise<PeerInfo[]> {
  const dir = peersDir(options?.peersDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const pingTimeout = options?.pingTimeoutMs ?? 1500;
  const self = options?.excludeId && options.excludeId + '.json';
  const jsonFiles = names.filter((file) => file !== self && file.endsWith('.json'));
  const resolved = await Promise.all(
    jsonFiles.map(async (file): Promise<PeerInfo | undefined> => {
      const metaPath = join(dir, file);
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(metaPath, 'utf8'));
      } catch {
        return undefined;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const info = parsed as Partial<PeerInfo>;
      if (typeof info.id !== 'string' || typeof info.pid !== 'number' || typeof info.socketPath !== 'string')
        return undefined;
      if (!/^[\w-]+$/.test(info.id) || file !== info.id + '.json') return undefined;
      const expectedPath = chooseSocketPath(dir, info.id);
      if (!checkSocketPath(dir, expectedPath, false)) return undefined;
      const prune = async () => {
        await rm(metaPath, {force: true}).catch(() => undefined);
        if (info.socketPath !== expectedPath || !checkSocketPath(dir, expectedPath, false)) return;
        const stat = await lstat(expectedPath).catch(() => undefined);
        if (stat?.isSocket()) await rm(expectedPath, {force: true}).catch(() => undefined);
      };
      if (!isProcessAlive(info.pid)) {
        await prune();
        return undefined;
      }
      if (info.socketPath !== expectedPath || (options?.excludeId && info.id === options.excludeId))
        return undefined;
      if (options?.verifySocket) {
        const pong = await callPeer(info.socketPath, {type: 'ping'}, pingTimeout).catch(() => undefined);
        if (!pong?.ok) {
          if (!isProcessAlive(info.pid)) {
            await prune();
          }
          return undefined;
        }
        if (pong.peer?.id !== info.id || pong.peer.socketPath !== expectedPath) return undefined;
        return pong.peer;
      }
      return info as PeerInfo;
    }),
  );
  const peers = resolved.filter((peer): peer is PeerInfo => peer !== undefined);
  return peers.sort((a, b) => b.updatedAt - a.updatedAt);
}

// Share discovery only across views of the same window. Task dispatch and
// handoff still resolve their targets independently.
export function createPeerReader(excludeId?: string, scan = listPeers) {
  let pending: Promise<PeerInfo[]> | undefined;
  let cached: PeerInfo[] = [];
  let expires = 0;
  return function read(full = false): Promise<PeerInfo[]> {
    if (pending) return pending;
    if (Date.now() < expires && (!full || cached.length)) return Promise.resolve(cached);
    pending = scan({excludeId, verifySocket: true, pingTimeoutMs: full ? 1500 : 500})
      .then((peers) => {
        // Identical refreshes should not repaint the menu.
        if (!isDeepStrictEqual(cached, peers)) cached = peers;
        expires = Date.now() + 2000;
        return cached;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

export async function findPeer(
  ref: string,
  options?: {peersDir?: string; excludeId?: string},
): Promise<PeerInfo | undefined> {
  const clean = ref.trim().replace(/^@+/, '').toLowerCase();
  if (!clean) return undefined;
  const peers = await listPeers({...options, verifySocket: true});
  const idMatch = peers.find((p) => p.id.toLowerCase() === clean);
  if (idMatch) return idMatch;
  const exact = peers.filter((p) => p.name.toLowerCase() === clean);
  const matches = exact.length
    ? exact
    : peers.filter(
        (p) =>
          p.name.toLowerCase().includes(clean) ||
          p.id.toLowerCase().startsWith(clean) ||
          basename(p.cwd).toLowerCase().includes(clean),
      );
  if (matches.length > 1) {
    throw new Error(
      tr('伙伴名称不唯一，请指定 ID：', 'Ambiguous name. Use an ID: ') +
        matches.map((p) => `@${p.name} (${p.id})`).join(', '),
    );
  }
  return matches[0];
}

export function buildHandoffPacket(
  items: readonly Item[],
  state: Snapshot,
  cwd: string,
  goal?: string,
  fromName?: string,
): string {
  const changedFiles = new Set<string>();
  for (const item of items) {
    if (
      item.kind === 'tool' &&
      (item.name === 'edit' || item.name === 'write') &&
      item.status === 'done' &&
      item.args &&
      typeof item.args === 'object'
    ) {
      const args = item.args as {path?: unknown; file_path?: unknown};
      const p =
        typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : '';
      if (p) changedFiles.add(p);
    }
  }
  const todos = extractTurnTodos(items);
  const lastReply = latestTurnAssistantText(items);
  const recentUsers: string[] = [];
  for (const item of items) {
    if (item.kind === 'user') {
      const line = oneLine(item.text);
      if (line) recentUsers.push(line);
    }
  }
  const latestUsers = recentUsers.slice(-3);
  const branch = state.branch?.name ? `${state.branch.name}${state.git?.dirty ? '*' : ''}` : tr('无', 'None');
  const model = modelName(state.state?.model);
  const lines: string[] = [
    tr(
      `[任务交接 Handoff${fromName ? ` · 来自 @${fromName}` : ''}]`,
      `[Handoff${fromName ? ` · from @${fromName}` : ''}]`,
    ),
    tr('- 工作目录：', '- Working directory: ') + cwd,
    tr(`- 当前分支：${branch} · 原模型：${model}`, `- Branch: ${branch} · Model: ${model}`),
  ];
  if (goal?.trim()) {
    lines.push('', tr('## 下一步目标', '## Next goal'), goal.trim());
  }
  if (changedFiles.size > 0) {
    lines.push(
      '',
      tr('## 本会话已修改文件', '## Changed files'),
      ...[...changedFiles].slice(0, 20).map((f) => `- ${f}`),
    );
  }
  if (todos && todos.items.length > 0) {
    lines.push(
      '',
      tr('## 当前任务清单', '## Tasks') + ` (${todos.done}/${todos.total})`,
      ...todos.items.slice(0, 12).map((t) => `- [${t.status === 'completed' ? 'x' : ' '}] ${t.text}`),
    );
  }
  if (latestUsers.length > 0) {
    lines.push(
      '',
      tr('## 最近上下文提问', '## Recent requests'),
      ...latestUsers.map((u, i) => `${i + 1}. ${u.slice(0, 180)}`),
    );
  }
  if (lastReply) {
    const trimmed = lastReply.trim();
    const excerpt =
      trimmed.length > 1800 ? trimmed.slice(0, 1800) + tr('\n…(已截断)', '\n…(truncated)') : trimmed;
    lines.push('', tr('## 上一阶段最新结论', '## Last reply'), excerpt);
  }
  lines.push(
    '',
    tr(
      '请基于以上交接上下文继续推进，先快速核对当前工作区状态再执行。',
      'Check the current workspace before continuing from this handoff.',
    ),
  );
  return lines.join('\n');
}

// Read both localized headers, including packets produced by earlier Chinese clients.
export function formatHandoff(summary: string, from?: string, goal?: string): string {
  const parts: string[] = [];
  if (!/^\[(?:任务交接|Handoff)(?:\s|\])/.test(summary)) {
    const name = from && oneLine(from);
    parts.push(
      name ? tr(`[任务交接 · 来自 @${name}]`, `[Handoff · from @${name}]`) : tr('[任务交接]', '[Handoff]'),
    );
  }
  parts.push(summary);
  if (goal?.trim() && !/^## (?:下一步目标|Next goal)[ \t]*\r?$/m.test(summary)) {
    parts.push(tr('## 下一步目标', '## Next goal') + '\n' + goal.trim());
  }
  return parts.join('\n\n');
}

function sharesReply(req: PeerRequest): boolean {
  return req.type === 'prompt' && req.wait !== false;
}

function waitForTurnCompletion(
  chat: Chat,
  timeoutMs: number,
  signal?: AbortSignal,
): {promise: Promise<{ok: boolean; reply?: string; error?: string}>; cancel: () => void} {
  let cancel = () => {};
  const promise = new Promise<{ok: boolean; reply?: string; error?: string}>((resolve) => {
    const initial = chat.snapshot();
    const initialPhase = initial.phase;
    const previousIds = new Set(initial.items.map((item) => item.id));
    let timer: NodeJS.Timeout | undefined;
    let sawWorking = initialPhase === 'working' || initialPhase === 'stopping';
    let sawStopping = initialPhase === 'stopping';
    let settled = false;
    let unsubscribe = () => {};
    const onAbort = () => {
      finish({ok: false, error: tr('已取消等待伙伴完成', 'Wait cancelled')});
    };
    const finish = (res: {ok: boolean; reply?: string; error?: string}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };
    cancel = () => finish({ok: false, error: tr('已取消等待伙伴完成', 'Wait cancelled')});
    if (signal?.aborted) {
      finish({ok: false, error: tr('已取消等待伙伴完成', 'Wait cancelled')});
      return;
    }
    timer =
      timeoutMs > 0
        ? setTimeout(() => {
            finish({
              ok: false,
              error: tr(
                `等待伙伴完成超时 (${Math.round(timeoutMs / 1000)}s)`,
                `Peer task timeout (${Math.round(timeoutMs / 1000)}s)`,
              ),
            });
          }, timeoutMs)
        : undefined;
    timer?.unref?.();
    signal?.addEventListener('abort', onAbort, {once: true});

    const check = () => {
      const snap = chat.snapshot();
      if (snap.phase === 'switching' || snap.state?.sessionId !== initial.state?.sessionId) {
        finish({ok: false, error: tr('伙伴会话已切换', 'Peer session changed')});
        return;
      }
      if (snap.phase === 'working') {
        sawWorking = true;
        return;
      }
      if (snap.phase === 'stopping') {
        sawWorking = true;
        sawStopping = true;
        return;
      }
      if (snap.phase === 'offline') {
        finish({ok: false, error: tr('伙伴 Pi 进程已断开', 'Peer disconnected')});
        return;
      }
      if (sawWorking && snap.phase === 'ready') {
        if (sawStopping) {
          finish({ok: false, error: tr('伙伴任务已被用户中断', 'Task stopped')});
        } else {
          const items = snap.items.filter((item) => !previousIds.has(item.id));
          const last = items.findLast((item) => item.kind === 'error' || item.kind === 'assistant');
          if (last?.kind === 'error') finish({ok: false, error: last.text});
          else finish({ok: true, reply: latestTurnAssistantText(items) ?? ''});
        }
      }
    };
    unsubscribe = chat.subscribe(check);
    check();
  });
  return {promise, cancel};
}

// Create a PeerServer bound directly to a live Chat instance so sibling pi-chat windows and Pi extensions can orchestrate it.
export function createChatPeerServer(
  chat: Chat,
  options: {
    id?: string;
    name?: string;
    cwd: string;
    peersDir?: string;
    onIncoming?: (note: string) => void;
    confirm?: boolean;
  },
): {server: PeerServer; syncFromSnapshot: () => void; dispose: () => Promise<void>} {
  let server!: PeerServer;
  const syncFromSnapshot = () => {
    const snap = chat.snapshot();
    const nextPhase = snap.phase;
    const nextBranch = snap.branch?.name;
    const nextTitle = snap.title;
    const nextModel = snap.state?.model ? modelName(snap.state.model) : undefined;
    const nextSessionId = snap.state?.sessionId;
    const cur = server.getInfo();
    if (
      cur.phase === nextPhase &&
      cur.branch === nextBranch &&
      cur.title === nextTitle &&
      cur.model === nextModel &&
      cur.sessionId === nextSessionId
    ) {
      return;
    }
    server.update({
      phase: nextPhase,
      branch: nextBranch,
      title: nextTitle,
      model: nextModel,
      sessionId: nextSessionId,
    });
  };
  server = new PeerServer(options, {
    authorize:
      options.confirm !== false
        ? (req, signal) => {
            if (req.type === 'status')
              return chat.confirmIncoming(
                tr('允许窗口读取最近回复？', 'Share the latest reply?'),
                options.cwd,
                signal,
              );
            if (!['prompt', 'handoff', 'steer'].includes(req.type)) return Promise.resolve(false);
            const from = typeof req.from === 'string' ? oneLine(req.from).slice(0, 40) : 'peer';
            const action =
              req.type === 'handoff'
                ? (req.newSession ? tr('新建会话 · ', 'New session · ') : '') +
                  (req.autoSend === false ? tr('预填草稿', 'Prefill draft') : tr('执行交接', 'Run handoff'))
                : req.type === 'steer' || chat.snapshot().phase === 'working'
                  ? tr('引导当前任务', 'Steer current task')
                  : tr('执行任务', 'Run task');
            const text =
              req.type === 'handoff' ? [req.goal, req.summary].filter(Boolean).join(' ') : req.message;
            if (typeof text !== 'string' || !text.trim()) return Promise.resolve(false);
            const preview = oneLine(text);
            if (!preview) return Promise.resolve(false);
            // Keep the sharing permission visible even when a narrow terminal clips the title.
            const share = sharesReply(req);
            const title = share ? tr('回传回复 · ', 'Share reply · ') + action : action;
            const label = share ? `${action} · @${from}` : tr('预览', 'Preview');
            return chat.confirmIncoming(
              `${title} · @${from}${tr('？', '?')}`,
              `${label} · ${preview.slice(0, 240)}${preview.length > 240 ? '…' : ''} · ${oneLine(options.cwd)}`,
              signal,
            );
          }
        : undefined,
    getInfo: () => server.getInfo(),
    getLastReply: () => latestTurnAssistantText(chat.snapshot().items),
    getItemsCount: () => chat.snapshot().items.length,
    onPrompt: async (req, signal) => {
      const startedAt = Date.now();
      const snap = chat.snapshot();
      const prefix = req.from
        ? tr(`[来自 Pi Chat 伙伴 @${oneLine(req.from)}]\n`, `[From Pi Chat peer @${oneLine(req.from)}]\n`)
        : '';
      const payload = prefix + req.message;
      const steering = snap.phase === 'working';
      if (steering && !req.steerIfBusy) {
        return {
          ok: false,
          error: tr(
            `伙伴 @${server.getInfo().name} 正在运行任务，请稍候或设置 steerIfBusy=true`,
            `@${server.getInfo().name} busy · Wait or use steerIfBusy`,
          ),
        };
      }
      if (!steering && snap.phase !== 'ready') {
        return {
          ok: false,
          error: tr(
            `伙伴 @${server.getInfo().name} 当前不可用 (${snap.phase})`,
            `@${server.getInfo().name} unavailable (${snap.phase})`,
          ),
        };
      }
      const sender = req.from ? oneLine(req.from) : 'peer';
      options.onIncoming?.(
        steering
          ? tr(`收到来自 @${sender} 的实时引导`, `Steering from @${sender}`)
          : tr(`收到来自 @${sender} 的编排任务`, `Task from @${sender}`),
      );
      const waiter = sharesReply(req)
        ? waitForTurnCompletion(chat, req.timeoutMs ?? 15 * 60_000, signal)
        : undefined;
      let started = false;
      try {
        started = steering ? await chat.steer(payload, [], 'peer') : await chat.prompt(payload, [], 'peer');
      } catch (error) {
        waiter?.cancel();
        throw error;
      }
      if (!started) {
        waiter?.cancel();
        return {ok: false, error: tr('伙伴未能接收任务', 'Task rejected')};
      }
      if (!waiter) return {ok: true, accepted: true, peer: server.getInfo()};
      const waited = await waiter.promise;
      return {...waited, peer: server.getInfo(), durationMs: Date.now() - startedAt};
    },
    onSteer: async (req) => {
      const snap = chat.snapshot();
      if (snap.phase !== 'working') {
        return {
          ok: false,
          error: tr(
            `伙伴 @${server.getInfo().name} 当前未在运行 (${snap.phase})`,
            `@${server.getInfo().name} is not running (${snap.phase})`,
          ),
        };
      }
      const prefix = req.from
        ? tr(`[来自 @${oneLine(req.from)} 的引导] `, `[Steering from @${oneLine(req.from)}] `)
        : '';
      const ok = await chat.steer(prefix + req.message, [], 'peer');
      if (ok)
        options.onIncoming?.(
          tr(`收到来自 @${req.from ?? 'peer'} 的实时引导`, `Steering from @${req.from ?? 'peer'}`),
        );
      return ok
        ? {ok: true, accepted: true, peer: server.getInfo()}
        : {ok: false, error: tr('引导发送失败', 'Steering failed')};
    },
    onHandoff: async (req) => {
      const snap = chat.snapshot();
      if (snap.phase !== 'ready') {
        return {
          ok: false,
          error: tr(
            `伙伴 @${server.getInfo().name} 当前忙碌或未就绪 (${snap.phase})`,
            `@${server.getInfo().name} unavailable (${snap.phase})`,
          ),
        };
      }
      if (req.newSession && server.isComposerBusy?.()) {
        return {
          ok: false,
          error: tr('伙伴有未发送的草稿或附件，请稍后再交接', 'Peer has a pending draft or attachments'),
        };
      }
      if (req.newSession) {
        const switched = await chat.switchSession();
        if (!switched) return {ok: false, error: tr('伙伴未能创建新会话', 'Cannot create session')};
      }
      const summary = req.summary.trim();
      const fullPrompt = formatHandoff(summary, req.from, req.goal);
      if (req.autoSend === false && server.isComposerBusy?.()) {
        return {
          ok: false,
          error: tr('伙伴有未发送的草稿或附件，请稍后再交接', 'Peer has a pending draft or attachments'),
        };
      }
      options.onIncoming?.(
        tr(`收到来自 @${req.from ?? 'peer'} 的任务交接`, `Handoff from @${req.from ?? 'peer'}`),
      );
      if (req.autoSend === false) {
        chat.prefillDraft(fullPrompt, 'prepend');
        return {ok: true, accepted: true, peer: server.getInfo()};
      }
      const ok = await chat.prompt(fullPrompt, [], 'peer');
      return ok
        ? {ok: true, accepted: true, peer: server.getInfo()}
        : {ok: false, error: tr('伙伴未能启动交接任务', 'Handoff failed')};
    },
  });

  const unsubscribe = chat.subscribe(syncFromSnapshot);
  return {
    server,
    syncFromSnapshot,
    dispose: async () => {
      unsubscribe();
      await server.close();
    },
  };
}
