import {tr} from './locale.js';
import {Box, Text} from 'ink';
import {memo} from 'react';

import {HitBox} from './pointer.js';
import {agentStatusLabels, workflowPreview, workflowResult} from './subagent-presentation.js';
import {Spinner, useElapsedDuration} from './spinner.js';
import {
  formatAgentUsage,
  runCounts,
  type SubagentAgent,
  type SubagentPhase,
  type SubagentRun,
  type SubagentStatus,
} from './subagents.js';
import {clip, oneLine, redactError, shortTokens, widthOf} from './text.js';
import {color, SPINNER_FRAMES} from './theme.js';
import {Action, Between, Cut, Row} from './views.js';

export type SubagentPanelColumn = 'left' | 'right';

export type SubagentPanelProps = {
  run: SubagentRun;
  runIndex: number;
  runCount: number;
  width: number;
  maxHeight: number;
  focused: boolean;
  column: SubagentPanelColumn;
  selectedPhase: number;
  selectedAgent: number;
  busy: boolean;
  pendingSupervisorRunIds?: ReadonlySet<string>;
  theme?: typeof color;
  onFocus: () => void;
  onClose: () => void;
  onSelectPhase: (index: number) => void;
  onSelectAgent: (index: number) => void;
  onInspectAgent: (agent: SubagentAgent) => void;
  onPrevRun?: () => void;
  onNextRun?: () => void;
};

const Elapsed = memo(function Elapsed({
  startedAt,
  durationMs,
  running,
  tone = color.muted,
}: {
  startedAt?: number;
  durationMs?: number;
  running: boolean;
  tone?: string;
}) {
  const label = useElapsedDuration(startedAt, durationMs, running);
  if (!label) return null;
  return <Text color={tone}>{label}</Text>;
});

function statusSymbol(status: SubagentStatus): {glyph: string; tone: string} {
  switch (status) {
    case 'done':
      return {glyph: '✓', tone: color.success};
    case 'delivered':
      return {glyph: '↗', tone: color.secondary};
    case 'failed':
      return {glyph: '✗', tone: color.error};
    case 'running':
      return {glyph: SPINNER_FRAMES[0], tone: color.codeKeyword};
    case 'pending':
    case 'unreported':
      return {glyph: '○', tone: color.faint};
    case 'paused':
      return {glyph: 'Ⅱ', tone: color.warning};
    case 'stopped':
      return {glyph: '■', tone: color.warning};
  }
}

const StatusIcon = memo(function StatusIcon({status}: {status: SubagentStatus}) {
  if (status === 'running') {
    return <Spinner tone={color.codeKeyword} />;
  }
  const {glyph, tone} = statusSymbol(status);
  return <Text color={tone}>{glyph}</Text>;
});

export function subagentPanelLayout(run: SubagentRun, width: number, maxHeight: number) {
  const multiPhase = run.phases.length > 1;
  const twoCol = width >= 66;
  const innerWidth = Math.max(10, width - 4);
  const leftWidth = twoCol
    ? Math.max(18, Math.min(multiPhase ? 28 : 30, Math.floor(innerWidth * (multiPhase ? 0.34 : 0.36))))
    : innerWidth;
  const rightWidth = twoCol ? Math.max(12, innerWidth - leftWidth - 3) : 0;

  // Content rows inside the frame:
  // top(1) + header(1) + optional subtitle(1) + spacer(1) + body(bodyRows >= 2) + divider(1) + hints(1) + bottom(1)
  // Minimum without subtitle = 8 rows; minimum with subtitle = 9 rows.
  const hasSubtitle = Boolean(run.subtitle) && maxHeight >= 9;
  const chromeRows = 2 + 1 + (hasSubtitle ? 1 : 0) + 1 + 2;
  const maxBodyRows = Math.max(2, maxHeight - chromeRows);
  const naturalBodyRows = multiPhase
    ? Math.max(run.phases.length + 1, Math.max(...run.phases.map((p) => p.agents.length)) + 1, 3)
    : Math.max(run.agents.length + 1, twoCol ? 5 : 3);
  const bodyRows = Math.min(maxBodyRows, Math.min(7, naturalBodyRows));
  const totalHeight = chromeRows + bodyRows;

  return {multiPhase, twoCol, innerWidth, leftWidth, rightWidth, hasSubtitle, bodyRows, totalHeight};
}

