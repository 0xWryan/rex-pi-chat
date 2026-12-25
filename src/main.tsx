import {stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import pkg from '../package.json' with {type: 'json'};
import {language, tr} from './locale.js';

async function main(): Promise<void> {
  const validateLanguage = (lang?: string) => {
    if (lang !== undefined && lang !== 'en' && lang !== 'zh-CN') throw new Error('--lang: en | zh-CN');
  };
  if (process.argv[2] === 'doctor') {
    const {values} = parseArgs({
      args: process.argv.slice(3),
      options: {
        json: {type: 'boolean'},
        startup: {type: 'boolean'},
        terminal: {type: 'boolean'},
        lang: {type: 'string'},
        pi: {type: 'string', default: 'pi'},
        help: {type: 'boolean', short: 'h'},
      },
    });
    validateLanguage(values.lang);
    if (values.help) {
      console.log(
        tr(
          '用法  pi-chat doctor [--startup] [--terminal] [--json] [--pi PATH]',
          'Usage  pi-chat doctor [--startup] [--terminal] [--json] [--pi PATH]',
        ),
      );
      return;
    }
    const {diagnose, formatDiagnosis, startupProbe, terminalProbe} = await import('./doctor.js');
    const report = diagnose(values.pi);
    const startup = values.startup ? await startupProbe(values.pi) : undefined;
    const terminal = values.terminal ? await terminalProbe() : undefined;
    if (startup && startup.firstReplyMs === null) report.ok = false;
    if (values.json) console.log(JSON.stringify({...report, startup, terminal}, null, 2));
    else {
      console.log(formatDiagnosis(report));
      if (startup)
        console.log(
          'Pi RPC · get_state',
          startup.firstReplyMs === null ? 'failed' : startup.firstReplyMs + 'ms',
          startup.stages,
        );
      if (terminal) console.log('Terminal', terminal);
    }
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
      'profile-startup': {type: 'boolean'},
      'no-listen': {type: 'boolean'},
      'peer-policy': {type: 'string'},
      help: {type: 'boolean', short: 'h'},
      version: {type: 'boolean', short: 'v'},
    },
  });
  validateLanguage(values.lang);
  if (values.version) {
    const revision =
      'gitHead' in pkg && typeof pkg.gitHead === 'string' ? ' (' + pkg.gitHead.slice(0, 8) + ')' : '';
    process.stdout.write('pi-chat ' + pkg.version + revision + '\n');
    return;
  }
  if (values.help) {
    process.stdout.write(
      [
        tr(
          '用法  pi-chat [--cwd DIR] [--pi PATH] [--session FILE_OR_ID] [--name ROLE] [--no-listen]',
          'Usage  pi-chat [--cwd DIR] [--pi PATH] [--session FILE_OR_ID] [--name ROLE] [--no-listen]',
        ),
        tr(
          '      pi-chat doctor [--startup] [--terminal] [--json] [--pi PATH]    检查本地运行环境',
          '       pi-chat doctor [--startup] [--terminal] [--json] [--pi PATH]    Check local tools',
        ),
        tr(
          '      pi-chat update    按原安装渠道更新全局客户端',
          '       pi-chat update    Update via the original channel',
        ),
        tr(
          '      pi-chat pi        打开随附的 Pi，可输入 /login 登录',
          '       pi-chat pi        Open Pi for /login',
        ),
        tr(
          '      pi-chat login PROVIDER [--api-key|--no-browser] [--lang en|zh-CN]    通过 Pi 登录后启动',
          '       pi-chat login PROVIDER [--api-key|--no-browser] [--lang en|zh-CN]    Sign in via Pi and start',
        ),
        '',
        tr(
          '  --cwd          Pi 的工作目录，默认为当前目录',
          '  --cwd          Working directory (defaults to current directory)',
        ),
        tr(
          '  --pi           Pi 可执行文件的名称或路径，默认使用随附版本',
          '  --pi           Pi executable (defaults to bundled Pi)',
        ),
        tr('  --profile-startup  退出时显示启动耗时', '  --profile-startup  Print startup timings on exit'),
        tr('  --session      启动时恢复的 Pi 会话文件或 ID', '  --session      Session file or ID'),
        tr('  --lang         界面语言 zh-CN 或 en', '  --lang         UI language en or zh-CN'),
        tr(
          '  -n, --name     当前窗口在 Peer 总线中的角色名（如 architect、coder）',
          '  -n, --name     Window role name',
        ),
        tr(
          '  --no-listen    本窗口不注册监听，仍可主动向其他窗口发送任务',
          '  --no-listen    Disable inbound peer requests',
        ),
        tr(
          '  --peer-policy  本次使用 confirm 逐次确认或 auto 自动接收',
          '  --peer-policy  Override saved policy with confirm or auto',
        ),
        tr('  -h, --help     查看帮助信息', '  -h, --help     Show help'),
        tr('  -v, --version  查看 Pi Chat 版本', '  -v, --version  Print version'),
        '',
      ].join('\n'),
    );
    return;
  }
  const policy = values['peer-policy'];
  if (policy !== undefined && policy !== 'confirm' && policy !== 'auto') {
    throw new Error(tr('--peer-policy 仅支持 confirm 或 auto', '--peer-policy must be confirm or auto'));
  }
  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) {
    throw new Error(tr('工作目录无效 · ', 'Invalid working directory · ') + cwd);
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(tr('请在 Rex 或其他交互式终端中启动。', 'Run in an interactive terminal.'));
  }
  const {runInteractive} = await import('./startup.js');
  await runInteractive({
    cwd,
    language,
    pi: values.pi,
    session: values.session,
    name: values.name,
    profile: Boolean(values['profile-startup']),
    noListen: Boolean(values['no-listen']),
    policy,
  });
}

try {
  await main();
} catch (error) {
  let message: string;
  try {
    const {errorText} = await import('./text.js');
    message = errorText(error);
  } catch {
    message = error instanceof Error ? error.message : String(error);
  }
  process.stderr.write('pi-chat · ' + message + '\n');
  process.exitCode = 1;
}
