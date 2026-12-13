import type {
  RpcExtensionUIRequest, RpcExtensionUIResponse, RpcSessionState,
} from '@earendil-works/pi-coding-agent';

import {attachmentPayload, recoverPrompt, type Attachment} from './attachments.js';
import {checkoutBranch, gitHead, gitStatus, localBranches, type GitHead, type GitStatus} from './git.js';
import {PiProcess, type Data, type PiEvent, type PiOptions} from './rpc.js';
import {activeEntries, activeMessages, archiveSession, listSessions, type Session} from './sessions.js';
import {cleanText, contentText, errorText, oneLine, userText} from './text.js';
import {Transcript, type Item} from './transcript.js';

type Phase = 'connecting' | 'ready' | 'working' | 'stopping' | 'switching' | 'offline';
export type Dialog = Extract<RpcExtensionUIRequest, {method: 'select' | 'confirm' | 'input' | 'editor'}>;
type DraftUpdate = {sequence: number; text: string; mode: 'replace' | 'prepend'; sessionId?: string; files?: Attachment[]};

export type SlashCommand = Data<'get_commands'>['commands'][number];

export type Snapshot = {
  phase: Phase; activity: string; notice?: {text: string; error: boolean};
  state?: RpcSessionState; stats?: Data<'get_session_stats'>;
  items: Item[]; sessions: Session[]; commands: SlashCommand[];
  branch?: GitHead; git?: GitStatus;
  dialog?: Dialog; draft?: DraftUpdate; title?: string; pending?: string;
  queue?: {steering: readonly string[]; followUp: readonly string[]}; queuedCount: number; turnStartedAt?: number;
};

export class Chat {
  private value: Snapshot = {
    phase: 'connecting', activity: '正在连接 Pi…', items: [], sessions: [], commands: [], queuedCount: 0,
  };
  private readonly listeners = new Set<() => void>();
  private readonly transcript = new Transcript();
  private readonly rpc: PiProcess;
  private readonly dialogs: Dialog[] = [];
  private readonly dialogTimers = new Map<string, NodeJS.Timeout>();
  private readonly statuses = new Map<string, string>();
  private version = 0;
  private sessionRead = 0;
  private branchChange = 0;
  private draftSequence = 0;
  private runStarted = false;
  private nativeSettled = false;
  private legacyTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(readonly options: PiOptions) {
    this.rpc = new PiProcess(options, event => this.event(event), error => this.offline(error));
  }

  snapshot = (): Snapshot => this.value;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async start(): Promise<void> {
    try {
      this.rpc.start();
      await this.loadHistory();
    } catch (error) {
      this.offline(error);
    }
  }

