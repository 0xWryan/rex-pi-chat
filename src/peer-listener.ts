import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {oneLine} from './text.js';
import type {Chat} from './chat.js';
import {createChatPeerServer, type PeerServer} from './peer-bus.js';
import {agentDir} from './settings.js';

export type PeerPolicy = 'off' | 'confirm' | 'auto';
export type PeerScope = 'default' | 'window' | 'sync';
type Preference = {policy: PeerPolicy; firstRun?: boolean; invalid?: boolean};

export function readPeerPreference(file: string): Preference {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))?.policy;
    if (value === 'confirm' || value === 'auto' || value === 'off') return {policy: value};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {policy: 'off', firstRun: true};
  }
  // A broken file may have disabled discovery. Never silently reopen the socket.
  return {policy: 'off', invalid: true};
}

function writePreference(file: string, policy: PeerPolicy) {
  const temp = file + '.' + randomUUID() + '.tmp';
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  try {
    writeFileSync(temp, JSON.stringify({policy}) + '\n', {mode: 0o600, flag: 'wx'});
    renameSync(temp, file);
  } finally {
    rmSync(temp, {force: true});
  }
}

type Options = {
  id: string;
  name: string;
  override?: PeerPolicy;
  file?: string;
  peersDir?: string;
  onIncoming?: (message: string) => void;
};

export type PeerListener = Awaited<ReturnType<typeof startPeerListener>>;

export async function startPeerListener(chat: Chat, options: Options) {
  const file = options.file ?? join(agentDir(), 'pi-chat', 'peer.json');
  const initial = readPeerPreference(file);
  const override = options.override;
  let active: ReturnType<typeof createChatPeerServer> | undefined;
  let current: PeerPolicy = 'off';
  let name = options.name;
  let closed = false;
  let temporary = false;

  function snapshot() {
    const server: PeerServer | undefined = active?.server;
    const status =
      current === 'off' ? 'disabled' : !server ? 'failed' : current === 'auto' ? 'auto' : 'online';
    return {server, status, policy: current, temporary} as const;
  }

  async function apply(policy: PeerPolicy) {
    if (closed || (current === policy && active)) return;
    if (active) {
      name = active.server.getInfo().name;
      await active.dispose();
      active = undefined;
    }
    current = policy;
    if (policy === 'off') return;
    const next = createChatPeerServer(chat, {
      id: options.id,
      name,
      cwd: chat.options.cwd,
      peersDir: options.peersDir,
      onIncoming: options.onIncoming,
      confirm: policy === 'confirm',
    });
    try {
      await next.server.start();
      next.syncFromSnapshot();
      active = next;
    } catch {
      await next.dispose();
    }
  }

  await apply(override ?? initial.policy);
  let pending = Promise.resolve();
  return {
    initial,
    override,
    snapshot,
    getName: () => active?.server.getInfo().name ?? name,
    rename(value: string) {
      const clean = oneLine(value).replace(/^@+/, '').trim();
      if (clean) name = active?.server.setName(clean).name ?? clean;
      if (chat.options.env) chat.options.env.PI_CHAT_PEER_NAME = name;
      return name;
    },
    preference: () => readPeerPreference(file),
    async save(policy: PeerPolicy, scope: PeerScope = 'default') {
      let saved = false;
      const change = pending.then(async () => {
        if (closed) return;
        if (scope === 'default') {
          try {
            writePreference(file, policy);
            saved = true;
          } catch {
            // A failed write must not prevent this window from stopping.
            if (policy !== 'off') return;
          }
        } else {
          if (override) return;
          if (scope === 'sync') {
            // Do not apply a different policy than the one shown in the menu.
            const latest = readPeerPreference(file);
            if (latest.firstRun || latest.invalid || latest.policy !== policy) return;
          }
          saved = true;
        }
        temporary = scope === 'window' || (!saved && !override);
        await apply(override ?? policy);
      });
      pending = change;
      await change;
      return {saved, state: snapshot()};
    },
    async dispose() {
      closed = true;
      await pending;
      await active?.dispose();
      active = undefined;
    },
  };
}
