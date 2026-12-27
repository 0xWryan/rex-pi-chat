import {basename, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Chat} from './chat.js';
import type {Language} from './locale.js';
import {makePeerId, peersDir} from './peer-bus.js';
import {oneLine} from './text.js';

export type InteractiveOptions = {
  profile: boolean;
  cwd: string;
  language: Language;
  pi: string;
  session?: string;
  name?: string;
  noListen: boolean;
  policy?: 'confirm' | 'auto';
};

export async function runInteractive(options: InteractiveOptions): Promise<void> {
  const {cwd, language, pi, session, name, noListen, policy} = options;
  const executable = pi.includes(sep) || pi.includes('/') ? resolve(pi) : pi;
  const peerId = makePeerId();
  const peerName =
    oneLine(name ?? '')
      .replace(/^@+/, '')
      .trim() ||
    basename(cwd).replace(/^@+/, '') ||
    peerId;
  const orchestratorExt = fileURLToPath(new URL('./orchestrator-extension.js', import.meta.url));
  const timings = new Map<string, number>();
  const mark = options.profile
    ? (stage: string) => {
        if (!timings.has(stage)) timings.set(stage, Math.round(performance.now()));
      }
    : undefined;
  const chat = new Chat(
    {
      cwd,
      executable,
      session,
      extensions: [orchestratorExt],
      env: {
        PI_CHAT_LANG: language,
        PI_CHAT_PI_EXECUTABLE: executable,
        PI_CHAT_PEER_ID: peerId,
        PI_CHAT_PEER_NAME: peerName,
        PI_CHAT_PEERS_DIR: peersDir(),
      },
    },
    mark,
  );
  try {
    // Start Pi before loading React, Ink and the rest of the terminal UI.
    void chat.start();
    const {runTerminal} = await import('./interactive.js');
    mark?.('ui_import');
    await runTerminal(chat, peerId, peerName, noListen ? 'off' : policy, mark);
  } finally {
    await chat.close();
    if (mark) {
      const report = Array.from(timings, ([stage, ms]) => stage + '=' + ms + 'ms');
      process.stderr.write('[pi-chat startup] ' + report.join(' ') + '\n');
    }
  }
}
