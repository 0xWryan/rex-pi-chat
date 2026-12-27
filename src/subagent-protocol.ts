import type {SubagentActivity, SubagentStatus} from './subagents.js';
import {cleanText, oneLine} from './text.js';
import {toolArguments, type ToolItem} from './transcript.js';

export type AsyncStatusNode = {
  id: string;
  kind?: string;
  label?: string;
  state?: string;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
  activity?: {
    state?: string;
    currentTool?: string;
    turnCount?: number;
    toolCount?: number;
  };
  progressText?: string;
  agent?: string;
  model?: string;
  thinking?: string;
  children?: AsyncStatusNode[];
};

export type AsyncStatusSnapshot = {
  kind?: string;
  version?: number;
  generatedAt?: number;
  runs: AsyncStatusNode[];
};

export const ASYNC_STATUS_WIDGET_PREFIX = 'PI_SUBAGENT_ASYNC_JSON:';

const SUBAGENT_TOOL_NAMES = new Set([
  'subagent',
  'sub_agent',
  'sub-agent',
  'agent',
  'task',
  'delegate',
  'dispatch_agent',
  'spawn_agent',
  'invoke_subagent',
  'orchestrate_agents',
  'message_peer',
  'handoff_to_peer',
]);

const NON_EXECUTION_ACTIONS = new Set([
  'guide',
  'help',
  'list',
  'children.list',
  'status',
  'inspect',
  'get',
  'cancel',
  'kill',
  'stop',
  'abort',
  'steer',
  'reply',
  'wait',
  'pending',
  'clear',
  'enable',
  'disable',
  'cleanup',
  'prune',
  'cost',
  'logs',
  'read',
]);

export type RawUsage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  turns?: number;
};

type RawMessage = {
  role?: string;
  content?: unknown;
  isError?: boolean;
};

export type RawSingleResult = {
  index?: unknown;
  workflowKey?: unknown;
  key?: unknown;
  delegatedPrompt?: unknown;
  error?: unknown;
  agent?: unknown;
  label?: unknown;
  sessionName?: unknown;
  task?: unknown;
  status?: unknown;
  exitCode?: unknown;
  messages?: unknown;
  finalOutput?: unknown;
  output?: unknown;
  stderr?: unknown;
  usage?: unknown;
  model?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
  step?: unknown;
  durationMs?: unknown;
  startedAt?: unknown;
  phase?: unknown;
  runId?: unknown;
  sessionFile?: unknown;
  transcriptPath?: unknown;
  artifactPaths?: unknown;
};

