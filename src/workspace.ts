import {tr} from './locale.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec = promisify(execFile);
type RexContext = {block?: string; session?: string; client?: string};
type WorkspaceCommand = (args: string[]) => Promise<string>;
type Client = {client_id?: string; info?: {kind?: string}};

export function rexContext(env: NodeJS.ProcessEnv = process.env): RexContext | undefined {
  const {REX_BLOCK: block, REX_SESSION: session, REX_CLIENT: client} = env;
  return block || session ? {block, session, client} : undefined;
}

async function rex(args: string[]): Promise<string> {
  const result = await exec('rex', ['--autostart=false', '--timeout=3s', ...args], {timeout: 3800});
  return result.stdout;
}

export async function openWorkspace(context: RexContext, run: WorkspaceCommand = rex): Promise<void> {
  let client = context.client;
  if (!client && context.block) {
    const size = await run(['block', 'call', 'size', '-b', context.block])
      .then((text) => JSON.parse(text) as {owner?: unknown})
      .catch(() => undefined);
    if (typeof size?.owner === 'string') client = size.owner;
  }
  if (!client) {
    if (!context.session && !context.block)
      throw new Error(tr('当前终端未连接到 Rex 工作区。', 'Outside Rex'));
    const lsArgs = context.session
      ? ['client', 'ls', '-s', context.session, '--json']
      : ['client', 'ls', '--json'];
    const data = JSON.parse(await run(lsArgs)) as {clients?: Client[]};
    const apps = data.clients?.filter((item) => item.info?.kind === 'app' && item.client_id) ?? [];
    if (apps.length === 1) client = apps[0]?.client_id;
  }
  if (!client) throw new Error(tr('在 Rex 的窗口中按 ⌘K 切换工作区。', 'Use ⌘K in Rex to switch workspace.'));
  const target = context.block ? ['-b', context.block] : context.session ? ['-s', context.session] : [];
  await run(['-C', client, 'do', 'session.switch', ...target]);
}

export async function splitWorkspace(
  context: RexContext,
  cwd: string,
  direction: 'right' | 'below' = 'right',
  run: WorkspaceCommand = rex,
): Promise<void> {
  const args = ['split', `--split=${direction}`, '-c', cwd];
  if (context.block) args.push('-b', context.block);
  else if (context.session) args.push('-s', context.session);
  await run(args);
}

export async function openInRex(
  context: RexContext,
  targetPath: string,
  run: WorkspaceCommand = rex,
): Promise<void> {
  const args = targetPath.startsWith('-') ? ['open', '--', targetPath] : ['open', targetPath];
  if (context.client) args.unshift('-C', context.client);
  await run(args);
}