  async close(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.legacyTimer);
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    await this.rpc.close();
  }

  async prompt(text: string, files: Attachment[] = []): Promise<void> {
    if (this.value.phase !== 'ready' || (!text.trim() && !files.length)) return;
    this.runStarted = false;
    this.set({
      phase: 'working', activity: '等待 Pi…', notice: undefined,
      pending: [cleanText(text), ...files.map(f => '[' + f.name + ']')].filter(Boolean).join('\n'), turnStartedAt: Date.now(),
    });
    try {
      const result = await this.rpc.call({type: 'prompt', ...attachmentPayload(text, files)}, 0);
      if (!this.runStarted && (result?.disposition === 'handled' || !result?.disposition)) {
        if (this.snapshot().phase !== 'stopping') {
          this.set({phase: 'ready', activity: '', pending: undefined, turnStartedAt: undefined});
        }
        await this.refresh();
      }
    } catch (error) {
      this.setDraft(text, 'prepend', files);
      if (this.snapshot().phase !== 'offline') {
        this.set({phase: 'ready', activity: '', pending: undefined, turnStartedAt: undefined});
        this.notice(errorText(error), true);
      }
    }
  }

  async steer(text: string, files: Attachment[] = []): Promise<boolean> {
    if (this.value.phase !== 'working' || (!text.trim() && !files.length)) return false;
    try {
      const res = await this.rpc.call({type: 'steer', ...attachmentPayload(text, files)}, 10_000);
      if (res?.disposition === 'queued' && !this.value.queue) {
        this.set({queuedCount: this.value.queuedCount + 1});
      }
      return true;
    } catch (error) {
      this.setDraft(text, 'prepend', files);
      this.notice('引导发送失败 · ' + errorText(error), true);
      return false;
    }
  }

  async followUp(text: string, files: Attachment[] = []): Promise<boolean> {
    if (this.value.phase !== 'working' || (!text.trim() && !files.length)) return false;
    try {
      const res = await this.rpc.call({type: 'follow_up', ...attachmentPayload(text, files)}, 10_000);
      if (res?.disposition === 'queued' && !this.value.queue) {
        this.set({queuedCount: this.value.queuedCount + 1});
      }
      return true;
    } catch (error) {
      this.setDraft(text, 'prepend', files);
      this.notice('排队发送失败 · ' + errorText(error), true);
      return false;
    }
  }

  async runBash(command: string, excludeFromContext = false): Promise<void> {
    if (this.value.phase !== 'ready' || !command.trim()) return;
    const toolId = 'local-bash-' + Date.now();
    this.transcript.tool(toolId, {name: 'bash', args: {command}, status: 'running', output: ''});
    this.set({
      phase: 'working', activity: '正在执行命令…', notice: undefined,
      items: this.transcript.snapshot(), turnStartedAt: Date.now(),
    });
    const started = Date.now();
    try {
      const result = await this.rpc.call({type: 'bash', command, excludeFromContext}, 0);
      this.transcript.tool(toolId, {
        name: 'bash',
        args: {command},
        output: cleanText(result.output || ''),
        status: result.cancelled ? 'stopped' : result.exitCode ? 'failed' : 'done',
        duration: Date.now() - started,
      });
      this.set({
        phase: 'ready', activity: '', items: this.transcript.snapshot(), turnStartedAt: undefined,
      });
      void this.refresh();
    } catch (error) {
      this.transcript.tool(toolId, {
        name: 'bash', args: {command}, output: errorText(error), status: 'failed', duration: Date.now() - started,
      });
      if (this.snapshot().phase !== 'offline') {
        this.set({
          phase: 'ready', activity: '', items: this.transcript.snapshot(), turnStartedAt: undefined,
        });
        this.notice(errorText(error), true);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.value.phase !== 'working') return;
    this.set({phase: 'stopping', activity: '正在停止…'});
    try {
      const queued = await this.rpc.call({type: 'clear_queue'}, 5_000).catch(() => undefined);
      if (queued) {
        const text = [...queued.steering, ...queued.followUp].map(userText).join('\n');
        if (text) this.setDraft(text, 'prepend');
      }
      this.set({queuedCount: 0});
      if (this.snapshot().phase !== 'stopping') return;
      await Promise.allSettled([
        this.rpc.call({type: 'abort'}),
        this.rpc.call({type: 'abort_bash'}).catch(() => undefined),
      ]);
      if (this.snapshot().phase === 'stopping') this.settle(true);
    } catch (error) {
      if (this.snapshot().phase === 'stopping') this.set({phase: 'working', activity: 'Pi 仍在运行'});
      this.notice(errorText(error), true);
    }
  }

  async compact(customInstructions?: string): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    this.set({phase: 'working', activity: '正在压缩上下文…', notice: undefined, turnStartedAt: Date.now()});
    try {
      await this.rpc.call({type: 'compact', ...(customInstructions ? {customInstructions} : {})}, 0);
      await this.loadHistory();
      this.notice('上下文已压缩');
      return true;
    } catch (error) {
      if (this.snapshot().phase !== 'offline') {
        this.set({phase: 'ready', activity: '', turnStartedAt: undefined});
      }
      this.notice('压缩失败 · ' + errorText(error), true);
      return false;
    }
  }

  async renameSession(name: string): Promise<boolean> {
    if (this.value.phase !== 'ready' || !name.trim()) return false;
    try {
      await this.rpc.call({type: 'set_session_name', name: name.trim()});
      await this.refresh();
      void this.refreshSessions();
      return true;
    } catch (error) {
      this.notice('重命名失败 · ' + errorText(error), true);
      return false;
    }
  }

  async forkMessages() {
    const history = await this.rpc.call({type: 'get_entries'});
    return activeEntries(history).flatMap(entry => {
      if (entry.type !== 'message' || entry.message.role !== 'user') return [];
      const content = entry.message.content;
      return [{entryId: entry.id, content, text: userText(content)}];
    });
  }

  async revisit(turn: number, retry: boolean): Promise<void> {
    const state = this.value.state;
    if (!state || this.value.phase !== 'ready') return;
    try {
      const user = (await this.forkMessages())[turn];
      if (!user || this.value.state?.sessionId !== state.sessionId) throw new Error('找不到原始消息');
      const {text, files} = recoverPrompt(user.content);
      if (retry && files.some(f => 'image' in f) && state.model && !state.model.input.includes('image')) {
        throw new Error('请先切换到支持图片的模型');
      }
      if (!await this.fork(user.entryId)) return;
      if (!retry) return this.setDraft(text, 'replace', files);
      if (state.model && (this.value.state?.model?.id !== state.model.id || this.value.state?.model?.provider !== state.model.provider)) {
        await this.setModel(state.model.provider, state.model.id);
        if (this.value.state?.model?.id !== state.model.id || this.value.state?.model?.provider !== state.model.provider) {
          this.setDraft(text, 'replace', files);
          return this.notice('未能切换模型，请检查草稿后重新发送', true);
        }
      }
      await this.prompt(text, files);
    } catch (error) {
      this.notice(errorText(error), true);
    }
  }

  async clearQueue(restore: boolean) {
    try {
      const res = await this.rpc.call({type: 'clear_queue'});
      this.set({queuedCount: 0, queue: undefined});
      const lines = [...res.steering, ...res.followUp];
      if (restore && lines.length) this.setDraft(lines.map(userText).join('\n\n'), 'prepend');
      this.notice(lines.length ? '已移出队列 · ' + lines.length : '队列已空');
    } catch (error) { this.notice(errorText(error), true); }
  }

  private async fork(entryId: string): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    this.set({phase: 'switching', activity: '正在分叉会话…', notice: undefined});
    try {
      const result = await this.rpc.call({type: 'fork', entryId}, 0);
      if (result.cancelled) {
        this.set({phase: 'ready', activity: ''});
        this.notice('Pi 取消了会话分叉');
        return false;
      }
      await this.loadHistory();
      this.notice('已从历史消息分叉新会话');
      return true;
    } catch (error) {
      if (this.snapshot().phase !== 'offline') this.set({phase: 'ready', activity: ''});
      this.notice('分叉失败 · ' + errorText(error), true);
      return false;
    }
  }

  async forkFromTurn(turnIndex: number): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    this.set({phase: 'switching', activity: '正在分叉会话…', notice: undefined});
    try {
      const original = this.value.state?.sessionId;
      const messages = await this.forkMessages();
      if (!messages[turnIndex]) throw new Error('找不到原始消息');
      const nextUser = messages[turnIndex + 1];
      const result = nextUser
        ? await this.rpc.call({type: 'fork', entryId: nextUser.entryId}, 0)
        : await this.rpc.call({type: 'clone'}, 0);
      if (result.cancelled) {
        this.set({phase: 'ready', activity: ''});
        this.notice('Pi 取消了会话分叉');
        return false;
      }
      await this.loadHistory();
      if (!this.value.state?.sessionId || this.value.state.sessionId === original) {
        throw new Error('未能打开分叉会话');
      }
      return true;
    } catch (error) {
      if (this.snapshot().phase !== 'offline') this.set({phase: 'ready', activity: ''});
      this.notice('分叉失败 · ' + errorText(error), true);
      return false;
    }
  }

  async exportHtml(): Promise<string | undefined> {
    if (this.value.phase !== 'ready') return undefined;
    try {
      const result = await this.rpc.call({type: 'export_html'});
      return result.path;
    } catch (error) {
      this.notice('导出失败 · ' + errorText(error), true);
      return undefined;
    }
  }

  async switchSession(path?: string): Promise<boolean> {
    if (this.value.phase !== 'ready' || (path && path === this.value.state?.sessionFile)) return false;
    this.set({phase: 'switching', activity: '正在读取会话…', notice: undefined});
    try {
      const result = path
        ? await this.rpc.call({type: 'switch_session', sessionPath: path}, 0)
        : await this.rpc.call({type: 'new_session'}, 0);
      if (result?.cancelled) {
        this.set({phase: 'ready', activity: ''});
        this.notice('Pi 取消了会话切换');
        return false;
      }
      await this.loadHistory();
      return this.snapshot().phase === 'ready';
    } catch (error) {
      if (this.snapshot().phase !== 'offline') this.set({phase: 'ready', activity: ''});
      this.notice(errorText(error), true);
      return false;
    }
  }

  models(): Promise<Data<'get_available_models'>['models']> {
    return this.rpc.call({type: 'get_available_models'}).then(result => result.models);
  }

  levels(): Promise<Data<'get_available_thinking_levels'>['levels']> {
    return this.rpc.call({type: 'get_available_thinking_levels'}).then(result => result.levels)
      .catch(() => this.value.state?.model?.reasoning ? ['off', 'minimal', 'low', 'medium', 'high'] : ['off']);
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    await this.changeSetting(() => this.rpc.call({type: 'set_model', provider, modelId}));
  }

  async setLevel(level: RpcSessionState['thinkingLevel']): Promise<void> {
    await this.changeSetting(() => this.rpc.call({type: 'set_thinking_level', level}));
  }

  async cycleLevel(): Promise<RpcSessionState['thinkingLevel'] | undefined> {
    if (this.value.phase !== 'ready') return undefined;
    try {
      const res = await this.rpc.call({type: 'cycle_thinking_level'});
      await this.refresh();
      return res?.level ?? this.value.state?.thinkingLevel;
    } catch {
      const levels = await this.levels().catch((): Data<'get_available_thinking_levels'>['levels'] => []);
      if (levels.length <= 1) return undefined;
      const idx = levels.indexOf(this.value.state?.thinkingLevel ?? 'off');
      const next = levels[(idx + 1) % levels.length]!;
      await this.setLevel(next);
      return next;
    }
  }

  async branches(): Promise<{head?: GitHead; names: string[]}> {
    const change = this.branchChange;
    const [head, git, names] = await Promise.all([
      gitHead(this.options.cwd),
      gitStatus(this.options.cwd),
      localBranches(this.options.cwd),
    ]);
    if (change === this.branchChange) this.set({branch: head, git});
    return {head: this.value.branch, names};
  }

  async refreshGit(): Promise<GitStatus | undefined> {
    const [branch, git] = await Promise.all([gitHead(this.options.cwd), gitStatus(this.options.cwd)]);
    this.set({branch, git});
    return git;
  }

  async switchBranch(name: string): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    this.branchChange++;
    this.set({phase: 'switching', activity: '正在切换分支…', notice: undefined});
    try {
      await checkoutBranch(this.options.cwd, name);
      return true;
    } catch (error) {
      const detail = error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr.split('\n').find(line => line.trim()) : undefined;
      this.notice('切换分支失败 · ' + (detail || errorText(error)), true);
      return false;
    } finally {
      const [branch, git] = await Promise.all([gitHead(this.options.cwd), gitStatus(this.options.cwd)]);
      this.branchChange++;
      if (this.snapshot().phase === 'switching') this.set({branch, git, phase: 'ready', activity: ''});
    }
  }

  addNotice(text: string): void {
    this.transcript.add('notice', text);
    this.set({items: this.transcript.snapshot()});
  }

  reply(result: Omit<Extract<RpcExtensionUIResponse, {value: string}>, 'type' | 'id'>
    | {confirmed: boolean} | {cancelled: true}): void {
    const dialog = this.dialogs[0];
    if (!dialog) return;
    this.rpc.respond({type: 'extension_ui_response', id: dialog.id, ...result});
    this.removeDialog(dialog.id);
  }

  async setArchived(id: string, archived: boolean): Promise<void> {
    await archiveSession(id, archived);
    // A list scan started before the marker changed must not undo this update.
    this.sessionRead++;
    this.set({sessions: this.value.sessions.map(s => s.id === id ? {...s, archived} : s)});
  }

  async refreshSessions(): Promise<void> {
    const epoch = this.version;
    const read = ++this.sessionRead;
    try {
      const sessions = await listSessions(this.options.cwd, this.value.state?.sessionFile);
      if (epoch === this.version && read === this.sessionRead) this.set({sessions});
    } catch (error) {
      if (epoch === this.version && read === this.sessionRead) this.notice('无法读取会话列表 · ' + errorText(error), true);
    }
  }

  private async changeSetting(change: () => Promise<unknown>): Promise<void> {
    if (this.value.phase !== 'ready') return;
    this.set({phase: 'switching', activity: '正在更新设置…', notice: undefined});
    try {
      await change();
      await this.refresh();
    } catch (error) {
      this.notice(errorText(error), true);
    } finally {
      if (this.snapshot().phase === 'switching') this.set({phase: 'ready', activity: ''});
    }
  }

  private async loadHistory(): Promise<void> {
    const epoch = ++this.version;
    const state = await this.rpc.call({type: 'get_state'});
    const [messages, stats, branch, git, commands] = await Promise.all([
      this.rpc.call({type: 'get_entries'}).then(activeMessages)
        .catch(() => this.rpc.call({type: 'get_messages'}).then(data => data.messages)),
      this.rpc.call({type: 'get_session_stats'}).catch(() => undefined),
      gitHead(this.options.cwd),
      gitStatus(this.options.cwd),
      this.rpc.call({type: 'get_commands'}).then(res => res.commands).catch(() => this.value.commands),
    ]);
    if (epoch !== this.version || this.disposed || this.snapshot().phase === 'offline') return;
    this.transcript.reset(messages);
    this.set({
      state, stats, branch, git, commands, items: this.transcript.snapshot(),
      queuedCount: state.pendingMessageCount ?? 0,
      phase: state.isStreaming ? 'working' : 'ready',
      activity: state.isStreaming ? 'Pi 正在运行…' : '',
      turnStartedAt: state.isStreaming ? (this.value.turnStartedAt ?? Date.now()) : undefined,
    });
    void this.refreshSessions();
  }

  private async refresh(): Promise<void> {
    const epoch = this.version;
    const change = this.branchChange;
    const [state, stats, branch, git] = await Promise.all([
      this.rpc.call({type: 'get_state'}).catch(() => undefined),
      this.rpc.call({type: 'get_session_stats'}).catch(() => undefined),
      gitHead(this.options.cwd),
      gitStatus(this.options.cwd),
    ]);
    if (epoch !== this.version || this.disposed || this.value.phase === 'offline') return;
    const previous = this.value.state?.sessionFile;
    this.set({
      state: state ?? this.value.state,
      stats: stats ?? this.value.stats,
      queuedCount: state?.pendingMessageCount ?? 0,
      ...(change === this.branchChange ? {branch, git} : {}),
    });
    if (state && state.sessionFile !== previous) void this.refreshSessions();
  }

  private event(event: PiEvent): void {
    switch (event.type) {
      case 'queue_update':
        this.set({queue: {steering: event.steering, followUp: event.followUp},
          queuedCount: event.steering.length + event.followUp.length});
        return;
      case 'agent_start':
        this.runStarted = true;
        clearTimeout(this.legacyTimer);
        if (this.value.phase !== 'stopping') {
          this.set({phase: 'working', activity: 'Pi 正在思考…', turnStartedAt: this.value.turnStartedAt ?? Date.now()});
        }
        return;
      case 'agent_end':
        this.nativeSettled ||= typeof event.willRetry === 'boolean';
        if (!this.nativeSettled) this.legacyDone();
        return;
      case 'agent_settled':
        this.nativeSettled = true;
        this.settle(event.aborted);
        return;
      case 'message_update':
        this.transcript.update(event);
        if (event.assistantMessageEvent.type === 'thinking_delta') this.activity('Pi 正在推理…');
        else if (event.assistantMessageEvent.type === 'text_delta') this.activity('Pi 正在回复…');
        else if (event.assistantMessageEvent.type === 'toolcall_start') this.activity('正在准备工具调用…');
        this.set({items: this.transcript.snapshot()});
        return;
      case 'message_end':
        this.transcript.message(event.message);
        if (event.message.role === 'user') {
          this.set({
            items: this.transcript.snapshot(),
            pending: undefined,
            queuedCount: this.value.queue ? this.value.queuedCount : Math.max(0, this.value.queuedCount - (this.value.pending ? 0 : 1)),
          });
        } else {
          this.set({items: this.transcript.snapshot()});
        }
        return;
      case 'tool_execution_start':
        this.transcript.tool(event.toolCallId, {name: event.toolName, args: event.args, status: 'running'});
        this.activity('正在运行 ' + oneLine(event.toolName) + '…');
        break;
      case 'tool_execution_update':
        this.transcript.tool(event.toolCallId, {name: event.toolName, status: 'running', output: contentText(event.partialResult?.content)});
        break;
      case 'tool_execution_end':
        this.transcript.tool(event.toolCallId, {
          name: event.toolName, status: event.isError ? 'failed' : 'done', output: contentText(event.result?.content), duration: event.durationMs,
        });
        this.activity('正在整理工具结果…');
        break;
      case 'compaction_start':
        clearTimeout(this.legacyTimer);
        this.activity('正在压缩上下文…');
        return;
      case 'compaction_end':
        if (event.errorMessage) this.transcript.add('error', event.errorMessage);
        void this.refresh();
        break;
      case 'auto_retry_start':
        clearTimeout(this.legacyTimer);
        this.activity('Pi 正在重试 · 第 ' + event.attempt + ' 次');
        return;
      case 'auto_retry_end':
        if (!this.nativeSettled && !event.success) this.legacyDone();
        return;
      case 'session_info_changed':
        if (this.value.state) this.set({state: {...this.value.state, sessionName: event.name}});
        void this.refreshSessions();
        return;
      case 'thinking_level_changed':
        if (this.value.state) this.set({state: {...this.value.state, thinkingLevel: event.level}});
        return;
      case 'extension_ui_request':
        this.extension(event);
        return;
      default:
        return;
    }
    this.set({items: this.transcript.snapshot()});
  }

  private extension(event: RpcExtensionUIRequest): void {
    switch (event.method) {
      case 'notify':
        this.notice(event.message, event.notifyType === 'error' || event.notifyType === 'warning');
        break;
      case 'setTitle':
        this.set({title: oneLine(event.title)});
        break;
      case 'set_editor_text':
        this.setDraft(event.text, 'replace');
        break;
      case 'setStatus':
        if (event.statusText) this.statuses.set(event.statusKey, oneLine(event.statusText));
        else this.statuses.delete(event.statusKey);
        this.activity([...this.statuses.values()].join('  ·  '));
        break;
      case 'select':
      case 'confirm':
      case 'input':
      case 'editor':
        this.dialogs.push(event);
        this.set({dialog: this.dialogs[0]});
        if ('timeout' in event && event.timeout) {
          this.dialogTimers.set(event.id, setTimeout(() => this.removeDialog(event.id), event.timeout));
        }
        break;
    }
  }

  private removeDialog(id: string): void {
    const position = this.dialogs.findIndex(dialog => dialog.id === id);
    if (position >= 0) this.dialogs.splice(position, 1);
    clearTimeout(this.dialogTimers.get(id));
    this.dialogTimers.delete(id);
    this.set({dialog: this.dialogs[0]});
  }

  private legacyDone(): void {
    clearTimeout(this.legacyTimer);
    this.legacyTimer = setTimeout(() => this.settle(this.value.phase === 'stopping'), 300);
  }

  private settle(aborted: boolean): void {
    clearTimeout(this.legacyTimer);
    this.transcript.finish(aborted);
    this.set({
      phase: 'ready',
      activity: [...this.statuses.values()].join('  ·  '),
      items: this.transcript.snapshot(),
      pending: undefined,
      queuedCount: 0, queue: undefined,
      turnStartedAt: undefined,
    });
    if (aborted) this.notice('已停止');
    const id = this.value.state?.sessionId;
    const active = this.value.sessions.find(session => session.id === id);
    if (active) this.set({sessions: [{...active, modified: Date.now()}, ...this.value.sessions.filter(s => s !== active)]});
    else void this.refreshSessions();
    void this.refresh();
  }

  private offline(error: unknown): void {
    if (this.value.phase === 'offline' || this.disposed) return;
    clearTimeout(this.legacyTimer);
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.dialogs.length = 0;
    this.transcript.finish(true);
    this.transcript.add('error', errorText(error));
    this.set({
      phase: 'offline', activity: '', dialog: undefined,
      items: this.transcript.snapshot(), pending: undefined, queuedCount: 0, turnStartedAt: undefined,
    });
    this.notice('Pi 已断开 · Ctrl+Q 退出', true);
  }

  private setDraft(text: string, mode: DraftUpdate['mode'], files?: Attachment[]): void {
    this.set({draft: {sequence: ++this.draftSequence, mode, text: cleanText(text), sessionId: this.value.state?.sessionId, files}});
  }

  private activity(text: string): void {
    if (this.value.phase !== 'stopping') this.set({activity: text});
  }

  private notice(text: string, error = false): void {
    this.set({notice: {text: oneLine(text), error}});
  }

  private set(patch: Partial<Snapshot>): void {
    if (this.disposed) return;
    this.value = {...this.value, ...patch};
    for (const listener of this.listeners) listener();
  }
}
