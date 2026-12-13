import type {PiEvent} from './rpc.js';
import type {PiMessage} from './sessions.js';
import {cleanText, contentText, oneLine, promptTitle, userText} from './text.js';

export type ReplyDetails = {model?: string; provider?: string; durationMs?: number; input?: number; output?: number; cost?: number; turnIndex?: number};
type MessageItem = {kind: 'user' | 'assistant' | 'notice' | 'error'; id: string; text: string; failed?: boolean; reply?: ReplyDetails};
export type ThinkingItem = {kind: 'thinking'; id: string; text: string; streaming?: boolean};
export type ToolItem = {
  kind: 'tool'; id: string; name: string; args?: unknown;
  status: 'waiting' | 'running' | 'done' | 'failed' | 'stopped' | 'incomplete';
  output: string; duration?: number;
};
export type Item = MessageItem | ThinkingItem | ToolItem;

export class Transcript {
  private entries: Item[] = [];
  private tools = new Map<string, number>();
  private partial = new Map<number, string>();
  private partialThinking = new Map<number, string>();
  private sequence = 0;
  private userTurns = 0;
  private lastUser = -1;

  reset(messages: PiMessage[]): void {
    this.entries = [];
    this.tools.clear();
    this.partial.clear();
    this.partialThinking.clear();
    this.userTurns = 0;
    this.lastUser = -1;
    for (const message of messages) this.message(message);
    this.finish(false);
  }

  snapshot(): Item[] {
    const out: Item[] = [...this.entries];
    const liveThinking = this.liveText(this.partialThinking);
    const liveText = this.liveText(this.partial);
    if (liveThinking) {
      out.push({kind: 'thinking', id: 'stream-thinking', text: liveThinking, streaming: !liveText});
    }
    if (liveText) {
      out.push({kind: 'assistant', id: 'stream', text: liveText});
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
      this.partial.set(part.contentIndex, (this.partial.get(part.contentIndex) ?? '') + part.delta);
    } else if (part.type === 'text_end') {
      this.partial.set(part.contentIndex, part.content);
    } else if (part.type === 'thinking_delta') {
      this.partialThinking.set(part.contentIndex, (this.partialThinking.get(part.contentIndex) ?? '') + part.delta);
    } else if (part.type === 'thinking_end') {
      this.partialThinking.set(part.contentIndex, part.content);
    } else if (part.type === 'toolcall_start' && 'id' in part && typeof part.id === 'string') {
      const toolName = 'toolName' in part && typeof part.toolName === 'string' ? part.toolName : '工具';
      this.tool(part.id, {name: toolName, status: 'waiting'});
    }
  }

  message(message: PiMessage): void {
    switch (message.role) {
      case 'user':
        this.userTurns++;
        this.lastUser = this.entries.length;
        this.add('user', userText(message.content));
        break;
      case 'assistant': {
        this.partial.clear();
        this.partialThinking.clear();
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
    const position = this.tools.get(id);
    const previous = position === undefined ? undefined : this.entries[position];
    const entry: ToolItem = previous?.kind === 'tool'
      ? {...previous, ...update}
      : {kind: 'tool', id, name: '工具', status: 'waiting', output: '', ...update};
    if (position === undefined) {
      this.tools.set(id, this.entries.length);
      this.entries.push(entry);
    } else {
      this.entries[position] = entry;
    }
  }

  finish(aborted: boolean): void {
    this.addThinking(this.liveText(this.partialThinking));
    this.add('assistant', this.liveText(this.partial));
    this.partialThinking.clear();
    this.partial.clear();
    for (const entry of this.entries) {
      if (entry.kind === 'tool' && (entry.status === 'running' || entry.status === 'waiting')) {
        this.tool(entry.id, {status: aborted ? 'stopped' : 'incomplete'});
      }
    }
  }

  private liveText(map: Map<number, string>): string {
    return cleanText([...map.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join('\n\n'));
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
