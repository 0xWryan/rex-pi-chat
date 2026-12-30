import {tr} from './locale.js';
import {matchesStepReceipt, stepPrompt, type StepPlan} from './plan-steps.js';
import {randomUUID} from 'node:crypto';
import type {
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcSessionState,
} from '@earendil-works/pi-coding-agent';

import {attachmentPayload, messagePictures, recoverPrompt, type Attachment} from './attachments.js';
import {checkoutBranch, gitSummary, localBranches, type GitHead, type GitStatus} from './git.js';
import {
  buildOrchestrationDetails,
  directActivity,
  OrchestratorWidgetTracker,
  runClaudeCli,
  runCodexCli,
  type ClaudeStreamState,
  type DirectWorkerArgs,
  type OrchestratedTaskResult,
} from './orchestrator.js';
import {PiProcess, type Data, type PiEvent, type PiOptions} from './rpc.js';
import {
  activeEntries,
  archiveSession,
  listSessions,
  pinSession,
  readSessionOrigin,
  reserveBranchName,
  type BranchKind,
  type ForkOrigin,
  type Session,
} from './sessions.js';
import {cleanText, contentText, errorText, modelName, oneLine, redactError, userText} from './text.js';
import {
  activeDetailsActivity,
  isSubagentTool,
  parseAsyncWidgetSnapshot,
  type AsyncStatusSnapshot,
} from './subagents.js';
import {hasReplyText, sameModelState, titleOf, Transcript, type Item, type ModelState} from './transcript.js';

type Phase = 'connecting' | 'ready' | 'working' | 'stopping' | 'switching' | 'offline';
type FreshState = {state: RpcSessionState; stats?: Data<'get_session_stats'>};
type ActiveWork = 'prompt' | 'bash' | 'compact' | 'worker';
export type Dialog = Extract<RpcExtensionUIRequest, {method: 'select' | 'confirm' | 'input' | 'editor'}>;
type DraftUpdate = {
  sequence: number;
  text: string;
  mode: 'replace' | 'prepend';
  sessionId?: string;
  files?: Attachment[];
};

export type SlashCommand = Data<'get_commands'>['commands'][number];
export type ExtensionWidget = {key: string; lines: string[]; placement: 'aboveEditor' | 'belowEditor'};

export type Snapshot = {
  stepPlan?: StepPlan;
  canGuide: boolean;
  interruptedTurn?: number;
  phase: Phase;
  activity: string;
  notice?: {text: string; error: boolean};
  state?: RpcSessionState;
  stats?: Data<'get_session_stats'>;
  forkOrigin?: ForkOrigin;
  modelNames: ReadonlyMap<string, string>;
  items: Item[];
  sessions: Session[];
  commands: SlashCommand[];
  commandsReady?: boolean;
  branch?: GitHead;
  git?: GitStatus;
  dialog?: Dialog;
  draft?: DraftUpdate;
  title?: string;
  pending?: string;
  pendingUserText?: string;
  queue?: {steering: readonly string[]; followUp: readonly string[]};
  queuedCount: number;
  turnStartedAt?: number;
  asyncSubagents?: AsyncStatusSnapshot;
  widgets: readonly ExtensionWidget[];
};

const FLUSH_INTERVAL_MS = 30;
const DIRECT_FLUSH_INTERVAL_MS = 40;
const MAX_BASH_STREAM_CHARS = 262_144;

function sameGitHead(a?: GitHead, b?: GitHead): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.name === b.name && a.detached === b.detached;
}

function sameGitStatus(a?: GitStatus, b?: GitStatus): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.dirty !== b.dirty ||
    a.staged !== b.staged ||
    a.modified !== b.modified ||
    a.untracked !== b.untracked
  )
    return false;
  if (a.files.length !== b.files.length) return false;
  for (let i = 0; i < a.files.length; i++) if (a.files[i] !== b.files[i]) return false;
  return true;
}

// An unrelated successful invocation of the same tool is not a retry.
// File tools (edit/write/read) normalize by target path so corrected oldText or
// paginated reads on the same file recover while different paths stay isolated.
function planToolKey(name: string, args: unknown) {
  if (!args || typeof args !== 'object') return undefined;
  if (
    (name === 'edit' || name === 'write' || name === 'read') &&
    'path' in args &&
    typeof args.path === 'string' &&
    args.path
  ) {
    return JSON.stringify([name, {path: args.path}]);
  }
  return JSON.stringify([name, args]);
}

export class Chat {
  private readonly plans = new Map<string, StepPlan>();
  private step?: {
    plan: StepPlan;
    receipt: string;
    confirmed: boolean;
    failed: boolean;
    failedTools: Set<string>;
    checking: boolean;
    timer: NodeJS.Timeout;
  };
  planning = false;
  private guarded = false;
  private value: Snapshot = {
    canGuide: false,
    phase: 'connecting',
    activity: 'Connecting…',
    modelNames: new Map(),
    items: [],
    sessions: [],
    commands: [],
    queuedCount: 0,
    widgets: [],
  };
  private readonly listeners = new Set<() => void>();
  private readonly transcript = new Transcript();
  private rpc: PiProcess;
  private readonly dialogs: Dialog[] = [];
  private localApproval?: {dialog: Dialog; finish: (ok: boolean) => void};
  private readonly dialogTimers = new Map<string, NodeJS.Timeout>();
  private readonly statuses = new Map<string, string>();
  private readonly asyncWidgets = new Map<string, AsyncStatusSnapshot>();
  private readonly customWidgets = new Map<string, ExtensionWidget>();
  private readonly runningTools = new Map<string, {name: string; args?: unknown; details?: unknown}>();
  private readonly modelCatalog = new Map<string, string>();
  private modelRequest?: Promise<Data<'get_available_models'>['models']>;
  private modelCache?: {models: Data<'get_available_models'>['models']; expires: number};
  private commandRequest?: Promise<SlashCommand[] | undefined>;
  private sessionRequest?: {epoch: number; read: number; file?: string; promise: Promise<void>};
  private gitRequest?: {change: number; work: number; promise: Promise<GitStatus | undefined>};
  private stateRequest?: {version: number; epoch: number; promise: Promise<FreshState | undefined>};
  private version = 0;
  private sessionRead = 0;
  private creatingBranch = false;
  private pinWrite?: Promise<void>;
  private branchChange = 0;
  private draftSequence = 0;
  private workEpoch = 0;
  private stateRefreshEpoch = 0;
  private activeWork?: ActiveWork;
  private activeBashToolId?: string;
  private activeBashOutput = '';
  private activeWorkerAbort?: AbortController;
  private readonly directTracker = new OrchestratorWidgetTracker();
  private runStarted = false;
  private promptPreflight = false;
  private preflightStopRequested = false;
  private pendingPreflight?: {
    runEpoch: number;
    sessionEpoch: number;
    sourceSessionId?: string;
    text?: string;
    files?: Attachment[];
    recovered: boolean;
  };
  private orphanedSettled = 0;
  private reloadSessionOverride?: string;
  private lastObservedSessionFile?: string;
  private nativeSettled = false;
  private promptFailed = false;
  private cyclingLevel = false;
  private cyclingModel = false;
  private reloading = false;
  private legacyTimer?: NodeJS.Timeout;
  private stopTimer?: NodeJS.Timeout;
  private stopCheck = 0;
  private flushTimer?: NodeJS.Timeout;
  private pendingActivity?: string;
  private disposed = false;

  constructor(
    readonly options: PiOptions & {stopTimeoutMs?: number; stepTimeoutMs?: number},
    private readonly markStartup?: (stage: string) => void,
  ) {
    this.rpc = this.createRpc(options.session);
  }

  private createRpc(session?: string): PiProcess {
    const rpc = new PiProcess(
      {...this.options, ...(session ? {session} : {})},
      (event) => {
        if (this.rpc === rpc) this.event(event);
      },
      (error) => {
        if (this.rpc === rpc) this.offline(error);
      },
    );
    return rpc;
  }

  snapshot = (): Snapshot => this.value;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  async start(): Promise<void> {
    try {
      this.markStartup?.('rpc_start');
      this.rpc.start();
      await this.loadHistory(this.markStartup);
    } catch (error) {
      this.offline(error);
    }
  }

  async close(): Promise<void> {
    this.pauseStep();
    this.disposed = true;
    this.localApproval?.finish(false);
    this.activeWorkerAbort?.abort();
    this.activeWorkerAbort = undefined;
    clearTimeout(this.legacyTimer);
    this.clearStopTimer();
    this.cancelFlush();
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.dialogs.length = 0;
    this.directTracker.clear();
    await this.rpc.close();
  }

  clearPlan() {
    const plan = this.value.stepPlan;
    if (!plan || this.step || this.value.phase === 'working' || this.value.phase === 'stopping') return;
    this.plans.delete(plan.sessionId);
    this.set({});
  }

  skipPlanStep(plan: StepPlan): 'advanced' | 'completed' | false {
    if (
      this.disposed ||
      this.step ||
      this.planning ||
      this.value.phase !== 'ready' ||
      this.value.state?.sessionId !== plan.sessionId ||
      this.value.queuedCount ||
      this.value.dialog ||
      this.value.stepPlan !== plan ||
      plan.status !== 'paused' ||
      !plan.steps[plan.done]
    )
      return false;
    const done = plan.done + 1;
    if (done >= plan.steps.length) {
      this.plans.set(plan.sessionId, {...plan, done, status: 'completed'});
      this.set({});
      return 'completed';
    }
    const next: StepPlan = {...plan, done, status: 'paused'};
    this.plans.set(plan.sessionId, next);
    this.set({});
    return this.startPlan(next, false) ? 'advanced' : false;
  }

  startPlan(plan: StepPlan, retry = false): boolean {
    if (
      this.disposed ||
      this.step ||
      this.planning ||
      this.value.phase !== 'ready' ||
      this.value.state?.sessionId !== plan.sessionId ||
      this.value.queuedCount ||
      this.value.dialog ||
      !plan.steps[plan.done] ||
      (retry && this.value.stepPlan !== plan)
    )
      return false;
    const running: StepPlan = {...plan, status: 'running'};
    const receipt = '[step-ok:' + randomUUID().slice(0, 8) + ']';
    const rpc = this.rpc;
    const timer = setTimeout(
      () => {
        if (this.step?.plan !== running || this.rpc !== rpc || this.disposed) return;
        this.offline(
          new Error(
            tr('计划步骤超时，结果未知，请重连核对', 'Plan step timed out. Reconnect and check the outcome.'),
          ),
        );
        void rpc.close().catch(() => undefined);
      },
      this.options.stepTimeoutMs ?? 15 * 60_000,
    );
    timer.unref();
    this.plans.set(plan.sessionId, running);
    this.step = {
      plan: running,
      receipt,
      confirmed: false,
      failed: false,
      failedTools: new Set(),
      checking: false,
      timer,
    };
    void this.prompt(stepPrompt(running, receipt, retry), [], 'step').catch((error) => {
      if (this.step?.plan === running) this.enterSessionDesync(error);
    });
    return true;
  }

  private pauseStep() {
    if (!this.step) return;
    const {timer, plan} = this.step;
    clearTimeout(timer);
    this.step = undefined;
    this.plans.set(plan.sessionId, {...plan, status: 'paused'});
  }

