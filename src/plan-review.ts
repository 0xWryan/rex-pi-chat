import {tr} from './locale.js';
import {draft} from './editor.js';
import {type Choice, type PanelAction} from './panels.js';
import {cleanText} from './text.js';
import {type RefObject} from 'react';
import {type ActionContext} from './action-context.js';
import {type Attachment} from './attachments.js';
import {buildPlanPrompt} from './inspector.js';
import {MAX_PLAN_STEPS, planStepEntries, type StepPlan} from './plan-steps.js';

export type PendingPlanReview = RefObject<symbol | undefined>;

export async function sendPlanPrompt(
  chat: ActionContext['chat'],
  pending: PendingPlanReview,
  text: string,
  files: Attachment[] = [],
) {
  // A rejected send can settle after another request has taken over.
  const request = Symbol();
  pending.current = request;
  let accepted = false;
  try {
    const goal =
      text || tr('请基于附件内容制定只读实施计划', 'Create a read-only plan based on the attachments');
    accepted = await chat.prompt(buildPlanPrompt(goal), files, 'local', text);
    return accepted;
  } finally {
    if (!accepted && pending.current === request) pending.current = undefined;
  }
}

type PlanActions = {
  pendingPlanReviewRef: PendingPlanReview;
  setPlanMode: (enabled: boolean) => void;
  copyText: (text: string, success: () => void) => void;
};

