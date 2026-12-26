import {tr} from './locale.js';
import {open, readFile, realpath, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, relative} from 'node:path';

import {agentDir} from './settings.js';
import {cleanText, contentText, formatDuration, oneLine, redactError, shortTokens} from './text.js';
import {toolArguments, type AsyncChildResult, type Item, type ToolItem} from './transcript.js';

export type SubagentStatus = 'pending' | 'running' | 'delivered' | 'done' | 'failed' | 'stopped' | 'paused' | 'unreported';

export type SubagentActivity = {
  kind: 'tool' | 'text';
  label: string;
  status?: SubagentStatus;
  durationMs?: number;
};

export type SubagentAgent = {
  id: string;
  toolId: string;
  runId?: string;
  name: string;
  task: string;
  delegatedPrompt?: string;
  status: SubagentStatus;
  startedAt?: number;
  durationMs?: number;
  model?: string;
  turns?: number;
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
  activities: SubagentActivity[];
  output: string;
  error?: string;
  step?: number;
  sessionFile?: string;
  transcriptPath?: string;
};

export type SubagentPhase = {
  id: string;
  index: number;
  title: string;
  status: SubagentStatus;
  agents: SubagentAgent[];
};

export type SubagentRun = {
  request?: string;
  id: string;
  aliases?: string[];
  output?: string;
  title: string;
  subtitle: string;
  mode: 'single' | 'parallel' | 'chain';
  status: SubagentStatus;
  startedAt?: number;
  durationMs?: number;
  phases: SubagentPhase[];
  agents: SubagentAgent[];
  toolIds: string[];
  anchor: number;
};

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