  // A prompt response only acknowledges dispatch. Require the final message,
  // native settlement and a fresh idle state for this exact session.
  private async confirmStep() {
    const step = this.step;
    if (!step || step.checking) return;
    step.checking = true;
    const {plan} = step;
    const epoch = this.workEpoch;
    const rpc = this.rpc;
    const current = await rpc.call({type: 'get_state'}, 5000).catch(() => undefined);
    if (this.step !== step || this.disposed || rpc !== this.rpc || epoch !== this.workEpoch) return;
    const file = this.value.state?.sessionFile;
    if (
      !current ||
      current.sessionId !== plan.sessionId ||
      (file && current.sessionFile !== file) ||
      current.isStreaming !== false ||
      current.isCompacting
    ) {
      this.enterSessionDesync(
        new Error(tr('无法确认步骤结束或会话归属', 'Cannot verify step or session')),
        file,
      );
      return;
    }
    if (
      step.failed ||
      step.failedTools.size > 0 ||
      !step.confirmed ||
      current.pendingMessageCount ||
      this.value.queuedCount ||
      this.value.dialog
    ) {
      this.settle(false);
      return;
    }
    clearTimeout(step.timer);
    this.step = undefined;
    const done = plan.done + 1;
    const finished = done === plan.steps.length;
    const next: StepPlan = {...plan, done, status: finished ? 'completed' : 'paused'};
    this.plans.set(plan.sessionId, next);
    this.settle(false);
    if (!finished && this.value.stepPlan === next && this.workEpoch === epoch + 1) this.startPlan(next);
  }

  async prompt(
    text: string,
    files: Attachment[] = [],
    source: 'local' | 'peer' | 'step' = 'local',
    recoveryText = text,
  ): Promise<boolean> {
    if (
      /^\/__pi_chat_plan\b/i.test(text.trimStart()) ||
      (this.planning && (source === 'peer' || /^[!/]/.test(text.trimStart())))
    )
      return false;
    if (this.value.phase !== 'ready' || (!text.trim() && !files.length)) return false;
    if (source !== 'step' && this.value.stepPlan?.status === 'completed') this.clearPlan();
    const planning = this.planning;
    const rpc = this.rpc;
    const runEpoch = ++this.workEpoch;
    const sessionEpoch = this.version;
    const sourceSessionId = this.value.state?.sessionId;
    this.activeWork = 'prompt';
    this.promptFailed = false;
    this.runStarted = false;
    this.promptPreflight = true;
    this.preflightStopRequested = false;
    this.pendingPreflight = {
      runEpoch,
      sessionEpoch,
      sourceSessionId,
      text: source === 'local' ? recoveryText : undefined,
      files: source === 'local' ? files : undefined,
      recovered: false,
    };
    this.clearStopTimer();
    this.stateRefreshEpoch++;
    this.set({
      phase: 'working',
      activity: 'Waiting…',
      notice: undefined,
      pending: [cleanText(text), ...files.map((f) => '[' + f.name + ']')].filter(Boolean).join('\n'),
      pendingUserText: source === 'local' ? cleanText(recoveryText) : '',
      turnStartedAt: Date.now(),
    });
    try {
      if (planning || this.guarded) {
        const {commands} = await rpc.call({type: 'get_commands'}, 5000);
        if (!commands.some((c) => c.source === 'extension' && c.name === '__pi_chat_plan')) {
          throw new Error(tr('只读保护不可用，已取消发送', 'Plan guard unavailable. Prompt cancelled'));
        }
        if (
          this.disposed ||
          this.rpc !== rpc ||
          this.preflightStopRequested ||
          this.version !== sessionEpoch ||
          this.workEpoch !== runEpoch ||
          this.planning !== planning
        )
          throw new Error('Plan cancelled');
        if (planning) this.guarded = true;
        const ack = await rpc.call(
          {type: 'prompt', message: '/__pi_chat_plan ' + (planning ? 'on' : 'off')},
          5000,
        );
        if (ack?.disposition !== 'handled') throw new Error('Plan guard was not acknowledged');
        this.guarded = planning;
        if (
          this.preflightStopRequested ||
          this.disposed ||
          this.rpc !== rpc ||
          this.version !== sessionEpoch ||
          this.workEpoch !== runEpoch ||
          this.planning !== planning
        )
          throw new Error('Plan cancelled');
      }
      const result = await rpc.call({type: 'prompt', ...attachmentPayload(text, files)}, 0);
      if (
        this.disposed ||
        this.rpc !== rpc ||
        this.snapshot().phase === 'offline' ||
        this.version !== sessionEpoch ||
        this.workEpoch !== runEpoch
      )
        return true;
      this.clearStopTimer();
      this.promptPreflight = false;
      this.pendingPreflight = undefined;
      if (this.preflightStopRequested) {
        this.preflightStopRequested = false;
        if (result?.disposition === 'started' || this.runStarted) {
          void rpc.call({type: 'abort'}).catch(() => undefined);
          this.armStopWatchdog(runEpoch, sessionEpoch, rpc);
          return true;
        }
        this.activeWork = undefined;
        if (this.snapshot().phase === 'stopping') this.settle(true);
        return true;
      }
      if (!this.runStarted && (result?.disposition === 'handled' || !result?.disposition)) {
        this.activeWork = undefined;
        if (this.snapshot().phase !== 'stopping') {
          this.set({
            phase: 'ready',
            activity: this.statusLine(),
            pending: undefined,
            turnStartedAt: undefined,
          });
        }
        const prevSessionFile = this.value.state?.sessionFile;
        const prevSessionId = this.value.state?.sessionId;
        const prevMessageCount = this.value.state?.messageCount;
        const fresh = await this.refreshState();
        if (this.workEpoch !== runEpoch || this.version !== sessionEpoch || this.rpc !== rpc || this.disposed)
          return true;
        const current = fresh?.state;
        const sessionChanged = Boolean(
          current && (current.sessionFile !== prevSessionFile || current.sessionId !== prevSessionId),
        );
        if (current && (sessionChanged || current.messageCount !== prevMessageCount)) {
          try {
            await this.loadHistory(undefined, fresh);
          } catch (loadError) {
            if (sessionChanged) {
              this.enterSessionDesync(loadError, this.lastObservedSessionFile ?? current.sessionFile);
              return true;
            }
            throw loadError;
          }
        } else {
          void this.refreshGit();
        }
      }
      return true;
    } catch (error) {
      const stillCurrent =
        !this.disposed && this.rpc === rpc && this.version === sessionEpoch && this.workEpoch === runEpoch;
      if (!stillCurrent) {
        if (source === 'peer') throw error;
        return true;
      }
      this.clearStopTimer();
      this.promptPreflight = false;
      this.preflightStopRequested = false;
      const preflight = this.pendingPreflight;
      this.pendingPreflight = undefined;
      this.activeWork = undefined;
      if (source === 'local' && !preflight?.recovered) {
        this.setDraft(recoveryText, 'prepend', files, sourceSessionId);
      }
      if (this.snapshot().phase !== 'offline') {
        this.set({
          phase: 'ready',
          activity: this.statusLine(),
          pending: undefined,
          turnStartedAt: undefined,
          notice: {text: oneLine(errorText(error)), error: true},
        });
      }
      if (source === 'peer') throw error;
      return true;
    }
  }

  async steer(text: string, files: Attachment[] = [], source: 'local' | 'peer' = 'local'): Promise<boolean> {
    if (this.step || this.planning || this.guarded) return false;
    if (this.value.phase !== 'working' || (!text.trim() && !files.length)) return false;
    if (this.activeWork && this.activeWork !== 'prompt') {
      this.notice(
        this.activeWork === 'bash'
          ? tr(
              'Shell 命令执行期间无法发送引导，请等待完成或按 Esc 停止',
              'Cannot steer shell commands · Esc to stop',
            )
          : this.activeWork === 'worker'
            ? tr(
                '直连 CLI 任务运行期间无法发送引导，请等待完成或按 Esc 停止',
                'Cannot steer a direct CLI task · Esc to stop',
              )
            : tr(
                '上下文压缩期间无法发送引导，请等待完成或按 Esc 停止',
                'Cannot steer during compaction · Esc to stop',
              ),
        true,
      );
      return false;
    }
    const rpc = this.rpc;
    const sessionEpoch = this.version;
    const sourceSessionId = this.value.state?.sessionId;
    try {
      const res = await rpc.call({type: 'steer', ...attachmentPayload(text, files)}, 10_000);
      if (
        !this.disposed &&
        this.rpc === rpc &&
        this.version === sessionEpoch &&
        this.value.state?.sessionId === sourceSessionId &&
        this.value.phase === 'working' &&
        res?.disposition === 'queued' &&
        !this.value.queue
      ) {
        this.stateRefreshEpoch++;
        this.set({queuedCount: this.value.queuedCount + 1});
      }
      return true;
    } catch (error) {
      if (source === 'peer') throw error;
      this.setDraft(text, 'prepend', files, sourceSessionId);
      if (
        !this.disposed &&
        this.rpc === rpc &&
        this.version === sessionEpoch &&
        this.value.state?.sessionId === sourceSessionId
      ) {
        this.notice(tr('引导发送失败 · ', 'Steering failed · ') + errorText(error), true);
      }
      return false;
    }
  }

  async followUp(text: string, files: Attachment[] = []): Promise<boolean> {
    if (this.step || this.planning || this.guarded) return false;
    if (this.value.phase !== 'working' || (!text.trim() && !files.length)) return false;
    if (this.activeWork && this.activeWork !== 'prompt') {
      this.notice(
        this.activeWork === 'bash'
          ? tr(
              'Shell 命令执行期间无法排队跟进，请等待完成或按 Esc 停止',
              'Cannot queue during shell commands',
            )
          : this.activeWork === 'worker'
            ? tr(
                '直连 CLI 任务运行期间无法排队跟进，请等待完成或按 Esc 停止',
                'Cannot queue during CLI tasks',
              )
            : tr('上下文压缩期间无法排队跟进，请等待完成或按 Esc 停止', 'Cannot queue during compaction'),
        true,
      );
      return false;
    }
    const rpc = this.rpc;
    const sessionEpoch = this.version;
    const sourceSessionId = this.value.state?.sessionId;
    try {
      const res = await rpc.call({type: 'follow_up', ...attachmentPayload(text, files)}, 10_000);
      if (
        !this.disposed &&
        this.rpc === rpc &&
        this.version === sessionEpoch &&
        this.value.state?.sessionId === sourceSessionId &&
        this.value.phase === 'working' &&
        res?.disposition === 'queued' &&
        !this.value.queue
      ) {
        this.stateRefreshEpoch++;
        this.set({queuedCount: this.value.queuedCount + 1});
      }
      return true;
    } catch (error) {
      this.setDraft(text, 'prepend', files, sourceSessionId);
      if (
        !this.disposed &&
        this.rpc === rpc &&
        this.version === sessionEpoch &&
        this.value.state?.sessionId === sourceSessionId
      ) {
        this.notice(tr('排队发送失败 · ', 'Queue failed · ') + errorText(error), true);
      }
      return false;
    }
  }

