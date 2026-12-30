import {messagePictures, type Picture} from './attachments.js';
import {tr} from './locale.js';
import type {PiEvent} from './rpc.js';
import type {activeEntries, PiMessage} from './sessions.js';
import {cleanText, contentText, oneLine, promptTitle, userText} from './text.js';

export type ReplyDetails = {
  model?: string;
  provider?: string;
  durationMs?: number;
  input?: number;
  output?: number;
  cost?: number;
  turnIndex?: number;
};
export type ModelState = {provider?: string; id: string; name?: string; level?: string};
export type ModelChangeItem = {
  kind: 'model';
  id: string;
  from: ModelState;
  to: ModelState;
  timestamp?: number;
};
type MessageItem = {
  pictures?: Picture[];
  kind: 'user' | 'assistant' | 'notice' | 'error';
  id: string;
  text: string;
  streamIndex?: number;
  timestamp?: number;
  failed?: boolean;
  localOnly?: boolean;
  directWorker?: boolean;
  reply?: ReplyDetails;
};
export type ThinkingItem = {
  kind: 'thinking';
  id: string;
  text: string;
  streaming?: boolean;
  durationMs?: number;
};
export type SupervisorRequestItem = {
  kind: 'supervisor';
  id: string;
  requestId: string;
  runId?: string;
  agent: string;
  reason?: string;
  message: string;
  resolved?: boolean;
  replyText?: string;
};
export type AsyncChildResult = {runId: string; workflowKey?: string; agent?: string; status: string};
export type ToolItem = {
  pictures?: Picture[];
  kind: 'tool';
  id: string;
  name: string;
  args?: unknown;
  status: 'waiting' | 'running' | 'done' | 'failed' | 'stopped' | 'incomplete';
  output: string;
  duration?: number;
  startedAt?: number;
  parentId?: string;
  details?: unknown;
  asyncResult?: {
    status: string;
    durationMs?: number;
    output?: string;
    sessionFile?: string;
    childRuns?: AsyncChildResult[];
  };
};
// IDs are aliases on execution receipts, never on management/status queries.
function notificationIds(details: unknown): string[] {
  if (!details || typeof details !== 'object') return [];
  const d = details as {mode?: unknown; asyncId?: unknown; runId?: unknown};
  if (d.mode === 'management') return [];
  return [d.asyncId, d.runId].filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export type Item = MessageItem | ThinkingItem | ToolItem | ModelChangeItem | SupervisorRequestItem;

function normLevel(level?: string): string | undefined {
  return level && level !== 'off' ? level : undefined;
}

export function sameModelState(a: ModelState, b: ModelState): boolean {
  return (
    (a.provider ?? '') === (b.provider ?? '') && a.id === b.id && normLevel(a.level) === normLevel(b.level)
  );
}

const MAX_TOOL_OUTPUT_CHARS = 128 * 1024;

function capToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  const omitted = output.length - MAX_TOOL_OUTPUT_CHARS;
  return (
    output.slice(0, MAX_TOOL_OUTPUT_CHARS) +
    tr(`\n… (输出已截断，省略 ${omitted} 字符)`, `\n… (${omitted} characters omitted)`)
  );
}

type StreamBuffer = {
  parts: Map<number, string>;
  endedWithCR: Map<number, boolean>;
};

function makeStreamBuffer(): StreamBuffer {
  return {parts: new Map(), endedWithCR: new Map()};
}

function clearStreamBuffer(buf: StreamBuffer): void {
  buf.parts.clear();
  buf.endedWithCR.clear();
}

function appendDelta(buf: StreamBuffer, index: number, delta: string): void {
  if (!delta) return;
  let chunk = delta;
  if (buf.endedWithCR.get(index) && chunk.startsWith('\n')) {
    chunk = chunk.slice(1);
  }
  buf.endedWithCR.set(index, delta.endsWith('\r'));
  const cleaned = cleanText(chunk);
  if (cleaned) {
    buf.parts.set(index, (buf.parts.get(index) ?? '') + cleaned);
  }
}

function setFinalSegment(buf: StreamBuffer, index: number, content: string): void {
  buf.endedWithCR.delete(index);
  buf.parts.set(index, cleanText(content));
}