type RawSubagentDetails = {
  mode?: unknown;
  workflow?: unknown;
  results?: unknown;
  isError?: unknown;
  title?: unknown;
  runId?: unknown;
  asyncId?: unknown;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseAsyncWidgetSnapshot(
  lines: readonly string[] | undefined,
): AsyncStatusSnapshot | undefined {
  if (!lines?.length) return undefined;
  for (const line of lines) {
    if (!line.startsWith(ASYNC_STATUS_WIDGET_PREFIX)) continue;
    try {
      const parsed = JSON.parse(line.slice(ASYNC_STATUS_WIDGET_PREFIX.length)) as unknown;
      if (isRecord(parsed) && Array.isArray(parsed.runs)) {
        return {
          kind: asString(parsed.kind) || undefined,
          version: asNumber(parsed.version),
          generatedAt: asNumber(parsed.generatedAt),
          runs: parsed.runs.filter(isRecord) as AsyncStatusNode[],
        };
      }
    } catch {
      // Ignore malformed widget JSON.
    }
  }
  return undefined;
}

export function asyncRootId(details: unknown, hasNotice: boolean): string | undefined {
  if (!isRecord(details) || details.mode === 'management') return undefined;
  // An explicit completion notice also identifies a runId-only background receipt.
  const emptyReceipt = Array.isArray(details.results) && !details.results.length;
  return asString(details.asyncId) || (hasNotice && emptyReceipt ? asString(details.runId) : '') || undefined;
}

export function parseDetails(
  details: unknown,
  hasNotice = false,
):
  | {
      mode: 'single' | 'parallel' | 'chain';
      results: RawSingleResult[];
      title?: string;
      runId?: string;
      asyncId?: string;
      isWorkflow?: boolean;
      isManagement?: boolean;
    }
  | undefined {
  if (!isRecord(details)) return undefined;
  const raw = details as RawSubagentDetails;
  if (raw.mode === 'management') {
    return {mode: 'single', results: [], isManagement: true};
  }
  if (!Array.isArray(raw.results)) return undefined;
  const results = raw.results.filter(isRecord) as RawSingleResult[];
  const workflow = asString(raw.workflow).toLowerCase();
  let mode: 'single' | 'parallel' | 'chain' | undefined;
  if (raw.mode === 'parallel' || raw.mode === 'chain' || raw.mode === 'single') {
    mode = raw.mode;
  } else if (raw.mode === 'workflow') {
    mode = workflow === 'chain' ? 'chain' : 'parallel';
  }
  if (!mode) return undefined;
  const title =
    typeof raw.title === 'string' && raw.title.trim()
      ? oneLine(raw.title)
      : workflow
        ? oneLine(workflow)
        : undefined;
  return {
    mode,
    results,
    title,
    runId: asString(raw.runId) || undefined,
    asyncId: asyncRootId(raw, hasNotice),
    isWorkflow: raw.mode === 'workflow',
  };
}

export type RawTaskArg = {key?: string; agent: string; label?: string; task: string; phase?: string};

function parseTaskList(value: unknown): RawTaskArg[] {
  if (!Array.isArray(value)) return [];
  const out: RawTaskArg[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const agent = oneLine(
      asString(entry.agent) ||
        asString(entry.role) ||
        asString(entry.name) ||
        asString(entry.subagent_type) ||
        asString(entry.target),
    );
    const label = oneLine(asString(entry.label));
    const task = asString(entry.task) || asString(entry.prompt) || asString(entry.description);
    const phase = oneLine(asString(entry.phase));
    const key = asString(entry.workflowKey) || asString(entry.key);
    if (agent || label || task)
      out.push({
        agent: agent || label || 'agent',
        ...(key ? {key} : {}),
        ...(label ? {label} : {}),
        task,
        ...(phase ? {phase} : {}),
      });
  }
  return out;
}

const EMPTY_ARGS_LISTS: {tasks: RawTaskArg[]; chain: RawTaskArg[]; workflow?: string} = {
  tasks: [],
  chain: [],
};

export function extractArgTaskLists(args: unknown): {
  tasks: RawTaskArg[];
  chain: RawTaskArg[];
  workflow?: string;
} {
  if (!isRecord(args)) return EMPTY_ARGS_LISTS;
  const nested = isRecord(args.args) ? args.args : undefined;
  const rawTasks = args.tasks ?? nested?.tasks;
  const rawChain = args.chain ?? nested?.chain;
  const rawWorkflow = typeof args.workflow === 'string' && args.workflow ? oneLine(args.workflow) : undefined;
  if (!Array.isArray(rawTasks) && !Array.isArray(rawChain) && !rawWorkflow) return EMPTY_ARGS_LISTS;
  const tasks = parseTaskList(rawTasks);
  const chain = parseTaskList(rawChain);
  return {tasks, chain, workflow: rawWorkflow || undefined};
}

export function isSubagentTool(item: ToolItem): boolean {
  if (item.parentId) return false;
  const hasDetails = isRecord(item.details);
  const args = isRecord(item.args) ? item.args : undefined;
  const nameLower = item.name.trim().toLowerCase();
  const isKnownName = SUBAGENT_TOOL_NAMES.has(nameLower);

  // Fast reject ordinary tools (read, edit, write, bash, grep, find, ls) with zero allocations.
  if (!isKnownName && !hasDetails && !args) return false;
  if (args) {
    const action = asString(args.action).trim().toLowerCase();
    if (action && NON_EXECUTION_ACTIONS.has(action)) return false;
  }

  const parsed = hasDetails ? parseDetails(item.details) : undefined;
  if (parsed?.isManagement) return false;
  if (parsed) {
    // Only treat parsed details as an execution run if it carries results, an asyncId, or launch args.
    if (parsed.results.length > 0 || parsed.asyncId || parsed.isWorkflow) return true;
  }

  if (args) {
    const {tasks, chain, workflow} = extractArgTaskLists(args);
    if (tasks.length > 0 || chain.length > 0 || workflow) return true;
    const hasAgent = typeof args.agent === 'string' || typeof args.subagent_type === 'string';
    const hasTask =
      typeof args.task === 'string' ||
      typeof args.prompt === 'string' ||
      typeof args.description === 'string';
    if (hasAgent && hasTask) return true;
  }

  if (isKnownName) {
    // Reject management/action calls whose details haven't arrived yet.
    if (args && typeof args.action === 'string' && args.action.trim()) {
      const action = args.action.trim().toLowerCase();
      return action === 'run' || action === 'spawn' || action === 'launch' || action === 'resume';
    }
    return true;
  }

  return false;
}

export function mapToolStatus(status: ToolItem['status']): SubagentStatus {
  switch (status) {
    case 'waiting':
      return 'pending';
    case 'running':
      return 'running';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'stopped':
    case 'incomplete':
      return 'stopped';
  }
}

export function mapAsyncState(
  state: string | undefined,
  fallback: SubagentStatus = 'running',
): SubagentStatus {
  switch ((state ?? '').toLowerCase()) {
    case 'queued':
    case 'pending':
    case 'waiting':
      return 'pending';
    case 'running':
    case 'in_progress':
      return 'running';
    case 'paused':
      return 'paused';
    case 'unreported':
      return 'unreported';
    case 'delivered':
      return 'delivered';
    case 'complete':
    case 'completed':
    case 'done':
    case 'success':
      return 'done';
    case 'failed':
    case 'error':
    case 'rejected':
    case 'partial':
      return 'failed';
    case 'stopped':
    case 'aborted':
    case 'cancelled':
      return 'stopped';
    default:
      return fallback;
  }
}

export function mapChildStatus(raw: RawSingleResult, fallback: SubagentStatus): SubagentStatus {
  const status = asString(raw.status).toLowerCase();
  const exitCode = asNumber(raw.exitCode);
  const stopReason = asString(raw.stopReason).toLowerCase();
  if (status === 'pending' || status === 'queued' || status === 'waiting') return 'pending';
  if (status === 'unreported') return 'unreported';
  if (status === 'running' || status === 'in_progress') return 'running';
  if (status === 'aborted' || status === 'stopped' || status === 'cancelled' || stopReason === 'aborted')
    return 'stopped';
  if (
    status === 'failed' ||
    status === 'error' ||
    stopReason === 'error' ||
    (exitCode !== undefined && exitCode !== 0)
  ) {
    return 'failed';
  }
  if (status === 'delivered') return 'delivered';
  if (status === 'paused') return 'paused';
  if (status === 'completed' || status === 'done' || status === 'success' || exitCode === 0) return 'done';
  return fallback;
}

export function formatShortToolCall(name: string, args: unknown): string {
  const {summary} = toolArguments(args);
  const label = oneLine(name) || 'tool';
  return summary ? `${label} ${summary}` : label;
}

export function extractMessagesInfo(rawMessages: unknown): {activities: SubagentActivity[]; output: string} {
  if (!Array.isArray(rawMessages)) return {activities: [], output: ''};
  const activities: SubagentActivity[] = [];
  let lastText = '';
  for (const entry of rawMessages) {
    if (!isRecord(entry)) continue;
    const msg = entry as RawMessage;
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!isRecord(block)) continue;
        if (block.type === 'toolCall') {
          const name = asString(block.name) || 'tool';
          activities.push({kind: 'tool', label: formatShortToolCall(name, block.arguments)});
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          lastText = cleanText(block.text).trim();
        }
      }
    } else if (msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
      lastText = cleanText(msg.content).trim();
    }
  }
  return {activities, output: lastText};
}

