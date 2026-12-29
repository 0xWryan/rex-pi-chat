import type {Choice} from './panels.js';
import {sessionGroup, type Session} from './sessions.js';
import {runCounts, type SubagentRun, type SubagentAgent} from './subagents.js';
import {agentStatusLabels, workflowPreview, workflowResult} from './subagent-presentation.js';
import {toolArguments, type Item, type ToolItem} from './transcript.js';
import {cleanText, clip, formatDuration, oneLine, redactError} from './text.js';
import {tr} from './locale.js';

export const sessionTabs = [
  tr('最近', 'Recent'),
  tr('置顶', 'Pinned'),
  tr('分叉', 'Forks'),
  tr('归档', 'Archived'),
];
export const diffTabs = ['All', 'Unstaged', 'Staged', 'Untracked'];
export const diffLabels = [
  tr('全部', 'All'),
  tr('未暂存', 'Unstaged'),
  tr('已暂存', 'Staged'),
  tr('未跟踪', 'Untracked'),
];
export const toolTabs = [
  tr('全部', 'All'),
  tr('运行中', 'Active'),
  tr('失败', 'Failed'),
  tr('已完成', 'Done'),
];

export function tabs(labels: string[], active: number, width: number) {
  const full = labels.map((l, i) => (i === active ? '[' + l + ']' : l)).join(' · ');
  return 'Tab  ' + (width >= 55 ? full : active + 1 + '/' + labels.length + '  ' + labels[active]);
}

export function sessionRows(
  sessions: Session[],
  current: string | undefined,
  tab: number,
  choose: (s: Session) => void,
): Choice[] {
  const byPath = new Map(sessions.map((s) => [s.path, s.title]));
  const list = sessions.filter((s) =>
    tab === 3 ? s.archived : !s.archived && (tab === 1 ? s.pinned : tab === 2 ? s.parent : true),
  );
  const now = new Date();
  const rank = (s: Session) => (tab === 3 ? 0 : s.id === current ? 0 : s.pinned ? 1 : 2);
  return list
    .sort((a, b) => b.modified - a.modified || rank(a) - rank(b))
    .map((s) => {
      const parentTitle = s.parent ? byPath.get(s.parent) : undefined;
      const seconds = Math.max(0, Math.floor((+now - s.modified) / 1000));
      const age =
        seconds < 60
          ? tr('刚刚', 'now')
          : seconds < 3600
            ? Math.floor(seconds / 60) + 'm'
            : seconds < 86400
              ? Math.floor(seconds / 3600) + 'h'
              : Math.floor(seconds / 86400) + 'd';
      return {
        session: s,
        label: s.title,
        detail: age,
        active: s.id === current,
        search: [s.firstPrompt, s.preview, parentTitle, s.id].join(' '),
        group: sessionGroup(s.modified, now),
        action: () => choose(s),
      };
    });
}

const statusLabels = {
  waiting: tr('等待', 'Waiting'),
  ...agentStatusLabels,
  incomplete: tr('未完成', 'Incomplete'),
};
function elapsed(ms?: number) {
  return ms === undefined ? '' : ' · ' + formatDuration(ms);
}
export function toolText(t: ToolItem) {
  const args = toolArguments(t.args);
  return {
    args: redactError(cleanText(args.detail || args.summary || '')),
    output: redactError(cleanText(t.output.trimEnd())),
  };
}
export function toolDetail(t: ToolItem, now = Date.now()) {
  const {args, output} = toolText(t);
  const active = t.status === 'running' || t.status === 'waiting';
  const duration = t.duration ?? (active && t.startedAt ? Math.max(0, now - t.startedAt) : undefined);
  return [
    t.name + ' · ' + statusLabels[t.status] + elapsed(duration),
    args,
    '',
    t.status === 'failed' ? tr('错误详情', 'Error details') : tr('执行结果', 'Result'),
    output || '—',
  ]
    .join('\n')
    .split('\n');
}
export function toolRows(items: Item[], tab: number, now = Date.now()): Choice[] {
  const rows: Choice[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const t = items[i];
    if (t?.kind !== 'tool') continue;
    const active = t.status === 'running' || t.status === 'waiting';
    if ((tab === 1 && !active) || (tab === 2 && t.status !== 'failed') || (tab === 3 && t.status !== 'done'))
      continue;
    const summary = redactError(oneLine(toolArguments(t.args).summary || ''));
    const failed = t.status === 'failed';
    const timing = elapsed(
      t.duration ?? (active && t.startedAt ? Math.max(0, now - t.startedAt) : undefined),
    );
    const title = oneLine(t.name) + (summary ? '  ' + summary : '');
    const output = redactError(cleanText(t.output.slice(0, 1600)))
      .trimEnd()
      .split('\n');
    const truncated = t.output.length > 1600 || output.length > 16;
    rows.push({
      label: title,
      detail: statusLabels[t.status] + timing,
      tone: failed ? 'error' : active ? 'accent' : undefined,
      search: t.status,
      preview: [
        statusLabels[t.status] + timing,
        title,
        '',
        ...output.slice(0, 16),
        ...(truncated
          ? [tr('… 预览已截断 · Enter 查看详情', '… Preview truncated · Enter for details')]
          : []),
      ],
      toolItem: t,
    });
  }
  return rows;
}