type RawUsage = {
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

type RawSingleResult = {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseAsyncWidgetSnapshot(lines: readonly string[] | undefined): AsyncStatusSnapshot | undefined {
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

function asyncRootId(details: unknown, hasNotice: boolean): string | undefined {
  if (!isRecord(details) || details.mode === 'management') return undefined;
  // An explicit completion notice also identifies a runId-only background receipt.
  const emptyReceipt = Array.isArray(details.results) && !details.results.length;
  return asString(details.asyncId) || (hasNotice && emptyReceipt ? asString(details.runId) : '') || undefined;
}

function parseDetails(details: unknown, hasNotice = false): {
  mode: 'single' | 'parallel' | 'chain';
  results: RawSingleResult[];
  title?: string;
  runId?: string;
  asyncId?: string;
  isWorkflow?: boolean;
  isManagement?: boolean;
} | undefined {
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
  const title = typeof raw.title === 'string' && raw.title.trim()
    ? oneLine(raw.title)
    : workflow ? oneLine(workflow) : undefined;
  return {
    mode,
    results,
    title,
    runId: asString(raw.runId) || undefined,
    asyncId: asyncRootId(raw, hasNotice),
    isWorkflow: raw.mode === 'workflow',
  };
}

type RawTaskArg = {key?: string; agent: string; label?: string; task: string; phase?: string};

function parseTaskList(value: unknown): RawTaskArg[] {
  if (!Array.isArray(value)) return [];
  const out: RawTaskArg[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const agent = oneLine(asString(entry.agent) || asString(entry.role) || asString(entry.name) || asString(entry.subagent_type) || asString(entry.target));
    const label = oneLine(asString(entry.label));
    const task = asString(entry.task) || asString(entry.prompt) || asString(entry.description);
    const phase = oneLine(asString(entry.phase));
    const key = asString(entry.workflowKey) || asString(entry.key);
    if (agent || label || task) out.push({agent: agent || label || 'agent', ...(key ? {key} : {}), ...(label ? {label} : {}), task, ...(phase ? {phase} : {})});
  }
  return out;
}

const EMPTY_ARGS_LISTS: {tasks: RawTaskArg[]; chain: RawTaskArg[]; workflow?: string} = {tasks: [], chain: []};

function extractArgTaskLists(args: unknown): {tasks: RawTaskArg[]; chain: RawTaskArg[]; workflow?: string} {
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
    const hasTask = typeof args.task === 'string' || typeof args.prompt === 'string' || typeof args.description === 'string';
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
    case 'waiting': return 'pending';
    case 'running': return 'running';
    case 'done': return 'done';
    case 'failed': return 'failed';
    case 'stopped':
    case 'incomplete':
      return 'stopped';
  }
}

function mapAsyncState(state: string | undefined, fallback: SubagentStatus = 'running'): SubagentStatus {
  switch ((state ?? '').toLowerCase()) {
    case 'queued':
    case 'pending':
    case 'waiting':
      return 'pending';
    case 'running':
    case 'in_progress':
      return 'running';
    case 'paused': return 'paused';
    case 'delivered': return 'delivered';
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

function mapChildStatus(raw: RawSingleResult, fallback: SubagentStatus): SubagentStatus {
  const status = asString(raw.status).toLowerCase();
  const exitCode = asNumber(raw.exitCode);
  const stopReason = asString(raw.stopReason).toLowerCase();
  if (status === 'pending' || status === 'queued' || status === 'waiting') return 'pending';
  if (status === 'running' || status === 'in_progress') return 'running';
  if (status === 'aborted' || status === 'stopped' || status === 'cancelled' || stopReason === 'aborted') return 'stopped';
  if (status === 'failed' || status === 'error' || stopReason === 'error' || (exitCode !== undefined && exitCode !== 0)) {
    return 'failed';
  }
  if (status === 'delivered') return 'delivered';
  if (status === 'paused') return 'paused';
  if (status === 'completed' || status === 'done' || status === 'success' || exitCode === 0) return 'done';
  return fallback;
}

function aggregateStatus(statuses: readonly SubagentStatus[], fallback: SubagentStatus = 'done'): SubagentStatus {
  if (!statuses.length) return fallback;
  if (statuses.some(s => s === 'running')) return 'running';
  if (statuses.some(s => s === 'pending')) {
    return statuses.some(s => s === 'done' || s === 'failed' || s === 'delivered') ? 'running' : 'pending';
  }
  if (statuses.some(s => s === 'failed')) return 'failed';
  if (statuses.some(s => s === 'stopped')) return 'stopped';
  if (statuses.includes('paused')) return 'paused';
  if (statuses.includes('delivered')) return 'delivered';
  if (statuses.includes('unreported')) return 'unreported';
  return 'done';
}

function formatShortToolCall(name: string, args: unknown): string {
  const {summary} = toolArguments(args);
  const label = oneLine(name) || 'tool';
  return summary ? `${label} ${summary}` : label;
}

function extractMessagesInfo(rawMessages: unknown): {activities: SubagentActivity[]; output: string} {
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

function cleanDisplayName(agent: string, label?: string, sessionName?: string): string {
  const trimmedLabel = oneLine(label ?? '');
  if (trimmedLabel) return trimmedLabel;
  const trimmedSession = oneLine(sessionName ?? '');
  if (trimmedSession) {
    const prefix = agent ? agent + ':' : '';
    if (prefix && trimmedSession.toLowerCase().startsWith(prefix.toLowerCase())) {
      const rest = trimmedSession.slice(prefix.length).trim();
      if (rest) return rest;
    }
    return trimmedSession;
  }
  return oneLine(agent);
}

function buildAgentFromResult(
  tool: ToolItem,
  raw: RawSingleResult,
  index: number,
  fallbackName?: string,
  fallbackLabel?: string,
  fallbackTask?: string,
): SubagentAgent {
  const rawAgent = oneLine(asString(raw.agent)) || fallbackName || '';
  const name = cleanDisplayName(rawAgent, asString(raw.label) || fallbackLabel, asString(raw.sessionName))
    || `agent-${index + 1}`;
  // Older runs stored the whole delegated prompt in task. Use the original tool goal when available.
  const stored = asString(raw.task);
  const goal = fallbackTask || (isRecord(tool.args) ? asString(tool.args.task) : '');
  const legacy = tool.name === 'orchestrate_agents' && goal && stored.startsWith(goal + '\n\n');
  const task = cleanText(legacy ? goal : stored || fallbackTask || '').trim();
  const status = mapChildStatus(raw, mapToolStatus(tool.status));
  const {activities, output: msgOutput} = extractMessagesInfo(raw.messages);
  const directOutput = cleanText(asString(raw.finalOutput) || asString(raw.output)).trim();
  const usage = isRecord(raw.usage) ? raw.usage as RawUsage : undefined;
  const stderr = cleanText(asString(raw.stderr)).trim();
  const errorMessage = cleanText(asString(raw.errorMessage) || asString(raw.error)).trim();
  const error = status === 'failed' || status === 'stopped'
    ? (errorMessage || stderr || undefined)
    : undefined;
  const artifactPaths = isRecord(raw.artifactPaths) ? raw.artifactPaths : undefined;
  const sessionFile = asString(raw.sessionFile) || undefined;
  const transcriptPath = asString(raw.transcriptPath) || asString(artifactPaths?.transcriptPath) || undefined;
  return {
    id: `${tool.id}:${index}`,
    toolId: tool.id,
    runId: asString(raw.runId) || undefined,
    delegatedPrompt: asString(raw.delegatedPrompt) || (legacy ? stored : undefined),
    name,
    task,
    status,
    startedAt: asNumber(raw.startedAt) ?? (status === 'running' ? tool.startedAt : undefined),
    durationMs: asNumber(raw.durationMs),
    model: oneLine(asString(raw.model)) || undefined,
    turns: asNumber(usage?.turns),
    inputTokens: asNumber(usage?.input),
    outputTokens: asNumber(usage?.output),
    cost: asNumber(usage?.cost),
    activities,
    output: directOutput || msgOutput,
    error,
    step: asNumber(raw.step),
    ...(sessionFile ? {sessionFile} : {}),
    ...(transcriptPath ? {transcriptPath} : {}),
  };
}

function childActivitiesFor(toolId: string, childrenByParent: ReadonlyMap<string, ToolItem[]>): SubagentActivity[] {
  const children = childrenByParent.get(toolId);
  if (!children?.length) return [];
  return children.map(child => ({
    kind: 'tool',
    label: formatShortToolCall(child.name, child.args),
    status: mapToolStatus(child.status),
    durationMs: child.duration,
  }));
}

function nodeDuration(node?: AsyncStatusNode): number | undefined {
  return node?.endedAt !== undefined && node.startedAt !== undefined ? Math.max(0, node.endedAt - node.startedAt) : undefined;
}

function isActive(status: SubagentStatus): boolean {
  return status === 'running' || status === 'pending';
}

function applyAsyncOverlay(agent: SubagentAgent, node: AsyncStatusNode, hasResult: boolean): SubagentAgent {
  // A final result owns status and stdout, including empty stdout. Only a matching
  // terminal snapshot can fill missing telemetry; stale activity is not evidence.
  const status = mapAsyncState(node.state, agent.status);
  if (hasResult && !isActive(agent.status)) {
    if (mapAsyncState(node.state, 'unreported') !== agent.status) return agent;
    return {...agent, startedAt: agent.startedAt ?? node.startedAt,
      durationMs: agent.durationMs ?? nodeDuration(node),
      turns: agent.turns ?? node.activity?.turnCount, model: agent.model || oneLine(asString(node.model)) || undefined};
  }
  const live = isActive(status);
  const activities = [...agent.activities];
  if (node.activity?.currentTool) {
    const label = oneLine(node.activity.currentTool);
    if (label && activities.at(-1)?.label !== label) {
      activities.push({kind: 'tool', label, status: status === 'running' ? 'running' : 'done'});
    }
  }
  const durationMs = nodeDuration(node) ?? agent.durationMs;
  // A completed widget carries only a short preview of the tool result.
  const output = node.progressText && (live || !agent.output) ? cleanText(node.progressText).trim() : agent.output;
  return {
    ...agent,
    name: agent.name || cleanDisplayName(asString(node.agent), node.label) || node.id,
    status,
    startedAt: node.startedAt ?? agent.startedAt,
    durationMs: live ? undefined : durationMs,
    model: oneLine(asString(node.model)) || agent.model,
    turns: node.activity?.turnCount ?? agent.turns,
    activities,
    output: output || agent.output,
  };
}

type AsyncNodesById = ReadonlyMap<string, AsyncStatusNode | undefined>;

function workerNode(id: string, root: AsyncStatusNode | undefined, byId: AsyncNodesById): AsyncStatusNode | undefined {
  if (root?.id === id) return root;
  const local = root?.children?.find(child => child.id === id && child.kind !== 'host-step');
  // Positional keys are never global identities, even when only one other root currently has the step.
  const node = local ?? (/^step:\d+$/.test(id) ? undefined : byId.get(id));
  return node?.kind === 'host-step' ? undefined : node;
}

function buildAgentFromTool(
  tool: ToolItem,
  childrenByParent: ReadonlyMap<string, ToolItem[]>,
  asyncById: AsyncNodesById,
  index: number,
): SubagentAgent {
  const parsed = parseDetails(tool.details, Boolean(tool.asyncResult));
  const childActivities = childActivitiesFor(tool.id, childrenByParent);
  const root = asyncById.get(parsed?.asyncId || tool.id);
  const liveChild = root?.children?.find(node => node.kind === 'step') ?? root?.children?.find(node => node.kind !== 'host-step');
  const asyncRunId = parsed?.asyncId || parsed?.runId || liveChild?.id;
  const isAsyncLaunch = Boolean(parsed?.asyncId && parsed.results.length === 0);

  let agent: SubagentAgent;
  if (parsed && parsed.results.length === 1) {
    const spec = extractArgTaskLists(tool.args).tasks[0];
    const base = buildAgentFromResult(tool, parsed.results[0]!, 0, spec?.agent, spec?.label, spec?.task);
    agent = {
      ...base,
      id: tool.id,
      runId: base.runId || asyncRunId,
      startedAt: base.startedAt ?? tool.startedAt,
      durationMs: base.durationMs ?? tool.duration,
      activities: childActivities.length ? [...base.activities, ...childActivities] : base.activities,
      output: base.output || cleanText(tool.output).trim(),
    };
  } else {
    const args = isRecord(tool.args) ? tool.args : undefined;
    const rawAgent = oneLine(
      asString(args?.agent) || asString(args?.role) || asString(args?.name) || asString(args?.subagent_type) || asString(args?.target) || tool.name,
    );
    const label = oneLine(asString(args?.label));
    const name = label || liveChild?.agent || cleanDisplayName(rawAgent, label) || `agent-${index + 1}`;
    const task = cleanText(
      asString(args?.task) || asString(args?.prompt) || asString(args?.description) || toolArguments(tool.args).summary,
    ).trim();
    const asyncDone = tool.asyncResult;
    let status = mapToolStatus(tool.status);
    let durationMs = tool.duration;
    let output = cleanText(tool.output).trim();
    if (isAsyncLaunch) {
      if (asyncDone) {
        status = mapAsyncState(asyncDone.status, 'done');
        durationMs = asyncDone.durationMs;
        output = cleanText(asyncDone.output ?? '').trim();
      } else if (status !== 'failed' && status !== 'stopped') {
        // The successful launch receipt is not a worker result.
        if (status === 'done') status = 'running';
        durationMs = undefined;
        output = '';
      }
    }
    agent = {
      id: tool.id,
      toolId: tool.id,
      runId: asyncRunId,
      name,
      task,
      status,
      startedAt: tool.startedAt,
      durationMs,
      activities: childActivities,
      output,
      error: status === 'failed' ? (oneLine(output) || tr('执行失败', 'Failed')) : undefined,
      ...(asyncDone?.sessionFile ? {sessionFile: asyncDone.sessionFile} : {}),
    };
  }

  if (isAsyncLaunch && root) {
    const hasResult = Boolean(tool.asyncResult) || agent.status === 'failed' || agent.status === 'stopped';
    // Pi's root owns the run state, but its first step owns the worker's progress and metrics.
    // Step IDs such as "step:0" are only unique inside this root.
    if (liveChild) agent = applyAsyncOverlay(agent, liveChild, hasResult);
    if (hasResult || !liveChild) return applyAsyncOverlay(agent, root, hasResult);
    const status = mapAsyncState(root.state, agent.status);
    return {...agent, status,
      durationMs: isActive(status) ? undefined : agent.durationMs ?? nodeDuration(root),
      turns: agent.turns ?? root.activity?.turnCount};
  }
  if (agent.runId) {
    const node = workerNode(agent.runId, root, asyncById);
    if (node) agent = applyAsyncOverlay(agent, node, true);
  }
  return agent;
}

type WorkflowLane = {spec?: RawTaskArg; node?: AsyncStatusNode; report?: AsyncChildResult};

function workflowLanes(
  mode: 'parallel' | 'chain', specs: readonly RawTaskArg[], nodes: readonly AsyncStatusNode[],
  reports: readonly AsyncChildResult[],
): WorkflowLane[] {
  const lanes: WorkflowLane[] = specs.map(spec => ({spec}));
  const slotKey = (slot: WorkflowLane, i: number, key?: string) => Boolean(key && (
    slot.spec?.key ? slot.spec.key === key : key === 'step:' + i || key === (mode === 'chain' ? 'step-' : 'task-') + (i + 1)
  ));
  for (const [i, node] of nodes.entries()) {
    // A projected ID can be a workflow key or a child run ID. A correlated report
    // disambiguates it; a known conflicting key must not match by agent name.
    const reportedKey = reports.find(r => r.workflowKey && (r.runId === node.id || r.workflowKey === node.id))?.workflowKey;
    const named = lanes.filter(lane => !lane.node && lane.spec?.agent === node.agent
      && (!reportedKey || !lane.spec?.key || lane.spec.key === reportedKey));
    const positional = lanes[i];
    const slot = lanes.find((lane, idx) => !lane.node && slotKey(lane, idx, reportedKey || node.id))
      ?? (named.length === 1 ? named[0] : undefined)
      ?? (positional && !positional.node && !positional.spec?.key && (!node.agent || positional.spec?.agent === node.agent) ? positional : undefined);
    if (slot) slot.node = node;
    else lanes.push({node});
  }
  const unresolved: AsyncChildResult[] = [];
  for (const report of reports) {
    // Step IDs and workflow keys are local to this root. A receipt may list only
    // some workers or list them out of order; preserve the declared lane order.
    const keyFits = (lane: WorkflowLane) => !lane.spec?.key || !report.workflowKey || lane.spec.key === report.workflowKey;
    const byKey = lanes.find((lane, i) => !lane.report && keyFits(lane) && (lane.node?.id === report.runId ||
      (report.workflowKey && (lane.node?.id === report.workflowKey || slotKey(lane, i, report.workflowKey)))));
    const byAgent = report.agent ? lanes.filter(lane => (lane.spec?.agent || lane.node?.agent) === report.agent
      && keyFits(lane)) : [];
    const lane = byKey ?? (byAgent.length === 1 && !byAgent[0]!.report ? byAgent[0] : undefined);
    if (lane) lane.report = report;
    else unresolved.push(report);
  }
  for (const report of unresolved) {
    // A bare run ID is evidence of a verdict, not evidence of which named task it belongs to.
    if (!report.agent) {
      lanes.push({report});
      continue;
    }
    // Legacy receipts can name two identical agents without matching keys. Keep the
    // reported verdicts, but do not guess which original prompt or preview belonged to one.
    const candidates = lanes.filter(lane => !lane.report && !lane.spec?.key &&
      (!report.workflowKey || !lane.node || /^step:\d+$/.test(lane.node.id)) &&
      (lane.spec?.agent || lane.node?.agent || report.agent) === report.agent);
    if (!candidates.length) lanes.push({report});
    else {
      for (const lane of candidates) {
        lane.node = undefined;
        if (lane.spec) lane.spec = {agent: lane.spec.agent, task: ''};
      }
      candidates[0]!.report = report;
    }
  }
  return lanes;
}

function buildRunFromSingleMultiTool(
  tool: ToolItem,
  anchor: number,
  childrenByParent: ReadonlyMap<string, ToolItem[]>,
  asyncById: AsyncNodesById,
  includePlainSingle = false,
): SubagentRun | undefined {
  const parsed = parseDetails(tool.details, Boolean(tool.asyncResult));
  const {tasks: argTasks, chain: argChain, workflow} = extractArgTaskLists(tool.args);

  const mode: 'single' | 'parallel' | 'chain' = parsed?.mode
    ?? (argChain.length > 0 || workflow === 'chain' ? 'chain' : argTasks.length > 0 || workflow ? 'parallel' : 'single');

  const aliases = parsed?.asyncId && parsed.asyncId !== tool.id ? ['subagents:' + parsed.asyncId] : undefined;
  if (mode !== 'single') {
    const specs = mode === 'chain' ? argChain : argTasks;
    const rawResults = parsed?.results ?? [];
    const launch = Boolean(parsed?.asyncId && !rawResults.length);
    const root = asyncById.get(parsed?.asyncId || tool.id);
    const notice = launch ? tool.asyncResult : undefined;
    const toolStatus = mapToolStatus(tool.status);
    const launchFailed = toolStatus === 'failed' || toolStatus === 'stopped';
    const rootStatus = notice ? mapAsyncState(notice.status, 'done') : !launch ? undefined : launchFailed ? toolStatus
      : mapAsyncState(root?.state, toolStatus === 'done' ? 'running' : toolStatus);
    const children = root?.children?.filter(node => node.kind !== 'host-step') ?? [];
    const lanes: WorkflowLane[] = launch ? workflowLanes(mode, specs, children, notice?.childRuns ?? [])
      : Array.from({length: Math.max(rawResults.length, specs.length)}, (_, i) => ({spec: specs[i], node: children[i]}));
    if (!lanes.length && !launch) return undefined;
    const agents: SubagentAgent[] = [];
    const buckets = new Map<string, SubagentAgent[]>();
    for (const [i, {spec, node, report}] of lanes.entries()) {
      const raw = rawResults[i];
      let agent: SubagentAgent;
      if (raw) {
        agent = buildAgentFromResult(tool, raw, i, spec?.agent, spec?.label, spec?.task);
        const widget = agent.runId ? workerNode(agent.runId, root, asyncById) : undefined;
        if (widget) agent = applyAsyncOverlay(agent, widget, true);
      } else {
        const defaultStatus = mode === 'chain' ? (i === 0 && tool.status === 'running' ? 'running' : 'pending') : mapToolStatus(tool.status);
        const rootEnded = rootStatus !== undefined && !isActive(rootStatus);
        const observed = node && mapAsyncState(node.state);
        // Only per-child evidence may settle a worker. A failed workflow is not N failed workers.
        const status = report ? mapAsyncState(report.status, 'unreported')
          : launch ? (rootEnded && (!observed || isActive(observed)) ? 'unreported' : observed ?? 'pending') : defaultStatus;
        agent = {
          id: `${tool.id}:${i}`, toolId: tool.id, runId: report?.runId === 'unavailable' ? report.workflowKey : report?.runId || node?.id,
          name: cleanDisplayName(spec?.agent || report?.agent || asString(node?.agent), spec?.label || node?.label)
            || (!spec && !node && report ? tr('未归属回执', 'Unassigned receipt') : `${mode === 'chain' ? 'step' : 'agent'}-${i + 1}`),
          task: cleanText(spec?.task || '').trim(),
          status, startedAt: status === 'running' ? tool.startedAt : undefined, activities: [], output: '',
          ...(mode === 'chain' ? {step: i + 1} : {}),
        };
        // A matching final widget preview is child-specific; the workflow notice body is not.
        if (node && status !== 'unreported' && (!report || mapAsyncState(node.state, 'unreported') === status)) {
          agent = applyAsyncOverlay(agent, node, false);
        }
        if (!launch && mode === 'parallel' && tool.status === 'done' && !agent.output && !rawResults.length) {
          agent.output = cleanText(tool.output).trim();
        }
      }
      agents.push(agent);
      const phase = oneLine(asString(raw?.phase)) || spec?.phase || 'Parallel';
      const bucket = buckets.get(phase) ?? [];
      bucket.push(agent);
      buckets.set(phase, bucket);
    }
    const status = rootStatus ?? aggregateStatus(agents.map(a => a.status), mapToolStatus(tool.status));
    const phases = mode === 'chain'
      ? agents.map((agent, i) => ({id: `${tool.id}:phase:${i}`, index: i + 1, title: lanes[i]?.spec?.phase || agent.name, status: agent.status, agents: [agent]}))
      : [...buckets.entries()].map(([title, list], i) => ({
        id: `${tool.id}:phase:${i}`, index: i + 1, title: title === 'Parallel' ? parsed?.title || title : title,
        status: buckets.size === 1 ? status : aggregateStatus(list.map(a => a.status)), agents: list,
      }));
    const names = agents.slice(0, 4).map(a => a.name).join(', ');
    const output = notice?.output ?? (launch && launchFailed ? tool.output : '');
    return {
      id: 'subagents:' + tool.id, aliases,
      title: mode === 'chain' ? parsed?.title || 'Subagent Chain'
        : parsed?.title && parsed.title.toLowerCase() !== 'parallel' ? parsed.title : 'Subagents',
      subtitle: mode === 'chain' ? oneLine(agents[0]?.task || parsed?.title || '') : agents.length > 4 ? `${names} +${agents.length - 4}` : names,
      mode, status, startedAt: launch ? root?.startedAt ?? tool.startedAt : tool.startedAt,
      durationMs: launch ? notice?.durationMs ?? (!isActive(status) && root && mapAsyncState(root.state) === status ? nodeDuration(root) : undefined) : tool.duration,
      ...(output ? {output: cleanText(output).trim()} : {}),
      phases, agents, toolIds: [tool.id], anchor,
    };
  }

  // Single subagent tool with rich details, asyncId, or nested child tools
  if (includePlainSingle || parsed?.results.length === 1 || parsed?.asyncId || asyncById.get(tool.id)?.children?.length === 1 || (childrenByParent.get(tool.id)?.length ?? 0) > 0) {
    const agent = buildAgentFromTool(tool, childrenByParent, asyncById, 0);
    return {
      id: 'subagents:' + tool.id,
      aliases,
      title: parsed?.title || agent.name,
      subtitle: oneLine(agent.task),
      mode: 'single',
      status: agent.status,
      startedAt: agent.startedAt,
      durationMs: agent.durationMs,
      phases: [{
        id: `${tool.id}:phase:0`,
        index: 1,
        title: agent.name,
        status: agent.status,
        agents: [agent],
      }],
      agents: [agent],
      toolIds: [tool.id],
      anchor,
    };
  }

  return undefined;
}

function collectAsyncNodes(snapshot: AsyncStatusSnapshot | undefined): AsyncNodesById {
  const map = new Map<string, AsyncStatusNode | undefined>();
  if (!snapshot?.runs?.length) return map;
  const walk = (node: AsyncStatusNode) => {
    if (node.id) map.set(node.id, map.has(node.id) ? undefined : node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };
  for (const root of snapshot.runs) walk(root);
  // Some projections repeat a run ID on its own step. Root lookups must still return the root.
  for (const root of snapshot.runs) if (root.id) map.set(root.id, root);
  return map;
}

function buildRunFromOrphanAsyncNodes(nodes: readonly AsyncStatusNode[], anchor: number): SubagentRun | undefined {
  if (!nodes.length) return undefined;
  const agents: SubagentAgent[] = [];
  const phases: SubagentPhase[] = [];
  const rootStatuses: SubagentStatus[] = [];

  for (const [idx, root] of nodes.entries()) {
    if (root.children?.length || root.kind === 'workflow') {
      const workers = root.children?.filter(child => child.kind !== 'host-step') ?? [];
      const phaseAgents: SubagentAgent[] = workers.map((child, cIdx) => {
        const status = mapAsyncState(child.state, 'running');
        const activities: SubagentActivity[] = child.activity?.currentTool
          ? [{kind: 'tool', label: oneLine(child.activity.currentTool), status: status === 'running' ? 'running' : 'done'}]
          : [];
        const durationMs = child.endedAt && child.startedAt ? Math.max(0, child.endedAt - child.startedAt) : undefined;
        return {
          id: `async:${child.id || `${root.id}:${cIdx}`}`,
          toolId: root.id,
          runId: child.id,
          name: cleanDisplayName(asString(child.agent), child.label) || `agent-${cIdx + 1}`,
          task: cleanText(asString(child.progressText)).trim(),
          status,
          startedAt: child.startedAt,
          durationMs: status === 'running' || status === 'pending' ? undefined : durationMs,
          model: oneLine(asString(child.model)) || undefined,
          turns: child.activity?.turnCount,
          activities,
          output: cleanText(asString(child.progressText)).trim(),
        };
      });
      agents.push(...phaseAgents);
      const status = mapAsyncState(root.state, aggregateStatus(phaseAgents.map(a => a.status)));
      rootStatuses.push(status);
      phases.push({
        id: `async-phase:${root.id}`,
        index: idx + 1,
        title: oneLine(asString(root.label)) || `Run ${idx + 1}`,
        status,
        agents: phaseAgents,
      });
    } else {
      const status = mapAsyncState(root.state, 'running');
      rootStatuses.push(status);
      const activities: SubagentActivity[] = root.activity?.currentTool
        ? [{kind: 'tool', label: oneLine(root.activity.currentTool), status: status === 'running' ? 'running' : 'done'}]
        : [];
      const durationMs = root.endedAt && root.startedAt ? Math.max(0, root.endedAt - root.startedAt) : undefined;
      agents.push({
        id: `async:${root.id}`,
        toolId: root.id,
        runId: root.id,
        name: cleanDisplayName(asString(root.agent), root.label) || `agent-${idx + 1}`,
        task: cleanText(asString(root.progressText)).trim(),
        status,
        startedAt: root.startedAt,
        durationMs: status === 'running' || status === 'pending' ? undefined : durationMs,
        model: oneLine(asString(root.model)) || undefined,
        turns: root.activity?.turnCount,
        activities,
        output: cleanText(asString(root.progressText)).trim(),
      });
    }
  }

  const status = aggregateStatus(rootStatuses);
  const startedAt = agents.reduce<number | undefined>((min, a) =>
    a.startedAt === undefined ? min : (min === undefined ? a.startedAt : Math.min(min, a.startedAt)), undefined);
  const finalPhases: SubagentPhase[] = phases.length > 0
    ? phases
    : [{id: 'async-phase:0', index: 1, title: 'Background', status, agents}];
  const names = agents.map(a => a.name).slice(0, 4).join(', ');
  return {
    id: 'subagents:async:' + nodes.map(n => n.id).join(','),
    title: 'Background Subagents',
    subtitle: agents.length > 4 ? `${names} +${agents.length - 4}` : names,
    mode: finalPhases.length > 1 ? 'chain' : agents.length > 1 ? 'parallel' : 'single',
    status,
    startedAt,
    phases: finalPhases,
    agents,
    toolIds: [],
    anchor,
  };
}

function isStepItem(item?: Item): boolean {
  return item?.kind === 'thinking' || (item?.kind === 'tool' && !/^(local-bash-|shell-)/.test(item.id));
}

export type SubagentIndex = {
  runs: SubagentRun[];
  byFirstToolId: ReadonlyMap<string, SubagentRun>;
  consumedToolIds: ReadonlySet<string>;
  nestedToolIds: ReadonlySet<string>;
  childrenByParent: ReadonlyMap<string, ToolItem[]>;
};

const EMPTY_SUBAGENT_INDEX: SubagentIndex = {
  runs: [],
  byFirstToolId: new Map(),
  consumedToolIds: new Set(),
  nestedToolIds: new Set(),
  childrenByParent: new Map(),
};

type SubagentCacheSlot = {
  grouping: 'panel' | 'delegation';
  asyncSnapshot?: AsyncStatusSnapshot;
  lastToolIdx: number;
  itemsLen: number;
  hasOrphan: boolean;
  prefix: Item[];
  result: SubagentIndex;
};

const subagentIndexCache: SubagentCacheSlot[] = [];
const MAX_SUBAGENT_CACHE = 4;

export function indexSubagents(
  items: readonly Item[], asyncSnapshot?: AsyncStatusSnapshot,
  lastToolIdx = items.findLastIndex(item => item.kind === 'tool'),
  grouping: 'panel' | 'delegation' = 'panel',
): SubagentIndex {
  const hasAsyncRuns = Boolean(asyncSnapshot?.runs?.length);
  if (lastToolIdx < 0 && !hasAsyncRuns) return EMPTY_SUBAGENT_INDEX;

  for (let s = subagentIndexCache.length - 1; s >= 0; s--) {
    const slot = subagentIndexCache[s]!;
    if (slot.grouping !== grouping || slot.asyncSnapshot !== asyncSnapshot || slot.lastToolIdx !== lastToolIdx) continue;
    if (slot.hasOrphan && slot.itemsLen !== items.length) continue;
    let same = true;
    for (let i = 0; i <= lastToolIdx; i++) {
      if (items[i] !== slot.prefix[i]) {
        same = false;
        break;
      }
    }
    if (same) return slot.result;
  }

  const asyncById = collectAsyncNodes(asyncSnapshot);
  const matchedNodes = new Set<AsyncStatusNode>();
  const childrenByParent = new Map<string, ToolItem[]>();
  const toolIdsPresent = new Set<string>();
  const asyncRoots = new Map<string, string>();
  for (let i = 0; i <= lastToolIdx; i++) {
    const item = items[i]!;
    if (item.kind !== 'tool') continue;
    toolIdsPresent.add(item.id);
    const rootId = asyncRootId(item.details, Boolean(item.asyncResult));
    if (rootId) asyncRoots.set(item.id, rootId);
  }
  const nestedToolIds = new Set<string>();
  for (let i = 0; i <= lastToolIdx; i++) {
    const item = items[i]!;
    if (item.kind === 'tool' && item.parentId && toolIdsPresent.has(item.parentId)) {
      nestedToolIds.add(item.id);
      const list = childrenByParent.get(item.parentId) ?? [];
      list.push(item);
      childrenByParent.set(item.parentId, list);
    }
  }

  const runs: SubagentRun[] = [];
  const byFirstToolId = new Map<string, SubagentRun>();
  const consumedToolIds = new Set<string>();

  let cursor = 0;
  let request: string | undefined;
  const registerRun = (run: SubagentRun) => {
    while (cursor <= run.anchor && cursor < items.length) {
      const item = items[cursor++]!;
      if (item.kind === 'user') request = item.text;
    }
    run.request = request;
    runs.push(run);
    if (run.toolIds[0]) byFirstToolId.set(run.toolIds[0], run);
    for (const id of run.toolIds) {
      consumedToolIds.add(id);
      const explicit = asyncRoots.get(id);
      const root = asyncById.get(explicit || id);
      if (root && (explicit || grouping === 'delegation' || !root.children?.length)) matchedNodes.add(root);
    }
    for (const agent of run.agents) {
      if (!agent.runId || asyncRoots.has(agent.toolId)) continue;
      const node = workerNode(agent.runId, asyncById.get(agent.toolId), asyncById);
      if (node) matchedNodes.add(node);
    }
  };

  let i = 0;
  while (i <= lastToolIdx) {
    const item = items[i]!;
    if (!isStepItem(item)) {
      i++;
      continue;
    }
    let groupEnd = i + 1;
    while (groupEnd <= lastToolIdx && isStepItem(items[groupEnd])) groupEnd++;

    const subagentEntries: Array<{tool: ToolItem; index: number}> = [];
    for (let j = i; j < groupEnd; j++) {
      const candidate = items[j]!;
      if (candidate.kind === 'tool' && !nestedToolIds.has(candidate.id) && isSubagentTool(candidate)) {
        subagentEntries.push({tool: candidate, index: j});
      }
    }

    if (subagentEntries.length > 0) {
      const singleTools: Array<{tool: ToolItem; index: number}> = [];
      for (const entry of subagentEntries) {
        // F4 tracks individual calls even when the transcript groups adjacent tools.
        if (grouping === 'delegation') {
          const run = buildRunFromSingleMultiTool(entry.tool, entry.index, childrenByParent, asyncById, true);
          if (run) registerRun(run);
          continue;
        }
        const parsed = parseDetails(entry.tool.details);
        const {tasks, chain, workflow} = extractArgTaskLists(entry.tool.args);
        const isMulti = parsed?.mode === 'parallel' || parsed?.mode === 'chain' || parsed?.isWorkflow
          || tasks.length > 0 || chain.length > 0 || Boolean(workflow);
        if (isMulti) {
          const run = buildRunFromSingleMultiTool(entry.tool, entry.index, childrenByParent, asyncById);
          if (run) registerRun(run);
        } else {
          singleTools.push(entry);
        }
      }

      if (singleTools.length >= 2) {
        const agents = singleTools.map(({tool}, idx) => buildAgentFromTool(tool, childrenByParent, asyncById, idx));
        const startedAt = agents.reduce<number | undefined>((min, a) =>
          a.startedAt === undefined ? min : (min === undefined ? a.startedAt : Math.min(min, a.startedAt)), undefined);
        const allDone = agents.every(a => a.status !== 'running' && a.status !== 'pending');
        const maxDuration = allDone
          ? agents.reduce<number | undefined>((max, a) =>
            a.durationMs === undefined ? max : (max === undefined ? a.durationMs : Math.max(max, a.durationMs)), undefined)
          : undefined;
        const status = aggregateStatus(agents.map(a => a.status));
        const names = agents.map(a => a.name).slice(0, 4).join(', ');
        registerRun({
          id: 'subagents:' + singleTools[0]!.tool.id,
          title: 'Subagents',
          subtitle: agents.length > 4 ? `${names} +${agents.length - 4}` : names,
          mode: 'parallel',
          status,
          startedAt,
          durationMs: maxDuration,
          phases: [{
            id: singleTools[0]!.tool.id + ':phase:0',
            index: 1,
            title: 'Parallel',
            status,
            agents,
          }],
          agents,
          toolIds: singleTools.map(s => s.tool.id),
          anchor: singleTools[0]!.index,
        });
      } else if (singleTools.length === 1) {
        const only = singleTools[0]!;
        const run = buildRunFromSingleMultiTool(only.tool, only.index, childrenByParent, asyncById);
        if (run) registerRun(run);
      }
    }

    i = groupEnd;
  }

  // Surface any live async widget runs not already paired with a ToolItem.
  let hasOrphan = false;
  if (hasAsyncRuns) {
    const orphans = asyncSnapshot!.runs.filter(node => {
      if (matchedNodes.has(node)) return false;
      const children = node.children?.filter(child => child.kind !== 'host-step');
      return !children?.length || !children.every(child => matchedNodes.has(child));
    });
    const groups = grouping === 'delegation' ? orphans.map(root => [root]) : [orphans];
    for (const group of groups) {
      const orphanRun = buildRunFromOrphanAsyncNodes(group, Math.max(0, items.length - 1));
      if (!orphanRun) continue;
      // The orchestrator uses the tool call ID as its widget root ID.
      if (grouping === 'delegation') orphanRun.id = 'subagents:' + group[0]!.id;
      hasOrphan = true;
      runs.push(orphanRun);
    }
  }

  const result: SubagentIndex = !runs.length && !nestedToolIds.size
    ? EMPTY_SUBAGENT_INDEX
    : {runs, byFirstToolId, consumedToolIds, nestedToolIds, childrenByParent};

  if (subagentIndexCache.length >= MAX_SUBAGENT_CACHE) subagentIndexCache.shift();
  subagentIndexCache.push({
    grouping,
    asyncSnapshot,
    lastToolIdx,
    itemsLen: items.length,
    hasOrphan,
    prefix: lastToolIdx >= 0 ? items.slice(0, lastToolIdx + 1) : [],
    result,
  });
  return result;
}

export function findSubagentRun(runs: readonly SubagentRun[], id: string): SubagentRun | undefined {
  return runs.find(run => run.id === id) ?? runs.find(run => run.aliases?.includes(id));
}

export function isMultiAgentRun(run: SubagentRun): boolean {
  return run.agents.length >= 2 || run.phases.length >= 2;
}

export function isOrchestratedPanelRun(run: SubagentRun): boolean {
  return isMultiAgentRun(run) || run.agents.some(a => /^(?:claude|codex|pi|peer)(?:\s|$|·)/i.test(a.name));
}

export function runCounts(run: SubagentRun): Record<SubagentStatus | 'total', number> {
  const counts = {total: run.agents.length, done: 0, delivered: 0, running: 0, pending: 0, failed: 0, stopped: 0, paused: 0, unreported: 0};
  for (const agent of run.agents) {
    counts[agent.status]++;
  }
  return counts;
}

export function formatRunSummary(run: SubagentRun): string {
  const {total, done, delivered, running, pending, failed, stopped, unreported} = runCounts(run);
  const finished = done + failed + stopped;
  const label = run.mode === 'chain' ? tr('子代理流水线', 'Agent pipeline') : total > 1 ? tr('并行子代理', 'Parallel agents') : tr(`子代理 ${run.agents[0]?.name ?? ''}`, `Agent ${run.agents[0]?.name ?? ''}`).trim();
  if (run.status === 'paused') return tr(`${label} · 已暂停`, `${label} · Paused`);
  if (run.status === 'unreported') return tr(`${label} · 未报告`, `${label} · Unreported`);
  if (isActive(run.status) && !running && !pending) {
    return [label, run.status === 'pending' ? tr('等待中', 'Waiting') : tr('运行中', 'Running'),
      failed ? tr(`${failed} 失败`, `${failed} failed`) : '', unreported ? tr(`${unreported} 未报告`, `${unreported} unreported`) : ''].filter(Boolean).join(' · ');
  }
  if (unreported || (run.status === 'failed' && !failed) || (run.status === 'stopped' && !stopped)) {
    const summary = run.status === 'failed' ? tr('失败', 'Failed') : run.status === 'stopped' ? tr('已停止', 'Stopped')
      : run.status === 'done' ? tr('完成', 'Done') : tr('处理中', 'In progress');
    return [label, summary, unreported ? tr(`${unreported} 未报告`, `${unreported} unreported`) : ''].filter(Boolean).join(' · ');
  }
  if (delivered === total && total > 0) return tr(`${label} · 已投递`, `${label} · Delivered`);
  if (running > 0 || pending > 0 || delivered > 0) {
    const parts = [tr(`${finished}/${total} 完成`, `${finished}/${total} done`)];
    if (delivered > 0) parts.push(tr(`${delivered} 已投递`, `${delivered} delivered`));
    if (running > 0) parts.push(tr(`${running} 运行中`, `${running} running`));
    if (pending > 0) parts.push(tr(`${pending} 等待`, `${pending} waiting`));
    if (failed > 0) parts.push(tr(`${failed} 失败`, `${failed} failed`));
    return `${label} · ${parts.join(' · ')}`;
  }
  if (failed > 0) {
    return tr(`${label} · ${done}/${total} 完成 · ${failed} 失败`, `${label} · ${done}/${total} done · ${failed} failed`);
  }
  if (stopped > 0) {
    return tr(`${label} · ${done}/${total} 完成 · ${stopped} 已停止`, `${label} · ${done}/${total} done · ${stopped} stopped`);
  }
  const names = run.agents.map(a => a.name).slice(0, 3).join(', ');
  const suffix = run.agents.length > 3 ? `${names} +${run.agents.length - 3}` : names;
  return suffix ? tr(`${label} · ${done}/${total} 完成 (${suffix})`, `${label} · ${done}/${total} done (${suffix})`) : tr(`${label} · ${done}/${total} 完成`, `${label} · ${done}/${total} done`);
}

export function formatAgentUsage(agent: SubagentAgent): string {
  const parts: string[] = [];
  if (agent.turns) parts.push(`${agent.turns} turn${agent.turns > 1 ? 's' : ''}`);
  if (agent.inputTokens) parts.push(`↑${shortTokens(agent.inputTokens)}`);
  if (agent.outputTokens) parts.push(`↓${shortTokens(agent.outputTokens)}`);
  if (agent.cost && agent.cost > 0) parts.push('$' + Number(agent.cost.toPrecision(3)));
  if (agent.model) parts.push(agent.model);
  return parts.join(' · ');
}

export type SubagentModalLine = {
  label: string;
  tone?: 'text' | 'secondary' | 'muted' | 'success' | 'error' | 'warning';
};

export function formatAgentModalLines(agent: SubagentAgent): SubagentModalLine[] {
  const lines: Array<{label: string; tone?: 'text' | 'secondary' | 'muted' | 'success' | 'error' | 'warning'}> = [];
  const statusLabel = agent.status === 'done' ? tr('✓ 完成', '✓ Done')
    : agent.status === 'delivered' ? tr('↗ 已投递', '↗ Delivered')
    : agent.status === 'running' ? tr('● 运行中', '● Running')
    : agent.status === 'pending' ? tr('○ 等待中', '○ Waiting')
    : agent.status === 'failed' ? tr('✗ 失败', '✗ Failed')
    : agent.status === 'paused' ? tr('Ⅱ 已暂停', 'Ⅱ Paused')
    : agent.status === 'unreported' ? tr('○ 未报告', '○ Unreported') : tr('■ 已停止', '■ Stopped');
  const statusTone = agent.status === 'done' ? 'success'
    : agent.status === 'failed' ? 'error'
    : agent.status === 'running' ? 'warning'
    : 'muted';
  const meta = [
    statusLabel,
    agent.durationMs ? formatDuration(agent.durationMs) : '',
    formatAgentUsage(agent),
  ].filter(Boolean).join('  ·  ');
  lines.push({label: meta, tone: statusTone});

  if (agent.task) {
    lines.push({label: ''});
    lines.push({label: '─── Task ───', tone: 'muted'});
    for (const line of cleanText(agent.task).split('\n')) {
      lines.push({label: line, tone: 'secondary'});
    }
  }

  if (agent.error) {
    lines.push({label: ''});
    lines.push({label: '─── Error ───', tone: 'error'});
    for (const line of cleanText(agent.error).split('\n')) {
      lines.push({label: line, tone: 'error'});
    }
  }

  if (agent.activities.length > 0) {
    lines.push({label: ''});
    lines.push({label: `─── Steps (${agent.activities.length}) ───`, tone: 'muted'});
    for (const act of agent.activities) {
      const icon = act.status === 'failed' ? '✗' : act.status === 'running' ? '●' : '→';
      const dur = act.durationMs && act.durationMs >= 100 ? `  (${formatDuration(act.durationMs)})` : '';
      lines.push({
        label: `${icon} ${act.label}${dur}`,
        tone: act.status === 'failed' ? 'error' : 'muted',
      });
    }
  }

  lines.push({label: ''});
  lines.push({label: '─── Output ───', tone: 'muted'});
  if (agent.output) {
    for (const line of cleanText(agent.output).split('\n')) {
      lines.push({label: line, tone: 'text'});
    }
  } else {
    lines.push({
      label: agent.status === 'running' ? tr('(运行中，暂无输出…)', '(running…)') : agent.status === 'pending' ? tr('(等待启动…)', '(waiting…)') : tr('(暂无输出)', '(no output)'),
      tone: 'muted',
    });
  }
  if (agent.delegatedPrompt) {
    lines.push({label: ''}, {label: tr('─── 完整委派内容 ───', '─── Delegated prompt ───'), tone: 'muted'});
    for (const label of cleanText(agent.delegatedPrompt).split('\n')) lines.push({label, tone: 'secondary'});
  }
  // Errors can also be echoed in output, activity or widget text. Mask only display copies.
  for (const line of lines) line.label = redactError(line.label);
  return lines;
}

const MAX_TRACE_BYTES = 512 * 1024;
const MAX_TRACE_STEPS = 120;

function traceAllowedRoots(): string[] {
  return [agentDir(), tmpdir()];
}

async function resolveSafeTracePath(candidate: string): Promise<string | undefined> {
  if (!candidate || !isAbsolute(candidate) || !candidate.toLowerCase().endsWith('.jsonl')) return undefined;
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    return undefined;
  }
  for (const root of traceAllowedRoots()) {
    let realRoot = root;
    try { realRoot = await realpath(root); } catch { /* root may not exist yet */ }
    const rel = relative(realRoot, realTarget);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return realTarget;
    }
  }
  return undefined;
}

async function readBoundedTail(filePath: string, size: number, maxBytes: number): Promise<{text: string; truncated: boolean}> {
  if (size <= maxBytes) {
    return {text: await readFile(filePath, 'utf8'), truncated: false};
  }
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const {bytesRead} = await fh.read(buf, 0, maxBytes, size - maxBytes);
    const slice = buf.subarray(0, bytesRead).toString('utf8');
    const nl = slice.indexOf('\n');
    return {text: nl >= 0 ? slice.slice(nl + 1) : slice, truncated: true};
  } finally {
    await fh.close();
  }
}

export async function readSubagentTrace(agent: SubagentAgent): Promise<SubagentModalLine[]> {
  const path = agent.sessionFile || agent.transcriptPath;
  if (!path) return formatAgentModalLines(agent);
  const safePath = await resolveSafeTracePath(path);
  if (!safePath) return formatAgentModalLines(agent);
  let raw = '';
  let truncatedFile = false;
  try {
    const info = await stat(safePath);
    if (!info.isFile() || info.size === 0) {
      return formatAgentModalLines(agent);
    }
    const loaded = await readBoundedTail(safePath, info.size, MAX_TRACE_BYTES);
    raw = loaded.text;
    truncatedFile = loaded.truncated;
  } catch {
    return formatAgentModalLines(agent);
  }

  const steps: Array<{kind: 'thinking' | 'tool' | 'text'; label: string; isError?: boolean}> = [];
  const toolIndexById = new Map<string, number>();
  let finalText = '';
  let turns = 0;

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(record)) continue;
    const msg = record.type === 'message' && isRecord(record.message) ? record.message : record;
    const role = asString(msg.role);
    if (role === 'assistant') {
      turns++;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isRecord(block)) continue;
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            const lineCount = cleanText(block.thinking).split('\n').length;
            const preview = oneLine(block.thinking).slice(0, 72);
            steps.push({kind: 'thinking', label: tr(`思考 (${lineCount} 行) · ${preview}`, `Reasoning (${lineCount} lines) · ${preview}`)});
          } else if (block.type === 'toolCall') {
            const id = asString(block.id);
            const name = asString(block.name) || 'tool';
            const idx = steps.length;
            steps.push({kind: 'tool', label: formatShortToolCall(name, block.arguments)});
            if (id) toolIndexById.set(id, idx);
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            finalText = cleanText(block.text).trim();
          }
        }
      } else if (typeof msg.content === 'string' && msg.content.trim()) {
        finalText = cleanText(msg.content).trim();
      }
    } else if (role === 'toolResult') {
      const id = asString(msg.toolCallId);
      const isErr = Boolean(msg.isError);
      const idx = id ? toolIndexById.get(id) : undefined;
      if (idx !== undefined && steps[idx]) {
        steps[idx]!.isError = isErr;
        if (isErr) {
          const errPreview = oneLine(contentText(msg.content)).slice(0, 60);
          if (errPreview) steps[idx]!.label += ` — ${errPreview}`;
        }
      }
    }
  }

  if (!steps.length && !finalText) return formatAgentModalLines(agent);

  const enriched: SubagentAgent = {
    ...agent,
    turns: agent.turns ?? (turns || undefined),
    output: agent.output || finalText,
    activities: [],
  };
  const lines = formatAgentModalLines(enriched);
  const outputHeaderIdx = lines.findIndex(l => l.label === '─── Output ───');
  const shown = steps.slice(-MAX_TRACE_STEPS);
  const traceBlock: SubagentModalLine[] = [
    {label: `─── Trace (${steps.length} steps${truncatedFile ? ', tail' : ''}) ───`, tone: 'muted'},
    ...(truncatedFile ? [{label: tr('… 文件较大，仅显示末尾 512 KiB 轨迹', '… Last 512 KiB only'), tone: 'muted' as const}] : []),
    ...(steps.length > MAX_TRACE_STEPS ? [{label: tr(`… 已省略前 ${steps.length - MAX_TRACE_STEPS} 步`, `… ${steps.length - MAX_TRACE_STEPS} earlier steps omitted`), tone: 'muted' as const}] : []),
    ...shown.map<SubagentModalLine>(s => ({
      label: (s.kind === 'thinking' ? '◌ ' : s.isError ? '✗ ' : '→ ') + redactError(s.label),
      tone: s.isError ? 'error' : s.kind === 'thinking' ? 'secondary' : 'muted',
    })),
    {label: ''},
  ];
  if (outputHeaderIdx >= 0) {
    lines.splice(outputHeaderIdx, 0, ...traceBlock);
  } else {
    lines.push({label: ''}, ...traceBlock);
  }
  return lines;
}