export function createPlanReview(context: ActionContext, actions: PlanActions) {
  const {chat, sessionEditor, dialog, showFeedback, guardReady, setFocus} = context;
  const {setValue} = sessionEditor;
  const {setCodeOffset, setSelection, setQuery, setMenu, serial} = dialog;
  const {pendingPlanReviewRef, setPlanMode, copyText} = actions;
  const sessionId = context.state.state?.sessionId;
  function inReviewSession() {
    if (sessionId && chat.snapshot().state?.sessionId === sessionId) return true;
    showFeedback(tr('会话已变化，请重新审阅方案', 'Session changed. Review the plan again.'), 'warning');
    return false;
  }
  function openPlanReview(planText: string, resume?: StepPlan) {
    if (!inReviewSession()) return;
    const clean = planText.trim();
    if (!clean) {
      showFeedback(tr('暂无可供审阅的方案内容', 'No plan to review'));
      return;
    }
    const entries = planStepEntries(clean);
    const steps = resume?.steps ?? entries?.map((item) => item.text);
    const done = resume?.done ?? 0;
    const id = ++serial.current;
    const dismiss = () => {
      if (serial.current === id) {
        serial.current++;
        setMenu(undefined);
        setFocus('draft');
      }
    };
    const lineToStep = new Map<number, number>();
    if (
      steps?.length &&
      entries &&
      entries.length === steps.length &&
      entries.every((entry, idx) => entry.text === steps[idx] && entry.line !== undefined)
    ) {
      for (let idx = 0; idx < entries.length; idx++) lineToStep.set(entries[idx]!.line!, idx);
    }
    const options: Choice[] = clean.split('\n').map<Choice>((line, lineIdx) => {
      const stepIdx = lineToStep.get(lineIdx);
      if (stepIdx !== undefined && steps) {
        return {
          label:
            (stepIdx < done ? '✓ ' : stepIdx === done ? '▸ ' : '○ ') +
            `${stepIdx + 1}. ` +
            cleanText(steps[stepIdx]!),
          tone: stepIdx < done ? 'muted' : stepIdx === done ? 'inlineCode' : 'secondary',
        };
      }
      return {
        label: cleanText(line),
        tone: /^#{1,6}\s/.test(line) ? 'accent' : /^\s*[-*]\s+\[[ xX]\]/.test(line) ? 'inlineCode' : 'text',
      };
    });
    if (steps?.length) {
      const fallbackSteps: Choice[] = lineToStep.size
        ? []
        : steps.map((step, index) => ({
            label: (index < done ? '✓ ' : index === done ? '▸ ' : '○ ') + `${index + 1}. ` + cleanText(step),
            tone: index < done ? 'muted' : index === done ? 'inlineCode' : 'secondary',
          }));
      options.unshift(
        {
          label: tr(
            `分步执行 · 已完成 ${done}/${steps.length} · 每步单独请求模型`,
            `Step execution · ${done}/${steps.length} complete · one request per step`,
          ),
          tone: 'accent',
        },
        ...(steps.length > MAX_PLAN_STEPS
          ? [
              {
                label: tr(
                  `步骤较多（${steps.length} 步，建议 3–8 个阶段）· 可按 s 合并精简或按 a 继续分步`,
                  `${steps.length} steps (3–8 phases recommended) · press s to tighten or a to run step by step`,
                ),
                tone: 'warning' as const,
              },
            ]
          : []),
        ...fallbackSteps,
        ...(resume
          ? [
              {
                label: tr(
                  '当前步骤结果未确认，请先核对已产生的修改。',
                  'Previous outcome unknown. Check existing changes before resuming.',
                ),
              },
            ]
          : []),
        {label: ''},
      );
    }
    const footerActions: PanelAction[] = [
      {
        id: 'approve',
        key: 'a',
        label: resume
          ? tr('确认续跑', 'Confirm resume')
          : steps?.length
            ? tr('批准分步执行', 'Approve steps')
            : tr('批准并开始执行', 'Approve and start'),
        shortLabel: resume ? tr('续跑', 'Resume') : tr('批准', 'Approve'),
        tone: 'brand',
        priority: 0,
        action: () => {
          if (serial.current !== id || !inReviewSession()) return;
          if (!guardReady(tr('执行计划', 'Execute plan'))) return;
          const live = chat.snapshot();
          if (live.queuedCount || live.dialog || (resume && live.stepPlan !== resume)) {
            showFeedback(
              tr(
                '队列非空或计划已变化，请核对后重试',
                'Check pending messages or changed plan before retrying',
              ),
              'warning',
            );
            return;
          }
          dismiss();
          setPlanMode(false);
          pendingPlanReviewRef.current = undefined;
          if (steps && sessionId) {
            if (context.queue?.localQueue.length) context.queue.setPaused(true);
            const plan = resume ?? {sessionId, text: clean, steps, done: 0, status: 'running'};
            if (!chat.startPlan(plan, Boolean(resume)))
              showFeedback(tr('执行未启动，请重新审阅', 'Not started. Review again.'), 'warning');
            return;
          }
          chat.clearPlan?.();
          void chat.prompt(
            tr(
              '方案已批准，请按上述计划开始实施，并在完成后运行相关测试验证。',
              'Approved. Implement the plan and run the relevant tests.',
            ),
          );
        },
      },
      ...(resume && steps?.length && done < steps.length
        ? [
            {
              id: 'mark-done',
              key: 'k',
              label:
                done + 1 >= steps.length
                  ? tr('确认本步已完成', 'Confirm done')
                  : tr('确认已完成并继续', 'Confirm done & next'),
              shortLabel: tr('标完成', 'Done'),
              priority: 0,
              action: () => {
                if (serial.current !== id || !inReviewSession()) return;
                if (!guardReady(tr('继续计划', 'Continue plan'))) return;
                const live = chat.snapshot();
                if (live.queuedCount || live.dialog || live.stepPlan !== resume) {
                  showFeedback(
                    tr(
                      '队列非空或计划已变化，请核对后重试',
                      'Check pending messages or changed plan before retrying',
                    ),
                    'warning',
                  );
                  return;
                }
                dismiss();
                setPlanMode(false);
                pendingPlanReviewRef.current = undefined;
                if (context.queue?.localQueue.length) context.queue.setPaused(true);
                const outcome = chat.skipPlanStep(resume);
                if (outcome === 'completed') {
                  showFeedback(tr('已标记计划全部完成', 'Plan marked complete'), 'success');
                } else if (!outcome) {
                  showFeedback(tr('执行未启动，请重新审阅', 'Not started. Review again.'), 'warning');
                }
              },
            },
          ]
        : []),
      {
        id: 'edit',
        key: 's',
        label: tr('提出修改意见', 'Request edits'),
        shortLabel: tr('修改', 'Edit'),
        priority: 0,
        action: () => {
          if (serial.current !== id || !inReviewSession()) return;
          if (sessionEditor.currentValue.current.text) {
            dismiss();
            showFeedback(
              tr(
                '已保留输入框草稿，请先处理草稿再修改计划',
                'Draft retained. Finish your draft before revising the plan.',
              ),
              'warning',
            );
            return;
          }
          dismiss();
          setPlanMode(true);
          setValue(draft(tr('请修改上述方案：', 'Please revise the plan: ')));
          setFocus('draft');
        },
      },
      {
        id: 'copy',
        key: 'c',
        label: tr('复制全文', 'Copy'),
        shortLabel: tr('复制', 'Copy'),
        priority: 1,
        action: () => {
          if (!inReviewSession()) return;
          copyText(clean, () => showFeedback(tr('已复制方案内容', 'Plan copied'), 'success'));
        },
      },
      resume
        ? {
            id: 'cancel',
            key: 'q',
            label: tr('清除计划', 'Clear plan'),
            shortLabel: tr('清除', 'Clear'),
            tone: 'warning' as const,
            priority: 1,
            action: () => {
              if (serial.current !== id || !inReviewSession()) return;
              dismiss();
              chat.clearPlan?.();
              setPlanMode(false);
              pendingPlanReviewRef.current = undefined;
              showFeedback(tr('已退出计划，已执行的操作不会撤销', 'Plan cleared. Existing changes remain.'));
            },
          }
        : {
            id: 'exit',
            key: 'q',
            label: tr('退出 Plan 模式', 'Exit Plan mode'),
            shortLabel: tr('退模式', 'Exit'),
            priority: 1,
            action: () => {
              if (!inReviewSession()) return;
              dismiss();
              setPlanMode(false);
              showFeedback(tr('已退出 Plan 模式', 'Plan mode off'));
            },
          },
    ];
    if (steps?.length === 0) {
      options.unshift({label: tr('清单中没有待执行步骤', 'No remaining steps'), tone: 'accent'});
      footerActions.shift();
    }
    setCodeOffset(0);
    setSelection(0);
    setQuery(draft());
    setMenu({
      id,
      kind: 'plan',
      options,
      sourceText: clean,
      footerActions,
      description: steps?.length
        ? tr('按顺序逐步执行 · Esc 关闭审阅', 'Run in sequence · Esc closes review')
        : tr(
            '↑↓ 滚读全文 · Ctrl+F 查找 · Esc 关闭审阅（保持 Plan 模式）',
            '↑↓ Scroll · Ctrl+F Find · Esc closes review (stays in Plan mode)',
          ),
    });
  }

  return openPlanReview;
}