// A provider can renumber, insert or move blocks at message_end. Reserve exact
// matches first so a newly inserted block cannot take a later block's state.
function matchBlocks<T>(
  state: Map<number, T>,
  buffer: StreamBuffer,
  final: Map<number, string>,
  mayRewrite: (value: T) => boolean,
) {
  if (!state.size) return state;
  const matched = new Map<number, T>();
  const remaining = new Map([...state].sort(([a], [b]) => a - b));
  const byText = new Map<string, number[]>();
  function take(index: number, from: number) {
    matched.set(index, remaining.get(from)!);
    remaining.delete(from);
  }
  for (const index of remaining.keys()) {
    const text = buffer.parts.get(index)?.trim();
    if (!text) continue;
    if (text === final.get(index)) take(index, index);
    else {
      const indices = byText.get(text) ?? [];
      indices.push(index);
      byText.set(text, indices);
    }
  }
  for (const [index, text] of final) {
    if (matched.has(index)) continue;
    const from = byText.get(text)?.shift();
    if (from !== undefined) take(index, from);
  }
  // Incomplete deltas may have gained trailing text or shifted index before message_end.
  // Match same-index non-empty prefixes first, then longest moved non-empty prefixes.
  for (const [index, text] of final) {
    if (matched.has(index) || !remaining.has(index)) continue;
    const prefix = buffer.parts.get(index)?.trim();
    if (prefix && text.startsWith(prefix)) take(index, index);
  }
  for (const [index, text] of final) {
    if (matched.has(index)) continue;
    let best: number | undefined;
    let bestLen = 0;
    for (const from of remaining.keys()) {
      const prefix = buffer.parts.get(from)?.trim();
      if (prefix && prefix.length > bestLen && text.startsWith(prefix)) {
        best = from;
        bestLen = prefix.length;
      }
    }
    if (best !== undefined) take(index, best);
  }
  // Only fall back to relative order for rewrites when block counts agree.
  if (state.size === final.size && remaining.size) {
    const leftover = [...remaining.keys()];
    let cursor = 0;
    for (const index of final.keys()) {
      if (matched.has(index)) continue;
      const from = leftover[cursor++];
      if (from === undefined) break;
      const value = remaining.get(from);
      if (value !== undefined && mayRewrite(value)) take(index, from);
    }
  }
  return matched;
}

export function hasReplyText(
  part: Extract<PiEvent, {type: 'message_update'}>['assistantMessageEvent'],
): boolean {
  return (part.type === 'text_delta' && !!part.delta) || (part.type === 'text_end' && !!part.content);
}

export class Transcript {
  private entries: Item[] = [];
  private tools = new Map<string, number>();
  private earlyAsyncResults = new Map<string, NonNullable<ToolItem['asyncResult']>>();
  private partial = makeStreamBuffer();
  // A text run keeps its identity when its code blocks move from live to history.
  private textIds = new Map<number, string>();
  private thinkingTimes = new Map<number, {id: string; start: number; end?: number}>();
  private partialThinking = makeStreamBuffer();
  private partialTools = new Map<string, {index: number; item: ToolItem}>();
  private sequence = 0;
  private userTurns = 0;
  private lastUser = -1;
  // Display text omits attachment data. Keep the source only for the current turn and failed messages.
  private lastUserContent: unknown;
  private failedContent = new WeakMap<Item, unknown>();

  failedPrompt(item: Item) {
    return this.failedContent.get(item);
  }

  reset(messages: PiMessage[]): void {
    this.clear();
    for (const message of messages) this.message(message);
    this.finish(false);
  }

  resetEntries(
    entries: ReturnType<typeof activeEntries>,
    resolveName?: (provider: string | undefined, id: string) => string | undefined,
  ): void {
    this.clear();
    let current: ModelState | undefined;
    let currentLevel: string | undefined;
    for (const entry of entries) {
      if (entry.type === 'model_change') {
        const next: ModelState = {
          provider: entry.provider,
          id: entry.modelId,
          name: resolveName?.(entry.provider, entry.modelId),
          level: currentLevel,
        };
        const ts = Date.parse(entry.timestamp);
        if (current && this.entries.length) {
          this.modelChange(current, next, Number.isFinite(ts) ? ts : undefined);
        }
        current = next;
      } else if (entry.type === 'thinking_level_change') {
        const level = entry.thinkingLevel;
        const ts = Date.parse(entry.timestamp);
        if (current && this.entries.length) {
          this.modelChange(current, {...current, level}, Number.isFinite(ts) ? ts : undefined);
        }
        currentLevel = level;
        if (current) current = {...current, level};
      } else if (entry.type === 'message') {
        this.message(entry.message);
        if (
          !current &&
          entry.message.role === 'assistant' &&
          entry.message.model &&
          entry.message.model !== 'unknown'
        ) {
          current = {
            provider: entry.message.provider,
            id: entry.message.model,
            name: resolveName?.(entry.message.provider, entry.message.model),
            level: currentLevel,
          };
        }
      } else if (entry.type === 'custom_message') {
        if (
          entry.customType === 'pi-chat-direct-worker' &&
          entry.details &&
          typeof entry.details === 'object' &&
          'userEntryId' in entry.details &&
          entry.details.userEntryId &&
          entry.details.userEntryId === entry.parentId
        ) {
          const previous = this.entries.at(-1);
          if (previous?.kind === 'user') previous.directWorker = true;
        }
        this.message({
          role: 'custom',
          customType: entry.customType,
          content: entry.content,
          display: entry.display,
          timestamp: Date.parse(entry.timestamp),
          ...('details' in entry && entry.details !== undefined ? {details: entry.details} : {}),
        });
      }
    }
    this.finish(false);
  }

