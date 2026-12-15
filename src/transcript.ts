import type {PiEvent} from './rpc.js';
import type {activeEntries, PiMessage} from './sessions.js';
import {cleanText, contentText, oneLine, promptTitle, userText} from './text.js';

export type ReplyDetails = {model?: string; provider?: string; durationMs?: number; input?: number; output?: number; cost?: number; turnIndex?: number};
export type ModelState = {provider?: string; id: string; name?: string; level?: string};
export type ModelChangeItem = {kind: 'model'; id: string; from: ModelState; to: ModelState; timestamp?: number};
type MessageItem = {kind: 'user' | 'assistant' | 'notice' | 'error'; id: string; text: string; timestamp?: number; failed?: boolean; reply?: ReplyDetails};
export type ThinkingItem = {kind: 'thinking'; id: string; text: string; streaming?: boolean};
export type ToolItem = {
  kind: 'tool'; id: string; name: string; args?: unknown;
  status: 'waiting' | 'running' | 'done' | 'failed' | 'stopped' | 'incomplete';
  output: string; duration?: number;
};
export type Item = MessageItem | ThinkingItem | ToolItem | ModelChangeItem;

function normLevel(level?: string): string | undefined {
  return level && level !== 'off' ? level : undefined;
}

export function sameModelState(a: ModelState, b: ModelState): boolean {
  return (a.provider ?? '') === (b.provider ?? '') && a.id === b.id && normLevel(a.level) === normLevel(b.level);
}

const MAX_TOOL_OUTPUT_CHARS = 128 * 1024;

function capToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  const omitted = output.length - MAX_TOOL_OUTPUT_CHARS;
  return output.slice(0, MAX_TOOL_OUTPUT_CHARS) + `\n… (输出已截断，省略 ${omitted} 字符)`;
}

type StreamBuffer = {
  parts: Map<number, string>;
  endedWithCR: Map<number, boolean>;
  dirty: boolean;
  cached: string;
};

function makeStreamBuffer(): StreamBuffer {
  return {parts: new Map(), endedWithCR: new Map(), dirty: false, cached: ''};
}

function clearStreamBuffer(buf: StreamBuffer): void {
  buf.parts.clear();
  buf.endedWithCR.clear();
  buf.dirty = false;
  buf.cached = '';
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
    buf.dirty = true;
  }
}

function setFinalSegment(buf: StreamBuffer, index: number, content: string): void {
  buf.endedWithCR.delete(index);
  buf.parts.set(index, cleanText(content));
  buf.dirty = true;
}

