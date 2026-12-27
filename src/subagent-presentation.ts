import {tr} from './locale.js';
import type {SubagentAgent, SubagentRun, SubagentStatus} from './subagents.js';
import {cleanText, formatDuration, oneLine, redactError, shortTokens} from './text.js';

export function workflowResult(run: SubagentRun): SubagentAgent | undefined {
  if (!run.output) return undefined;
  // Reuse the detail viewer without adding a synthetic worker to the run.
  return {
    id: run.id + ':result',
    toolId: run.toolIds[0] ?? run.id,
    name: tr('工作流结果', 'Workflow result'),
    task: '',
    status: run.status,
    durationMs: run.durationMs,
    activities: [],
    output: run.output,
  };
}

export function workflowPreview(run: SubagentRun): string {
  return redactError(oneLine(run.output ?? ''));
}

export const agentStatusLabels = {
  pending: tr('等待', 'Queued'),
  running: tr('运行中', 'Running'),
  done: tr('完成', 'Done'),
  failed: tr('失败', 'Failed'),
  stopped: tr('停止', 'Stopped'),
  unreported: tr('未报告', 'Unreported'),
  paused: tr('已暂停', 'Paused'),
  delivered: tr('已投递', 'Delivered'),
} satisfies Record<SubagentStatus, string>;

export function runCounts(run: SubagentRun): Record<SubagentStatus | 'total', number> {
  const counts = {
    total: run.agents.length,
    done: 0,
    delivered: 0,
    running: 0,
    pending: 0,
    failed: 0,
    stopped: 0,
    paused: 0,
    unreported: 0,
  };
  for (const agent of run.agents) {
    counts[agent.status]++;
  }
  return counts;
}

export function formatRunSummary(run: SubagentRun): string {
  const {total, done, delivered, running, pending, failed, stopped, unreported} = runCounts(run);
  const finished = done + failed + stopped;
  const label =
    run.mode === 'chain'
      ? tr('子代理流水线', 'Agent pipeline')
      : total > 1
        ? tr('并行子代理', 'Parallel agents')
        : tr(`子代理 ${run.agents[0]?.name ?? ''}`, `Agent ${run.agents[0]?.name ?? ''}`).trim();
  if (!total) return tr('工作流', 'Workflow') + ' · ' + agentStatusLabels[run.status];
  if (run.status === 'paused') return tr(`${label} · 已暂停`, `${label} · Paused`);
  if (run.status === 'unreported') return tr(`${label} · 未报告`, `${label} · Unreported`);
  if ((run.status === 'running' || run.status === 'pending') && !running && !pending) {
    return [
      label,
      run.status === 'pending' ? tr('等待中', 'Waiting') : tr('运行中', 'Running'),
      failed ? tr(`${failed} 失败`, `${failed} failed`) : '',
      unreported ? tr(`${unreported} 未报告`, `${unreported} unreported`) : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (unreported || (run.status === 'failed' && !failed) || (run.status === 'stopped' && !stopped)) {
    const summary =
      run.status === 'failed'
        ? tr('失败', 'Failed')
        : run.status === 'stopped'
          ? tr('已停止', 'Stopped')
          : run.status === 'done'
            ? tr('完成', 'Done')
            : tr('处理中', 'In progress');
    return [label, summary, unreported ? tr(`${unreported} 未报告`, `${unreported} unreported`) : '']
      .filter(Boolean)
      .join(' · ');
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
    return tr(
      `${label} · ${done}/${total} 完成 · ${failed} 失败`,
      `${label} · ${done}/${total} done · ${failed} failed`,
    );
  }
  if (stopped > 0) {
    return tr(
      `${label} · ${done}/${total} 完成 · ${stopped} 已停止`,
      `${label} · ${done}/${total} done · ${stopped} stopped`,
    );
  }
  const names = run.agents
    .map((a) => a.name)
    .slice(0, 3)
    .join(', ');
  const suffix = run.agents.length > 3 ? `${names} +${run.agents.length - 3}` : names;
  return suffix
    ? tr(`${label} · ${done}/${total} 完成 (${suffix})`, `${label} · ${done}/${total} done (${suffix})`)
    : tr(`${label} · ${done}/${total} 完成`, `${label} · ${done}/${total} done`);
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
  const lines: Array<{
    label: string;
    tone?: 'text' | 'secondary' | 'muted' | 'success' | 'error' | 'warning';
  }> = [];
  const statusLabel =
    agent.status === 'done'
      ? tr('✓ 完成', '✓ Done')
      : agent.status === 'delivered'
        ? tr('↗ 已投递', '↗ Delivered')
        : agent.status === 'running'
          ? tr('● 运行中', '● Running')
          : agent.status === 'pending'
            ? tr('○ 等待中', '○ Waiting')
            : agent.status === 'failed'
              ? tr('✗ 失败', '✗ Failed')
              : agent.status === 'paused'
                ? tr('Ⅱ 已暂停', 'Ⅱ Paused')
                : agent.status === 'unreported'
                  ? tr('○ 未报告', '○ Unreported')
                  : tr('■ 已停止', '■ Stopped');
  const statusTone =
    agent.status === 'done'
      ? 'success'
      : agent.status === 'failed'
        ? 'error'
        : agent.status === 'running'
          ? 'warning'
          : 'muted';
  const meta = [
    statusLabel,
    agent.durationMs ? formatDuration(agent.durationMs) : '',
    formatAgentUsage(agent),
  ]
    .filter(Boolean)
    .join('  ·  ');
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
      label:
        agent.status === 'running'
          ? tr('(运行中，暂无输出…)', '(running…)')
          : agent.status === 'pending'
            ? tr('(等待启动…)', '(waiting…)')
            : tr('(暂无输出)', '(no output)'),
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
