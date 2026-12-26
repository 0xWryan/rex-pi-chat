import type {ExtensionContext} from '@earendil-works/pi-coding-agent';
import {tr} from './locale.js';
import type {OrchestratedTaskSpec} from './orchestrator.js';
import {attachmentMarker} from './text.js';

// Read the active branch once per batch. Never borrow a queued draft or a sibling session.
export function currentRequest(manager?: ExtensionContext['sessionManager']): string {
  let entry = manager?.getLeafEntry?.();
  while (entry && manager) {
    if (entry.type === 'message' && entry.message.role === 'user') {
      const content = entry.message.content;
      const text = typeof content === 'string' ? content :
        content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n');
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
  if (context?.constraints) sections.push(tr('约束与验收条件', 'Constraints and acceptance criteria') + '\n' + context.constraints);
  if (context?.references) sections.push(tr('参考材料', 'References') + '\n' + context.references);

  const named = /(?:^|[\s\p{Script=Han}，。！？、；：（）])@(claude|codex|pi)(?![\w./-])/giu;
  if (Array.from(request.matchAll(named)).some(match => match[1]?.toLowerCase() === target)) {
    sections.push(tr(
      '本轮用户原文（仅供核对意图，只执行分配给你的部分，不转派其他要求）',
      'Original user message for reference. Only perform your assigned part. Do not delegate other requests.',
    ) + '\n' + request);
  }
  return sections.join('\n\n');
}
