import type {ExtensionContext} from '@earendil-works/pi-coding-agent';
import {tr} from './locale.js';
import type {OrchestratedTaskSpec} from './orchestrator.js';
import {attachmentMarker, oneLine, redactError} from './text.js';

export const claudeModes = ['default', 'plan', 'acceptEdits', 'bypassPermissions', 'auto', 'dontAsk'];
export const codexSandboxes = ['read-only', 'workspace-write', 'danger-full-access'];

// Only model-initiated delegation passes through this gate. Confirm all overrides
// before starting any worker, including worktree creation or peer delivery.
export async function approveDelegationModes(
  specs: readonly OrchestratedTaskSpec[],
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<void> {
  const approvals: {spec: OrchestratedTaskSpec; mode: string}[] = [];
  for (const spec of specs) {
    if (spec.target !== 'codex' && spec.target !== 'claude') continue;
    if ([spec.model, spec.resumeId].some((value) => value?.trim().startsWith('-'))) {
      throw new Error(tr('模型或会话标识无效', 'Invalid model or session identifier'));
    }
    const codex = spec.target === 'codex';
    const mode = codex ? spec.sandbox : spec.permissionMode;
    if (mode === undefined || mode === (codex ? 'read-only' : 'plan')) continue;
    const known = codex ? codexSandboxes : claudeModes;
    if (!known.includes(mode)) throw new Error(tr('委派权限模式无效', 'Invalid delegation permission mode'));
    approvals.push({spec, mode});
  }
  for (const {spec, mode} of approvals) {
    signal?.throwIfAborted();
    const title = mode + ' · ' + spec.target;
    const warning =
      mode === 'bypassPermissions' || mode === 'danger-full-access'
        ? tr('允许关闭权限保护？', 'Allow disabling permission safeguards?')
        : tr('允许覆盖本地权限设置？', 'Override local permissions?');
    const message = warning + ' ' + redactError(oneLine(spec.task)).slice(0, 240);
    if (!ctx.hasUI || (await ctx.ui.confirm(title, message, {signal, timeout: 25_000})) !== true) {
      throw new Error(
        tr('权限未获批准，整批任务均未启动', 'Permission denied. No tasks in this batch started.'),
      );
    }
    signal?.throwIfAborted();
  }
}

// Read the active branch once per batch. Never borrow a queued draft or a sibling session.
export function currentRequest(manager?: ExtensionContext['sessionManager']): string {
  let entry = manager?.getLeafEntry?.();
  while (entry && manager) {
    if (entry.type === 'message' && entry.message.role === 'user') {
      const content = entry.message.content;
      const text =
        typeof content === 'string'
          ? content
          : content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n');
      // Pi Chat appends serialized files to the prompt. Do not forward their bodies.
      if (text.startsWith(attachmentMarker)) return '';
      const marker = text.lastIndexOf('\n\n' + attachmentMarker);
      return marker < 0 ? text : text.slice(0, marker);
    }
    if (!entry.parentId) break;
    entry = manager.getEntry(entry.parentId);
  }
  return '';
}

export function delegationPrompt(spec: OrchestratedTaskSpec, request: string): string {
  const {target, context, task} = spec;
  if (target === 'peer') return task;
  const sections = [task];
  if (context?.facts) sections.push(tr('相关事实与已确认决策', 'Facts and decisions') + '\n' + context.facts);
  if (context?.constraints)
    sections.push(tr('约束与验收条件', 'Constraints and acceptance criteria') + '\n' + context.constraints);
  if (context?.references) sections.push(tr('参考材料', 'References') + '\n' + context.references);

  const named = /(?:^|[\s\p{Script=Han}，。！？、；：（）])@(claude|codex|pi)(?![\w./-])/giu;
  if (Array.from(request.matchAll(named)).some((match) => match[1]?.toLowerCase() === target)) {
    sections.push(
      tr(
        '本轮用户原文（仅供核对意图，只执行分配给你的部分，不转派其他要求）',
        'Original user message for reference. Only perform your assigned part. Do not delegate other requests.',
      ) +
        '\n' +
        request,
    );
  }
  return sections.join('\n\n');
}