function visibleWindow<T>(
  items: readonly T[],
  selected: number,
  capacity: number,
): {start: number; slice: T[]} {
  if (items.length <= capacity) return {start: 0, slice: [...items]};
  const safe = Math.max(0, Math.min(selected, items.length - 1));
  const start = Math.max(0, Math.min(safe - Math.floor(capacity / 2), items.length - capacity));
  return {start, slice: items.slice(start, start + capacity)};
}

function phaseProgress(phase: SubagentPhase): string {
  if (phase.agents.length <= 1) return '';
  const done = phase.agents.filter(
    (a) => a.status === 'done' || a.status === 'failed' || a.status === 'stopped',
  ).length;
  return `${done}/${phase.agents.length}`;
}

function agentPreviewLines(
  agent: SubagentAgent | undefined,
  width: number,
  maxLines: number,
): Array<{text: string; tone: string; bold?: boolean}> {
  if (!agent)
    return [
      {text: tr('选择一个子代理查看实时进度', 'Select an agent to follow progress'), tone: color.muted},
    ];
  const lines: Array<{text: string; tone: string; bold?: boolean}> = [];

  if (agent.task && lines.length < maxLines) {
    lines.push({
      text: clip(tr('任务  ', 'Task  ') + redactError(oneLine(agent.task)), width),
      tone: color.secondary,
    });
  }

  if (agent.error && lines.length < maxLines) {
    lines.push({
      text: clip(tr('错误  ', 'Error  ') + redactError(oneLine(agent.error)), width),
      tone: color.error,
    });
  }

  const remainingForSteps = Math.max(0, maxLines - lines.length - (agent.output ? 1 : 0));
  if (agent.activities.length > 0 && remainingForSteps > 0) {
    const recent = agent.activities.slice(-remainingForSteps);
    for (const act of recent) {
      const icon = act.status === 'failed' ? '✗' : act.status === 'running' ? '●' : '→';
      const tone =
        act.status === 'failed' ? color.error : act.status === 'running' ? color.warning : color.muted;
      lines.push({text: clip(`${icon} ${redactError(act.label)}`, width), tone});
    }
  }

  if (lines.length < maxLines) {
    if (agent.output) {
      const lastNonEmpty =
        agent.output
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .at(-1) ?? '';
      if (lastNonEmpty) {
        lines.push({
          text: clip(tr('输出  ', 'Output  ') + redactError(oneLine(lastNonEmpty)), width),
          tone: color.text,
        });
      }
    } else if (agent.activities.length === 0) {
      const fallback =
        agent.status === 'running'
          ? tr('正在执行中…', 'Running…')
          : agent.status === 'pending'
            ? tr('等待调度…', 'Waiting…')
            : agent.status === 'stopped'
              ? tr('已停止', 'Stopped')
              : tr('暂无输出', 'No output');
      lines.push({text: clip(fallback, width), tone: color.muted});
    }
  }

  return lines.slice(0, maxLines);
}