  private clear(): void {
    this.entries = [];
    this.thinkingTimes.clear();
    this.tools.clear();
    this.earlyAsyncResults.clear();
    this.textIds.clear();
    clearStreamBuffer(this.partial);
    clearStreamBuffer(this.partialThinking);
    this.partialTools.clear();
    this.userTurns = 0;
    this.lastUser = -1;
    this.lastUserContent = undefined;
    this.failedContent = new WeakMap();
  }

  modelChange(from: ModelState, to: ModelState, timestamp?: number): boolean {
    if (!this.entries.length) return false;
    const last = this.entries.at(-1);
    if (last?.kind === 'model') {
      if (sameModelState(last.from, to)) {
        this.entries.pop();
        return true;
      }
      if (sameModelState(last.to, to) && (last.to.name || !to.name)) return false;
      this.entries[this.entries.length - 1] = {
        ...last,
        to: {...to, name: to.name ?? last.to.name},
        ...(timestamp !== undefined ? {timestamp} : {}),
      };
      return true;
    }
    if (sameModelState(from, to)) return false;
    this.entries.push({
      kind: 'model',
      id: 'model-' + ++this.sequence,
      from,
      to,
      ...(timestamp !== undefined ? {timestamp} : {}),
    });
    return true;
  }

  snapshot(): Item[] {
    return [...this.entries, ...this.streamItems()];
  }

  private streamItems(now?: number): (ThinkingItem | MessageItem | ToolItem)[] {
    const blocks: [number, string | ThinkingItem | ToolItem][] = [...this.partial.parts];
    for (const [index, time] of this.thinkingTimes) {
      const text = (this.partialThinking.parts.get(index) ?? '').replace(/^\n+|\n+$/g, '');
      const end = time.end ?? now;
      blocks.push([
        index,
        {
          kind: 'thinking',
          id: time.id,
          text,
          streaming: end === undefined,
          durationMs: end === undefined ? undefined : Math.max(0, end - time.start),
        },
      ]);
    }
    for (const {index, item} of this.partialTools.values()) blocks.push([index, item]);

    const out: (ThinkingItem | MessageItem | ToolItem)[] = [];
    let answer: MessageItem | undefined;
    let streamIndex = 0;
    for (const [index, block] of blocks.sort(([a], [b]) => a - b)) {
      if (typeof block === 'string') {
        if (!block.trim()) continue;
        if (answer) answer.text += '\n\n' + block;
        else {
          answer = {kind: 'assistant', id: this.textIds.get(index)!, streamIndex: streamIndex++, text: block};
          out.push(answer);
        }
      } else {
        answer = undefined;
        if (block.kind === 'tool' || block.text.trim()) out.push(block);
      }
    }
    return out;
  }

  add(kind: MessageItem['kind'], value: string, id?: string): MessageItem | undefined {
    const text = cleanText(value).replace(/^\n+|\n+$/g, '');
    if (!text.trim()) return;
    const item: MessageItem = {kind, text, id: id ?? 'message-' + ++this.sequence};
    this.entries.push(item);
    return item;
  }

  confirmDirectUser(toolId: string): boolean {
    const index = (this.tools.get(toolId) ?? 0) - 1;
    const user = this.entries[index];
    if (user?.kind !== 'user') return false;
    if (!user.localOnly) return true;
    this.entries[index] = {...user, localOnly: false};
    this.userTurns++;
    this.lastUser = index;
    this.lastUserContent = undefined;
    return true;
  }

  addThinking(value: string, durationMs?: number, id?: string): ThinkingItem | undefined {
    const text = cleanText(value).replace(/^\n+|\n+$/g, '');
    if (!text.trim()) return;
    const item: ThinkingItem = {
      kind: 'thinking',
      text,
      ...(durationMs ? {durationMs} : {}),
      id: id ?? 'thinking-' + ++this.sequence,
    };
    this.entries.push(item);
    return item;
  }

