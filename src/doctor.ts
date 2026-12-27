import {tr} from './locale.js';
import {accessSync, constants, statSync} from 'node:fs';
import {delimiter, resolve} from 'node:path';
import pkg from '../package.json' with {type: 'json'};
import {rexContext} from './workspace.js';

export function executable(command: string, path: string): boolean {
  if (!command) return false;
  const directories = command.includes('/') ? [''] : path.split(delimiter).filter(Boolean);
  return directories.some((dir) => {
    const file = resolve(dir, command);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

// Keep the report safe to paste into an issue. Never include raw env values,
// paths, exception messages or output from executables found on PATH.
export function diagnose(pi: string, env = process.env) {
  const found = (name: string) => executable(name, env.PATH ?? '');
  const runtime = {pi: found(pi), git: found('git')};
  return {
    ok: runtime.pi && runtime.git,
    version: pkg.version,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    runtime,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    optional: {
      rexContext: Boolean(rexContext(env)),
      claude: found(env.PI_CHAT_CLAUDE_BIN?.trim() || 'claude'),
      codex: found(env.PI_CHAT_CODEX_BIN?.trim() || 'codex'),
    },
  };
}

export function formatDiagnosis(report: ReturnType<typeof diagnose>): string {
  const {runtime, optional} = report;
  return [
    `Pi Chat ${report.version} · Node.js ${report.node} · ${report.platform} ${report.arch}`,
    runtime.pi
      ? '✓ Pi'
      : tr('✗ Pi · 请重新安装客户端或用 --pi 指定可执行文件', '✗ Pi · Reinstall or specify --pi PATH'),
    runtime.git ? '✓ Git' : tr('✗ Git · 请安装 Git 并检查 PATH', '✗ Git · Install Git and check PATH'),
    report.interactive
      ? tr('✓ 交互式终端', '✓ Interactive terminal')
      : tr('· 当前为非交互环境 · 对话需在交互式终端中启动', '· Non-interactive · Open a terminal to chat'),
    '',
    tr('可选集成', 'Optional integrations'),
    optional.rexContext
      ? tr('✓ 检测到 Rex 环境', '✓ Rex detected')
      : tr('· 未检测到 Rex 环境', '· Outside Rex'),
    optional.claude ? '✓ Claude Code' : tr('· 未找到 Claude Code', '· Claude Code not found'),
    optional.codex ? '✓ Codex' : tr('· 未找到 Codex', '· Codex not found'),
    '',
    tr(
      '仅检查本地可执行文件和终端环境，未验证登录、模型或网络连接。',
      'Local executables and terminal only. Authentication, models and connectivity were not checked.',
    ),
  ].join('\n');
}

export async function startupProbe(executable: string) {
  const {PiProcess} = await import('./rpc.js');
  const {fileURLToPath} = await import('node:url');
  const start = performance.now();
  let log = '';
  const rpc = new PiProcess(
    {
      cwd: process.cwd(),
      executable,
      env: {PI_TIMING: '1'},
      extensions: [fileURLToPath(new URL('./orchestrator-extension.js', import.meta.url))],
      timingSink: (chunk) => {
        log = (log + chunk).slice(-131072);
      },
    },
    () => {},
    () => {},
  );
  let firstReplyMs: number | null = null;
  try {
    rpc.start();
    await rpc.call({type: 'get_state'}, 30000);
    firstReplyMs = Math.round(performance.now() - start);
  } catch {
    /* Never include raw stderr, environment or exception text. */
  } finally {
    await rpc.close();
  }
  const stages: Record<string, number> = {};
  for (const [, stage, ms] of log.matchAll(
    /(module import|factory|createAgentSessionRuntime|loadExtensions|loadSkills|loadThemes|loadPromptTemplates):\s*(\d+)ms/g,
  )) {
    if (stage) stages[stage] = (stages[stage] ?? 0) + Number(ms);
  }
  return {firstReplyMs, stages};
}

export async function terminalProbe() {
  const {attachmentTools} = await import('./attachments.js');
  const env = process.env;
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const enhanced = Boolean(
    rexContext(env) ||
      env.KITTY_WINDOW_ID ||
      env.TERM_PROGRAM === 'WezTerm' ||
      env.TERM_PROGRAM === 'ghostty',
  );
  return {
    tty,
    multiplexer: Boolean(env.TMUX || env.STY),
    ssh: Boolean(env.SSH_TTY || env.SSH_CONNECTION),
    imagePaste: Boolean(attachmentTools().clipboard),
    copy: ['pbcopy', 'wl-copy', 'xclip', 'xsel', 'clip.exe'].some((bin) => executable(bin, env.PATH ?? '')),
    keyboard: tty && enhanced ? 'enhanced likely' : 'unknown',
    fallback: 'Ctrl+Z / Ctrl+Shift+Z · F2',
  };
}