function readStreamBuffer(buf: StreamBuffer): string {
  if (!buf.dirty) return buf.cached;
  buf.cached = [...buf.parts.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join('\n\n');
  buf.dirty = false;
  return buf.cached;
}

export class Transcript {
  private entries: Item[] = [];
  private tools = new Map<string, number>();
  private partial = makeStreamBuffer();
  private partialThinking = makeStreamBuffer();
  private partialTools = new Map<string, ToolItem>();
  private sequence = 0;
  private userTurns = 0;
  private lastUser = -1;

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
        if (!current && entry.message.role === 'assistant' && entry.message.model && entry.message.model !== 'unknown') {
          current = {
            provider: entry.message.provider,
            id: entry.message.model,
            name: resolveName?.(entry.message.provider, entry.message.model),
            level: currentLevel,
          };
        }
      } else if (entry.type === 'custom_message') {
        this.message({
          role: 'custom', customType: entry.customType, content: entry.content,
          display: entry.display, timestamp: Date.parse(entry.timestamp),
        });
      }
    }
    this.finish(false);
  }

  private clear(): void {
    this.entries = [];
    this.tools.clear();
    clearStreamBuffer(this.partial);
    clearStreamBuffer(this.partialThinking);
    this.partialTools.clear();
    this.userTurns = 0;
    this.lastUser = -1;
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
      id: 'model-' + (++this.sequence),
      from,
      to,
      ...(timestamp !== undefined ? {timestamp} : {}),
    });
    return true;
  }

  snapshot(): Item[] {
    const out: Item[] = [...this.entries];
    const liveThinking = readStreamBuffer(this.partialThinking);
    const liveText = readStreamBuffer(this.partial);
    if (liveThinking) {
      out.push({kind: 'thinking', id: 'stream-thinking', text: liveThinking, streaming: !liveText && this.partialTools.size === 0});
    }
    if (liveText) {
      out.push({kind: 'assistant', id: 'stream', text: liveText});
    }
    for (const pending of this.partialTools.values()) {
      if (!this.tools.has(pending.id)) out.push(pending);
    }
    return out;
  }

  add(kind: MessageItem['kind'], value: string): MessageItem | undefined {
    const text = cleanText(value).replace(/^\n+|\n+$/g, '');
    if (!text.trim()) return;
    const item: MessageItem = {kind, text, id: 'message-' + (++this.sequence)};
    this.entries.push(item);
    return item;
  }

  addThinking(value: string): ThinkingItem | undefined {
    const text = cleanText(value).replace(/^\n+|\n+$/g, '');
    if (!text.trim()) return;
    const item: ThinkingItem = {kind: 'thinking', text, id: 'thinking-' + (++this.sequence)};
    this.entries.push(item);
    return item;
  }

  update(event: Extract<PiEvent, {type: 'message_update'}>): void {
    const part = event.assistantMessageEvent;
    if (part.type === 'text_delta') {
      appendDelta(this.partial, part.contentIndex, part.delta);
    } else if (part.type === 'text_end') {
      setFinalSegment(this.partial, part.contentIndex, part.content);
    } else if (part.type === 'thinking_delta') {
      appendDelta(this.partialThinking, part.contentIndex, part.delta);
    } else if (part.type === 'thinking_end') {
      setFinalSegment(this.partialThinking, part.contentIndex, part.content);
    } else if (part.type === 'toolcall_start') {
      const partialObj = 'partial' in part && part.partial && typeof part.partial === 'object'
        ? part.partial as {content?: unknown}
        : undefined;
      const partialBlock = Array.isArray(partialObj?.content)
        ? partialObj.content[part.contentIndex] as {type?: unknown; id?: unknown; name?: unknown; arguments?: unknown} | undefined
        : undefined;
      let id: string | undefined;
      let name = '工具';
      let args: unknown;
      if (partialBlock && partialBlock.type === 'toolCall' && typeof partialBlock.id === 'string') {
        id = partialBlock.id;
        name = typeof partialBlock.name === 'string' && partialBlock.name ? partialBlock.name : '工具';
        args = partialBlock.arguments;
      } else if ('id' in part && typeof part.id === 'string') {
        id = part.id;
        name = 'toolName' in part && typeof part.toolName === 'string' && part.toolName ? part.toolName : '工具';
      }
      if (id) {
        if (this.tools.has(id)) {
          this.tool(id, {name, ...(args !== undefined ? {args} : {}), status: 'waiting'});
        } else {
          const prev = this.partialTools.get(id);
          this.partialTools.set(id, {
            kind: 'tool', id, name, args: args ?? prev?.args, status: 'waiting', output: prev?.output ?? '',
          });
        }
      }
    } else if (part.type === 'toolcall_end' && 'toolCall' in part && part.toolCall && typeof part.toolCall.id === 'string') {
      const {id, name, arguments: args} = part.toolCall;
      if (this.tools.has(id)) {
        this.tool(id, {name: name || '工具', args});
      } else {
        const prev = this.partialTools.get(id);
        this.partialTools.set(id, {
          kind: 'tool', id, name: name || prev?.name || '工具', args, status: prev?.status ?? 'waiting', output: prev?.output ?? '',
        });
      }
    }
  }

  message(message: PiMessage): void {
    switch (message.role) {
      case 'user': {
        const item = this.add('user', userText(message.content));
        if (item) {
          item.timestamp = message.timestamp;
          this.userTurns++;
          this.lastUser = this.entries.length - 1;
        }
        break;
      }
      case 'assistant': {
        clearStreamBuffer(this.partial);
        clearStreamBuffer(this.partialThinking);
        this.partialTools.clear();
        let last: MessageItem | undefined;
        if (!Array.isArray(message.content)) {
          last = this.add('assistant', contentText(message.content));
        } else {
          let blocks: typeof message.content = [];
          for (const block of message.content) {
            if (block.type === 'thinking') {
              last = this.add('assistant', contentText(blocks)) ?? last;
              blocks = [];
              if ('thinking' in block && typeof block.thinking === 'string') {
                this.addThinking(block.thinking);
              }
              continue;
            }
            if (block.type !== 'toolCall') {
              blocks.push(block);
              continue;
            }
            last = this.add('assistant', contentText(blocks)) ?? last;
            blocks = [];
            this.tool(block.id, {name: block.name, args: block.arguments});
          }
          last = this.add('assistant', contentText(blocks)) ?? last;
        }
        if (last && message.stopReason !== 'toolUse' && message.stopReason !== 'pending' && message.stopReason !== 'deferred') {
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
          this.entries[this.lastUser] = {...user, failed};
        }
        if (failed) this.add('error', message.errorMessage || '本次请求失败');
        break;
      }
      case 'toolResult':
        this.tool(message.toolCallId, {
          name: message.toolName, output: contentText(message.content), status: message.isError ? 'failed' : 'done',
        });
        break;
      case 'custom':
        if (message.display) this.add('notice', contentText(message.content));
        break;
      case 'bashExecution':
        this.tool('shell-' + (++this.sequence), {
          name: 'bash', args: {command: message.command}, output: cleanText(message.output),
          status: message.cancelled ? 'stopped' : message.exitCode ? 'failed' : 'done',
        });
        break;
    }
  }

  tool(id: string, update: Partial<Omit<ToolItem, 'kind' | 'id'>>): void {
    const cleanUpdate: Partial<Omit<ToolItem, 'kind' | 'id'>> = {};
    if (update.name !== undefined) cleanUpdate.name = update.name;
    if (update.args !== undefined) cleanUpdate.args = update.args;
    if (update.status !== undefined) cleanUpdate.status = update.status;
    if (update.output !== undefined) cleanUpdate.output = capToolOutput(update.output);
    if (update.duration !== undefined) cleanUpdate.duration = update.duration;

    const position = this.tools.get(id);
    const previous = position === undefined ? this.partialTools.get(id) : this.entries[position];
    const entry: ToolItem = previous?.kind === 'tool'
      ? {...previous, ...cleanUpdate}
      : {kind: 'tool', id, name: '工具', status: 'waiting', output: '', ...cleanUpdate};
    this.partialTools.delete(id);
    if (position === undefined) {
      this.tools.set(id, this.entries.length);
      this.entries.push(entry);
    } else {
      this.entries[position] = entry;
    }
  }

  finish(aborted: boolean): void {
    this.addThinking(readStreamBuffer(this.partialThinking));
    this.add('assistant', readStreamBuffer(this.partial));
    clearStreamBuffer(this.partialThinking);
    clearStreamBuffer(this.partial);
    for (const pending of this.partialTools.values()) {
      if (!this.tools.has(pending.id)) {
        this.tool(pending.id, {
          name: pending.name,
          args: pending.args,
          output: pending.output,
          status: aborted ? 'stopped' : 'incomplete',
        });
      }
    }
    this.partialTools.clear();
    for (const entry of this.entries) {
      if (entry.kind === 'tool' && (entry.status === 'running' || entry.status === 'waiting')) {
        this.tool(entry.id, {status: aborted ? 'stopped' : 'incomplete'});
      }
    }
  }
}