  update(event: Extract<PiEvent, {type: 'message_update'}>): boolean {
    const part = event.assistantMessageEvent;
    if (part.type === 'thinking_start' || part.type === 'thinking_delta' || part.type === 'thinking_end') {
      // Reserve the final ID now so focus and expansion survive message_end.
      let time = this.thinkingTimes.get(part.contentIndex);
      if (!time) {
        time = {id: 'thinking-' + ++this.sequence, start: Date.now()};
        this.thinkingTimes.set(part.contentIndex, time);
      }
      if (part.type === 'thinking_end') time.end ??= Date.now();
    }
    if (part.type === 'text_delta' || part.type === 'text_end') {
      const index = part.contentIndex;
      if (part.type === 'text_delta') appendDelta(this.partial, index, part.delta);
      else setFinalSegment(this.partial, index, part.content);
      if (!this.partial.parts.get(index)?.trim()) this.textIds.delete(index);
      else if (!this.textIds.has(index)) this.textIds.set(index, 'message-' + ++this.sequence);
    } else if (part.type === 'thinking_delta') {
      appendDelta(this.partialThinking, part.contentIndex, part.delta);
    } else if (part.type === 'thinking_end') {
      setFinalSegment(this.partialThinking, part.contentIndex, part.content);
    } else if (part.type === 'toolcall_start') {
      const partialObj =
        'partial' in part && part.partial && typeof part.partial === 'object'
          ? (part.partial as {content?: unknown})
          : undefined;
      const partialBlock = Array.isArray(partialObj?.content)
        ? (partialObj.content[part.contentIndex] as
            | {type?: unknown; id?: unknown; name?: unknown; arguments?: unknown}
            | undefined)
        : undefined;
      let id: string | undefined;
      let rawName = '';
      let args: unknown;
      if (partialBlock && partialBlock.type === 'toolCall' && typeof partialBlock.id === 'string') {
        id = partialBlock.id;
        rawName = typeof partialBlock.name === 'string' ? partialBlock.name : '';
        args = partialBlock.arguments;
      } else if ('id' in part && typeof part.id === 'string') {
        id = part.id;
        rawName = 'toolName' in part && typeof part.toolName === 'string' ? part.toolName : '';
      }
      if (id && !this.stageTool(id, part.contentIndex, rawName, args)) return false;
    } else if (
      part.type === 'toolcall_end' &&
      'toolCall' in part &&
      part.toolCall &&
      typeof part.toolCall.id === 'string'
    ) {
      const {id, name, arguments: args} = part.toolCall;
      if (!this.stageTool(id, part.contentIndex, name, args)) return false;
    }
    // Only a new phase of the current message can close an unterminated thought.
    if (hasReplyText(part) || part.type === 'toolcall_start' || part.type === 'toolcall_end') {
      for (const time of this.thinkingTimes.values()) time.end ??= Date.now();
    }
    return true;
  }

  private stageTool(id: string, index: number, name: string, args: unknown): boolean {
    // Committed calls receive execution events, never another streaming declaration.
    if (this.tools.has(id)) return false;
    const prev = this.partialTools.get(id)?.item;
    this.partialTools.set(id, {
      index,
      item: {
        kind: 'tool',
        id,
        status: 'waiting',
        output: '',
        ...prev,
        name: name || prev?.name || tr('工具', 'Tool'),
        args: args ?? prev?.args,
      },
    });
    return true;
  }

