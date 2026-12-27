import {tr} from './locale.js';
import {draft} from './editor.js';
import {type Choice} from './panels.js';
import {cleanText} from './text.js';
import {type RefObject} from 'react';
import {type ActionContext} from './action-context.js';
import {type Attachment} from './attachments.js';
import {buildPlanPrompt} from './inspector.js';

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
  const {setCodeOffset, setSelection, setMenu, serial, showOptions} = dialog;
  const {pendingPlanReviewRef, setPlanMode, copyText} = actions;
  const sessionId = context.state.state?.sessionId;
  function inReviewSession() {
    if (sessionId && chat.snapshot().state?.sessionId === sessionId) return true;
    showFeedback(tr('会话已变化，请重新审阅方案', 'Session changed. Review the plan again.'), 'warning');
    return false;
  }
  function openPlanReview(planText: string) {
    if (!inReviewSession()) return;
    const clean = planText.trim();
    if (!clean) {
      showFeedback(tr('暂无可供审阅的方案内容', 'No plan to review'));
      return;
    }
    const preview = [
      tr('实施计划预览', 'Plan preview'),
      tr(
        'a 批准 · s 修改 · v 完整滚动 · c 复制 · Esc 退出',
        'a Approve · s Edit · v View · c Copy · Esc Exit',
      ),
      '',
      ...clean.split('\n').slice(0, 120),
    ];
    const options: Choice[] = [
      {
        group: tr('审阅操作', 'Review'),
        label: tr('批准并开始执行', 'Approve and start'),
        detail: 'a',
        preview,
        action: () => {
          if (!guardReady(tr('执行计划', 'Execute plan'))) return;
          setPlanMode(false);
          pendingPlanReviewRef.current = undefined;
          void chat.prompt(
            tr(
              '方案已批准，请按上述计划开始实施，并在完成后运行相关测试验证。',
              'Approved. Implement the plan and run the relevant tests.',
            ),
          );
        },
      },
      {
        group: tr('审阅操作', 'Review'),
        label: tr('提出修改意见', 'Request edits'),
        detail: 's',
        preview,
        action: () => {
          setPlanMode(true);
          setValue(draft(tr('请修改上述方案：', 'Please revise the plan: ')));
          setFocus('draft');
        },
      },
      {
        group: tr('审阅操作', 'Review'),
        label: tr('查看完整方案（可滚动）', 'View plan'),
        detail: 'v',
        preview,
        action: () => {
          setCodeOffset(0);
          setSelection(0);
          setMenu({
            id: ++serial.current,
            kind: 'code',
            description: tr(
              '完整实施计划 · ↑↓ 滚动 · ←→ 横移 · Esc 返回审阅',
              'Plan · ↑↓ Scroll · ←→ Pan · Esc Back',
            ),
            back: () => openPlanReview(clean),
            options: clean.split('\n').map<Choice>((line) => ({
              label: cleanText(line),
              tone: /^#{1,6}\s/.test(line)
                ? 'accent'
                : /^\s*[-*]\s+\[[ xX]\]/.test(line)
                  ? 'inlineCode'
                  : 'text',
            })),
          });
        },
      },
      {
        group: tr('审阅操作', 'Review'),
        label: tr('复制方案 Markdown', 'Copy Markdown'),
        detail: 'c',
        keepOpen: true,
        preview,
        action: () => copyText(clean, () => showFeedback(tr('已复制方案内容', 'Plan copied'), 'success')),
      },
      {
        group: tr('审阅操作', 'Review'),
        label: tr('退出审阅（关闭 Plan 模式）', 'Exit plan review'),
        detail: 'q',
        preview,
        action: () => {
          setPlanMode(false);
          showFeedback(tr('已退出 Plan 模式', 'Plan mode off'));
        },
      },
    ];
    const scoped = options.map((option) => ({
      ...option,
      action: () => {
        if (inReviewSession()) option.action?.();
      },
    }));
    showOptions(
      'plan',
      scoped,
      tr(
        '审阅完成后按 a 批准实施，按 v 滚动全文，或按 s 补充修改建议',
        'a Approve · v View · s Suggest changes',
      ),
    );
  }

  return openPlanReview;
}
