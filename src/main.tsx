import {render} from 'ink';
import {stat} from 'node:fs/promises';
import {resolve, sep} from 'node:path';
import {parseArgs} from 'node:util';
import pkg from '../package.json' with {type: 'json'};

import {App} from './app.js';
import {IconContext, IconLayer} from './icons.js';
import {rexContext} from './workspace.js';
import {Chat} from './chat.js';
import {frameRate, mouseOff, mouseOn, TerminalInput} from './terminal.js';
import {errorText} from './text.js';

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      cwd: {type: 'string', default: '.'},
      pi: {type: 'string', default: 'pi'},
      session: {type: 'string'},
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
      '用法  pi-chat [--cwd DIR] [--pi PATH] [--session FILE_OR_ID]',
      '      pi-chat update    更新 npm 全局安装到 GitHub main',
      '      pi-chat pi        打开随附的 Pi，可输入 /login 登录',
      '',
      '  --cwd      Pi 的工作目录，默认为当前目录',
      '  --pi       Pi 可执行文件的名称或路径，默认使用随附版本',
      '  --session  启动时恢复的 Pi 会话文件或 ID',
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
  const chat = new Chat({cwd, executable, session: values.session});
  // Ink probes the keyboard during render. Disable TTY echo before the reply
  // arrives so it cannot leave visible control codes on the transparent top row.
  const icons = rexContext() ? new IconLayer() : undefined;
  terminal.setRawMode(true);
  try {
    const app = render(<IconContext.Provider value={icons}><App chat={chat} terminal={terminal}/></IconContext.Provider>, {
      onRender: icons?.onRender,
      stdin: terminal, alternateScreen: true, interactive: true, incrementalRendering: true, maxFps: frameRate,
      exitOnCtrlC: false, kittyKeyboard: {mode: 'auto'},
    });
    const quit = () => app.unmount();
    process.once('SIGTERM', quit);
    process.once('SIGHUP', quit);
    process.stdout.write(mouseOn + '\x1b[6 q');
    try {
      void chat.start();
      await app.waitUntilExit();
    } finally {
      process.stdout.write(mouseOff + '\x1b[0 q');
      process.off('SIGTERM', quit);
      process.off('SIGHUP', quit);
    }
  } finally {
    icons?.close();
    terminal.setRawMode(false);
    await chat.close();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write('pi-chat · ' + errorText(error) + '\n');
  process.exitCode = 1;
}