function latestActivity(agent: SubagentAgent) {
  const text = agent.error || agent.output || agent.activities.at(-1)?.label || agent.task;
  return clip(redactError(oneLine(text)), 44);
}

export function rowIdentity(row?: Choice) {
  return (
    row?.session?.id ??
    row?.collabRunId ??
    row?.collabAgent?.id ??
    row?.toolItem?.id ??
    row?.diffFile?.path ??
    (row?.queueItemId !== undefined ? 'queue:' + row.queueItemId : undefined) ??
    (row?.jobId !== undefined ? 'job:' + row.jobId : undefined) ??
    (row?.logLineId !== undefined ? 'log:' + row.logLineId : undefined) ??
    row?.label
  );
}

export function resolveRowIndex(rows: readonly Choice[], fallback: number, id: string) {
  if (rowIdentity(rows[fallback]) === id) return fallback;
  const index = rows.findIndex((row) => rowIdentity(row) === id);
  if (index >= 0) return index;
  const aliasIndex = rows.findIndex((row) => row.collabRunAliases?.includes(id));
  return aliasIndex < 0 ? fallback : aliasIndex;
}

function taskTitle(run: SubagentRun) {
  const request = oneLine(run.request ?? '').replace(/^(?:@(?:pi|codex|claude)(?:\s+|$))+/iu, '');
  return redactError(request || oneLine(run.agents[0]?.task ?? '') || run.title);
}

function progressLabel(run: SubagentRun) {
  const counts = runCounts(run);
  const settled = counts.done + counts.failed + counts.stopped;
  if ((run.status === 'running' || run.status === 'pending') && (counts.running || counts.pending))
    return [
      `${settled}/${counts.total}`,
      counts.failed && statusLabels.failed,
      counts.delivered && statusLabels.delivered,
    ]
      .filter(Boolean)
      .join(' · ');
  const missing =
    counts.unreported && run.status !== 'unreported'
      ? ' · ' + counts.unreported + ' ' + statusLabels.unreported
      : '';
  return statusLabels[run.status] + missing + elapsed(run.durationMs);
}

export function collaborationRows(runs: readonly SubagentRun[]): Choice[] {
  const active: Choice[] = [];
  const history: Choice[] = [];
  const titles = runs.map(taskTitle);
  const totals = new Map<string, number>();
  const ordinals = titles.map((title) => {
    const ordinal = (totals.get(title) ?? 0) + 1;
    totals.set(title, ordinal);
    return ordinal;
  });
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    const live = run.status === 'running' || run.status === 'pending';
    const names = run.agents.map((a) => a.name).join(' · ');
    const title = titles[i]!;
    let label = title;
    if (totals.get(title)! > 1) {
      const goal = redactError(oneLine(run.agents[0]?.task ?? ''));
      label = `#${ordinals[i]} · ` + (goal && goal !== title ? goal + ' · ' : '') + title;
    }
    label = clip(label, 100);
    const progress = progressLabel(run);
    const summary = workflowPreview(run);
    const row: Choice = {
      collabRunId: run.id,
      collabRunAliases: run.aliases,
      group: live ? tr('进行中', 'Active') : tr('历史任务', 'History'),
      label,
      detail: progress,
      tone: run.status === 'failed' ? 'error' : live ? 'accent' : undefined,
      search: [
        names,
        run.status,
        redactError(oneLine(run.request ?? '')),
        ...run.agents.map((a) => redactError(oneLine(a.task))),
      ].join(' '),
      preview: [
        label,
        '',
        ...(run.output ? [summary.slice(0, 600) + (summary.length > 600 ? '…' : ''), ''] : []),
        ...run.agents.flatMap((a) => [a.name + ' · ' + statusLabels[a.status], latestActivity(a), '']),
      ],
    };
    (live ? active : history).push(row);
  }
  return [...active, ...history];
}

export function collaborationDetail(run: SubagentRun): string {
  return progressLabel(run) + ' · ' + redactError(oneLine(run.request || taskTitle(run)));
}

export function agentRows(run: SubagentRun): Choice[] {
  const result = workflowResult(run);
  const rows = result ? [...run.agents, result] : run.agents;
  return rows.map((agent: SubagentAgent) => {
    const state = statusLabels[agent.status] + elapsed(agent.durationMs);
    const task = redactError(oneLine(agent.task));
    const full = redactError(oneLine(agent.error || agent.output));
    const output = (full.length > 600 ? '… ' : '') + full.slice(-600);
    return {
      collabAgent: agent,
      label: agent.name + (task ? ' · ' + task : ''),
      detail: state,
      tone: agent.status === 'failed' ? 'error' : agent.status === 'running' ? 'accent' : undefined,
      preview: [
        agent.name + ' · ' + state,
        ...(agent.model ? [agent.model] : []),
        task,
        '',
        ...(output ? [output] : agent.activities.slice(-3).map((act) => redactError(oneLine(act.label)))),
      ],
    };
  });
}

export function promptRows(history: readonly string[], insert: (text: string) => void): Choice[] {
  return Array.from(new Set([...history].reverse()))
    .filter(Boolean)
    .map((text) => ({
      label: oneLine(text),
      preview: text
        .split('\n', 25)
        .map((line, i) => (i === 24 ? tr('… 预览已截断', '… Preview truncated') : line)),
      action: () => insert(text),
    }));
}
