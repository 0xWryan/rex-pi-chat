import {tr} from './locale.js';
import {cleanText, oneLine} from './text.js';
import {
  asNumber,
  asString,
  asyncRootId,
  extractArgTaskLists,
  extractMessagesInfo,
  formatShortToolCall,
  isRecord,
  isSubagentTool,
  mapAsyncState,
  mapChildStatus,
  mapToolStatus,
  parseDetails,
  type AsyncStatusNode,
  type AsyncStatusSnapshot,
  type RawSingleResult,
  type RawTaskArg,
  type RawUsage,
} from './subagent-protocol.js';
import {toolArguments, type AsyncChildResult, type Item, type ToolItem} from './transcript.js';

export {
  activeDetailsActivity,
  ASYNC_STATUS_WIDGET_PREFIX,
  isSubagentTool,
  mapToolStatus,
  parseAsyncWidgetSnapshot,
  type AsyncStatusNode,
  type AsyncStatusSnapshot,
} from './subagent-protocol.js';
export {readSubagentTrace} from './subagent-trace.js';
export {
  formatAgentModalLines,
  formatAgentUsage,
  formatRunSummary,
  runCounts,
  type SubagentModalLine,
} from './subagent-presentation.js';

export type SubagentStatus =
  | 'pending'
  | 'running'
  | 'delivered'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'paused'
  | 'unreported';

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