export function activeDetailsActivity(
  toolName: string,
  details: unknown,
  args?: unknown,
): string | undefined {
  const parsed = parseDetails(details);
  if (parsed?.isManagement) return undefined;
  if (parsed && parsed.results.length > 0 && (parsed.mode === 'parallel' || parsed.mode === 'chain')) {
    const counts: Partial<Record<SubagentStatus, number>> = {};
    for (const raw of parsed.results) {
      const st = mapChildStatus(raw, 'running');
      counts[st] = (counts[st] ?? 0) + 1;
    }
    const total = parsed.results.length;
    const prefix = parsed.mode === 'chain' ? 'Running chain' : 'Running subagents';
    const parts = [prefix, `${counts.done ?? 0}/${total} done`];
    for (const status of [
      'failed',
      'stopped',
      'paused',
      'unreported',
      'delivered',
      'running',
      'pending',
    ] as const) {
      if (counts[status]) parts.push(counts[status] + ' ' + (status === 'running' ? 'active' : status));
    }
    return parts.join(' · ');
  }
  const {tasks, chain} = extractArgTaskLists(args);
  if (tasks.length > 1) return `Running ${tasks.length} subagents…`;
  if (chain.length > 1) return `Running chain (${chain.length} steps)…`;
  if (isRecord(args) && SUBAGENT_TOOL_NAMES.has(toolName.trim().toLowerCase())) {
    const action = asString(args.action).trim().toLowerCase();
    if (action && NON_EXECUTION_ACTIONS.has(action)) return undefined;
    const label = oneLine(asString(args.label) || asString(args.agent) || asString(args.role));
    if (label) return `Running subagent ${label}…`;
  }
  return undefined;
}