  async runBash(command: string, excludeFromContext = false): Promise<void> {
    if (this.planning) return;
    if (this.value.phase !== 'ready' || !command.trim()) return;
    const runEpoch = ++this.workEpoch;
    const sessionEpoch = this.version;
    const toolId = 'local-bash-' + Date.now() + '-' + runEpoch;
    this.activeWork = 'bash';
    this.activeBashToolId = toolId;
    this.activeBashOutput = '';
    this.transcript.tool(toolId, {name: 'bash', args: {command}, status: 'running', output: ''});
    this.set({
      phase: 'working',
      activity: 'Running…',
      notice: undefined,
      items: this.transcript.snapshot(),
      turnStartedAt: Date.now(),
    });
    const started = Date.now();
    try {
      const result = await this.rpc.call({type: 'bash', command, excludeFromContext}, 0);
      if (this.activeBashToolId === toolId) {
        this.activeBashToolId = undefined;
        this.activeBashOutput = '';
      }
      if (this.disposed || this.version !== sessionEpoch) return;
      this.cancelFlush();
      this.transcript.tool(toolId, {
        name: 'bash',
        args: {command},
        output: cleanText(result.output || ''),
        status: result.cancelled ? 'stopped' : result.exitCode ? 'failed' : 'done',
        duration: Date.now() - started,
      });
      const phase = this.snapshot().phase;
      if (this.workEpoch === runEpoch && (phase === 'working' || phase === 'stopping')) {
        this.activeWork = undefined;
        this.set({
          phase: 'ready',
          activity: this.statusLine(),
          items: this.transcript.snapshot(),
          turnStartedAt: undefined,
        });
      } else {
        this.set({items: this.transcript.snapshot()});
      }
      void this.refresh();
    } catch (error) {
      if (this.activeBashToolId === toolId) {
        this.activeBashToolId = undefined;
        this.activeBashOutput = '';
      }
      if (this.disposed || this.version !== sessionEpoch) return;
      this.cancelFlush();
      this.transcript.tool(toolId, {
        name: 'bash',
        args: {command},
        output: errorText(error),
        status: 'failed',
        duration: Date.now() - started,
      });
      if (this.workEpoch === runEpoch && this.snapshot().phase !== 'offline') {
        this.activeWork = undefined;
        this.set({
          phase: 'ready',
          activity: this.statusLine(),
          items: this.transcript.snapshot(),
          turnStartedAt: undefined,
          notice: {text: oneLine(errorText(error)), error: true},
        });
      } else {
        this.set({items: this.transcript.snapshot()});
      }
    }
  }