  message(message: PiMessage): void {
    switch (message.role) {
      case 'user': {
        this.lastUser = -1;
        this.lastUserContent = message.content;
        const item = this.add('user', userText(message.content));
        if (item) {
          const pictures = messagePictures(message.content);
          if (pictures) item.pictures = pictures;
          item.timestamp = message.timestamp;
          this.userTurns++;
          this.lastUser = this.entries.length - 1;
        }
        break;
      }
      case 'assistant': {
        const completedAt = Date.now();
        const streamedTools = this.partialTools;
        this.partialTools = new Map();
        let last: MessageItem | undefined;
        if (!Array.isArray(message.content)) {
          const id = this.textIds.size === 1 ? this.textIds.values().next().value : this.textIds.get(0);
          last = this.add('assistant', contentText(message.content), id);
        } else {
          const texts = new Map<number, string>();
          const thoughts = new Map<number, string>();
          if (this.textIds.size || this.thinkingTimes.size) {
            for (const [index, block] of message.content.entries()) {
              if (block.type === 'text' && block.text.trim()) texts.set(index, cleanText(block.text).trim());
              if (block.type === 'thinking' && typeof block.thinking === 'string')
                thoughts.set(index, cleanText(block.thinking).trim());
            }
          }
          const textIds = matchBlocks(this.textIds, this.partial, texts, () => true);
          // A finished thought has a measured duration. Never attach that time
          // to an unrelated replacement, even if the block counts agree.
          const timings = matchBlocks(
            this.thinkingTimes,
            this.partialThinking,
            thoughts,
            (time) => time.end === undefined,
          );
          let blocks: typeof message.content = [];
          let textId: string | undefined;
          const flushText = () => {
            if (!blocks.length) return;
            last = this.add('assistant', contentText(blocks), textId) ?? last;
            blocks = [];
            textId = undefined;
          };
          for (const [index, block] of message.content.entries()) {
            if (block.type === 'thinking') {
              flushText();
              const timing = timings.get(index);
              if ('thinking' in block && typeof block.thinking === 'string') {
                this.addThinking(
                  block.thinking,
                  timing && Math.max(0, (timing.end ?? completedAt) - timing.start),
                  timing?.id,
                );
              }
              continue;
            }
            if (block.type !== 'toolCall') {
              if (block.type === 'text' && block.text.trim()) textId ??= textIds.get(index);
              blocks.push(block);
              continue;
            }
            flushText();
            const streamed = streamedTools.get(block.id)?.item;
            this.updateTool(
              block.id,
              {
                ...streamed,
                name: block.name || streamed?.name || tr('工具', 'Tool'),
                args: block.arguments ?? streamed?.args,
              },
              false,
            );
            streamedTools.delete(block.id);
          }
          flushText();
        }
        this.textIds.clear();
        this.thinkingTimes.clear();
        clearStreamBuffer(this.partial);
        clearStreamBuffer(this.partialThinking);
        for (const {item} of [...streamedTools.values()].sort((a, b) => a.index - b.index)) {
          if (item.status !== 'waiting') this.updateTool(item.id, item, false);
        }
        const pictures = messagePictures(message.content);
        if (last && pictures) last.pictures = pictures;
        if (
          last &&
          message.stopReason !== 'toolUse' &&
          message.stopReason !== 'pending' &&
          message.stopReason !== 'deferred'
        ) {
          last.reply = {
            model: message.model,
            provider: message.provider,
            durationMs: message.durationMs,
            input: message.usage?.input,
            output: message.usage?.output,
            cost: message.usage?.cost?.total,
            turnIndex: Math.max(0, this.userTurns - 1),
          };
        }
        // A successful automatic retry supersedes an earlier failure of the same prompt.
        const user = this.entries[this.lastUser];
        const failed = message.stopReason === 'error';
        if (user?.kind === 'user' && Boolean(user.failed) !== failed) {
          const updated = {...user, failed};
          this.entries[this.lastUser] = updated;
          if (failed) this.failedContent.set(updated, this.lastUserContent);
          else this.failedContent.delete(user);
        }
        if (failed) this.add('error', message.errorMessage || tr('本次请求失败', 'Request failed'));
        break;
      }
      case 'toolResult':
        this.tool(message.toolCallId, {
          name: message.toolName,
          output: contentText(message.content),
          pictures: messagePictures(message.content),
          status: message.isError ? 'failed' : 'done',
          ...('details' in message && message.details !== undefined ? {details: message.details} : {}),
        });
        break;
      case 'custom': {
        if (message.customType === 'subagent-notify') {
          this.applySubagentNotify(message);
          break;
        }
        if (message.customType === 'subagent_supervisor_request') {
          if (this.addSupervisorRequest(message)) break;
        }
        if (message.customType === 'pi-chat-direct-worker') {
          this.applyDirectWorkerRecord(message);
          break;
        }
        if (message.display) this.add('notice', contentText(message.content));
        break;
      }
      case 'bashExecution':
        this.tool('shell-' + ++this.sequence, {
          name: 'bash',
          args: {command: message.command},
          output: cleanText(message.output),
          status: message.cancelled ? 'stopped' : message.exitCode ? 'failed' : 'done',
        });
        break;
    }
  }

  tool(id: string, update: Partial<Omit<ToolItem, 'kind' | 'id'>>): void {
    this.updateTool(id, update, true);
  }

