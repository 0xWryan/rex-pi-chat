import {tr} from './locale.js';
import {draft} from './editor.js';
import {type Choice, type PanelAction} from './panels.js';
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
  const {setCodeOffset, setSelection, setQuery, setMenu, serial} = dialog;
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
    const id = ++serial.current;
    const dismiss = () => {
      if (serial.current === id) {
        serial.current++;
        setMenu(undefined);
        setFocus('draft');
      }
    };
    const options: Choice[] = clean.split('\n').map<Choice>((line) => ({
      label: cleanText(line),
      tone: /^#{1,6}\s/.test(line) ? 'accent' : /^\s*[-*]\s+\[[ xX]\]/.test(line) ? 'inlineCode' : 'text',
    }));
    const footerActions: PanelAction[] = [
      {
        id: 'approve',
        key: 'a',
        label: tr('批准并开始执行', 'Approve and start'),
        shortLabel: tr('批准', 'Approve'),
        tone: 'brand',
        priority: 0,
        action: () => {
          if (!inReviewSession()) return;
          if (!guardReady(tr('执行计划', 'Execute plan'))) return;
          dismiss();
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
        id: 'edit',
        key: 's',
        label: tr('提出修改意见', 'Request edits'),
        shortLabel: tr('修改', 'Edit'),
        priority: 0,
        action: () => {
          if (!inReviewSession()) return;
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
      {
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
    setCodeOffset(0);
    setSelection(0);
    setQuery(draft());
    setMenu({
      id,
      kind: 'plan',
      options,
      sourceText: clean,
      footerActions,
      description: tr(
        '↑↓ 滚读全文 · Ctrl+F 查找 · Esc 关闭审阅（保持 Plan 模式）',
        '↑↓ Scroll · Ctrl+F Find · Esc closes review (stays in Plan mode)',
      ),
    });
  }

  return openPlanReview;
}