  // Launch local Claude Code CLI or Codex CLI directly (0 main-LLM latency/cost), stream live into SubagentPanel,
  // and silently sync a structured summary into Pi's session context so follow-up turns stay aware of the result.
  async runDirectWorker(
    target: 'claude' | 'codex',
    options: DirectWorkerArgs & {rawCommand?: string; executable?: string},
  ): Promise<OrchestratedTaskResult | undefined> {
    if (this.planning || this.value.phase !== 'ready' || !options.task.trim()) return undefined;
    const runEpoch = ++this.workEpoch;
    const sessionEpoch = this.version;
    const toolId = `direct-${target}-${Date.now().toString(36)}-${runEpoch}`;
    const childId = `${toolId}-0`;
    const agentLabel = options.name ? `${target} · ${oneLine(options.name)}` : target;
    const workerLabel =
      (target === 'claude' ? 'Claude Code' : 'Codex') + (options.name ? ' · ' + oneLine(options.name) : '');
    const displayCommand = options.rawCommand?.trim() || `/${target} ${options.task}`;
    const ac = new AbortController();
    this.activeWork = 'worker';
    this.activeWorkerAbort = ac;

    const userItem = this.transcript.add('user', displayCommand);
    if (userItem) {
      userItem.timestamp = Date.now();
      userItem.localOnly = true;
      userItem.directWorker = true;
    }
    this.transcript.tool(toolId, {
      name: 'orchestrate_agents',
      args: {
        target,
        task: options.task,
        ...(options.name ? {name: options.name} : {}),
        ...(options.model ? {model: options.model} : {}),
        ...(options.worktree ? {worktree: options.worktree} : {}),
        ...(options.resumeId ? {resumeId: options.resumeId} : {}),
        ...(options.sandbox ? {sandbox: options.sandbox} : {}),
        ...(options.permissionMode ? {permissionMode: options.permissionMode} : {}),
      },
      status: 'running',
      output: '',
      startedAt: Date.now(),
    });
    this.directTracker.startRun(toolId, agentLabel, [
      {
        id: childId,
        kind: target,
        agent: agentLabel,
        model: options.model,
      },
    ]);
    let directSyncTimer: NodeJS.Timeout | undefined;
    let pendingDirectActivity: string | undefined;
    const flushDirectWidget = () => {
      clearTimeout(directSyncTimer);
      directSyncTimer = undefined;
      const activity = pendingDirectActivity;
      pendingDirectActivity = undefined;
      if (this.disposed || this.version !== sessionEpoch || this.workEpoch !== runEpoch) return;
      this.asyncWidgets.set('pi-chat-direct-worker', this.directTracker.snapshot());
      this.set({
        asyncSubagents: this.mergedAsyncSubagents(),
        ...(activity && this.value.phase !== 'stopping' && this.value.activity !== activity
          ? {activity}
          : {}),
      });
    };
    const scheduleDirectWidget = (activity?: string) => {
      if (activity !== undefined) pendingDirectActivity = activity;
      if (directSyncTimer) return;
      directSyncTimer = setTimeout(flushDirectWidget, DIRECT_FLUSH_INTERVAL_MS);
      directSyncTimer.unref?.();
    };
    this.asyncWidgets.set('pi-chat-direct-worker', this.directTracker.snapshot());
    this.set({
      phase: 'working',
      activity: 'Starting ' + workerLabel + '…',
      notice: undefined,
      items: this.transcript.snapshot(),
      asyncSubagents: this.mergedAsyncSubagents(),
      turnStartedAt: Date.now(),
    });

    const onProgress = (st: ClaudeStreamState) => {
      if (this.disposed || this.version !== sessionEpoch || this.workEpoch !== runEpoch) return;
      this.directTracker.updateChild(toolId, childId, {
        state: 'running',
        model: st.model,
        progressText: st.progressText,
        currentTool: st.currentTool,
        turnCount: st.turnCount,
        toolCount: st.toolCount,
      });
      scheduleDirectWidget(this.value.phase === 'stopping' ? undefined : directActivity(st, workerLabel));
    };

    let res: OrchestratedTaskResult;
    try {
      const run = target === 'claude' ? runClaudeCli : runCodexCli;
      res = await run({
        ...options,
        cwd: this.options.cwd,
        runId: childId,
        signal: ac.signal,
        onProgress,
      });
    } catch (error) {
      res = {
        runId: childId,
        target,
        agent: agentLabel,
        task: options.task,
        status: 'failed',
        exitCode: 1,
        durationMs: Date.now() - (userItem?.timestamp ?? Date.now()),
        error: errorText(error),
        output: '',
      };
    } finally {
      clearTimeout(directSyncTimer);
      directSyncTimer = undefined;
      pendingDirectActivity = undefined;
    }

    if (this.activeWorkerAbort === ac) this.activeWorkerAbort = undefined;
    if (this.disposed || this.version !== sessionEpoch) return res;

    const orchestration = buildOrchestrationDetails([res]);
    this.directTracker.updateChild(toolId, childId, {
      state: res.status === 'done' ? 'completed' : res.status,
      model: res.model,
      progressText:
        res.status === 'done' ? oneLine(res.output).slice(0, 80) : res.error || tr('执行失败', 'Failed'),
      endedAt: Date.now(),
    });
    this.directTracker.finishRun(toolId, res.status === 'failed');
    this.asyncWidgets.set('pi-chat-direct-worker', this.directTracker.snapshot());

    this.transcript.tool(toolId, {
      name: 'orchestrate_agents',
      status: res.status,
      output:
        res.status === 'done'
          ? res.output || tr('(无文本输出)', '(no text)')
          : res.error || tr('执行失败', 'Failed'),
      duration: res.durationMs,
      details: orchestration,
    });
    const sessionTag = res.claudeSessionId
      ? `resumeId: \`${res.claudeSessionId}\``
      : res.codexSessionId
        ? `resumeId: \`${res.codexSessionId}\``
        : '';
    const worktreeTag = res.worktreePath ? `worktree: \`${res.worktreePath}\`` : '';
    const metaFooter = [sessionTag, worktreeTag].filter(Boolean).join(' · ');

    if (res.status === 'done') {
      const body = [
        res.output.trim() || tr('(已完成，无文本输出)', '(completed with no text)'),
        metaFooter ? `\n\n> ${metaFooter}` : '',
      ].join('');
      const replyItem = this.transcript.add('assistant', body);
      if (replyItem) {
        replyItem.directWorker = true;
        replyItem.timestamp = Date.now();
        replyItem.reply = {
          model: res.model ? `${agentLabel} (${res.model})` : agentLabel,
          durationMs: res.durationMs,
          input: res.usage?.input,
          output: res.usage?.output,
          cost: res.usage?.cost || undefined,
        };
      }
    } else {
      const errMsg =
        res.status === 'stopped'
          ? tr(`${agentLabel} 已停止`, `${agentLabel} stopped`) + (res.error ? ` · ${res.error}` : '')
          : tr(
              `${agentLabel} 执行失败 · ${res.error || '未知错误'}`,
              `${agentLabel} failed · ${res.error || 'Unknown error'}`,
            );
      this.transcript.add('error', errMsg);
    }

    if (this.workEpoch !== runEpoch) return res;
    this.set({
      activity: 'Saving…',
      items: this.transcript.snapshot(),
      asyncSubagents: this.mergedAsyncSubagents(),
    });
    try {
      // Unknown slash commands are ordinary model prompts in Pi. Verify before sending.
      const {commands} = await this.rpc.call({type: 'get_commands'}, 5_000);
      if (!commands.some((cmd) => cmd.source === 'extension' && cmd.name === '__orch_record')) {
        throw new Error(tr('未加载直连记录扩展', 'Recording extension unavailable'));
      }
      const excerpt = (res.output || res.error || '').trim().slice(0, 6000);
      const recordPayload = {
        toolId,
        command: displayCommand,
        target,
        task: options.task,
        agent: agentLabel,
        status: res.status,
        model: res.model,
        durationMs: res.durationMs,
        // Keep the legacy preview bounded. The nested result holds the full response.
        output: res.output.slice(0, 8000),
        error: res.error,
        resumeId: res.claudeSessionId ?? res.codexSessionId,
        worktreePath: res.worktreePath,
        orchestration,
        summary: [
          `[直连 ${agentLabel} 执行结果 · ${res.status}]`,
          `任务: ${options.task}`,
          res.worktreePath ? `Worktree: ${res.worktreePath}` : '',
          (res.claudeSessionId ?? res.codexSessionId)
            ? `Resume ID: ${res.claudeSessionId ?? res.codexSessionId}`
            : '',
          excerpt ? `输出:\n${excerpt}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      };
      const result = await this.rpc.call(
        {
          type: 'prompt',
          message: '/__orch_record ' + JSON.stringify(recordPayload),
        },
        5_000,
      );
      if (result?.disposition !== 'handled')
        throw new Error(tr('Pi 未处理直连记录命令', 'Pi did not handle the recording command'));
      // message_end normally confirms the record before the RPC response. Older
      // runtimes may only expose the saved entry through get_entries.
      const pending = this.transcript
        .snapshot()
        .some((item) => item.kind === 'user' && item.id === userItem?.id && item.localOnly);
      if (pending) {
        const entries = activeEntries(await this.rpc.call({type: 'get_entries'}, 5_000));
        const record = entries.findLast(
          (entry) =>
            entry.type === 'custom_message' &&
            entry.customType === 'pi-chat-direct-worker' &&
            entry.details &&
            typeof entry.details === 'object' &&
            'toolId' in entry.details &&
            entry.details.toolId === toolId,
        );
        const user = entries.find((entry) => entry.id === record?.parentId);
        if (
          user?.type !== 'message' ||
          user.message.role !== 'user' ||
          !this.transcript.confirmDirectUser(toolId)
        ) {
          throw new Error(tr('未找到对应的 Pi 会话记录', 'Pi session entry not found'));
        }
      }
    } catch (error) {
      if (!this.disposed && this.version === sessionEpoch && this.workEpoch === runEpoch) {
        this.notice(
          tr('直连结果未确认保存到 Pi 会话 · ', 'Could not confirm recording · ') + errorText(error),
          true,
        );
      }
    } finally {
      if (!this.disposed && this.version === sessionEpoch && this.workEpoch === runEpoch) {
        this.activeWork = undefined;
        this.set({
          phase: 'ready',
          activity: this.statusLine(),
          items: this.transcript.snapshot(),
          turnStartedAt: undefined,
        });
        void this.refreshGit();
      }
    }
    return res;
  }

  async stop(): Promise<void> {
    if (this.value.phase === 'stopping' && this.promptPreflight && !this.runStarted) {
      await this.verifyPreflightStop(this.workEpoch, this.version, this.rpc);
      return;
    }
    if (this.value.phase !== 'working') return;
    const work = this.activeWork;
    const rpc = this.rpc;
    const runEpoch = this.workEpoch;
    const sessionEpoch = this.version;
    const sourceSessionId = this.value.state?.sessionId;
    if (work === 'worker') {
      if (!this.activeWorkerAbort) return;
      this.set({phase: 'stopping', activity: 'Stopping CLI…'});
      this.activeWorkerAbort?.abort();
      return;
    }
    if (this.promptPreflight && !this.runStarted) this.preflightStopRequested = true;
    this.set({phase: 'stopping', activity: 'Stopping…'});
    try {
      let cleared = false;
      try {
        const queued = await rpc.call({type: 'clear_queue'}, 5_000);
        cleared = true;
        const lines = [...queued.steering, ...queued.followUp];
        if (lines.length) this.restoreQueuedDraft(lines, sourceSessionId);
      } catch {
        // Keep queue state intact if clear_queue failed.
      }
      if (cleared && this.rpc === rpc && this.version === sessionEpoch) {
        this.stateRefreshEpoch++;
        this.set({queuedCount: 0, queue: undefined});
      }
      if (this.snapshot().phase !== 'stopping' || this.rpc !== rpc || this.workEpoch !== runEpoch) return;
      if (work === 'bash') {
        await rpc.call({type: 'abort_bash'});
        if (this.snapshot().phase === 'stopping' && this.rpc === rpc && this.workEpoch === runEpoch)
          this.settle(true);
      } else {
        const [abortResult] = await Promise.allSettled([
          rpc.call({type: 'abort'}),
          rpc.call({type: 'abort_bash'}).catch(() => undefined),
        ]);
        if (abortResult.status === 'rejected') throw abortResult.reason;
        if (this.snapshot().phase === 'stopping' && this.rpc === rpc && this.workEpoch === runEpoch) {
          if (!(this.promptPreflight && !this.runStarted)) {
            if (work === 'prompt' || this.activeWork === 'prompt') this.orphanedSettled++;
            this.settle(true);
          } else {
            this.armStopWatchdog(runEpoch, sessionEpoch, rpc);
          }
        }
      }
    } catch (error) {
      if (this.rpc !== rpc || this.workEpoch !== runEpoch) return;
      this.preflightStopRequested = false;
      if (this.snapshot().phase === 'stopping') {
        this.set({
          phase: 'working',
          activity: 'Running…',
          notice: {text: oneLine(errorText(error)), error: true},
        });
      } else if (this.snapshot().phase !== 'offline') {
        this.notice(errorText(error), true);
      }
    }
  }

  async compact(customInstructions?: string): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    const runEpoch = ++this.workEpoch;
    this.activeWork = 'compact';
    this.set({phase: 'working', activity: 'Compacting…', notice: undefined, turnStartedAt: Date.now()});
    try {
      await this.rpc.call({type: 'compact', ...(customInstructions ? {customInstructions} : {})}, 0);
      if (this.workEpoch === runEpoch) this.activeWork = undefined;
      await this.loadHistory();
      this.notice(tr('上下文已压缩', 'Context compacted'));
      return true;
    } catch (error) {
      if (this.workEpoch === runEpoch) {
        this.activeWork = undefined;
        if (this.snapshot().phase !== 'offline') {
          this.set({phase: 'ready', activity: this.statusLine(), turnStartedAt: undefined});
        }
      }
      this.notice(tr('压缩失败 · ', 'Compaction failed · ') + errorText(error), true);
      return false;
    }
  }

  private applySessionName(name?: string) {
    const {state, sessions, items} = this.value;
    if (!state) return;
    const sessionName = oneLine(name ?? '') || undefined;
    const title = sessionName || titleOf(items);
    this.stateRefreshEpoch++;
    // A directory scan started before the rename may still contain the old title.
    this.set({
      state: {...state, sessionName},
      sessions: sessions.map((s) => (s.id === state.sessionId ? {...s, title, customName: sessionName} : s)),
    });
    if (this.sessionRequest) {
      this.sessionRead++;
      void this.refreshSessions();
    }
  }

  async renameSession(name: string): Promise<boolean> {
    const title = oneLine(name);
    if (this.value.phase !== 'ready' || !title) return false;
    const epoch = this.version;
    try {
      await this.rpc.call({type: 'set_session_name', name: title});
      // Some Pi versions acknowledge the command without emitting session_info_changed.
      if (epoch === this.version && !this.disposed && this.value.state?.sessionName !== title) {
        this.applySessionName(title);
      }
      return true;
    } catch (error) {
      this.notice(tr('重命名失败 · ', 'Rename failed · ') + errorText(error), true);
      return false;
    }
  }

  async forkMessages() {
    const history = await this.rpc.call({type: 'get_entries'});
    return activeEntries(history).flatMap((entry) => {
      if (entry.type !== 'message' || entry.message.role !== 'user') return [];
      const content = entry.message.content;
      return [{entryId: entry.id, content, text: userText(content)}];
    });
  }

  async sessionTree(): Promise<Data<'get_tree'>> {
    return this.rpc.call({type: 'get_tree'});
  }

  async forkAtEntry(entryId: string): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    return this.createBranch('fork', entryId);
  }

  retryInPlace(item: Item) {
    if (this.disposed || this.value.phase !== 'ready' || !this.value.items.includes(item)) return;
    try {
      const content = this.transcript.failedPrompt(item);
      if (!content) throw new Error(tr('找不到原始消息', 'Original message missing'));
      const {text, files} = recoverPrompt(content);
      const model = this.value.state?.model;
      if (files.some((f) => 'image' in f) && model && !model.input.includes('image'))
        throw new Error(tr('请先切换到支持图片的模型', 'Choose a model with image support'));
      void this.prompt(text, files).then((accepted) => {
        if (!accepted && !this.disposed && this.value.items.includes(item))
          this.notice(tr('当前模式无法重发此消息', 'Cannot resend in the current mode'), true);
      });
    } catch (error) {
      this.notice(errorText(error), true);
    }
  }

  async revisit(turn: number, retry: boolean): Promise<void> {
    const state = this.value.state;
    if (!state || this.value.phase !== 'ready') return;
    this.set({phase: 'switching', activity: 'Loading messages…', notice: undefined});
    try {
      const user = (await this.forkMessages())[turn];
      if (!user || this.value.state?.sessionId !== state.sessionId)
        throw new Error(tr('找不到原始消息', 'Original message missing'));
      const {text, files} = recoverPrompt(user.content);
      if (retry && files.some((f) => 'image' in f) && state.model && !state.model.input.includes('image')) {
        throw new Error(tr('请先切换到支持图片的模型', 'Choose a model with image support'));
      }
      if (!(await this.createBranch('fork', user.entryId))) return;
      if (!retry) return this.setDraft(text, 'replace', files);
      if (
        state.model &&
        (this.value.state?.model?.id !== state.model.id ||
          this.value.state?.model?.provider !== state.model.provider)
      ) {
        await this.setModel(state.model.provider, state.model.id);
        if (
          this.value.state?.model?.id !== state.model.id ||
          this.value.state?.model?.provider !== state.model.provider
        ) {
          this.setDraft(text, 'replace', files);
          return this.notice(
            tr('未能切换模型，请检查草稿后重新发送', 'Model switch failed. Review the draft before sending.'),
            true,
          );
        }
      }
      await this.prompt(text, files);
    } catch (error) {
      if (this.snapshot().phase === 'switching') this.set({phase: 'ready', activity: this.statusLine()});
      this.notice(errorText(error), true);
    }
  }

  async clearQueue(restore: boolean) {
    const rpc = this.rpc;
    const sessionEpoch = this.version;
    const sourceSessionId = this.value.state?.sessionId;
    try {
      const res = await rpc.call({type: 'clear_queue'});
      const lines = [...res.steering, ...res.followUp];
      if (restore && lines.length) this.restoreQueuedDraft(lines, sourceSessionId);
      if (
        !this.disposed &&
        this.rpc === rpc &&
        this.version === sessionEpoch &&
        this.value.state?.sessionId === sourceSessionId
      ) {
        this.stateRefreshEpoch++;
        this.set({queuedCount: 0, queue: undefined});
        this.notice(
          lines.length
            ? tr('已移出队列 · ', 'Removed from queue · ') + lines.length
            : tr('队列已空', 'Queue empty'),
        );
      }
    } catch (error) {
      if (
        !this.disposed &&
        this.rpc === rpc &&
        this.version === sessionEpoch &&
        this.value.state?.sessionId === sourceSessionId
      ) {
        this.notice(errorText(error), true);
      }
    }
  }

  private async createBranch(kind: BranchKind, entryId?: string): Promise<boolean> {
    const original = this.value.state;
    if (!original) return false;
    const copy = kind === 'copy';
    const rpc = this.rpc;
    const source = {
      id: original.sessionId,
      title:
        oneLine(original.sessionName ?? '') ||
        this.value.sessions.find((s) => s.id === original.sessionId)?.customName ||
        titleOf(this.value.items),
    };
    this.creatingBranch = true;
    this.set({
      phase: 'switching',
      activity: copy ? 'Cloning session…' : 'Forking session…',
      notice: undefined,
    });
    let branched = false;
    let targetSessionFile: string | undefined;
    try {
      // Forking after the last reply also uses Pi's clone RPC.
      const result =
        entryId === undefined
          ? await rpc.call({type: 'clone'}, 0)
          : await rpc.call({type: 'fork', entryId}, 0);
      if (this.disposed || rpc !== this.rpc || this.snapshot().phase === 'offline') return false;
      if (result?.cancelled) {
        this.notice(
          copy ? tr('Pi 取消了会话克隆', 'Clone cancelled') : tr('Pi 取消了会话分叉', 'Fork cancelled'),
        );
        return false;
      }
      branched = true;
      const state = {...(await rpc.call({type: 'get_state'}))};
      targetSessionFile = state.sessionFile;
      if (!state.sessionId || state.sessionId === original.sessionId) {
        branched = false;
        throw new Error(tr('未能打开新会话', 'Cannot open new session'));
      }
      let warning: string | undefined;
      try {
        const name = await reserveBranchName(this.options.cwd, kind, source, {
          id: state.sessionId,
          file: state.sessionFile,
        });
        try {
          if (this.disposed || rpc !== this.rpc) {
            await name.release();
            return false;
          }
          await rpc.call({type: 'set_session_name', name: name.title});
          state.sessionName = name.title;
        } catch (error) {
          await name.release().catch(() => undefined);
          throw error;
        }
      } catch (error) {
        warning =
          tr('已创建会话，自动命名失败 · ', 'Session created, automatic naming failed · ') + errorText(error);
      }
      if (this.disposed || rpc !== this.rpc) return false;
      await this.loadHistory(undefined, {state});
      if (warning) this.notice(warning, true);
      return this.snapshot().phase === 'ready';
    } catch (error) {
      if (branched && !this.disposed && rpc === this.rpc && this.snapshot().phase !== 'offline') {
        this.enterSessionDesync(error, this.lastObservedSessionFile ?? targetSessionFile);
        return false;
      }
      this.notice(
        (copy ? tr('克隆失败 · ', 'Clone failed · ') : tr('分叉失败 · ', 'Fork failed · ')) +
          errorText(error),
        true,
      );
      return false;
    } finally {
      this.creatingBranch = false;
      if (this.snapshot().phase === 'switching') this.set({phase: 'ready', activity: this.statusLine()});
    }
  }

  async forkFromTurn(turnIndex: number): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    this.set({phase: 'switching', activity: 'Forking session…', notice: undefined});
    try {
      const original = this.value.state?.sessionId;
      const messages = await this.forkMessages();
      if (!messages[turnIndex]) throw new Error(tr('找不到原始消息', 'Original message missing'));
      if (this.value.state?.sessionId !== original) throw new Error(tr('会话已变化', 'Session changed'));
      return await this.createBranch('fork', messages[turnIndex + 1]?.entryId);
    } catch (error) {
      if (this.snapshot().phase !== 'offline') this.set({phase: 'ready', activity: this.statusLine()});
      this.notice(tr('分叉失败 · ', 'Fork failed · ') + errorText(error), true);
      return false;
    }
  }

  async exportHtml(): Promise<string | undefined> {
    if (this.value.phase !== 'ready') return undefined;
    try {
      const result = await this.rpc.call({type: 'export_html'});
      return result.path;
    } catch (error) {
      this.notice(tr('导出失败 · ', 'Export failed · ') + errorText(error), true);
      return undefined;
    }
  }

  async cloneSession(): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    return this.createBranch('copy');
  }

  async reload(): Promise<boolean> {
    if (
      this.disposed ||
      this.reloading ||
      (this.value.phase !== 'ready' && this.value.phase !== 'offline' && this.value.phase !== 'stopping')
    )
      return false;
    this.reloading = true;
    if (this.value.phase === 'stopping') this.recoverPreflightDraft();
    const session = this.reloadSessionOverride ?? this.value.state?.sessionFile ?? this.options.session;
    const previous = this.rpc;
    const next = this.createRpc(session);
    this.rpc = next;
    this.version++;
    this.workEpoch++;
    this.stateRefreshEpoch++;
    clearTimeout(this.legacyTimer);
    this.legacyTimer = undefined;
    this.clearStopTimer();
    this.cancelFlush();
    this.activeWork = undefined;
    this.activeWorkerAbort?.abort();
    this.activeWorkerAbort = undefined;
    this.activeBashToolId = undefined;
    this.activeBashOutput = '';
    this.guarded = false;
    this.runStarted = false;
    this.promptPreflight = false;
    this.preflightStopRequested = false;
    this.pendingPreflight = undefined;
    this.orphanedSettled = 0;
    this.localApproval?.finish(false);
    this.dialogs.length = 0;
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.statuses.clear();
    this.directTracker.clear();
    this.asyncWidgets.clear();
    this.customWidgets.clear();
    this.runningTools.clear();
    this.modelCatalog.clear();
    this.modelRequest = undefined;
    this.modelCache = undefined;
    this.commandRequest = undefined;
    this.set({
      phase: 'connecting',
      activity: 'Reloading Pi…',
      commands: [],
      commandsReady: false,
      modelNames: new Map(),
      notice: undefined,
      dialog: undefined,
      widgets: [],
      asyncSubagents: undefined,
    });
    try {
      await previous.close().catch(() => undefined);
      if (this.disposed || this.rpc !== next) return false;
      next.start();
      await this.loadHistory();
      return this.snapshot().phase === 'ready';
    } catch (error) {
      if (this.rpc === next) this.offline(error);
      return false;
    } finally {
      this.reloading = false;
    }
  }

  async switchSession(path?: string): Promise<boolean> {
    if (this.value.phase !== 'ready' || (path && path === this.value.state?.sessionFile)) return false;
    const rpc = this.rpc;
    this.set({phase: 'switching', activity: 'Loading session…', notice: undefined});
    let switched = false;
    try {
      const result = path
        ? await rpc.call({type: 'switch_session', sessionPath: path}, 0)
        : await rpc.call({type: 'new_session'}, 0);
      if (this.disposed || this.rpc !== rpc || this.snapshot().phase === 'offline') return false;
      if (result?.cancelled) {
        this.set({phase: 'ready', activity: this.statusLine()});
        this.notice(tr('Pi 取消了会话切换', 'Switch cancelled'));
        return false;
      }
      switched = true;
      await this.loadHistory();
      return this.snapshot().phase === 'ready';
    } catch (error) {
      if (this.disposed || this.rpc !== rpc || this.snapshot().phase === 'offline') return false;
      if (!switched) {
        try {
          await this.loadHistory();
          if (!this.disposed && this.rpc === rpc && this.snapshot().phase !== 'offline') {
            this.notice(errorText(error), true);
          }
          return false;
        } catch (syncError) {
          this.enterSessionDesync(syncError, this.lastObservedSessionFile);
          return false;
        }
      }
      this.enterSessionDesync(error, this.lastObservedSessionFile ?? path);
      return false;
    }
  }

  models(): Promise<Data<'get_available_models'>['models']> {
    if (this.modelCache && Date.now() < this.modelCache.expires)
      return Promise.resolve(this.modelCache.models);
    if (this.modelRequest) return this.modelRequest;
    const rpc = this.rpc;
    const request = rpc
      .call({type: 'get_available_models'})
      .then(({models}) => {
        if (rpc === this.rpc && !this.disposed && Array.isArray(models)) {
          this.modelCache = {models, expires: Date.now() + 30_000};
          if (this.registerModels(models)) this.set({modelNames: new Map(this.modelCatalog)});
        }
        return models;
      })
      .finally(() => {
        if (this.modelRequest === request) this.modelRequest = undefined;
      });
    this.modelRequest = request;
    return request;
  }

  levels(): Promise<Data<'get_available_thinking_levels'>['levels']> {
    return this.rpc
      .call({type: 'get_available_thinking_levels'})
      .then((result) => result.levels)
      .catch(() =>
        this.value.state?.model?.reasoning ? ['off', 'minimal', 'low', 'medium', 'high'] : ['off'],
      );
  }

  async setModel(provider: string, modelId: string): Promise<boolean> {
    return this.changeSetting(() => this.rpc.call({type: 'set_model', provider, modelId}));
  }

  async cycleModel(): Promise<RpcSessionState['model'] | undefined> {
    if (this.value.phase !== 'ready' || this.cyclingModel) return undefined;
    this.cyclingModel = true;
    try {
      const res = await this.rpc.call({type: 'cycle_model'});
      if (res?.model) {
        this.stateRefreshEpoch++;
        await this.refreshState();
      }
      return this.value.state?.model ?? res?.model;
    } catch {
      return undefined;
    } finally {
      this.cyclingModel = false;
    }
  }

  async setLevel(level: RpcSessionState['thinkingLevel']): Promise<void> {
    await this.changeSetting(() => this.rpc.call({type: 'set_thinking_level', level}));
  }

  async setSteeringMode(mode: 'all' | 'one-at-a-time'): Promise<void> {
    await this.changeSetting(() => this.rpc.call({type: 'set_steering_mode', mode}));
  }

  async setFollowUpMode(mode: 'all' | 'one-at-a-time'): Promise<void> {
    await this.changeSetting(() => this.rpc.call({type: 'set_follow_up_mode', mode}));
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    await this.changeSetting(() => this.rpc.call({type: 'set_auto_compaction', enabled}));
  }

  async setAutoRetry(enabled: boolean): Promise<void> {
    await this.changeSetting(() => this.rpc.call({type: 'set_auto_retry', enabled}));
  }

  async cycleLevel(): Promise<RpcSessionState['thinkingLevel'] | undefined> {
    if (this.value.phase !== 'ready' || this.cyclingLevel) return undefined;
    this.cyclingLevel = true;
    try {
      const res = await this.rpc.call({type: 'cycle_thinking_level'});
      if (res?.level !== undefined) {
        this.stateRefreshEpoch++;
        await this.refreshState();
      }
      return res?.level ?? this.value.state?.thinkingLevel;
    } catch {
      const levels = await this.levels().catch((): Data<'get_available_thinking_levels'>['levels'] => []);
      if (levels.length <= 1) return undefined;
      const idx = levels.indexOf(this.value.state?.thinkingLevel ?? 'off');
      const next = levels[(idx + 1) % levels.length]!;
      await this.setLevel(next);
      return next;
    } finally {
      this.cyclingLevel = false;
    }
  }

  async branches(): Promise<{head?: GitHead; names: string[]}> {
    const [, names] = await Promise.all([this.refreshGit(), localBranches(this.options.cwd)]);
    return {head: this.value.branch, names};
  }

  refreshGit(): Promise<GitStatus | undefined> {
    const change = this.branchChange;
    const work = this.workEpoch;
    const pending = this.gitRequest;
    if (pending && pending.change === change && pending.work === work) return pending.promise;
    const promise = this.readGit(change, work).finally(() => {
      if (this.gitRequest?.promise === promise) this.gitRequest = undefined;
    });
    this.gitRequest = {change, work, promise};
    return promise;
  }

  private async readGit(change: number, work: number): Promise<GitStatus | undefined> {
    const {branch, git} = await gitSummary(this.options.cwd);
    if (
      change === this.branchChange &&
      this.gitRequest?.work === work &&
      !this.disposed &&
      (!sameGitHead(this.value.branch, branch) || !sameGitStatus(this.value.git, git))
    ) {
      this.set({branch, git});
    }
    return git;
  }

  async switchBranch(name: string): Promise<boolean> {
    if (this.planning) return false;
    if (this.value.phase !== 'ready') return false;
    this.branchChange++;
    this.set({phase: 'switching', activity: 'Switching branch…', notice: undefined});
    try {
      await checkoutBranch(this.options.cwd, name);
      return true;
    } catch (error) {
      const detail =
        error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
          ? error.stderr.split('\n').find((line) => line.trim())
          : undefined;
      this.notice(tr('切换分支失败 · ', 'Branch switch failed · ') + (detail || errorText(error)), true);
      return false;
    } finally {
      const {branch, git} = await gitSummary(this.options.cwd);
      this.branchChange++;
      if (this.snapshot().phase === 'switching')
        this.set({branch, git, phase: 'ready', activity: this.statusLine()});
    }
  }

  addNotice(text: string): void {
    this.transcript.add('notice', text);
    this.set({items: this.transcript.snapshot()});
  }

  prefillDraft(text: string, mode: DraftUpdate['mode'] = 'replace'): void {
    this.setDraft(text, mode);
  }

  // Reuse the confirmation UI without sending a local decision to Pi RPC.
  confirmIncoming(title: string, message: string, signal?: AbortSignal): Promise<boolean> {
    if (this.disposed || this.dialogs.length || signal?.aborted) return Promise.resolve(false);
    const dialog: Dialog = {
      type: 'extension_ui_request',
      id: randomUUID(),
      method: 'confirm',
      title,
      message,
    };
    const session = this.version;
    const turn = this.workEpoch;
    const phase = this.value.phase;
    return new Promise((resolve) => {
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 25_000);
      const finish = (ok: boolean) => {
        if (this.localApproval?.dialog !== dialog) return;
        this.localApproval = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.removeDialog(dialog.id);
        resolve(
          ok &&
            !signal?.aborted &&
            !this.disposed &&
            this.version === session &&
            this.workEpoch === turn &&
            this.value.phase === phase,
        );
      };
      this.localApproval = {dialog, finish};
      signal?.addEventListener('abort', cancel, {once: true});
      this.dialogs.push(dialog);
      this.set({dialog});
    });
  }

  reply(
    result:
      | Omit<Extract<RpcExtensionUIResponse, {value: string}>, 'type' | 'id'>
      | {confirmed: boolean}
      | {cancelled: true},
    id?: string,
  ): void {
    const dialog = this.dialogs[0];
    if (!dialog || (id !== undefined && dialog.id !== id)) return;
    if (this.localApproval?.dialog === dialog) {
      this.localApproval.finish('confirmed' in result && result.confirmed);
      return;
    }
    this.rpc.respond({type: 'extension_ui_response', id: dialog.id, ...result});
    this.removeDialog(dialog.id);
  }

  async setArchived(id: string, archived: boolean): Promise<void> {
    await archiveSession(id, archived);
    // A list scan started before the marker changed must not undo this update.
    this.sessionRead++;
    this.set({sessions: this.value.sessions.map((s) => (s.id === id ? {...s, archived} : s))});
    if (this.sessionRequest) void this.refreshSessions();
  }

  async setPinned(session: Session | string, pinned: boolean): Promise<void> {
    const id = typeof session === 'string' ? session : session.id;
    // A rapid unpin must wait for the previous mkdir/write to finish.
    const write = (this.pinWrite ?? Promise.resolve())
      .then(() => pinSession(id, pinned))
      .catch((error) => {
        this.notice(tr('无法更新置顶 · ', 'Pin update failed · ') + errorText(error), true);
        // Reconcile with disk after all queued changes, including failed writes.
        void this.refreshSessions();
      });
    this.pinWrite = write;
    this.sessionRead++;
    this.set({sessions: this.value.sessions.map((s) => (s.id === id ? {...s, pinned} : s))});
    if (this.sessionRequest) void this.refreshSessions();
    await write;
    if (this.pinWrite === write) this.pinWrite = undefined;
  }

  refreshSessions(): Promise<void> {
    const epoch = this.version;
    const file = this.value.state?.sessionFile;
    const pending = this.sessionRequest;
    if (pending && pending.epoch === epoch && pending.file === file && pending.read === this.sessionRead)
      return pending.promise;
    const read = ++this.sessionRead;
    const promise = this.readSessions(epoch, read, file).finally(() => {
      if (this.sessionRequest?.read === read) this.sessionRequest = undefined;
    });
    this.sessionRequest = {epoch, read, file, promise};
    return promise;
  }

  private async readSessions(epoch: number, read: number, file?: string): Promise<void> {
    try {
      if (this.pinWrite) await this.pinWrite;
      if (epoch !== this.version || read !== this.sessionRead || this.disposed) return;
      const sessions = await listSessions(this.options.cwd, file);
      if (epoch === this.version && read === this.sessionRead) this.set({sessions});
    } catch (error) {
      if (epoch === this.version && read === this.sessionRead)
        this.notice(tr('无法读取会话列表 · ', 'Cannot read sessions · ') + errorText(error), true);
    }
  }

  private async changeSetting(change: () => Promise<unknown>): Promise<boolean> {
    if (this.value.phase !== 'ready') return false;
    this.set({phase: 'switching', activity: 'Updating settings…', notice: undefined});
    try {
      await change();
      this.stateRefreshEpoch++;
      await this.refreshState();
      return true;
    } catch (error) {
      this.notice(errorText(error), true);
      return false;
    } finally {
      if (this.snapshot().phase === 'switching') this.set({phase: 'ready', activity: this.statusLine()});
    }
  }

  sessionCommands(mark?: (stage: string) => void): Promise<SlashCommand[] | undefined> {
    if (this.commandRequest) return this.commandRequest;
    const rpc = this.rpc;
    this.commandRequest = rpc
      .call({type: 'get_commands'})
      .then(({commands}) => {
        if (rpc !== this.rpc || this.disposed) return;
        mark?.('commands');
        this.set({commands, commandsReady: true});
        return commands;
      })
      .catch(() => {
        if (rpc === this.rpc) this.commandRequest = undefined;
        return undefined;
      });
    return this.commandRequest;
  }

  private async loadHistory(mark?: (stage: string) => void, fresh?: FreshState): Promise<void> {
    this.localApproval?.finish(false);
    this.lastObservedSessionFile = fresh?.state?.sessionFile;
    const epoch = ++this.version;
    const state = fresh?.state ?? (await this.rpc.call({type: 'get_state'}));
    this.lastObservedSessionFile = state.sessionFile;
    mark?.('get_state');
    const rpc = this.rpc;
    const current = () => epoch === this.version && !this.disposed && this.value.phase !== 'offline';
    if (!current()) return;
    const history = await rpc
      .call({type: 'get_entries'})
      .then((data) => ({entries: activeEntries(data)}))
      .catch(() => rpc.call({type: 'get_messages'}).then((data) => ({messages: data.messages})));
    mark?.('history');
    if (!current()) return;
    const catalogChanged = this.registerModel(state.model);
    this.cancelFlush();
    this.clearStopTimer();
    this.reloadSessionOverride = undefined;
    this.orphanedSettled = 0;
    this.runStarted = Boolean(state.isStreaming);
    this.promptPreflight = false;
    this.preflightStopRequested = false;
    this.pendingPreflight = undefined;
    this.workEpoch++;
    this.stateRefreshEpoch++;
    this.activeWork = state.isStreaming ? 'prompt' : undefined;
    this.activeWorkerAbort?.abort();
    this.activeWorkerAbort = undefined;
    this.activeBashToolId = undefined;
    this.activeBashOutput = '';
    this.runningTools.clear();
    this.directTracker.clear();
    this.asyncWidgets.clear();
    this.customWidgets.clear();
    if ('entries' in history) {
      this.transcript.resetEntries(history.entries, (provider, id) => this.resolveModelName(provider, id));
    } else {
      this.transcript.reset(history.messages);
    }
    this.set({
      state,
      stats: fresh?.stats,
      forkOrigin: undefined,
      ...(catalogChanged ? {modelNames: new Map(this.modelCatalog)} : {}),
      items: this.transcript.snapshot(),
      pending: undefined,
      queue: undefined,
      queuedCount: state.pendingMessageCount ?? 0,
      asyncSubagents: undefined,
      widgets: [],
      phase: state.isStreaming ? 'working' : 'ready',
      activity: state.isStreaming ? 'Running…' : this.statusLine(),
      turnStartedAt: state.isStreaming ? (this.value.turnStartedAt ?? Date.now()) : undefined,
    });
    mark?.('ready');

    // Metadata must not hold up the editor or overwrite a newer session/turn.
    const refreshEpoch = this.stateRefreshEpoch;
    if (!fresh?.stats)
      void rpc
        .call({type: 'get_session_stats'})
        .then((stats) => {
          mark?.('stats');
          if (current() && refreshEpoch === this.stateRefreshEpoch) this.set({stats});
        })
        .catch(() => undefined);
    // Commands belong to the Pi process. Guard checks before sending still use a fresh RPC.
    void this.sessionCommands(mark);
    // Empty sessions already have the current model from get_state.
    if (this.value.items.length && !this.modelCache) {
      void this.models()
        .then(() => mark?.('models'))
        .catch(() => undefined);
    }
    void readSessionOrigin(state.sessionFile).then((forkOrigin) => {
      if (current() && forkOrigin) this.set({forkOrigin});
    });
    void this.refreshGit();
  }

  private refreshState(): Promise<FreshState | undefined> {
    const version = this.version;
    const epoch = this.stateRefreshEpoch;
    const pending = this.stateRequest;
    if (pending && pending.version === version && pending.epoch === epoch) return pending.promise;
    const promise = this.readState().finally(() => {
      if (this.stateRequest?.promise === promise) this.stateRequest = undefined;
    });
    this.stateRequest = {version, epoch, promise};
    return promise;
  }

  private async readState(): Promise<FreshState | undefined> {
    const epoch = this.version;
    const refreshEpoch = this.stateRefreshEpoch;
    const [state, stats] = await Promise.all([
      this.rpc.call({type: 'get_state'}).catch(() => undefined),
      this.rpc.call({type: 'get_session_stats'}).catch(() => undefined),
    ]);
    if (epoch !== this.version || this.disposed || this.value.phase === 'offline') return;
    const previousState = this.value.state;
    const previousFile = previousState?.sessionFile;
    const previousId = previousState?.sessionId;
    const staleState = refreshEpoch !== this.stateRefreshEpoch;
    const patch: Partial<Snapshot> = {};
    if (stats !== undefined && this.stateRequest?.epoch === refreshEpoch) patch.stats = stats;
    if (!staleState && state !== undefined) {
      if (this.registerModel(state.model)) patch.modelNames = new Map(this.modelCatalog);
      patch.state = state;
      patch.queuedCount = state.pendingMessageCount ?? this.value.queuedCount;
      const sameSession =
        state.sessionFile === previousFile && (!previousId || state.sessionId === previousId);
      if (sameSession) {
        const prev = this.modelStateOf(previousState);
        const next = this.modelStateOf(state);
        if (
          prev &&
          next &&
          !sameModelState(prev, next) &&
          this.transcript.modelChange(prev, next, Date.now())
        ) {
          patch.items = this.transcript.snapshot();
        }
      }
    }
    if (Object.keys(patch).length) this.set(patch);
    if (!staleState && state) return {state, stats};
  }

  private async refresh(): Promise<void> {
    void this.refreshGit();
    await this.refreshState();
  }

  private event(event: PiEvent): void {
    if (this.disposed || this.value.phase === 'offline') return;
    switch (event.type) {
      case 'queue_update':
        if (this.step && (event.steering.length || event.followUp.length)) this.step.failed = true;
        this.stateRefreshEpoch++;
        this.set({
          queue: {steering: event.steering, followUp: event.followUp},
          queuedCount: event.steering.length + event.followUp.length,
        });
        return;
      case 'agent_start':
        this.promptFailed = false;
        this.runStarted = true;
        this.activeWork = 'prompt';
        this.stateRefreshEpoch++;
        clearTimeout(this.legacyTimer);
        if (this.value.phase === 'stopping') {
          // A late start can follow the abort acknowledgement without a matching settled event.
          if (!this.stopTimer) this.armStopWatchdog(this.workEpoch, this.version, this.rpc);
        } else this.clearStopTimer();
        if (this.preflightStopRequested) {
          this.preflightStopRequested = false;
          void this.rpc.call({type: 'abort'}).catch(() => undefined);
          return;
        }
        if (this.value.phase !== 'stopping') {
          this.set({
            phase: 'working',
            activity: 'Waiting…',
            turnStartedAt: this.value.turnStartedAt ?? Date.now(),
          });
        }
        return;
      case 'agent_end':
        this.nativeSettled ||= typeof event.willRetry === 'boolean';
        if (!this.nativeSettled) this.legacyDone();
        return;
      case 'agent_settled':
        this.nativeSettled = true;
        if (
          this.orphanedSettled > 0 &&
          this.value.phase !== 'stopping' &&
          (event.aborted || !this.runStarted)
        ) {
          this.orphanedSettled--;
          return;
        }
        if (this.value.phase !== 'working' && this.value.phase !== 'stopping') return;
        // A duplicate settlement may arrive before the next prompt starts.
        if (this.step && !this.runStarted && !event.aborted) return;
        if (
          this.step &&
          !event.aborted &&
          this.runStarted &&
          this.step.confirmed &&
          !this.step.failed &&
          this.step.failedTools.size === 0
        ) {
          void this.confirmStep();
        } else this.settle(event.aborted);
        return;
      case 'message_update': {
        if (!this.transcript.update(event)) return;
        const type = event.assistantMessageEvent.type;
        this.scheduleFlush(
          type === 'thinking_delta' || type === 'thinking_start'
            ? 'Thinking…'
            : type === 'thinking_end'
              ? 'Waiting…'
              : hasReplyText(event.assistantMessageEvent)
                ? 'Responding…'
                : type === 'toolcall_start' || type === 'toolcall_end'
                  ? 'Preparing…'
                  : undefined,
        );
        return;
      }
      case 'message_end': {
        const activity = this.pendingActivity ?? this.value.activity;
        this.cancelFlush();
        if (event.message.role === 'assistant') {
          this.promptFailed = event.message.stopReason === 'error' || event.message.stopReason === 'aborted';
          if (this.step) {
            this.step.failed ||= this.promptFailed;
            this.step.confirmed =
              this.runStarted &&
              event.message.stopReason === 'stop' &&
              matchesStepReceipt(contentText(event.message.content), this.step.receipt);
          }
        }
        this.transcript.message(event.message);
        if (event.message.role === 'user') {
          this.set({
            items: this.transcript.snapshot(),
            pending: undefined,
            queuedCount: this.value.queue
              ? this.value.queuedCount
              : Math.max(0, this.value.queuedCount - (this.value.pending ? 0 : 1)),
          });
        } else {
          const patch: Partial<Snapshot> = {items: this.transcript.snapshot()};
          if (event.message.role === 'assistant' && this.value.phase === 'working') {
            patch.activity =
              this.runningToolsActivity() ?? (activity === 'Thinking…' ? 'Waiting…' : activity);
          }
          this.set(patch);
        }
        return;
      }
      case 'tool_execution_start': {
        this.cancelFlush();
        const parentId =
          'parentToolCallId' in event && typeof event.parentToolCallId === 'string'
            ? event.parentToolCallId
            : undefined;
        this.transcript.tool(event.toolCallId, {
          name: event.toolName,
          args: event.args,
          status: 'running',
          startedAt: Date.now(),
          ...(parentId ? {parentId} : {}),
        });
        if (!parentId) {
          this.runningTools.set(event.toolCallId, {name: event.toolName, args: event.args});
        }
        const nextActivity = this.runningToolsActivity() ?? 'Running ' + oneLine(event.toolName) + '…';
        this.set({
          items: this.transcript.snapshot(),
          ...(this.value.phase !== 'stopping' && this.value.activity !== nextActivity
            ? {activity: nextActivity}
            : {}),
        });
        return;
      }
      case 'tool_execution_update': {
        const parentId =
          'parentToolCallId' in event && typeof event.parentToolCallId === 'string'
            ? event.parentToolCallId
            : undefined;
        const partial = event.partialResult as {content?: unknown; details?: unknown} | undefined;
        this.transcript.tool(event.toolCallId, {
          name: event.toolName,
          status: 'running',
          output: contentText(partial?.content),
          ...(parentId ? {parentId} : {}),
          ...(partial && 'details' in partial ? {details: partial.details} : {}),
        });
        const tracked = !parentId ? this.runningTools.get(event.toolCallId) : undefined;
        if (tracked && partial && 'details' in partial) {
          tracked.details = partial.details;
        }
        this.scheduleFlush(this.runningToolsActivity());
        return;
      }
      case 'tool_execution_end': {
        this.cancelFlush();
        const parentId =
          'parentToolCallId' in event && typeof event.parentToolCallId === 'string'
            ? event.parentToolCallId
            : undefined;
        if (this.step) {
          const tracked = !parentId ? this.runningTools.get(event.toolCallId) : undefined;
          const args = tracked?.name === event.toolName ? tracked.args : undefined;
          const key = planToolKey(event.toolName, args);
          if (event.isError) {
            if (key) this.step.failedTools.add(key);
            else this.step.failed = true;
          } else if (key) {
            this.step.failedTools.delete(key);
            // A successful creation can resolve a missing-file probe for this path.
            if (
              event.toolName === 'write' &&
              args &&
              typeof args === 'object' &&
              'path' in args &&
              typeof args.path === 'string'
            ) {
              this.step.failedTools.delete(planToolKey('read', {path: args.path})!);
            }
          }
        }
        const result = event.result as {content?: unknown; details?: unknown} | undefined;
        this.transcript.tool(event.toolCallId, {
          name: event.toolName,
          status: event.isError ? 'failed' : 'done',
          output: contentText(result?.content),
          pictures: messagePictures(result?.content),
          duration: event.durationMs,
          ...(parentId ? {parentId} : {}),
          ...(result && 'details' in result ? {details: result.details} : {}),
        });
        if (!parentId) {
          this.runningTools.delete(event.toolCallId);
        }
        const nextActivity = this.runningToolsActivity() ?? 'Processing…';
        this.set({
          items: this.transcript.snapshot(),
          ...(this.value.phase !== 'stopping' && this.value.activity !== nextActivity
            ? {activity: nextActivity}
            : {}),
        });
        return;
      }
      case 'bash_execution_update':
        if (this.activeBashToolId && event.delta) {
          this.activeBashOutput = (this.activeBashOutput + cleanText(event.delta)).slice(
            -MAX_BASH_STREAM_CHARS,
          );
          this.transcript.tool(this.activeBashToolId, {output: this.activeBashOutput});
          this.scheduleFlush();
        }
        return;
      case 'compaction_start':
        clearTimeout(this.legacyTimer);
        this.activity('Compacting…');
        return;
      case 'compaction_end':
        this.cancelFlush();
        if (event.errorMessage && !event.aborted) {
          this.transcript.add('error', event.errorMessage);
          this.set({items: this.transcript.snapshot()});
        }
        if (this.activeWork !== 'compact') void this.refresh();
        return;
      case 'auto_retry_start':
        clearTimeout(this.legacyTimer);
        this.activity('Retrying… · ' + event.attempt);
        return;
      case 'auto_retry_end':
        if (!this.nativeSettled && !event.success) this.legacyDone();
        return;
      case 'session_info_changed':
        // Until loadHistory publishes the child, the snapshot still belongs to the parent.
        if (!this.creatingBranch) this.applySessionName(event.name);
        return;
      case 'thinking_level_changed': {
        this.stateRefreshEpoch++;
        const previousState = this.value.state;
        if (previousState) {
          const nextState = {...previousState, thinkingLevel: event.level};
          const prev = this.modelStateOf(previousState);
          const next = this.modelStateOf(nextState);
          const changed =
            prev &&
            next &&
            !sameModelState(prev, next) &&
            this.transcript.modelChange(prev, next, Date.now());
          this.set({state: nextState, ...(changed ? {items: this.transcript.snapshot()} : {})});
        }
        return;
      }
      case 'extension_ui_request':
        this.extension(event);
        return;
      default:
        return;
    }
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
        if (this.value.phase === 'ready') this.activity(this.statusLine());
        break;
      case 'setWidget': {
        if (!event.widgetLines?.length) {
          const removedAsync = this.asyncWidgets.delete(event.widgetKey);
          const removedCustom = this.customWidgets.delete(event.widgetKey);
          if (removedAsync || removedCustom) {
            this.set({
              ...(removedAsync ? {asyncSubagents: this.mergedAsyncSubagents()} : {}),
              ...(removedCustom ? {widgets: [...this.customWidgets.values()]} : {}),
            });
          }
        } else {
          const parsed = parseAsyncWidgetSnapshot(event.widgetLines);
          if (parsed) {
            const removedCustom = this.customWidgets.delete(event.widgetKey);
            this.asyncWidgets.set(event.widgetKey, parsed);
            this.set({
              asyncSubagents: this.mergedAsyncSubagents(),
              ...(removedCustom ? {widgets: [...this.customWidgets.values()]} : {}),
            });
          } else {
            const cleaned = event.widgetLines
              .map((line) => cleanText(line))
              .filter((line) => line.trim().length > 0);
            const removedAsync = this.asyncWidgets.delete(event.widgetKey);
            if (cleaned.length) {
              this.customWidgets.set(event.widgetKey, {
                key: event.widgetKey,
                lines: cleaned,
                placement: event.widgetPlacement === 'belowEditor' ? 'belowEditor' : 'aboveEditor',
              });
            } else {
              this.customWidgets.delete(event.widgetKey);
            }
            this.set({
              widgets: [...this.customWidgets.values()],
              ...(removedAsync ? {asyncSubagents: this.mergedAsyncSubagents()} : {}),
            });
          }
        }
        break;
      }
      case 'select':
      case 'confirm':
      case 'input':
      case 'editor':
        this.dialogs.push(event);
        this.set({dialog: this.dialogs[0]});
        if ('timeout' in event && event.timeout) {
          this.dialogTimers.set(
            event.id,
            setTimeout(() => this.removeDialog(event.id), event.timeout),
          );
        }
        break;
    }
  }

  private removeDialog(id: string): void {
    const position = this.dialogs.findIndex((dialog) => dialog.id === id);
    if (position >= 0) this.dialogs.splice(position, 1);
    clearTimeout(this.dialogTimers.get(id));
    this.dialogTimers.delete(id);
    this.set({dialog: this.dialogs[0]});
  }

  private legacyDone(): void {
    clearTimeout(this.legacyTimer);
    this.legacyTimer = setTimeout(() => {
      const aborted = this.value.phase === 'stopping';
      const notice =
        this.step && !aborted
          ? tr(
              '计划暂停 · 当前 Pi 版本不支持分步结束确认，请升级 Pi 或改用单轮执行',
              'Plan paused · Current Pi version lacks native step settlement; upgrade Pi or run in one turn',
            )
          : undefined;
      this.settle(aborted, notice);
    }, 300);
  }

  private clearStopTimer(): void {
    this.stopCheck++;
    clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
  }

  private recoverPreflightDraft(runEpoch?: number): void {
    const preflight = this.pendingPreflight;
    if (!preflight || preflight.recovered || (runEpoch !== undefined && preflight.runEpoch !== runEpoch))
      return;
    preflight.recovered = true;
    if (preflight.text || preflight.files?.length) {
      this.setDraft(
        preflight.text ?? '',
        'prepend',
        preflight.files?.length ? preflight.files : undefined,
        preflight.sourceSessionId,
      );
    }
  }

  private armStopWatchdog(runEpoch: number, sessionEpoch: number, rpc: PiProcess): void {
    this.clearStopTimer();
    const timeoutMs = this.options.stopTimeoutMs ?? 1500;
    this.stopTimer = setTimeout(() => {
      this.stopTimer = undefined;
      void this.verifyPreflightStop(runEpoch, sessionEpoch, rpc);
    }, timeoutMs);
    this.stopTimer.unref?.();
  }

  private async verifyPreflightStop(runEpoch: number, sessionEpoch: number, rpc: PiProcess): Promise<void> {
    const current = () =>
      !this.disposed &&
      this.rpc === rpc &&
      this.version === sessionEpoch &&
      this.workEpoch === runEpoch &&
      this.snapshot().phase === 'stopping' &&
      this.activeWork === 'prompt';
    if (!current()) return;
    const missingAck = this.promptPreflight && !this.runStarted;
    this.clearStopTimer();
    const check = this.stopCheck;
    const state = await rpc.call({type: 'get_state'}, 5_000).catch(() => undefined);
    if (!current() || check !== this.stopCheck) return;
    if (missingAck) this.recoverPreflightDraft(runEpoch);
    this.promptPreflight = false;
    this.preflightStopRequested = false;
    this.pendingPreflight = undefined;
    if (state?.isStreaming === false && !state.isCompacting) {
      const current = this.value.state;
      const sessionMismatch = Boolean(
        (current?.sessionId && state.sessionId && state.sessionId !== current.sessionId) ||
          (current?.sessionFile && state.sessionFile && state.sessionFile !== current.sessionFile),
      );
      if (sessionMismatch) {
        this.enterSessionDesync(
          new Error(tr('停止期间会话已变化', 'Session changed while stopping')),
          state.sessionFile,
        );
        return;
      }
      if (!missingAck) this.orphanedSettled++;
      this.settle(
        true,
        missingAck
          ? tr('已停止 · 未收到发送确认，发送结果未知', 'Stopped · prompt ack missing, send outcome unknown')
          : tr('已确认停止 · 未收到结束事件', 'Stopped · completion event missing'),
      );
      return;
    }
    this.offline(
      new Error(
        tr(
          '停止后无法确认后端任务状态，发送结果未知，请按 Ctrl+R 重新连接',
          'Could not confirm task stop; send outcome unknown. Press Ctrl+R to reconnect',
        ),
      ),
    );
    void rpc.close().catch(() => undefined);
  }

  private enterSessionDesync(error: unknown, targetSessionFile?: string): void {
    const stale = this.rpc;
    if (targetSessionFile) this.reloadSessionOverride = targetSessionFile;
    this.offline(
      new Error(
        tr(
          '会话状态同步失败，已暂停发送，请按 Ctrl+R 重新连接 · ',
          'Session state out of sync; sending paused. Press Ctrl+R to reconnect · ',
        ) + errorText(error),
      ),
    );
    void stale.close().catch(() => undefined);
  }

  private settle(aborted: boolean, noticeText?: string): void {
    clearTimeout(this.legacyTimer);
    this.clearStopTimer();
    this.cancelFlush();
    this.workEpoch++;
    this.stateRefreshEpoch++;
    this.activeWork = undefined;
    this.runningTools.clear();
    this.runStarted = false;
    this.promptPreflight = false;
    this.preflightStopRequested = false;
    this.pendingPreflight = undefined;
    if (!aborted) this.orphanedSettled = 0;
    this.transcript.finish(aborted);
    const items = this.transcript.snapshot();
    const id = this.value.state?.sessionId;
    const active = this.value.sessions.find((session) => session.id === id);
    const messageCount = active
      ? items.filter((item) => item.kind === 'user' || item.kind === 'assistant').length
      : 0;
    const sessions = active
      ? [
          {...active, modified: Date.now(), messages: Math.max(active.messages ?? 0, messageCount)},
          ...this.value.sessions.filter((s) => s !== active),
        ]
      : undefined;
    this.set({
      phase: 'ready',
      activity: this.statusLine(),
      items,
      pending: undefined,
      queuedCount: 0,
      queue: undefined,
      turnStartedAt: undefined,
      ...(aborted || this.promptFailed ? {interruptedTurn: this.workEpoch} : {}),
      ...(this.step && !aborted && !this.promptFailed
        ? {
            notice: {
              text:
                noticeText ??
                tr(
                  '计划暂停 · 本步未确认成功，请核对后用 /plan resume 继续',
                  'Step unconfirmed. Check results before /plan resume',
                ),
              error: true,
            },
          }
        : {}),
      ...(aborted ? {notice: {text: noticeText ?? tr('已停止', 'Stopped'), error: Boolean(noticeText)}} : {}),
      ...(sessions ? {sessions} : {}),
    });
    void this.refresh();
  }

  private offline(error: unknown): void {
    if (this.value.phase === 'offline' || this.disposed) return;
    if (this.value.phase === 'connecting') this.markStartup?.('offline');
    if (this.promptPreflight && !this.runStarted) this.recoverPreflightDraft();
    clearTimeout(this.legacyTimer);
    this.clearStopTimer();
    this.cancelFlush();
    this.version++;
    this.workEpoch++;
    this.activeWork = undefined;
    this.activeWorkerAbort?.abort();
    this.activeWorkerAbort = undefined;
    this.activeBashToolId = undefined;
    this.activeBashOutput = '';
    this.runningTools.clear();
    this.directTracker.clear();
    this.asyncWidgets.clear();
    this.customWidgets.clear();
    this.guarded = false;
    this.runStarted = false;
    this.promptPreflight = false;
    this.preflightStopRequested = false;
    this.pendingPreflight = undefined;
    this.orphanedSettled = 0;
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.localApproval?.finish(false);
    this.dialogs.length = 0;
    this.transcript.finish(true);
    this.transcript.add('error', errorText(error));
    this.set({
      phase: 'offline',
      activity: '',
      dialog: undefined,
      items: this.transcript.snapshot(),
      pending: undefined,
      queue: undefined,
      queuedCount: 0,
      turnStartedAt: undefined,
      asyncSubagents: undefined,
      widgets: [],
    });
  }

  private restoreQueuedDraft(lines: readonly string[], sessionId = this.value.state?.sessionId): void {
    const texts: string[] = [];
    const files: Attachment[] = [];
    for (const line of lines) {
      try {
        const recovered = recoverPrompt(line);
        if (recovered.text) texts.push(recovered.text);
        files.push(...recovered.files);
      } catch {
        const fallback = userText(line);
        if (fallback) texts.push(fallback);
      }
    }
    const text = texts.join('\n\n');
    if (text || files.length) this.setDraft(text, 'prepend', files.length ? files : undefined, sessionId);
  }

  private scheduleFlush(activity?: string): void {
    if (activity !== undefined && this.value.phase !== 'stopping') {
      this.pendingActivity = activity;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flushTranscript(), FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  private flushTranscript(): void {
    this.flushTimer = undefined;
    const nextActivity = this.pendingActivity;
    this.pendingActivity = undefined;
    if (this.disposed) return;
    const patch: Partial<Snapshot> = {items: this.transcript.snapshot()};
    if (
      nextActivity !== undefined &&
      this.value.phase !== 'stopping' &&
      this.value.activity !== nextActivity
    ) {
      patch.activity = nextActivity;
    }
    this.set(patch);
  }

  private cancelFlush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.pendingActivity = undefined;
  }

  private registerModel(model?: {provider?: string; id: string; name?: string}): boolean {
    if (!model || !model.id || model.id === 'unknown') return false;
    const label = modelName(model);
    let changed = false;
    if (model.provider) {
      const key = model.provider + '/' + model.id;
      if (this.modelCatalog.get(key) !== label) {
        this.modelCatalog.set(key, label);
        changed = true;
      }
    }
    if (!this.modelCatalog.has(model.id)) {
      this.modelCatalog.set(model.id, label);
      changed = true;
    }
    return changed;
  }

  private registerModels(list: ReadonlyArray<{provider?: string; id: string; name?: string}>): boolean {
    let changed = false;
    for (const model of list) {
      if (this.registerModel(model)) changed = true;
    }
    return changed;
  }

  private resolveModelName(provider: string | undefined, id: string): string | undefined {
    return (provider ? this.modelCatalog.get(provider + '/' + id) : undefined) ?? this.modelCatalog.get(id);
  }

  private modelStateOf(state?: RpcSessionState): ModelState | undefined {
    const model = state?.model;
    if (!model || !model.id || model.id === 'unknown') return undefined;
    return {
      provider: model.provider,
      id: model.id,
      name: modelName(model),
      level: state?.thinkingLevel,
    };
  }

  private statusLine(): string {
    return [...this.statuses.values()].join('  ·  ');
  }

  private mergedAsyncSubagents(): AsyncStatusSnapshot | undefined {
    if (!this.asyncWidgets.size) return undefined;
    const runs = [...this.asyncWidgets.values()].flatMap((s) => s.runs);
    if (!runs.length) return undefined;
    return {runs};
  }

  private runningToolsActivity(): string | undefined {
    if (!this.runningTools.size) return undefined;
    const entries = [...this.runningTools.entries()];
    if (entries.length === 1) {
      const [, info] = entries[0]!;
      const details = activeDetailsActivity(info.name, info.details, info.args);
      if (details) return details;
      const verbs: Record<string, string> = {
        read: 'Reading',
        edit: 'Editing',
        write: 'Writing',
        bash: 'Running',
        grep: 'Searching',
        find: 'Finding',
        ls: 'Listing',
      };
      const args = info.args as Record<string, unknown> | undefined;
      const target = args?.command ?? args?.path ?? args?.file_path ?? args?.pattern;
      if (verbs[info.name] && typeof target === 'string' && target.trim())
        return verbs[info.name] + ' ' + redactError(oneLine(target));
      return (verbs[info.name] ?? 'Running ' + oneLine(info.name)) + '…';
    }
    let subagentCount = 0;
    for (const [id, info] of entries) {
      if (
        isSubagentTool({
          kind: 'tool',
          id,
          name: info.name,
          args: info.args,
          details: info.details,
          status: 'running',
          output: '',
        })
      ) {
        subagentCount++;
      }
    }
    if (subagentCount >= 2) {
      return `Running ${subagentCount} subagents…`;
    }
    return `Running ${entries.length} tools…`;
  }

  private setDraft(
    text: string,
    mode: DraftUpdate['mode'],
    files?: Attachment[],
    sessionId = this.value.state?.sessionId,
  ): void {
    this.set({
      draft: {
        sequence: ++this.draftSequence,
        mode,
        text: cleanText(text),
        sessionId,
        files,
      },
    });
  }

  private activity(text: string): void {
    if (this.value.phase !== 'stopping' && this.value.activity !== text) this.set({activity: text});
  }

  private notice(text: string, error = false): void {
    this.set({notice: {text: oneLine(text), error}});
  }

  private set(patch: Partial<Snapshot>): void {
    if (this.disposed) return;
    const phase = patch.phase ?? this.value.phase;
    const session = ('state' in patch ? patch.state : this.value.state)?.sessionId;
    if (this.step && (phase !== 'working' || session !== this.step.plan.sessionId)) this.pauseStep();
    const stepPlan = session ? this.plans.get(session) : undefined;
    const canGuide = !this.step && phase === 'working' && this.activeWork === 'prompt';
    this.value = {...this.value, ...patch, canGuide, stepPlan};
    if (this.value.pending === undefined) this.value.pendingUserText = undefined;
    for (const listener of this.listeners) listener();
  }
}