export const SubagentPanel = memo(function SubagentPanel({
  run,
  runIndex,
  runCount,
  width,
  maxHeight,
  focused,
  column,
  selectedPhase,
  selectedAgent,
  busy,
  pendingSupervisorRunIds,
  onFocus,
  onClose,
  onSelectPhase,
  onSelectAgent,
  onInspectAgent,
  onPrevRun,
  onNextRun,
}: SubagentPanelProps) {
  const metrics = subagentPanelLayout(run, width, maxHeight);
  if (maxHeight < 8 || width < 28) return null;

  const {multiPhase, twoCol, innerWidth, leftWidth, rightWidth, hasSubtitle, bodyRows} = metrics;
  const borderColor = focused ? color.borderActive : color.border;
  const counts = runCounts(run);
  const result = workflowResult(run);
  const finished = counts.done + counts.failed + counts.stopped;
  const isRunning = run.status === 'running' || run.status === 'pending';

  const safePhaseIdx = Math.max(0, Math.min(selectedPhase, Math.max(0, run.phases.length - 1)));
  const activePhase = run.phases[safePhaseIdx] ?? run.phases[0];
  const visibleAgents = multiPhase ? (activePhase?.agents ?? []) : run.agents;
  const safeAgentIdx = Math.max(0, Math.min(selectedAgent, Math.max(0, visibleAgents.length - 1)));
  const currentAgent = visibleAgents[safeAgentIdx];

  // Top frame border with embedded title & controls (matching Grok & rex-pi-chat DialogPanel)
  // Exact cells: "╭─ "(3) + title + " "(1) + fill + [nav: " ‹ › ─"(6)] + " "(1) + "[×]"(3) + " ─╮"(3)
  const titleText = runCount > 1 ? `Subagent Runs (${runIndex + 1}/${runCount})` : 'Subagent Runs';
  const navControls = runCount > 1 && width >= 48;
  const fixedCells = 11 + (navControls ? 6 : 0);
  const maxTitleWidth = Math.max(4, width - fixedCells);
  const clippedTitle = clip(titleText, maxTitleWidth);
  const topFill = Math.max(0, width - fixedCells - widthOf(clippedTitle));

  // Run summary header right side: "1/2 agents · ↑4.2k ↓1.1k · 22s"
  let totalIn = 0,
    totalOut = 0;
  for (const agent of run.agents) {
    totalIn += agent.inputTokens ?? 0;
    totalOut += agent.outputTokens ?? 0;
  }
  const tokenSummary =
    (totalIn > 0 || totalOut > 0) && width >= 66 ? `↑${shortTokens(totalIn)} ↓${shortTokens(totalOut)}` : '';
  const progressText = clip(
    [
      run.status === 'paused' || run.status === 'unreported' || !counts.total
        ? agentStatusLabels[run.status]
        : '',
      counts.total ? `${finished}/${counts.total} agents` : '',
      counts.unreported && run.status !== 'unreported'
        ? counts.unreported + ' ' + agentStatusLabels.unreported
        : '',
      counts.delivered ? tr(`${counts.delivered} 已投递`, `${counts.delivered} delivered`) : '',
      tokenSummary,
    ]
      .filter(Boolean)
      .join(' · '),
    Math.max(8, innerWidth - 12),
  );

  // Body list capacity (1 line reserved for column title)
  const listCapacity = Math.max(1, bodyRows - 1);

  const renderPhaseRow = (phase: SubagentPhase, absIndex: number, rowWidth: number) => {
    const selected = absIndex === safePhaseIdx;
    const isActiveCol = focused && column === 'left';
    const marker = selected ? '› ' : '  ';
    const progress = phaseProgress(phase);
    const rightMeta = progress ? ` ● ${progress}` : '';
    const titleBudget = Math.max(
      4,
      rowWidth - widthOf(marker) - widthOf(String(phase.index)) - 1 - widthOf(rightMeta),
    );
    const titleTone = selected ? color.accent : phase.status === 'pending' ? color.faint : color.secondary;
    const dotTone =
      phase.status === 'failed'
        ? color.error
        : phase.status === 'done'
          ? color.success
          : phase.status === 'running'
            ? color.codeKeyword
            : color.faint;
    return (
      <HitBox
        key={phase.id}
        width={rowWidth}
        height={1}
        flexShrink={0}
        overflow="hidden"
        backgroundColor={selected && isActiveCol ? color.selected : undefined}
        onPress={() => {
          onFocus();
          onSelectPhase(absIndex);
        }}
        aria-role="button"
        aria-label={phase.title}
      >
        <Between
          left={
            <Box>
              <Text color={selected ? color.accent : color.muted}>{marker}</Text>
              <Text color={selected ? color.codeKeyword : color.faint}>{phase.index} </Text>
              <Cut text={phase.title} width={titleBudget} tone={titleTone} bold={selected} />
            </Box>
          }
          right={
            progress ? (
              <Text color={dotTone}>
                {' '}
                ● <Text color={selected ? color.codeKeyword : color.muted}>{progress}</Text>
              </Text>
            ) : (
              <StatusIcon status={phase.status} />
            )
          }
        />
      </HitBox>
    );
  };

  const renderAgentRow = (agent: SubagentAgent, absIndex: number, rowWidth: number, colFocused: boolean) => {
    const selected = absIndex === safeAgentIdx;
    const needsDecision = Boolean(agent.runId && pendingSupervisorRunIds?.has(agent.runId));
    const marker = selected && (!multiPhase || colFocused) ? '› ' : '  ';
    const showDur =
      !needsDecision &&
      (agent.durationMs !== undefined || (agent.status === 'running' && agent.startedAt !== undefined));
    const durReserve = needsDecision ? 8 : showDur ? 7 : 0;
    const nameBudget = Math.max(4, rowWidth - 4 - durReserve);
    const taskInline = !twoCol && rowWidth >= 42 && agent.task ? '  ' + oneLine(agent.task) : '';
    const state =
      agent.status === 'unreported' || agent.status === 'paused'
        ? agentStatusLabels[agent.status] + ' · '
        : '';
    const label = state + redactError(agent.name + taskInline);
    return (
      <HitBox
        key={agent.id}
        width={rowWidth}
        height={1}
        flexShrink={0}
        overflow="hidden"
        backgroundColor={selected && colFocused ? color.selected : undefined}
        onPress={() => {
          onFocus();
          if (selected && (focused || !multiPhase)) onInspectAgent(agent);
          else onSelectAgent(absIndex);
        }}
        aria-role="button"
        aria-label={agent.name}
      >
        <Between
          left={
            <Box>
              <Text color={selected ? color.accent : color.muted}>{marker}</Text>
              {needsDecision ? (
                <Text color={color.warning} bold>
                  !
                </Text>
              ) : (
                <StatusIcon status={agent.status} />
              )}
              <Text> </Text>
              <Cut
                text={label}
                width={nameBudget}
                tone={
                  needsDecision
                    ? color.warning
                    : selected
                      ? color.accent
                      : agent.status === 'failed'
                        ? color.error
                        : color.text
                }
                bold={selected || needsDecision}
              />
            </Box>
          }
          right={
            needsDecision ? (
              <Box marginLeft={1}>
                <Text color={color.warning} bold>
                  {tr('待决策', 'Decision needed')}
                </Text>
              </Box>
            ) : showDur ? (
              <Box marginLeft={1}>
                <Elapsed
                  startedAt={agent.startedAt}
                  durationMs={agent.durationMs}
                  running={agent.status === 'running'}
                  tone={color.muted}
                />
              </Box>
            ) : undefined
          }
        />
      </HitBox>
    );
  };

  // Build left and right column rows
  let leftHeader = '';
  let leftNodes: React.ReactNode[] = [];
  let rightHeader = '';
  let rightNodes: React.ReactNode[] = [];

  if (multiPhase) {
    if (!twoCol && column === 'right') {
      leftHeader = `← ${activePhase?.title ?? 'Agents'} · ${visibleAgents.length} agent${visibleAgents.length === 1 ? '' : 's'}`;
      const agentWin = visibleWindow(visibleAgents, safeAgentIdx, listCapacity);
      leftNodes = agentWin.slice.map((agent, idx) =>
        renderAgentRow(agent, agentWin.start + idx, leftWidth, focused),
      );
    } else {
      leftHeader = twoCol ? 'Phases' : 'Phases  (→ agents)';
      const phaseWin = visibleWindow(run.phases, safePhaseIdx, listCapacity);
      leftNodes = phaseWin.slice.map((phase, idx) => renderPhaseRow(phase, phaseWin.start + idx, leftWidth));
      if (twoCol) {
        rightHeader = `${activePhase?.title ?? 'Agents'} · ${visibleAgents.length} agent${visibleAgents.length === 1 ? '' : 's'}`;
        const agentWin = visibleWindow(visibleAgents, safeAgentIdx, listCapacity);
        rightNodes = agentWin.slice.map((agent, idx) =>
          renderAgentRow(agent, agentWin.start + idx, rightWidth, focused && column === 'right'),
        );
      }
    }
  } else {
    leftHeader = counts.total
      ? `Agents · ${finished}/${counts.total}`
      : tr('暂无子代理报告', 'No worker reports');
    const agentWin = visibleWindow(visibleAgents, safeAgentIdx, listCapacity);
    leftNodes = agentWin.slice.map((agent, idx) =>
      renderAgentRow(agent, agentWin.start + idx, leftWidth, focused),
    );
    if (twoCol) {
      const usage = currentAgent ? formatAgentUsage(currentAgent) : '';
      rightHeader = currentAgent
        ? [currentAgent.name, usage || tr('实时详情', 'Live details')].join(' · ')
        : tr('实时详情', 'Live details');
      const preview = agentPreviewLines(currentAgent, rightWidth, listCapacity);
      rightNodes = preview.map((line, idx) => (
        <HitBox
          key={'preview:' + idx}
          width={rightWidth}
          height={1}
          flexShrink={0}
          overflow="hidden"
          onPress={() => {
            onFocus();
            if (currentAgent) onInspectAgent(currentAgent);
          }}
          aria-role="button"
          aria-label={tr('查看子代理完整输出', 'Agent output')}
        >
          <Cut text={line.text} width={rightWidth} tone={line.tone} bold={line.bold} />
        </HitBox>
      ));
    }
  }

  // Pad columns to exact bodyRows - 1 so vertical divider stays aligned
  while (leftNodes.length < listCapacity)
    leftNodes.push(<Row key={'lpad:' + leftNodes.length} width={leftWidth} />);
  if (twoCol) {
    while (rightNodes.length < listCapacity)
      rightNodes.push(<Row key={'rpad:' + rightNodes.length} width={rightWidth} />);
  }

  // Footer hints bar (Grok-style)
  const hint = focused
    ? multiPhase
      ? twoCol
        ? busy
          ? '↑↓ phase · ←→ col · Enter detail · s steer · c copy  │  x stop  │  Esc close'
          : '↑↓ phase · ←→ col · Enter detail · s steer · c copy  │  Esc close'
        : column === 'right'
          ? busy
            ? '↑↓ agent · ← phases · Enter · s steer · c copy  │  x stop  │  Esc close'
            : '↑↓ agent · ← phases · Enter · s steer · c copy  │  Esc close'
          : busy
            ? '↑↓ phase · → agents  │  x stop  │  Esc close'
            : '↑↓ phase · → agents  │  Esc close'
      : busy
        ? '↑↓ agent · Enter full · s steer · c copy · o open  │  x stop  │  Esc hide'
        : '↑↓ agent · Enter full · s steer · c copy · o open  │  Esc close'
    : 'Click or Ctrl+A inspect  │  s steer · c copy  │  [×] hide';

  return (
    <Box width={width} flexDirection="column" flexShrink={0}>
      {/* Top border with embedded title & controls */}
      <Row width={width}>
        <Text color={borderColor}>╭─ </Text>
        <Text color={focused ? color.accent : color.text} bold>
          {clippedTitle}
        </Text>
        <Text color={borderColor}>{' ' + '─'.repeat(topFill)}</Text>
        {navControls && (
          <>
            <Text color={borderColor}> </Text>
            <Action
              label="‹"
              padding={0}
              tone={runIndex > 0 ? color.secondary : color.faint}
              disabled={runIndex <= 0}
              onPress={onPrevRun}
              ariaLabel={tr('上一个子代理批次', 'Previous run')}
            />
            <Text color={borderColor}> </Text>
            <Action
              label="›"
              padding={0}
              tone={runIndex < runCount - 1 ? color.secondary : color.faint}
              disabled={runIndex >= runCount - 1}
              onPress={onNextRun}
              ariaLabel={tr('下一个子代理批次', 'Next run')}
            />
            <Text color={borderColor}> ─</Text>
          </>
        )}
        <Text color={borderColor}> </Text>
        <Action
          label="[×]"
          padding={0}
          tone={color.muted}
          onPress={onClose}
          ariaLabel={tr('收起子代理面板', 'Hide agents')}
        />
        <Text color={borderColor}> ─╮</Text>
      </Row>

      {/* Run Header */}
      <Row width={width}>
        <Text color={borderColor}>│ </Text>
        <Box width={innerWidth} height={1} flexShrink={0} overflow="hidden">
          <Between
            left={
              <Box>
                <StatusIcon status={run.status} />
                <Text> </Text>
                <Cut
                  text={run.title}
                  width={Math.max(4, innerWidth - widthOf(progressText) - 12)}
                  tone={color.warning}
                  bold
                />
              </Box>
            }
            right={
              <Box>
                <Text color={color.muted}>{progressText}</Text>
                {(run.startedAt !== undefined || run.durationMs !== undefined) && (
                  <>
                    <Text color={color.faint}> · </Text>
                    <Elapsed
                      startedAt={run.startedAt}
                      durationMs={run.durationMs}
                      running={isRunning}
                      tone={color.muted}
                    />
                  </>
                )}
              </Box>
            }
          />
        </Box>
        <Text color={borderColor}> │</Text>
      </Row>

      {/* Optional Subtitle */}
      {hasSubtitle && (
        <Row width={width}>
          <Text color={borderColor}>│ </Text>
          <Box width={innerWidth} height={1} flexShrink={0} overflow="hidden">
            <Cut text={redactError(run.subtitle)} width={innerWidth} tone={color.muted} />
          </Box>
          <Text color={borderColor}> │</Text>
        </Row>
      )}

      {/* Keep the same dock height when the workflow result arrives. */}
      <Row width={width}>
        <Text color={borderColor}>│</Text>
        {result ? (
          <HitBox
            width={width - 2}
            height={1}
            onPress={() => {
              onFocus();
              onInspectAgent(result);
            }}
            aria-role="button"
            aria-label={result.name}
          >
            <Cut
              text={' [R] ' + result.name + ' · ' + workflowPreview(run)}
              width={width - 2}
              tone={result.status === 'failed' ? color.error : color.secondary}
            />
          </HitBox>
        ) : (
          <Box width={width - 2} height={1} />
        )}
        <Text color={borderColor}>│</Text>
      </Row>

      {/* Body: Master-Detail 2-column or Narrow 1-column */}
      <Row width={width}>
        <Text color={borderColor}>│ </Text>
        <Box width={leftWidth} height={1} flexShrink={0} overflow="hidden">
          <Cut
            text={leftHeader}
            width={leftWidth}
            tone={focused && column === 'left' ? color.text : color.muted}
            bold={focused && column === 'left'}
          />
        </Box>
        {twoCol && (
          <>
            <Text color={color.line}> │ </Text>
            <Box width={rightWidth} height={1} flexShrink={0} overflow="hidden">
              <Between
                left={
                  <Cut
                    text={rightHeader}
                    width={Math.max(4, rightWidth - (currentAgent && !multiPhase ? 7 : 0))}
                    tone={focused && column === 'right' ? color.text : color.muted}
                    bold={focused && column === 'right'}
                  />
                }
                right={
                  currentAgent && !multiPhase ? (
                    <Action
                      label="[view]"
                      padding={0}
                      tone={color.secondary}
                      onPress={() => {
                        onFocus();
                        onInspectAgent(currentAgent);
                      }}
                      ariaLabel={tr('查看完整输出', 'Full output')}
                    />
                  ) : undefined
                }
              />
            </Box>
          </>
        )}
        <Text color={borderColor}> │</Text>
      </Row>

      {leftNodes.map((leftNode, i) => (
        <Row key={'row:' + i} width={width}>
          <Text color={borderColor}>│ </Text>
          {leftNode}
          {twoCol && (
            <>
              <Text color={color.line}> │ </Text>
              {rightNodes[i]}
            </>
          )}
          <Text color={borderColor}> │</Text>
        </Row>
      ))}

      {/* Footer divider */}
      <Row width={width}>
        <Text color={borderColor}>├{'─'.repeat(Math.max(0, width - 2))}┤</Text>
      </Row>

      {/* Footer shortcuts */}
      <Row width={width}>
        <Text color={borderColor}>│ </Text>
        <Box width={innerWidth} height={1} flexShrink={0} overflow="hidden">
          <Cut text={hint} width={innerWidth} tone={focused ? color.secondary : color.faint} />
        </Box>
        <Text color={borderColor}> │</Text>
      </Row>

      {/* Bottom border */}
      <Row width={width}>
        <Text color={borderColor}>╰{'─'.repeat(Math.max(0, width - 2))}╯</Text>
      </Row>
    </Box>
  );
});
