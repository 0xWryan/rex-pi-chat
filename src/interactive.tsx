import {render} from 'ink';
import {type ReactNode, useLayoutEffect} from 'react';

import {App} from './app.js';
import type {Chat} from './chat.js';
import {IconContext, IconLayer} from './icons.js';
import {type PeerPolicy, startPeerListener} from './peer-listener.js';
import {focusOff, frameRate, mouseOff, mouseOn, schemeOff, TerminalInput} from './terminal.js';
import {errorText} from './text.js';
import {inlineImages} from './image-layer.js';
import {rexContext} from './workspace.js';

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

// Closing a PTY can send SIGHUP in addition to the window manager's signal.
// Let RPC cleanup finish and drain errors from the last terminal writes, even
// when there is no peer listener and disposal resolves before the next tick.
function guardHangupCleanup() {
  const ignoreHangup = () => {};
  const onWriteError = (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EIO' && error.code !== 'EPIPE') throw error;
  };
  process.on('SIGHUP', ignoreHangup);
  process.stdout.on('error', onWriteError);
  process.once('beforeExit', () => {
    process.off('SIGHUP', ignoreHangup);
    process.stdout.off('error', onWriteError);
  });
}

function IconTeardown({
  icons,
  onUnmount,
  children,
}: {
  icons?: IconLayer;
  onUnmount: () => void;
  children: ReactNode;
}) {
  // Runs synchronously during React unmount BEFORE Ink exits the alternate screen buffer.
  useLayoutEffect(() => () => onUnmount(), [onUnmount]);
  return <IconContext.Provider value={icons}>{children}</IconContext.Provider>;
}

export async function runTerminal(
  chat: Chat,
  peerId: string,
  peerName: string,
  override: PeerPolicy | undefined,
  mark?: (stage: string) => void,
): Promise<void> {
  const terminal = new TerminalInput(process.stdin);
  let onPeerNotice: ((note: string) => void) | undefined;
  const listener = await startPeerListener(chat, {
    id: peerId,
    name: peerName,
    override,
    onIncoming: (note) => onPeerNotice?.(note),
  });
  // Ink probes the keyboard during render. Disable TTY echo before the reply
  // arrives so it cannot leave visible control codes on the transparent top row.
  const icons = rexContext() || inlineImages() ? new IconLayer() : undefined;
  let iconsClosed = false;
  let mouseActive = false;
  let rawActive = false;
  let exitSignal: keyof typeof SIGNAL_EXIT_CODE | undefined;
  let fatalError: unknown;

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
      safeStdoutWrite(mouseOff + focusOff + schemeOff + '\x1b[0 q');
    }
    if (rawActive) {
      rawActive = false;
      try {
        terminal.setRawMode(false);
      } catch {
        /* ignore closed TTY */
      }
    }
  };

  process.on('exit', restoreTerminal);
  terminal.setRawMode(true);
  rawActive = true;
  try {
    let clearScreen = () => {};
    const app = render(
      <IconTeardown icons={icons} onUnmount={closeIcons}>
        <App
          chat={chat}
          terminal={terminal}
          listener={listener}
          onBindPeerNotice={(fn) => {
            onPeerNotice = fn;
          }}
          onRedraw={() => {
            clearScreen();
            safeStdoutWrite('\x1b[H\x1b[2J');
            icons?.invalidate(true);
          }}
        />
      </IconTeardown>,
      {
        onRender: icons?.onRender,
        stdin: terminal,
        alternateScreen: true,
        interactive: true,
        incrementalRendering: true,
        maxFps: frameRate,
        exitOnCtrlC: false,
        kittyKeyboard: {mode: 'auto'},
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
      icons?.invalidate(true);
      previousColumns = process.stdout.columns;
    };
    process.stdout.on('resize', onResize);
    const onSignal = (signal: keyof typeof SIGNAL_EXIT_CODE) => {
      if (!exitSignal) exitSignal = signal;
      if (signal === 'SIGHUP') guardHangupCleanup();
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
      mark?.('ui_ready');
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
    await listener.dispose().catch(() => undefined);
  }
  if (fatalError !== undefined) throw fatalError;
  if (exitSignal) process.exitCode = SIGNAL_EXIT_CODE[exitSignal];
}
