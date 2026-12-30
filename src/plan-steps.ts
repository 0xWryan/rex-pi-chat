import {parseMarkdownChecklist, type TodoSummary} from './inspector.js';
import {tr} from './locale.js';

export const MAX_PLAN_STEPS = 12;

export type StepPlan = {
  sessionId: string;
  text: string;
  steps: readonly string[];
  done: number;
  status: 'running' | 'paused' | 'completed';
};

export function planStepEntries(text: string) {
  return parseMarkdownChecklist(text, 1, true)?.filter((item) => item.status !== 'completed');
}

export function planSteps(text: string) {
  return planStepEntries(text)?.map((item) => item.text);
}

export function matchesStepReceipt(text: string, receipt: string): boolean {
  const lines = text.split('\n');
  let last = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (trimmed) {
      last = trimmed;
      break;
    }
  }
  if (!last) return false;
  const normalized = last.replace(/^[`*_~\s]+/, '').replace(/[`*_~\s.。!！]+$/, '');
  return normalized === receipt;
}

export function planProgress(plan: StepPlan): TodoSummary {
  const items = plan.steps.map((text, index) => ({
    text,
    status:
      index < plan.done
        ? ('completed' as const)
        : index === plan.done && plan.status === 'running'
          ? ('in_progress' as const)
          : ('pending' as const),
  }));
  return {
    planLabel: plan.status === 'paused' ? tr('计划暂停', 'Plan paused') : tr('计划', 'Plan'),
    items,
    done: plan.done,
    total: items.length,
    active: items[plan.done],
  };
}

export function stepPrompt(plan: StepPlan, receipt: string, retry: boolean) {
  const position = plan.done + 1 + '/' + plan.steps.length;
  return [
    tr('已批准计划 · 仅执行当前步骤 ', 'Approved plan · Execute only step ') + position,
    plan.steps[plan.done],
    retry
      ? tr(
          '上次执行结果未确认。先检查已完成的工作，不要重复产生副作用。',
          'Previous outcome unconfirmed. Inspect existing work first, avoid repeated side effects.',
        )
      : '',
    tr(
      '遵守原计划的约束，完成本步并验证，简述结果。不要执行后续步骤。',
      'Respect the original constraints. Verify this step and report results. Do not start later steps.',
    ),
    tr(
      '仅当本步已完成并验证通过，在回复末尾单独写下以下回执。失败、受阻或需要确认时说明原因，不要写回执。',
      'Only after verified success, put this exact receipt on the final line. If blocked, failed or awaiting input, explain why and omit the receipt.',
    ),
    receipt,
  ]
    .filter(Boolean)
    .join('\n');
}