export function titleOf(items: Item[]): string {
  const first = items.find(item => item.kind === 'user');
  return first?.kind === 'user' ? promptTitle(first.text) : '新会话';
}

export function toolArguments(args: unknown): {summary: string; detail: string; diff?: string} {
  if (!args || typeof args !== 'object') return {summary: '', detail: ''};
  const entries = Object.entries(args);
  if (!entries.length) return {summary: '', detail: ''};
  const fields = new Map(entries);
  const prominent = ['command', 'path', 'file_path', 'pattern', 'query']
    .map(key => fields.get(key)).find(value => typeof value === 'string' && value);
  const summary = typeof prominent === 'string' ? oneLine(prominent) : '';

  // Synthesize readable unified diff for edit tools carrying oldText/newText or old_string/new_string.
  const oldStr = fields.get('oldText') ?? fields.get('old_string');
  const newStr = fields.get('newText') ?? fields.get('new_string');
  let diff: string | undefined;
  if (typeof oldStr === 'string' && typeof newStr === 'string') {
    const removed = cleanText(oldStr).split('\n').map(line => '- ' + line);
    const added = cleanText(newStr).split('\n').map(line => '+ ' + line);
    diff = [...removed, ...added].join('\n');
  }

  return {
    summary,
    detail: typeof prominent === 'string' && entries.length === 1
      ? cleanText(prominent)
      : cleanText(JSON.stringify(args, null, 2)),
    diff,
  };
}