export type SubagentUsageSummary = {
  runs: number;
  agents: number;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
};

export function aggregateSubagentUsage(items: readonly Item[]): SubagentUsageSummary {
  const total: SubagentUsageSummary = {runs: 0, agents: 0, turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0};
  const {runs} = indexSubagents(items);
  total.runs = runs.length;
  const accountedToolIds = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'tool' || !isRecord(item.details)) continue;
    const d = item.details as {totalChildUsage?: unknown; totalCost?: unknown; results?: unknown};
    if (isRecord(d.totalChildUsage)) {
      const u = d.totalChildUsage as RawUsage;
      total.input += asNumber(u.input) ?? 0;
      total.output += asNumber(u.output) ?? 0;
      total.cacheRead += asNumber(u.cacheRead) ?? 0;
      total.turns += asNumber(u.turns) ?? 0;
      total.cost += asNumber(d.totalCost) ?? asNumber(u.cost) ?? 0;
      accountedToolIds.add(item.id);
    }
  }
  for (const run of runs) {
    total.agents += run.agents.length;
    for (const agent of run.agents) {
      if (accountedToolIds.has(agent.toolId)) continue;
      total.turns += agent.turns ?? 0;
      total.input += agent.inputTokens ?? 0;
      total.output += agent.outputTokens ?? 0;
      total.cost += agent.cost ?? 0;
    }
  }
  return total;
}

export function activeDetailsActivity(toolName: string, details: unknown, args?: unknown): string | undefined {
  const parsed = parseDetails(details);
  if (parsed?.isManagement) return undefined;
  if (parsed && parsed.results.length > 0 && (parsed.mode === 'parallel' || parsed.mode === 'chain')) {
    let running = 0, pending = 0, delivered = 0, done = 0, failed = 0;
    for (const raw of parsed.results) {
      const st = mapChildStatus(raw, 'running');
      if (st === 'running') running++;
      else if (st === 'pending') pending++;
      else if (st === 'delivered') delivered++;
      else if (st === 'failed') failed++;
      else done++;
    }
    const total = parsed.results.length;
    const finished = done + failed;
    const prefix = parsed.mode === 'chain' ? 'Running chain' : 'Running subagents';
    return `${prefix} · ${finished}/${total} done${delivered ? ` · ${delivered} delivered` : ''}${running ? ` · ${running} active` : ''}${pending ? ` · ${pending} pending` : ''}`;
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