  private updateTool(id: string, update: Partial<Omit<ToolItem, 'kind' | 'id'>>, capOutput: boolean): void {
    const cleanUpdate: Partial<Omit<ToolItem, 'kind' | 'id'>> = {};
    if (update.pictures) cleanUpdate.pictures = update.pictures;
    if (update.name !== undefined) cleanUpdate.name = update.name;
    if (update.args !== undefined) cleanUpdate.args = update.args;
    if (update.status !== undefined) cleanUpdate.status = update.status;
    if (update.output !== undefined)
      cleanUpdate.output = capOutput ? capToolOutput(update.output) : update.output;
    if (update.duration !== undefined) cleanUpdate.duration = update.duration;
    if (update.startedAt !== undefined) cleanUpdate.startedAt = update.startedAt;
    if (update.parentId !== undefined) cleanUpdate.parentId = update.parentId;
    if (update.details !== undefined) cleanUpdate.details = update.details;
    if (update.asyncResult !== undefined) cleanUpdate.asyncResult = update.asyncResult;

    const position = this.tools.get(id);
    const previous = position === undefined ? this.partialTools.get(id)?.item : this.entries[position];
    const prevTool = previous?.kind === 'tool' ? previous : undefined;
    const startedAt = prevTool?.startedAt ?? cleanUpdate.startedAt;
    const entry: ToolItem = prevTool
      ? {...prevTool, ...cleanUpdate, ...(startedAt !== undefined ? {startedAt} : {})}
      : {kind: 'tool', id, name: tr('工具', 'Tool'), status: 'waiting', output: '', ...cleanUpdate};
    if (update.details && this.earlyAsyncResults.size) {
      const ids = notificationIds(update.details);
      if (ids.some((key) => this.earlyAsyncResults.has(key))) {
        // Replay and consume both aliases in arrival order, just as for a late notice.
        for (const [key, notice] of this.earlyAsyncResults) {
          if (!ids.includes(key)) continue;
          entry.asyncResult = notice;
          this.earlyAsyncResults.delete(key);
        }
      }
    }
    // An early execution event must not move a streamed tool ahead of its preceding text.
    const pending = this.partialTools.get(id);
    if (pending) {
      pending.item = entry;
      return;
    }
    if (position === undefined) {
      this.tools.set(id, this.entries.length);
      this.entries.push(entry);
    } else {
      this.entries[position] = entry;
    }
    if (entry.name === 'subagent_supervisor' && entry.args && typeof entry.args === 'object') {
      const args = entry.args as {replyTo?: unknown; message?: unknown};
      if (typeof args.replyTo === 'string' && args.replyTo) {
        const replyText = typeof args.message === 'string' ? cleanText(args.message).trim() : undefined;
        for (const [idx, item] of this.entries.entries()) {
          if (item.kind === 'supervisor' && item.requestId === args.replyTo) {
            this.entries[idx] = {...item, resolved: true, ...(replyText ? {replyText} : {})};
          }
        }
      }
    }
  }