function aggregateStatus(
  statuses: readonly SubagentStatus[],
  fallback: SubagentStatus = 'done',
): SubagentStatus {
  if (!statuses.length) return fallback;
  if (statuses.some((s) => s === 'running')) return 'running';
  if (statuses.some((s) => s === 'pending')) {
    return statuses.some((s) => s === 'done' || s === 'failed' || s === 'delivered') ? 'running' : 'pending';
  }
  if (statuses.some((s) => s === 'failed')) return 'failed';
  if (statuses.some((s) => s === 'stopped')) return 'stopped';
  if (statuses.includes('paused')) return 'paused';
  if (statuses.includes('delivered')) return 'delivered';
  if (statuses.includes('unreported')) return 'unreported';
  return 'done';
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
  const name =
    cleanDisplayName(rawAgent, asString(raw.label) || fallbackLabel, asString(raw.sessionName)) ||
    `agent-${index + 1}`;
  // Older runs stored the whole delegated prompt in task. Use the original tool goal when available.
  const stored = asString(raw.task);
  const goal = fallbackTask || (isRecord(tool.args) ? asString(tool.args.task) : '');
  const legacy = tool.name === 'orchestrate_agents' && goal && stored.startsWith(goal + '\n\n');
  const task = cleanText(legacy ? goal : stored || fallbackTask || '').trim();
  const status = mapChildStatus(raw, mapToolStatus(tool.status));
  const {activities, output: msgOutput} = extractMessagesInfo(raw.messages);
  const directOutput = cleanText(asString(raw.finalOutput) || asString(raw.output)).trim();
  const usage = isRecord(raw.usage) ? (raw.usage as RawUsage) : undefined;
  const stderr = cleanText(asString(raw.stderr)).trim();
  const errorMessage = cleanText(asString(raw.errorMessage) || asString(raw.error)).trim();
  const error = status === 'failed' || status === 'stopped' ? errorMessage || stderr || undefined : undefined;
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

function childActivitiesFor(
  toolId: string,
  childrenByParent: ReadonlyMap<string, ToolItem[]>,
): SubagentActivity[] {
  const children = childrenByParent.get(toolId);
  if (!children?.length) return [];
  return children.map((child) => ({
    kind: 'tool',
    label: formatShortToolCall(child.name, child.args),
    status: mapToolStatus(child.status),
    durationMs: child.duration,
  }));
}

function nodeDuration(node?: AsyncStatusNode): number | undefined {
  return node?.endedAt !== undefined && node.startedAt !== undefined
    ? Math.max(0, node.endedAt - node.startedAt)
    : undefined;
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
    return {
      ...agent,
      startedAt: agent.startedAt ?? node.startedAt,
      durationMs: agent.durationMs ?? nodeDuration(node),
      turns: agent.turns ?? node.activity?.turnCount,
      model: agent.model || oneLine(asString(node.model)) || undefined,
    };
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
  const output =
    node.progressText && (live || !agent.output) ? cleanText(node.progressText).trim() : agent.output;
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

function workerNode(
  id: string,
  root: AsyncStatusNode | undefined,
  byId: AsyncNodesById,
): AsyncStatusNode | undefined {
  if (root?.id === id) return root;
  const local = root?.children?.find((child) => child.id === id && child.kind !== 'host-step');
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
  const liveChild =
    root?.children?.find((node) => node.kind === 'step') ??
    root?.children?.find((node) => node.kind !== 'host-step');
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
      asString(args?.agent) ||
        asString(args?.role) ||
        asString(args?.name) ||
        asString(args?.subagent_type) ||
        asString(args?.target) ||
        tool.name,
    );
    const label = oneLine(asString(args?.label));
    const name = label || liveChild?.agent || cleanDisplayName(rawAgent, label) || `agent-${index + 1}`;
    const task = cleanText(
      asString(args?.task) ||
        asString(args?.prompt) ||
        asString(args?.description) ||
        toolArguments(tool.args).summary,
    ).trim();
    const asyncDone = tool.asyncResult;
    let status = mapToolStatus(tool.status);
    let durationMs = tool.duration;
    let output = cleanText(tool.output).trim();
    if (isAsyncLaunch) {
      if (asyncDone) {
        status = mapAsyncState(asyncDone.status, 'unreported');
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
      error: status === 'failed' ? oneLine(output) || tr('执行失败', 'Failed') : undefined,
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
    return {
      ...agent,
      status,
      durationMs: isActive(status) ? undefined : (agent.durationMs ?? nodeDuration(root)),
      turns: agent.turns ?? root.activity?.turnCount,
    };
  }
  if (agent.runId) {
    const node = workerNode(agent.runId, root, asyncById);
    if (node) agent = applyAsyncOverlay(agent, node, true);
  }
  return agent;
}

type WorkflowLane = {
  spec?: RawTaskArg;
  node?: AsyncStatusNode;
  report?: AsyncChildResult;
  raw?: RawSingleResult;
};

function slotKey(mode: 'parallel' | 'chain', slot: WorkflowLane, index: number, key?: string): boolean {
  if (!key || !slot.spec) return false;
  if (slot.spec.key) return slot.spec.key === key;
  return key === 'step:' + index || key === (mode === 'chain' ? 'step-' : 'task-') + (index + 1);
}

function syncWorkflowLanes(
  mode: 'parallel' | 'chain',
  specs: readonly RawTaskArg[],
  nodes: readonly AsyncStatusNode[],
  results: readonly RawSingleResult[],
  ordered: boolean,
): WorkflowLane[] {
  const lanes: WorkflowLane[] =
    (ordered && specs.length > 0) || !nodes.length
      ? specs.map((spec, i) => ({spec, node: nodes[i]}))
      : workflowLanes(mode, specs, nodes, []);
  const unmatched: WorkflowLane[] = [];
  const unique = (matches: (lane: WorkflowLane, index: number) => boolean) => {
    const candidates = lanes.filter(matches);
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  for (const [i, raw] of results.entries()) {
    const key = asString(raw.workflowKey) || asString(raw.key);
    const runId = asString(raw.runId);
    const agent = asString(raw.agent);
    const task = asString(raw.task);
    const index = asNumber(raw.index);
    let lane: WorkflowLane | undefined;
    if (key) {
      // Explicit keys take precedence over generated positional aliases.
      lane =
        unique((l) => l.spec?.key === key) ??
        unique((l, idx) => !l.spec?.key && (l.node?.id === key || slotKey(mode, l, idx, key)));
    } else if (raw.index !== undefined) {
      if (index !== undefined && Number.isInteger(index) && index >= 0 && index < specs.length)
        lane = lanes[index];
    } else if (ordered && specs.length === results.length) {
      // The built-in orchestrator uses Promise.all and preserves the declaration order.
      lane = lanes[i];
    } else {
      if (runId) lane = unique((l) => l.node?.id === runId);
      if (!lane && task)
        lane = unique((l) => l.spec?.task === task && (ordered || !agent || l.spec.agent === agent));
      if (!lane && agent) lane = unique((l) => l.spec?.agent === agent);
    }
    if (lane && !lane.raw) lane.raw = raw;
    else unmatched.push({raw});
  }
  // Never let an unidentified or duplicate result claim another worker's prompt.
  return lanes.concat(unmatched);
}

function workflowLanes(
  mode: 'parallel' | 'chain',
  specs: readonly RawTaskArg[],
  nodes: readonly AsyncStatusNode[],
  reports: readonly AsyncChildResult[],
): WorkflowLane[] {
  const lanes: WorkflowLane[] = specs.map((spec) => ({spec}));
  for (const [i, node] of nodes.entries()) {
    // A projected ID can be a workflow key or a child run ID. A correlated report
    // disambiguates it; a known conflicting key must not match by agent name.
    const reportedKey = reports.find(
      (r) => r.workflowKey && (r.runId === node.id || r.workflowKey === node.id),
    )?.workflowKey;
    const named = lanes.filter(
      (lane) =>
        !lane.node &&
        lane.spec?.agent === node.agent &&
        (!reportedKey || !lane.spec?.key || lane.spec.key === reportedKey),
    );
    const positional = lanes[i];
    const slot =
      lanes.find((lane, idx) => !lane.node && slotKey(mode, lane, idx, reportedKey || node.id)) ??
      (named.length === 1 ? named[0] : undefined) ??
      (positional &&
      !positional.node &&
      !positional.spec?.key &&
      (!node.agent || positional.spec?.agent === node.agent)
        ? positional
        : undefined);
    if (slot) slot.node = node;
    else lanes.push({node});
  }
  const unresolved: AsyncChildResult[] = [];
  for (const report of reports) {
    // Step IDs and workflow keys are local to this root. A receipt may list only
    // some workers or list them out of order; preserve the declared lane order.
    const keyFits = (lane: WorkflowLane) =>
      !lane.spec?.key || !report.workflowKey || lane.spec.key === report.workflowKey;
    const byKey = lanes.find(
      (lane, i) =>
        !lane.report &&
        keyFits(lane) &&
        (lane.node?.id === report.runId ||
          (report.workflowKey &&
            (lane.node?.id === report.workflowKey || slotKey(mode, lane, i, report.workflowKey)))),
    );
    const byAgent = report.agent
      ? lanes.filter((lane) => (lane.spec?.agent || lane.node?.agent) === report.agent && keyFits(lane))
      : [];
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
    const candidates = lanes.filter(
      (lane) =>
        !lane.report &&
        !lane.spec?.key &&
        (!report.workflowKey || !lane.node || /^step:\d+$/.test(lane.node.id)) &&
        (lane.spec?.agent || lane.node?.agent || report.agent) === report.agent,
    );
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

  const mode: 'single' | 'parallel' | 'chain' =
    parsed?.mode ??
    (argChain.length > 0 || workflow === 'chain'
      ? 'chain'
      : argTasks.length > 0 || workflow
        ? 'parallel'
        : 'single');

  const aliases = parsed?.asyncId && parsed.asyncId !== tool.id ? ['subagents:' + parsed.asyncId] : undefined;
  if (mode !== 'single') {
    const specs = mode === 'chain' ? argChain : argTasks;
    const rawResults = parsed?.results ?? [];
    const launch = Boolean(parsed?.asyncId && !rawResults.length);
    const root = asyncById.get(parsed?.asyncId || tool.id);
    const notice = launch ? tool.asyncResult : undefined;
    const toolStatus = mapToolStatus(tool.status);
    const toolFailed = toolStatus === 'failed' || toolStatus === 'stopped';
    const rootStatus = notice
      ? mapAsyncState(notice.status, 'unreported')
      : !launch
        ? undefined
        : toolFailed
          ? toolStatus
          : mapAsyncState(root?.state, toolStatus === 'done' ? 'running' : toolStatus);
    const children = root?.children?.filter((node) => node.kind !== 'host-step') ?? [];
    const lanes: WorkflowLane[] = launch
      ? workflowLanes(mode, specs, children, notice?.childRuns ?? [])
      : syncWorkflowLanes(mode, specs, children, rawResults, tool.name === 'orchestrate_agents');
    if (!lanes.length && !launch && !parsed?.isWorkflow) return undefined;
    const agents: SubagentAgent[] = [];
    const buckets = new Map<string, SubagentAgent[]>();
    const syncEnded = !launch && !isActive(toolStatus);
    const summaryOnly = syncEnded && !rawResults.length;
    const rootEnded = syncEnded || (rootStatus !== undefined && !isActive(rootStatus));
    for (const [i, {spec, node, report, raw}] of lanes.entries()) {
      let agent: SubagentAgent;
      if (raw) {
        agent = buildAgentFromResult(tool, raw, i, spec?.agent, spec?.label, spec?.task);
        const widget = agent.runId ? workerNode(agent.runId, root, asyncById) : undefined;
        if (widget) agent = applyAsyncOverlay(agent, widget, true);
      } else {
        const defaultStatus = mode === 'chain' && i > 0 ? 'pending' : toolStatus;
        const observed = node && mapAsyncState(node.state);
        // Only per-child evidence may settle a worker. A failed workflow is not N failed workers.
        const status = report
          ? mapAsyncState(report.status, 'unreported')
          : rootEnded && (!observed || isActive(observed))
            ? 'unreported'
            : (observed ?? (launch ? 'pending' : defaultStatus));
        agent = {
          id: `${tool.id}:${i}`,
          toolId: tool.id,
          runId: report?.runId === 'unavailable' ? report.workflowKey : report?.runId || node?.id,
          name:
            cleanDisplayName(
              spec?.agent || report?.agent || asString(node?.agent),
              spec?.label || node?.label,
            ) ||
            (!spec && !node && report
              ? tr('未归属回执', 'Unassigned receipt')
              : `${mode === 'chain' ? 'step' : 'agent'}-${i + 1}`),
          task: cleanText(spec?.task || '').trim(),
          status,
          startedAt: status === 'running' ? tool.startedAt : undefined,
          activities: [],
          output: '',
          ...(mode === 'chain' ? {step: i + 1} : {}),
        };
        // A matching final widget preview is child-specific; the workflow notice body is not.
        if (
          node &&
          status !== 'unreported' &&
          (!report || mapAsyncState(node.state, 'unreported') === status)
        ) {
          agent = applyAsyncOverlay(agent, node, false);
        }
      }
      agents.push(agent);
      const phase = oneLine(asString(raw?.phase)) || spec?.phase || 'Parallel';
      const bucket = buckets.get(phase) ?? [];
      bucket.push(agent);
      buckets.set(phase, bucket);
    }
    const aggregate = aggregateStatus(
      agents.map((a) => a.status),
      toolStatus,
    );
    const status = rootStatus ?? (toolFailed || summaryOnly ? toolStatus : aggregate);
    const phases =
      mode === 'chain'
        ? agents.map((agent, i) => ({
            id: `${tool.id}:phase:${i}`,
            index: i + 1,
            title: lanes[i]?.spec?.phase || agent.name,
            status: agent.status,
            agents: [agent],
          }))
        : [...buckets.entries()].map(([title, list], i) => ({
            id: `${tool.id}:phase:${i}`,
            index: i + 1,
            title: title === 'Parallel' ? parsed?.title || title : title,
            status: buckets.size === 1 ? status : aggregateStatus(list.map((a) => a.status)),
            agents: list,
          }));
    const names = agents
      .slice(0, 4)
      .map((a) => a.name)
      .join(', ');
    const output = notice?.output ?? (summaryOnly || (launch && toolFailed) ? tool.output : '');
    return {
      id: 'subagents:' + tool.id,
      aliases,
      title:
        mode === 'chain'
          ? parsed?.title || 'Subagent Chain'
          : parsed?.title && parsed.title.toLowerCase() !== 'parallel'
            ? parsed.title
            : 'Subagents',
      subtitle:
        mode === 'chain'
          ? oneLine(agents[0]?.task || parsed?.title || '')
          : agents.length > 4
            ? `${names} +${agents.length - 4}`
            : names,
      mode,
      status,
      startedAt: launch ? (root?.startedAt ?? tool.startedAt) : tool.startedAt,
      durationMs: launch
        ? (notice?.durationMs ??
          (!isActive(status) && root && mapAsyncState(root.state) === status
            ? nodeDuration(root)
            : undefined))
        : tool.duration,
      ...(output ? {output: cleanText(output).trim()} : {}),
      phases,
      agents,
      toolIds: [tool.id],
      anchor,
    };
  }

  // Single subagent tool with rich details, asyncId, or nested child tools
  if (
    includePlainSingle ||
    parsed?.results.length === 1 ||
    parsed?.asyncId ||
    asyncById.get(tool.id)?.children?.length === 1 ||
    (childrenByParent.get(tool.id)?.length ?? 0) > 0
  ) {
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
      phases: [
        {
          id: `${tool.id}:phase:0`,
          index: 1,
          title: agent.name,
          status: agent.status,
          agents: [agent],
        },
      ],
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

function buildRunFromOrphanAsyncNodes(
  nodes: readonly AsyncStatusNode[],
  anchor: number,
): SubagentRun | undefined {
  if (!nodes.length) return undefined;
  const agents: SubagentAgent[] = [];
  const phases: SubagentPhase[] = [];
  const rootStatuses: SubagentStatus[] = [];

  for (const [idx, root] of nodes.entries()) {
    if (root.children?.length || root.kind === 'workflow') {
      const workers = root.children?.filter((child) => child.kind !== 'host-step') ?? [];
      const phaseAgents: SubagentAgent[] = workers.map((child, cIdx) => {
        const status = mapAsyncState(child.state, 'running');
        const activities: SubagentActivity[] = child.activity?.currentTool
          ? [
              {
                kind: 'tool',
                label: oneLine(child.activity.currentTool),
                status: status === 'running' ? 'running' : 'done',
              },
            ]
          : [];
        const durationMs =
          child.endedAt && child.startedAt ? Math.max(0, child.endedAt - child.startedAt) : undefined;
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
      const status = mapAsyncState(root.state, aggregateStatus(phaseAgents.map((a) => a.status)));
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
        ? [
            {
              kind: 'tool',
              label: oneLine(root.activity.currentTool),
              status: status === 'running' ? 'running' : 'done',
            },
          ]
        : [];
      const durationMs =
        root.endedAt && root.startedAt ? Math.max(0, root.endedAt - root.startedAt) : undefined;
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
  const startedAt = agents.reduce<number | undefined>(
    (min, a) =>
      a.startedAt === undefined ? min : min === undefined ? a.startedAt : Math.min(min, a.startedAt),
    undefined,
  );
  const finalPhases: SubagentPhase[] =
    phases.length > 0 ? phases : [{id: 'async-phase:0', index: 1, title: 'Background', status, agents}];
  const names = agents
    .map((a) => a.name)
    .slice(0, 4)
    .join(', ');
  return {
    id: 'subagents:async:' + nodes.map((n) => n.id).join(','),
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
  items: readonly Item[],
  asyncSnapshot?: AsyncStatusSnapshot,
  lastToolIdx = items.findLastIndex((item) => item.kind === 'tool'),
  grouping: 'panel' | 'delegation' = 'panel',
): SubagentIndex {
  const hasAsyncRuns = Boolean(asyncSnapshot?.runs?.length);
  if (lastToolIdx < 0 && !hasAsyncRuns) return EMPTY_SUBAGENT_INDEX;

  for (let s = subagentIndexCache.length - 1; s >= 0; s--) {
    const slot = subagentIndexCache[s]!;
    if (
      slot.grouping !== grouping ||
      slot.asyncSnapshot !== asyncSnapshot ||
      slot.lastToolIdx !== lastToolIdx
    )
      continue;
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
        const isMulti =
          parsed?.mode === 'parallel' ||
          parsed?.mode === 'chain' ||
          parsed?.isWorkflow ||
          tasks.length > 0 ||
          chain.length > 0 ||
          Boolean(workflow);
        if (isMulti) {
          const run = buildRunFromSingleMultiTool(entry.tool, entry.index, childrenByParent, asyncById);
          if (run) registerRun(run);
        } else {
          singleTools.push(entry);
        }
      }

      if (singleTools.length >= 2) {
        const agents = singleTools.map(({tool}, idx) =>
          buildAgentFromTool(tool, childrenByParent, asyncById, idx),
        );
        const startedAt = agents.reduce<number | undefined>(
          (min, a) =>
            a.startedAt === undefined ? min : min === undefined ? a.startedAt : Math.min(min, a.startedAt),
          undefined,
        );
        const allDone = agents.every((a) => a.status !== 'running' && a.status !== 'pending');
        const maxDuration = allDone
          ? agents.reduce<number | undefined>(
              (max, a) =>
                a.durationMs === undefined
                  ? max
                  : max === undefined
                    ? a.durationMs
                    : Math.max(max, a.durationMs),
              undefined,
            )
          : undefined;
        const status = aggregateStatus(agents.map((a) => a.status));
        const names = agents
          .map((a) => a.name)
          .slice(0, 4)
          .join(', ');
        registerRun({
          id: 'subagents:' + singleTools[0]!.tool.id,
          title: 'Subagents',
          subtitle: agents.length > 4 ? `${names} +${agents.length - 4}` : names,
          mode: 'parallel',
          status,
          startedAt,
          durationMs: maxDuration,
          phases: [
            {
              id: singleTools[0]!.tool.id + ':phase:0',
              index: 1,
              title: 'Parallel',
              status,
              agents,
            },
          ],
          agents,
          toolIds: singleTools.map((s) => s.tool.id),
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
    const orphans = asyncSnapshot!.runs.filter((node) => {
      if (matchedNodes.has(node)) return false;
      const children = node.children?.filter((child) => child.kind !== 'host-step');
      return !children?.length || !children.every((child) => matchedNodes.has(child));
    });
    const groups = grouping === 'delegation' ? orphans.map((root) => [root]) : [orphans];
    for (const group of groups) {
      const orphanRun = buildRunFromOrphanAsyncNodes(group, Math.max(0, items.length - 1));
      if (!orphanRun) continue;
      // The orchestrator uses the tool call ID as its widget root ID.
      if (grouping === 'delegation') orphanRun.id = 'subagents:' + group[0]!.id;
      hasOrphan = true;
      runs.push(orphanRun);
    }
  }

  const result: SubagentIndex =
    !runs.length && !nestedToolIds.size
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
  return runs.find((run) => run.id === id) ?? runs.find((run) => run.aliases?.includes(id));
}

export function isMultiAgentRun(run: SubagentRun): boolean {
  return run.agents.length >= 2 || run.phases.length >= 2;
}

export function isOrchestratedPanelRun(run: SubagentRun): boolean {
  return (
    Boolean(run.output) ||
    isMultiAgentRun(run) ||
    run.agents.some((a) => /^(?:claude|codex|pi|peer)(?:\s|$|·)/i.test(a.name))
  );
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
  const total: SubagentUsageSummary = {
    runs: 0,
    agents: 0,
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cost: 0,
  };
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
