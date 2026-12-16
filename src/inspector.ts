import {existsSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';

import type {SlashCommand, Snapshot} from './chat.js';
import type {Choice} from './panels.js';
import {agentDir} from './settings.js';
import {modelName, oneLine, shortTokens, thinkingName} from './text.js';
import type {Item, ToolItem} from './transcript.js';

export type ContextSegment = {
  id: 'user' | 'assistant' | 'thinking' | 'tool';
  label: string;
  chars: number;
  tokens: number;
  percent: number;
  tone: 'brand' | 'text' | 'codeKeyword' | 'warning';
};

export function contextBreakdown(items: readonly Item[], totalTokens?: number): ContextSegment[] {
  const buckets: Record<ContextSegment['id'], number> = {user: 0, assistant: 0, thinking: 0, tool: 0};
  for (const item of items) {
    if (item.kind === 'user') buckets.user += item.text.length;
    else if (item.kind === 'assistant') buckets.assistant += item.text.length;
    else if (item.kind === 'thinking') buckets.thinking += item.text.length;
    else if (item.kind === 'tool') {
      const argLen = item.args ? JSON.stringify(item.args).length : 0;
      buckets.tool += item.output.length + argLen;
    }
  }
  const totalChars = buckets.user + buckets.assistant + buckets.thinking + buckets.tool;
  if (totalChars <= 0) return [];
  const tokenPool = totalTokens && totalTokens > 0 ? totalTokens : Math.max(1, Math.round(totalChars / 3.5));
  const specs: Array<{id: ContextSegment['id']; label: string; tone: ContextSegment['tone']}> = [
    {id: 'user', label: '提问', tone: 'brand'},
    {id: 'assistant', label: '回复', tone: 'text'},
    {id: 'thinking', label: '思考', tone: 'codeKeyword'},
    {id: 'tool', label: '工具', tone: 'warning'},
  ];
  return specs
    .filter(s => buckets[s.id] > 0)
    .map(s => {
      const share = buckets[s.id] / totalChars;
      return {
        ...s,
        chars: buckets[s.id],
        tokens: Math.round(tokenPool * share),
        percent: Math.round(share * 100),
      };
    });
}

export type RewindCheckpoint = {
  turnIndex: number;
  text: string;
  timestamp?: number;
  toolCount: number;
  changedFiles: number;
};

export function rewindCheckpoints(items: readonly Item[]): RewindCheckpoint[] {
  const checkpoints: RewindCheckpoint[] = [];
  let current: {turnIndex: number; text: string; timestamp?: number; toolCount: number; files: Set<string>} | undefined;
  let turnIndex = -1;
  for (const item of items) {
    if (item.kind === 'user') {
      if (current) {
        checkpoints.push({
          turnIndex: current.turnIndex,
          text: current.text,
          timestamp: current.timestamp,
          toolCount: current.toolCount,
          changedFiles: current.files.size,
        });
      }
      turnIndex++;
      current = {turnIndex, text: item.text, timestamp: item.timestamp, toolCount: 0, files: new Set()};
    } else if (current && item.kind === 'tool' && !(item as ToolItem).parentId) {
      current.toolCount++;
      if ((item.name === 'edit' || item.name === 'write') && item.status === 'done' && item.args && typeof item.args === 'object') {
        const args = item.args as {path?: unknown; file_path?: unknown};
        const p = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : '';
        if (p) current.files.add(p);
      }
    }
  }
  if (current) {
    checkpoints.push({
      turnIndex: current.turnIndex,
      text: current.text,
      timestamp: current.timestamp,
      toolCount: current.toolCount,
      changedFiles: current.files.size,
    });
  }
  return checkpoints;
}

async function listDirNames(dir: string, suffix?: string): Promise<string[]> {
  try {
    const entries = await readdir(dir);
    return entries
      .filter(name => !name.startsWith('.') && (!suffix || name.endsWith(suffix)))
      .map(name => suffix ? name.slice(0, -suffix.length) : name)
      .sort();
  } catch {
    return [];
  }
}

export async function collectEnvironmentChoices(
  cwd: string,
  snapshot: Snapshot,
  commands: readonly SlashCommand[],
): Promise<Choice[]> {
  const agentRoot = agentDir();
  const [userAgents, projectAgents, extensions] = await Promise.all([
    listDirNames(join(agentRoot, 'agents'), '.md'),
    listDirNames(join(cwd, '.pi', 'agents'), '.md'),
    listDirNames(join(agentRoot, 'extensions')),
  ]);

  const ruleFiles = ['AGENTS.md', 'CLAUDE.md', '.pi/AGENTS.md']
    .filter(rel => existsSync(join(cwd, rel)));

  const state = snapshot.state;
  const choices: Choice[] = [
    {group: '会话状态', label: 'Session ID', detail: state?.sessionId || '(未连接)'},
    {group: '会话状态', label: '模型与推理', detail: `${modelName(state?.model)} · ${thinkingName(state?.thinkingLevel)}`},
    {group: '会话状态', label: '消息 / 队列', detail: `${state?.messageCount ?? 0} 条 · steering=${state?.steeringMode ?? 'all'} · followUp=${state?.followUpMode ?? 'all'}`},
    {group: '会话状态', label: '自动压缩', detail: state?.autoCompactionEnabled ? '开启' : '关闭'},
  ];

  if (snapshot.stats) {
    const tokens = shortTokens(snapshot.stats.tokens.total);
    const cost = '$' + Number(snapshot.stats.cost.toPrecision(4));
    choices.push({group: '会话状态', label: '会话用量', detail: `${tokens} tok · ${cost}`});
  }

  const extCmds = commands.filter(c => c.source === 'extension').map(c => '/' + c.name);
  const skillCmds = commands.filter(c => c.source === 'skill').map(c => '/' + c.name);
  const promptCmds = commands.filter(c => c.source === 'prompt').map(c => '/' + c.name);

  choices.push(
    {group: '扩展与能力', label: '已发现扩展文件', detail: extensions.length ? extensions.slice(0, 6).join(', ') + (extensions.length > 6 ? ` +${extensions.length - 6}` : '') : '无'},
    {group: '扩展与能力', label: '扩展命令', detail: extCmds.length ? `${extCmds.length} 个 (${extCmds.slice(0, 4).join(', ')})` : '0 个'},
    {group: '扩展与能力', label: 'Skills', detail: skillCmds.length ? `${skillCmds.length} 个 (${skillCmds.slice(0, 4).join(', ')})` : '0 个'},
    {group: '扩展与能力', label: 'Prompt 模板', detail: promptCmds.length ? `${promptCmds.length} 个` : '0 个'},
  );

  const allAgents = [
    ...userAgents.map(a => `${a} (user)`),
    ...projectAgents.map(a => `${a} (project)`),
  ];
  choices.push({
    group: '子代理与规则',
    label: 'Agent 定义',
    detail: allAgents.length ? allAgents.slice(0, 6).join(', ') + (allAgents.length > 6 ? ` +${allAgents.length - 6}` : '') : '未配置 (~/.pi/agent/agents)',
  });
  choices.push({
    group: '子代理与规则',
    label: '项目规则文件',
    detail: ruleFiles.length ? ruleFiles.join(', ') : '无 (未发现 AGENTS.md)',
  });
  choices.push({
    group: '子代理与规则',
    label: '工作目录',
    detail: oneLine(cwd),
  });
  return choices;
}
