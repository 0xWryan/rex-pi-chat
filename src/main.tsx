import {language, tr} from './locale.js';
import {render} from 'ink';
import {stat} from 'node:fs/promises';
import {basename, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {useLayoutEffect, type ReactNode} from 'react';
import pkg from '../package.json' with {type: 'json'};

import {App} from './app.js';
import {diagnose, formatDiagnosis} from './doctor.js';
import {IconContext, IconLayer} from './icons.js';
import {startPeerListener} from './peer-listener.js';
import {makePeerId, peersDir} from './peer-bus.js';
import {rexContext} from './workspace.js';
import {Chat} from './chat.js';
import {frameRate, mouseOff, mouseOn, schemeOff, TerminalInput} from './terminal.js';
import {errorText, oneLine} from './text.js';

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
  const validateLanguage = (lang?: string) => {
    if (lang !== undefined && lang !== 'en' && lang !== 'zh-CN') throw new Error('--lang: en | zh-CN');
  };
  if (process.argv[2] === 'doctor') {
    const {values} = parseArgs({
      args: process.argv.slice(3),
      options: {
        json: {type: 'boolean'},
        lang: {type: 'string'},
        pi: {type: 'string', default: 'pi'},
        help: {type: 'boolean', short: 'h'},
      },
    });
    validateLanguage(values.lang);
    if (values.help) {
      console.log(tr('用法  pi-chat doctor [--json] [--pi PATH]', 'Usage  pi-chat doctor [--json] [--pi PATH]'));
      return;
    }
    const report = diagnose(values.pi);
    console.log(values.json ? JSON.stringify(report, null, 2) : formatDiagnosis(report));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  const {values} = parseArgs({
    options: {
      cwd: {type: 'string', default: '.'},
      lang: {type: 'string'},
      pi: {type: 'string', default: 'pi'},
      session: {type: 'string'},
      name: {type: 'string', short: 'n'},
      'no-listen': {type: 'boolean'},
      'peer-policy': {type: 'string'},
      help: {type: 'boolean', short: 'h'},
      version: {type: 'boolean', short: 'v'},
    },
  });
  validateLanguage(values.lang);
  if (values.version) {
    const revision = 'gitHead' in pkg && typeof pkg.gitHead === 'string' ? ' (' + pkg.gitHead.slice(0, 8) + ')' : '';
    process.stdout.write('pi-chat ' + pkg.version + revision + '\n');
    return;
  }
  if (values.help) {
    process.stdout.write([
      tr('用法  pi-chat [--cwd DIR] [--pi PATH] [--session FILE_OR_ID] [--name ROLE] [--no-listen]', 'Usage  pi-chat [--cwd DIR] [--pi PATH] [--session FILE_OR_ID] [--name ROLE] [--no-listen]'),
      tr('      pi-chat doctor [--json] [--pi PATH]    检查本地运行环境', '       pi-chat doctor [--json] [--pi PATH]    Check local tools'),
      tr('      pi-chat update    按原安装渠道更新全局客户端', '       pi-chat update    Update via the original channel'),
      tr('      pi-chat pi        打开随附的 Pi，可输入 /login 登录', '       pi-chat pi        Open Pi for /login'),
      tr('      pi-chat login PROVIDER [--api-key|--no-browser] [--lang en|zh-CN]    通过 Pi 登录后启动', '       pi-chat login PROVIDER [--api-key|--no-browser] [--lang en|zh-CN]    Sign in via Pi and start'),
      '',
      tr('  --cwd          Pi 的工作目录，默认为当前目录', '  --cwd          Working directory (defaults to current directory)'),
      tr('  --pi           Pi 可执行文件的名称或路径，默认使用随附版本', '  --pi           Pi executable (defaults to bundled Pi)'),
      tr('  --session      启动时恢复的 Pi 会话文件或 ID', '  --session      Session file or ID'),
      tr('  --lang         界面语言 zh-CN 或 en', '  --lang         UI language en or zh-CN'),
      tr('  -n, --name     当前窗口在 Peer 总线中的角色名（如 architect、coder）', '  -n, --name     Window role name'),
      tr('  --no-listen    本窗口不注册监听，仍可主动向其他窗口发送任务', '  --no-listen    Disable inbound peer requests'),
      tr('  --peer-policy  本次使用 confirm 逐次确认或 auto 自动接收', '  --peer-policy  Override saved policy with confirm or auto'),
      tr('  -h, --help     查看帮助信息', '  -h, --help     Show help'),
      tr('  -v, --version  查看 Pi Chat 版本', '  -v, --version  Print version'),
      '',
    ].join('\n'));
    return;
  }
  const policy = values['peer-policy'];
  if (policy !== undefined && policy !== 'confirm' && policy !== 'auto') throw new Error(tr('--peer-policy 仅支持 confirm 或 auto', '--peer-policy must be confirm or auto'));
  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error(tr('工作目录无效 · ', 'Invalid working directory · ') + cwd);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(tr('请在 Rex 或其他交互式终端中启动。', 'Run in an interactive terminal.'));
  const executable = values.pi.includes(sep) || values.pi.includes('/') ? resolve(values.pi) : values.pi;
  const terminal = new TerminalInput(process.stdin);
  const peerId = makePeerId();
  const peerName = oneLine(values.name ?? '').replace(/^@+/, '').trim() || basename(cwd).replace(/^@+/, '') || peerId;
  const orchestratorExt = fileURLToPath(new URL('./orchestrator-extension.js', import.meta.url));
  const chat = new Chat({
    cwd,
    executable,
    session: values.session,
    extensions: [orchestratorExt],
    env: {
      PI_CHAT_LANG: language,
      PI_CHAT_PEER_ID: peerId,
      PI_CHAT_PEER_NAME: peerName,
      PI_CHAT_PEERS_DIR: peersDir(),
    },
  });
  let onPeerNotice: ((note: string) => void) | undefined;
  const listener = await startPeerListener(chat, {
    id: peerId, name: peerName, override: values['no-listen'] ? 'off' : policy,
    onIncoming: note => onPeerNotice?.(note),
  });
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
        <App chat={chat} terminal={terminal} listener={listener}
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
    await listener.dispose().catch(() => undefined);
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