  private addSupervisorRequest(message: Extract<PiMessage, {role: 'custom'}>): boolean {
    const details =
      'details' in message && message.details && typeof message.details === 'object'
        ? (message.details as {
            requestId?: unknown;
            id?: unknown;
            runId?: unknown;
            agent?: unknown;
            reason?: unknown;
            message?: unknown;
          })
        : undefined;
    const rawText = cleanText(contentText(message.content)).trim();
    const requestId =
      (typeof details?.requestId === 'string' && details.requestId) ||
      (typeof details?.id === 'string' && details.id) ||
      'sup-' + ++this.sequence;
    const runId = typeof details?.runId === 'string' ? details.runId : undefined;
    const agent = (typeof details?.agent === 'string' && details.agent.trim()) || 'subagent';
    const reason = typeof details?.reason === 'string' ? details.reason : undefined;
    // Strip boilerplate header/footer lines emitted by pi-subagents supervisor prompt
    const bodyLines: string[] = [];
    for (const line of rawText.split('\n')) {
      const trimmed = line.trim();
      if (
        /^(Subagent needs a supervisor decision\.|Run:|Agent:|Child index:|Reply with:|Live guidance:)/i.test(
          trimmed,
        )
      )
        continue;
      if (/^subagent_supervisor\(|^subagent\(\{/.test(trimmed)) continue;
      bodyLines.push(line);
    }
    const cleanBody =
      (typeof details?.message === 'string' && details.message.trim()) ||
      bodyLines.join('\n').trim() ||
      rawText;
    if (!cleanBody) return false;
    this.entries.push({
      kind: 'supervisor',
      id: 'supervisor-' + ++this.sequence,
      requestId,
      ...(runId ? {runId} : {}),
      agent,
      ...(reason ? {reason} : {}),
      message: cleanBody,
    });
    return true;
  }

  private applyDirectWorkerRecord(message: Extract<PiMessage, {role: 'custom'}>): void {
    const details =
      'details' in message && message.details && typeof message.details === 'object'
        ? (message.details as {
            toolId?: unknown;
            userEntryId?: unknown;
            command?: unknown;
            target?: unknown;
            task?: unknown;
            agent?: unknown;
            status?: unknown;
            output?: unknown;
            error?: unknown;
            durationMs?: unknown;
            model?: unknown;
            orchestration?: unknown;
          })
        : undefined;
    if (!details) return;
    const toolId = typeof details.toolId === 'string' && details.toolId ? details.toolId : '';
    if (toolId && this.tools.has(toolId)) {
      if (details.userEntryId) this.confirmDirectUser(toolId);
      return;
    }
    const cmdText =
      typeof details.command === 'string' && details.command.trim()
        ? details.command.trim()
        : typeof details.target === 'string' && typeof details.task === 'string'
          ? `/${details.target} ${details.task}`
          : '';
    // Older custom-only records have no Pi user entry to fork from.
    if (details.userEntryId) {
      const previous = this.entries.at(-1);
      if (previous?.kind === 'user') previous.directWorker = true;
    } else if (cmdText) {
      const user = this.add('user', cmdText);
      if (user) {
        user.timestamp = message.timestamp;
        user.localOnly = true;
        user.directWorker = true;
      }
    }
    const status =
      details.status === 'done' || details.status === 'failed' || details.status === 'stopped'
        ? details.status
        : 'done';
    const preview = typeof details.output === 'string' ? details.output : '';
    const orchestration = details.orchestration as {results?: Array<{output?: unknown}>} | undefined;
    const full = orchestration?.results?.[0]?.output;
    const output = typeof full === 'string' && full.startsWith(preview) ? full : preview;
    const errText = typeof details.error === 'string' ? details.error : '';
    this.tool(toolId || 'direct-worker-' + ++this.sequence, {
      name: 'orchestrate_agents',
      args: {target: details.target, task: details.task, name: details.agent},
      status,
      output: output || errText,
      duration: typeof details.durationMs === 'number' ? details.durationMs : undefined,
      details: details.orchestration,
    });
    if (status === 'done' && output.trim()) {
      const item = this.add('assistant', output);
      if (item) {
        item.directWorker = true;
        item.timestamp = message.timestamp;
        item.reply = {
          model:
            typeof details.model === 'string' && details.model
              ? details.model
              : typeof details.agent === 'string'
                ? details.agent
                : undefined,
          durationMs: typeof details.durationMs === 'number' ? details.durationMs : undefined,
        };
      }
    } else if (status !== 'done') {
      this.add(
        'error',
        errText || (status === 'stopped' ? tr('任务已停止', 'Stopped') : tr('任务执行失败', 'Failed')),
      );
    }
  }

  private applySubagentNotify(message: Extract<PiMessage, {role: 'custom'}>): void {
    const details =
      'details' in message && message.details && typeof message.details === 'object'
        ? (message.details as {runs?: unknown})
        : undefined;
    if (!Array.isArray(details?.runs)) return;
    const rawNotify = cleanText(contentText(message.content)).trim();
    const cleanedNotify = rawNotify
      .split('\n')
      .filter(
        (line) =>
          !/^(Background task (?:completed|failed|stopped|paused):|Retention-managed async directory:|Session file:|Parent action:)/i.test(
            line.trim(),
          ),
      )
      .join('\n')
      .trim();
    for (const raw of details.runs) {
      if (!raw || typeof raw !== 'object') continue;
      const run = raw as {
        runId?: unknown;
        status?: unknown;
        durationMs?: unknown;
        output?: unknown;
        sessionValue?: unknown;
        sessionFile?: unknown;
        childRuns?: unknown;
      };
      const runId = typeof run.runId === 'string' ? run.runId : '';
      if (!runId) continue;
      const status = typeof run.status === 'string' ? run.status : 'unreported';
      const durationMs =
        typeof run.durationMs === 'number' && Number.isFinite(run.durationMs) ? run.durationMs : undefined;
      // A batch body has no per-run ownership. Only a single run can inherit it.
      const output =
        typeof run.output === 'string' ? run.output : details.runs.length === 1 ? cleanedNotify : undefined;
      const childRuns: AsyncChildResult[] = Array.isArray(run.childRuns)
        ? run.childRuns.flatMap((child) =>
            child && typeof child.runId === 'string' && typeof child.status === 'string'
              ? [
                  {
                    runId: child.runId,
                    status: child.status,
                    ...(typeof child.workflowKey === 'string' ? {workflowKey: child.workflowKey} : {}),
                    ...(typeof child.agent === 'string' ? {agent: child.agent} : {}),
                  },
                ]
              : [],
          )
        : [];
      const sessionFile =
        (typeof run.sessionFile === 'string' && run.sessionFile) ||
        (typeof run.sessionValue === 'string' && run.sessionValue) ||
        undefined;
      const result = {
        status,
        ...(durationMs !== undefined ? {durationMs} : {}),
        ...(output ? {output} : {}),
        ...(sessionFile ? {sessionFile} : {}),
        ...(childRuns.length ? {childRuns} : {}),
      };
      let matched = false;
      for (const [index, entry] of this.entries.entries()) {
        if (entry.kind === 'tool' && notificationIds(entry.details).includes(runId)) {
          this.entries[index] = {...entry, asyncResult: result};
          matched = true;
        }
      }
      if (!matched) {
        // A fast background job can notify before toolResult supplies its asyncId.
        // Unmatched notices (e.g. another extension's work) must not grow indefinitely.
        this.earlyAsyncResults.delete(runId);
        if (this.earlyAsyncResults.size >= 128) {
          this.earlyAsyncResults.delete(this.earlyAsyncResults.keys().next().value!);
        }
        this.earlyAsyncResults.set(runId, result);
      }
    }
  }

  finish(aborted: boolean): void {
    const stream = this.streamItems(Date.now());
    this.partialTools.clear();
    for (const item of stream) {
      if (item.kind === 'thinking') this.addThinking(item.text, item.durationMs, item.id);
      else if (item.kind === 'tool') this.updateTool(item.id, item, false);
      else this.add('assistant', item.text, item.id);
    }
    this.textIds.clear();
    this.thinkingTimes.clear();
    clearStreamBuffer(this.partialThinking);
    clearStreamBuffer(this.partial);
    for (const entry of this.entries) {
      if (entry.kind === 'tool' && (entry.status === 'running' || entry.status === 'waiting')) {
        this.tool(entry.id, {status: aborted ? 'stopped' : 'incomplete'});
      }
    }
  }
}

export function titleOf(items: Item[]): string {
  const first = items.find((item) => item.kind === 'user');
  return first?.kind === 'user' ? promptTitle(first.text) : tr('新会话', 'New session');
}

export function toolArguments(args: unknown): {summary: string; detail: string; diff?: string} {
  if (!args || typeof args !== 'object') return {summary: '', detail: ''};
  const entries = Object.entries(args);
  if (!entries.length) return {summary: '', detail: ''};
  const fields = new Map(entries);
  const prominent = ['command', 'path', 'file_path', 'pattern', 'query']
    .map((key) => fields.get(key))
    .find((value) => typeof value === 'string' && value);
  let summary = typeof prominent === 'string' ? oneLine(prominent) : '';
  if (!summary) {
    const nested = fields.get('args');
    const nestedFields =
      nested && typeof nested === 'object' && !Array.isArray(nested)
        ? new Map(Object.entries(nested as Record<string, unknown>))
        : undefined;
    const action = fields.get('action');
    const workflow = fields.get('workflow');
    const tasks = fields.get('tasks') ?? nestedFields?.get('tasks');
    const chain = fields.get('chain') ?? nestedFields?.get('chain');
    const label = fields.get('label');
    const agent = fields.get('agent') ?? fields.get('role') ?? fields.get('subagent_type');
    const task = fields.get('task') ?? fields.get('description') ?? fields.get('prompt');
    if (typeof action === 'string' && action.trim()) {
      const options = fields.get('options');
      const topic =
        options && typeof options === 'object' && 'topic' in options && typeof options.topic === 'string'
          ? options.topic
          : '';
      summary = topic ? `${oneLine(action)} · ${oneLine(topic)}` : oneLine(action);
    } else if (Array.isArray(tasks) && tasks.length > 0) {
      const prefix = typeof workflow === 'string' && workflow.trim() ? oneLine(workflow) : 'parallel';
      summary = `${prefix} (${tasks.length} tasks)`;
    } else if (Array.isArray(chain) && chain.length > 0) {
      summary = `chain (${chain.length} steps)`;
    } else if (typeof label === 'string' && label.trim()) {
      summary = oneLine(label);
    } else if (typeof agent === 'string' && agent.trim()) {
      summary =
        typeof task === 'string' && task.trim() ? `${oneLine(agent)} · ${oneLine(task)}` : oneLine(agent);
    } else if (typeof task === 'string' && task.trim()) {
      summary = oneLine(task);
    }
  }

  // Synthesize readable unified diff for edit tools carrying oldText/newText or old_string/new_string.
  const oldStr = fields.get('oldText') ?? fields.get('old_string');
  const newStr = fields.get('newText') ?? fields.get('new_string');
  let diff: string | undefined;
  if (typeof oldStr === 'string' && typeof newStr === 'string') {
    const removed = cleanText(oldStr)
      .split('\n')
      .map((line) => '- ' + line);
    const added = cleanText(newStr)
      .split('\n')
      .map((line) => '+ ' + line);
    diff = [...removed, ...added].join('\n');
  }

  return {
    summary,
    detail:
      typeof prominent === 'string' && entries.length === 1
        ? cleanText(prominent)
        : cleanText(JSON.stringify(args, null, 2)),
    diff,
  };
}
