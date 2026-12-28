import {useEffect, useMemo, useRef, useState} from 'react';
import type {Key} from 'ink';
import {basename} from 'node:path';
import {clamp} from './app-helpers.js';
import {tr} from './locale.js';
import {isOrchestratedPanelRun, type SubagentAgent, type SubagentRun} from './subagents.js';
import {workflowResult} from './subagent-presentation.js';
import type {SubagentPanelColumn} from './subagent-panel.js';
import type {ShowFeedback} from './use-session-editor.js';
import {openInRex, type rexContext} from './workspace.js';

type Focus = 'draft' | 'tools' | 'subagents';
type PanelActions = {
  inspectSubagent: (agent: SubagentAgent) => void;
  openAgent: (agent: SubagentAgent) => void;
  beginAgentReply: (text: string) => void;
  copyText: (text: string, success: () => void) => void;
  workspace: ReturnType<typeof rexContext>;
  stop?: () => void;
  help: () => void;
};

export function useSubagentPanel(
  subagentRuns: SubagentRun[],
  autoOpen: boolean,
  focus: Focus,
  setFocus: (next: Focus) => void,
  showFeedback: ShowFeedback,
) {
  const [subagentPanelOpen, setSubagentPanelOpen] = useState(false);
  const [subagentRunId, setSubagentRunId] = useState<string>();
  const [subagentCol, setSubagentCol] = useState<SubagentPanelColumn>('left');
  const [subagentPhaseIdx, setSubagentPhaseIdx] = useState(0);
  const [subagentAgentIdx, setSubagentAgentIdx] = useState(0);
  const autoOpenedRunRef = useRef<string>(undefined);
  const dismissedRunsRef = useRef<Set<string>>(new Set());
  const latestMultiRun = subagentRuns.findLast(isOrchestratedPanelRun);
  useEffect(() => {
    if (!latestMultiRun) {
      if (subagentPanelOpen && !subagentRuns.length) {
        setSubagentPanelOpen(false);
        if (focus === 'subagents') setFocus('draft');
      }
      return;
    }
    const active = latestMultiRun.status === 'running' || latestMultiRun.status === 'pending';
    if (
      autoOpen &&
      active &&
      autoOpenedRunRef.current !== latestMultiRun.id &&
      !dismissedRunsRef.current.has(latestMultiRun.id)
    ) {
      autoOpenedRunRef.current = latestMultiRun.id;
      setSubagentRunId(latestMultiRun.id);
      setSubagentPhaseIdx(0);
      setSubagentAgentIdx(0);
      setSubagentCol('left');
      setSubagentPanelOpen(true);
    }
  }, [latestMultiRun, subagentRuns.length, subagentPanelOpen, focus, autoOpen, setFocus]);

  const activeSubagentRunIndex = useMemo(() => {
    if (!subagentRuns.length) return -1;
    if (subagentRunId) {
      const idx = subagentRuns.findIndex((r) => r.id === subagentRunId);
      if (idx >= 0) return idx;
    }
    return subagentRuns.length - 1;
  }, [subagentRuns, subagentRunId]);
  const activeSubagentRun = activeSubagentRunIndex >= 0 ? subagentRuns[activeSubagentRunIndex] : undefined;
  function reset() {
    setSubagentPanelOpen(false);
    setSubagentRunId(undefined);
    setSubagentPhaseIdx(0);
    setSubagentAgentIdx(0);
    setSubagentCol('left');
    autoOpenedRunRef.current = undefined;
    dismissedRunsRef.current.clear();
  }

  function openSubagentPanel(runId?: string, takeFocus = true) {
    if (!subagentRuns.length) {
      showFeedback(tr('当前会话暂无子代理运行记录', 'No agent runs'));
      return;
    }
    const target =
      (runId && subagentRuns.find((r) => r.id === runId)) || activeSubagentRun || subagentRuns.at(-1)!;
    dismissedRunsRef.current.delete(target.id);
    setSubagentRunId(target.id);
    setSubagentPhaseIdx(0);
    setSubagentAgentIdx(0);
    setSubagentCol('left');
    setSubagentPanelOpen(true);
    if (takeFocus) setFocus('subagents');
  }

  function closeSubagentPanel() {
    if (activeSubagentRun) dismissedRunsRef.current.add(activeSubagentRun.id);
    setSubagentPanelOpen(false);
    if (focus === 'subagents') setFocus('draft');
  }

  function toggleSubagentPanel() {
    if (!subagentRuns.length) {
      showFeedback(tr('当前会话暂无子代理运行记录', 'No agent runs'));
      return;
    }
    if (subagentPanelOpen && focus === 'subagents') {
      closeSubagentPanel();
    } else if (subagentPanelOpen) {
      setFocus('subagents');
    } else {
      openSubagentPanel(undefined, true);
    }
  }

  function moveRun(delta: number) {
    const next = subagentRuns[activeSubagentRunIndex + delta];
    if (!next) return;
    setSubagentRunId(next.id);
    setSubagentPhaseIdx(0);
    setSubagentAgentIdx(0);
    setSubagentCol('left');
  }

  function closeFinished() {
    if (
      subagentPanelOpen &&
      activeSubagentRun &&
      activeSubagentRun.status !== 'running' &&
      activeSubagentRun.status !== 'pending'
    ) {
      setSubagentPanelOpen(false);
    }
  }

  function handleKey(input: string, key: Key, actions: PanelActions) {
    if (!activeSubagentRun) return;
    const {openAgent, inspectSubagent, beginAgentReply, copyText, workspace, stop, help} = actions;
    if (key.ctrl || key.meta || (key.eventType === 'repeat' && !key.upArrow && !key.downArrow)) return;
    // Ink marks uppercase letters and Kitty's '?' as shifted printable input.
    if (key.shift && !/^[rscox?]$/i.test(input)) return;
    const multiPhase = activeSubagentRun.phases.length > 1;
    const safePhase = clamp(subagentPhaseIdx, 0, Math.max(0, activeSubagentRun.phases.length - 1));
    const phaseAgents = multiPhase
      ? (activeSubagentRun.phases[safePhase]?.agents ?? [])
      : activeSubagentRun.agents;
    const safeAgent = clamp(subagentAgentIdx, 0, Math.max(0, phaseAgents.length - 1));
    if (key.upArrow || key.downArrow) {
      scrollColumn(subagentCol, key.upArrow ? -1 : 1);
    } else if (multiPhase && key.rightArrow) {
      setSubagentCol('right');
    } else if (multiPhase && key.leftArrow) {
      setSubagentCol('left');
    } else if (input === '[' || input === ']') {
      moveRun(input === '[' ? -1 : 1);
    } else if (key.return || input === ' ') {
      if (multiPhase && subagentCol === 'left' && phaseAgents.length > 1) {
        setSubagentCol('right');
      } else {
        const targetAgent = phaseAgents[safeAgent];
        if (targetAgent) openAgent(targetAgent);
      }
    } else if (input.toLowerCase() === 'r') {
      const result = workflowResult(activeSubagentRun);
      if (result) inspectSubagent(result);
    } else if (input.toLowerCase() === 's') {
      const targetAgent = phaseAgents[safeAgent];
      if (targetAgent) {
        const ref = targetAgent.runId ? ` (id: "${targetAgent.runId}")` : '';
        beginAgentReply(
          tr(`请引导子代理 ${targetAgent.name}${ref}：`, `Steer agent ${targetAgent.name}${ref}: `),
        );
      }
    } else if (input.toLowerCase() === 'c') {
      const targetAgent = phaseAgents[safeAgent];
      const payload = targetAgent?.output || targetAgent?.error || targetAgent?.task || '';
      if (payload)
        copyText(payload, () =>
          showFeedback(
            tr(`已复制 ${targetAgent!.name} 输出`, `Copied ${targetAgent!.name} output`),
            'success',
          ),
        );
      else showFeedback(tr('该子代理暂无可复制的输出', 'No output to copy'));
    } else if (input.toLowerCase() === 'o') {
      const targetAgent = phaseAgents[safeAgent];
      const filePath = targetAgent?.sessionFile || targetAgent?.transcriptPath;
      if (!filePath) showFeedback(tr('该子代理暂无本地轨迹文件', 'Trace unavailable'));
      else if (workspace) {
        void openInRex(workspace, filePath).catch(() =>
          copyText(filePath, () => showFeedback(tr('已复制轨迹路径', 'Trace path copied'), 'success')),
        );
      } else {
        copyText(filePath, () =>
          showFeedback(tr('已复制轨迹路径 · ', 'Trace path copied · ') + basename(filePath), 'success'),
        );
      }
    } else if (input.toLowerCase() === 'x' && stop) {
      stop();
    } else if (input === '?') {
      help();
    }
  }

  function scrollColumn(column: SubagentPanelColumn, delta: number) {
    if (!activeSubagentRun) return;
    const {phases, agents} = activeSubagentRun;
    if (phases.length > 1) {
      setSubagentCol(column);
      if (column === 'left') {
        const next = clamp(subagentPhaseIdx + delta, 0, phases.length - 1);
        if (next !== subagentPhaseIdx) {
          setSubagentPhaseIdx(next);
          setSubagentAgentIdx(0);
        }
        return;
      }
    }
    const count = phases.length > 1 ? (phases[subagentPhaseIdx]?.agents.length ?? 0) : agents.length;
    setSubagentAgentIdx((index) => clamp(index + delta, 0, Math.max(0, count - 1)));
  }
  const selection = {
    onSelectSubagentPhase: (index: number) => {
      setSubagentCol('left');
      setSubagentPhaseIdx(index);
      setSubagentAgentIdx(0);
    },
    onSelectSubagentAgent: (index: number) => {
      if (activeSubagentRun && activeSubagentRun.phases.length > 1) setSubagentCol('right');
      setSubagentAgentIdx(index);
    },
    onPrevSubagentRun: () => moveRun(-1),
    onNextSubagentRun: () => moveRun(1),
  };
  return {
    selection,
    scrollColumn,
    handleKey,
    reset,
    closeFinished,
    openSubagentPanel,
    closeSubagentPanel,
    toggleSubagentPanel,
    subagentPanelOpen,
    subagentCol,
    subagentPhaseIdx,
    subagentAgentIdx,
    activeSubagentRunIndex,
    activeSubagentRun,
    latestMultiRun,
  };
}
