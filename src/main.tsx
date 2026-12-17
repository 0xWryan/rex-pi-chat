import {render} from 'ink';
import {stat} from 'node:fs/promises';
import {basename, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {useLayoutEffect, type ReactNode} from 'react';
import pkg from '../package.json' with {type: 'json'};

import {App} from './app.js';
import {IconContext, IconLayer} from './icons.js';
import {createChatPeerServer, makePeerId, peersDir} from './peer-bus.js';
import {rexContext} from './workspace.js';
import {Chat} from './chat.js';
import {frameRate, mouseOff, mouseOn, schemeOff, TerminalInput} from './terminal.js';
import {errorText} from './text.js';

const SIGNAL_EXIT_CODE: Record<'SIGINT' | 'SIGHUP' | 'SIGTERM', number> = {
  SIGINT: 130,
  SIGHUP: 129,
  SIGTERM: 143,
};

function safeStdoutWrite(sequence: string): void {
  if (!sequence || !process.stdout.writable || process.stdout.destroyed) return;
  try {
    process.stdout.write(sequence);
  } catch {
    // Ignore writes to a closed TTY (e.g. after SIGHUP).
  }
}

function IconTeardown({icons, onUnmount, children}: {icons?: IconLayer; onUnmount: () => void; children: ReactNode}) {
  // Runs synchronously during React unmount BEFORE Ink exits the alternate screen buffer.
  useLayoutEffect(() => () => onUnmount(), [onUnmount]);
  return <IconContext.Provider value={icons}>{children}</IconContext.Provider>;
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      cwd: {type: 'string', default: '.'},
      pi: {type: 'string', default: 'pi'},
      session: {type: 'string'},
      name: {type: 'string', short: 'n'},
      help: {type: 'boolean', short: 'h'},
      version: {type: 'boolean', short: 'v'},
    },
  });
  if (values.version) {
    const revision = 'gitHead' in pkg && typeof pkg.gitHead === 'string' ? ' (' + pkg.gitHead.slice(0, 8) + ')' : '';
    process.stdout.write('pi-chat ' + pkg.version + revision + '\n');
    return;
  }
  if (values.help) {
    process.stdout.write([
      '用法  pi-chat [--cwd DIR] [--pi PATH] [--session FILE_OR_ID] [--name ROLE]',
      '      pi-chat update    更新 npm 全局安装到 GitHub main',
      '      pi-chat pi        打开随附的 Pi，可输入 /login 登录',
      '',
      '  --cwd          Pi 的工作目录，默认为当前目录',
      '  --pi           Pi 可执行文件的名称或路径，默认使用随附版本',
      '  --session      启动时恢复的 Pi 会话文件或 ID',
      '  -n, --name     当前窗口在 Peer 总线中的角色名（如 architect、coder）',
      '  -h, --help     查看帮助信息',
      '  -v, --version  查看 Pi Chat 版本',
      '',
    ].join('\n'));
    return;
  }
  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error('工作目录无效 · ' + cwd);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在 Rex 或其他交互式终端中启动。');
  const executable = values.pi.includes(sep) || values.pi.includes('/') ? resolve(values.pi) : values.pi;
  const terminal = new TerminalInput(process.stdin);
  const peerId = makePeerId();
  const peerName = values.name?.trim() || basename(cwd) || peerId;
  const orchestratorExt = fileURLToPath(new URL('./orchestrator-extension.js', import.meta.url));
  const chat = new Chat({
    cwd,
    executable,
    session: values.session,
    extensions: [orchestratorExt],
    env: {
      PI_CHAT_PEER_ID: peerId,
      PI_CHAT_PEER_NAME: peerName,
      PI_CHAT_PEERS_DIR: peersDir(),
    },
  });
  let onPeerNotice: ((note: string) => void) | undefined;
  const peer = createChatPeerServer(chat, {
    id: peerId,
    name: peerName,
    cwd,
    onIncoming: note => onPeerNotice?.(note),
  });
  await peer.server.start().catch(() => undefined);
  // Ink probes the keyboard during render. Disable TTY echo before the reply
  // arrives so it cannot leave visible control codes on the transparent top row.
  const icons = rexContext() ? new IconLayer() : undefined;
  let iconsClosed = false;
  let mouseActive = false;
  let rawActive = false;
  let exitSignal: keyof typeof SIGNAL_EXIT_CODE | undefined;
  let fatalError: unknown;
  const ignoreStdoutError = () => { /* ignore EPIPE/EIO during TTY teardown */ };

  const closeIcons = () => {
    if (iconsClosed || !icons) return;
    iconsClosed = true;
    try {
      if (process.stdout.writable && !process.stdout.destroyed) icons.close();
    } catch {
      // Ignore closed TTY during teardown.
    }
  };

  const restoreTerminal = () => {
    closeIcons();
    if (mouseActive) {
      mouseActive = false;
      safeStdoutWrite(mouseOff + schemeOff + '\x1b[0 q');
    }
    if (rawActive) {
      rawActive = false;
      try { terminal.setRawMode(false); } catch { /* ignore closed TTY */ }
    }
  };

  process.on('exit', restoreTerminal);
  terminal.setRawMode(true);
  rawActive = true;
  try {
    let clearScreen = () => {};
    const app = render(
      <IconTeardown icons={icons} onUnmount={closeIcons}>
        <App chat={chat} terminal={terminal} peerServer={peer.server}
          onBindPeerNotice={fn => { onPeerNotice = fn; }}
          onRedraw={() => { clearScreen(); safeStdoutWrite('\x1b[H\x1b[2J'); }}/>
      </IconTeardown>,
      {
        onRender: icons?.onRender,
        stdin: terminal, alternateScreen: true, interactive: true, incrementalRendering: true, maxFps: frameRate,
        exitOnCtrlC: false, kittyKeyboard: {mode: 'auto'},
      },
    );
    clearScreen = () => app.clear();
    // Ink can paint the previous, wider layout before useWindowSize updates.
    // Discard its wrapped rows before the next incremental frame in the alternate screen.
    let previousColumns = process.stdout.columns;
    const onResize = () => {
      if (process.stdout.columns < previousColumns) {
        app.clear();
        safeStdoutWrite('\x1b[H\x1b[2J');
      }
      previousColumns = process.stdout.columns;
    };
    process.stdout.on('resize', onResize);
    const onSignal = (signal: keyof typeof SIGNAL_EXIT_CODE) => {
      if (!exitSignal) exitSignal = signal;
      if (signal === 'SIGHUP') process.stdout.on('error', ignoreStdoutError);
      closeIcons();
      app.unmount();
    };
    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');
    const onSighup = () => onSignal('SIGHUP');
    const onFatal = (error: unknown) => {
      if (fatalError === undefined) fatalError = error;
      closeIcons();
      try {
        app.unmount(error instanceof Error ? error : new Error(errorText(error)));
      } catch {
        restoreTerminal();
      }
    };
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    process.once('SIGHUP', onSighup);
    process.once('uncaughtException', onFatal);
    process.once('unhandledRejection', onFatal);
    safeStdoutWrite(mouseOn + '\x1b[6 q');
    mouseActive = true;
    try {
      void chat.start();
      await app.waitUntilExit();
    } finally {
      process.stdout.off('resize', onResize);
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.off('SIGHUP', onSighup);
      process.off('uncaughtException', onFatal);
      process.off('unhandledRejection', onFatal);
      restoreTerminal();
    }
  } finally {
    restoreTerminal();
    process.off('exit', restoreTerminal);
    await peer.dispose().catch(() => undefined);
    await chat.close();
    process.stdout.off('error', ignoreStdoutError);
  }
  if (fatalError !== undefined) throw fatalError;
  if (exitSignal) process.exitCode = SIGNAL_EXIT_CODE[exitSignal];
}

try {
  await main();
} catch (error) {
  process.stderr.write('pi-chat · ' + errorText(error) + '\n');
  process.exitCode = 1;
}
