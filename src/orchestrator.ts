import {tr} from './locale.js';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {appendFileSync, createWriteStream, type WriteStream} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';

import {addWorktree} from './git.js';
import {callPeer, findPeer, isAbortError, listPeers, type PeerInfo} from './peer-bus.js';
import {agentDir} from './settings.js';
import {ASYNC_STATUS_WIDGET_PREFIX, type AsyncStatusNode, type AsyncStatusSnapshot} from './subagents.js';
import {errorText, oneLine, redactError} from './text.js';

export type ClaudeStreamState = {
  stage: 'Starting' | 'Waiting' | 'Thinking' | 'Tool' | 'Processing' | 'Responding' | 'Finishing';
  sessionId?: string;
  model?: string;
  turnCount: number;
  toolCount: number;
  currentTool?: string;
  activeTools: Map<string, string>;
  progressText: string;
  output: string;
  error?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cost: number;
  isError: boolean;
  receivedResult: boolean;
};

export type ClaudeRunOptions = {
  runId?: string;
  task: string;
  cwd: string;
  name?: string;
  model?: string;
  resumeId?: string;
  permissionMode?: string;
  worktree?: string;
  executable?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  tracePath?: string;
  viaStdin?: boolean;
  onProgress?: (state: ClaudeStreamState) => void;
};

export type CodexRunOptions = {
  runId?: string;
  task: string;
  cwd: string;
  name?: string;
  model?: string;
  resumeId?: string;
  sandbox?: string;
  worktree?: string;
  executable?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  tracePath?: string;
  viaStdin?: boolean;
  onProgress?: (state: ClaudeStreamState) => void;
};

export type OrchestratedTaskSpec = {
  target: 'claude' | 'codex' | 'pi' | 'peer';
  context?: {facts?: string; constraints?: string; references?: string};
  name?: string;
  task: string;
  peer?: string;
  model?: string;
  resumeId?: string;
  permissionMode?: string;
  sandbox?: string;
  worktree?: string;
  wait?: boolean;
  steerIfBusy?: boolean;
  timeoutMs?: number;
};

type TaskResultBase = {
  delegatedPrompt?: string;
  runId: string;
  agent: string;
  task: string;
  exitCode: number;
  durationMs: number;
  model?: string;
  output: string;
  error?: string;
  sessionFile?: string;
  claudeSessionId?: string;
  codexSessionId?: string;
  peerId?: string;
  peerName?: string;
  worktreePath?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cost: number;
    turns: number;
  };
};

type CliTaskResult = TaskResultBase & {
  target: 'claude' | 'codex';
  status: 'done' | 'failed' | 'stopped';
};

export type OrchestratedTaskResult =
  | CliTaskResult
  | (TaskResultBase & {
      target: 'pi';
      status: CliTaskResult['status'];
    })
  | (TaskResultBase & {
      target: 'peer';
      status: CliTaskResult['status'] | 'delivered';
    });

export type DirectWorkerArgs = {
  task: string;
  name?: string;
  model?: string;
  resumeId?: string;
  permissionMode?: string;
  sandbox?: string;
  worktree?: string;
};

// Parse optional leading CLI flags for direct `/claude` and `/codex` commands while keeping the remaining prompt intact.
export function parseDirectWorkerArgs(raw: string): DirectWorkerArgs {
  const out: DirectWorkerArgs = {task: ''};
  let pos = 0;
  const len = raw.length;
  const skipWs = () => {
    while (pos < len && /\s/.test(raw[pos]!)) pos++;
  };
  const readToken = (): string | undefined => {
    skipWs();
    if (pos >= len) return undefined;
    const ch = raw[pos]!;
    if (ch === '"' || ch === "'") {
      pos++;
      let tok = '';
      while (pos < len && raw[pos] !== ch) {
        if (raw[pos] === '\\' && pos + 1 < len) {
          pos++;
          tok += raw[pos++];
        } else {
          tok += raw[pos++];
        }
      }
      if (pos < len && raw[pos] === ch) pos++;
      return tok;
    }
    const start = pos;
    while (pos < len && !/\s/.test(raw[pos]!)) pos++;
    return raw.slice(start, pos);
  };

  while (pos < len) {
    skipWs();
    const saved = pos;
    const tok = readToken();
    if (!tok) break;
    if (tok === '--') {
      skipWs();
      out.task = raw.slice(pos).trim();
      return out;
    }
    const eqIdx = tok.startsWith('--') ? tok.indexOf('=') : -1;
    const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
    const inlineVal = eqIdx > 0 ? tok.slice(eqIdx + 1) : undefined;
    const nextVal = () => inlineVal ?? readToken();
    if (flag === '-m' || flag === '--model') {
      const val = nextVal();
      if (val) out.model = val;
    } else if (flag === '-w' || flag === '--worktree') {
      const val = nextVal();
      if (val) out.worktree = val;
    } else if (flag === '-r' || flag === '--resume') {
      const val = nextVal();
      if (val) out.resumeId = val;
    } else if (flag === '-s' || flag === '--sandbox') {
      const val = nextVal();
      if (val) out.sandbox = val;
    } else if (flag === '--permission' || flag === '--permission-mode') {
      const val = nextVal();
      if (val) out.permissionMode = val;
    } else if (flag === '-n' || flag === '--name') {
      const val = nextVal();
      if (val) out.name = val;
    } else {
      pos = saved;
      break;
    }
  }
  out.task = raw.slice(pos).trim();
  return out;
}

function traceDir(): string {
  return join(agentDir(), 'pi-chat', 'traces');
}

type TraceSink = string | ((line: string) => void);

function appendTraceLine(traceSink: TraceSink | undefined, entry: unknown): void {
  if (!traceSink) return;
  const serialized = JSON.stringify(entry) + '\n';
  if (typeof traceSink === 'function') {
    traceSink(serialized);
    return;
  }
  try {
    appendFileSync(traceSink, serialized, {mode: 0o600});
  } catch {
    // Best-effort trace recording.
  }
}

function summarizeToolCall(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const rec = input as Record<string, unknown>;
  const detail =
    typeof rec.file_path === 'string'
      ? rec.file_path
      : typeof rec.path === 'string'
        ? rec.path
        : typeof rec.command === 'string'
          ? rec.command
          : typeof rec.pattern === 'string'
            ? rec.pattern
            : typeof rec.query === 'string'
              ? rec.query
              : '';
  return detail ? `${name} ${oneLine(detail).slice(0, 60)}` : name;
}

const toolVerbs = new Map([
  ['read', 'Reading'],
  ['edit', 'Editing'],
  ['write', 'Writing'],
  ['bash', 'Running'],
  ['grep', 'Searching'],
  ['websearch', 'Searching'],
  ['glob', 'Finding'],
]);

// The panel retains progressText, including model output. The status bar only needs the action.
export function directActivity(state: ClaudeStreamState, label: string): string {
  if (state.stage === 'Starting') return 'Starting ' + label + '…';
  if (!state.currentTool || state.stage === 'Finishing') return state.stage + '… · ' + label;
  const summary = state.currentTool ?? '';
  const name = summary.split(' ', 1)[0] ?? '';
  const verb = toolVerbs.get(name.toLowerCase());
  const detail = redactError(verb ? summary.slice(name.length).trim() : summary);
  return (verb ?? 'Running') + (detail ? ' ' + detail : '…') + ' · ' + label;
}

function startTool(state: ClaudeStreamState, id: string, summary: string): void {
  if (!state.activeTools.has(id)) state.toolCount++;
  state.activeTools.set(id, summary);
  state.stage = 'Tool';
  state.currentTool = summary;
  state.progressText = summary;
}

function finishTool(state: ClaudeStreamState, id: string): void {
  state.activeTools.delete(id);
  state.currentTool = [...state.activeTools.values()].at(-1);
  state.stage = state.currentTool ? 'Tool' : 'Processing';
  if (state.currentTool) state.progressText = state.currentTool;
}

export function createClaudeStreamState(): ClaudeStreamState {
  return {
    stage: 'Starting',
    turnCount: 0,
    toolCount: 0,
    activeTools: new Map(),
    progressText: tr('正在启动 Claude Code…', 'Starting Claude Code…'),
    output: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cost: 0,
    isError: false,
    receivedResult: false,
  };
}

// Parse a single JSONL event emitted by `claude -p --output-format stream-json --verbose`.
export function applyClaudeStreamEvent(
  state: ClaudeStreamState,
  rawLine: string,
  tracePath?: TraceSink,
): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('{')) return false;
  let event: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    event = parsed as Record<string, unknown>;
  } catch {
    return false;
  }

  const type = typeof event.type === 'string' ? event.type : '';
  if (typeof event.session_id === 'string' && event.session_id) {
    state.sessionId = event.session_id;
  }

  if (type === 'system') {
    state.stage = 'Waiting';
    if (typeof event.model === 'string' && event.model) state.model = event.model;
    state.progressText = state.model
      ? tr(`Claude 已就绪 (${state.model})`, `Claude ready (${state.model})`)
      : tr('Claude 已就绪', 'Claude ready');
    return true;
  }

  if (type === 'assistant') {
    state.turnCount++;
    const message =
      event.message && typeof event.message === 'object'
        ? (event.message as Record<string, unknown>)
        : undefined;
    if (typeof message?.model === 'string' && message.model) state.model = message.model;
    const usage =
      message?.usage && typeof message.usage === 'object'
        ? (message.usage as Record<string, unknown>)
        : undefined;
    if (usage) {
      if (typeof usage.input_tokens === 'number') state.inputTokens += usage.input_tokens;
      if (typeof usage.output_tokens === 'number') state.outputTokens += usage.output_tokens;
      if (typeof usage.cache_read_input_tokens === 'number')
        state.cacheReadTokens += usage.cache_read_input_tokens;
    }
    const content = Array.isArray(message?.content) ? message.content : [];
    const traceBlocks: unknown[] = [];
    let latestText = '';
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'thinking' && typeof b.thinking === 'string') {
        state.stage = 'Thinking';
        traceBlocks.push({type: 'thinking', thinking: b.thinking});
        const preview = oneLine(b.thinking).slice(0, 80);
        if (preview) state.progressText = tr(`思考: ${preview}`, `Reasoning: ${preview}`);
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        const id = typeof b.id === 'string' ? b.id : 'ct-' + (state.toolCount + 1);
        startTool(state, id, summarizeToolCall(b.name, b.input));
        traceBlocks.push({
          type: 'toolCall',
          id,
          name: b.name,
          arguments: b.input ?? {},
        });
      } else if (b.type === 'text' && typeof b.text === 'string') {
        latestText += b.text;
        traceBlocks.push({type: 'text', text: b.text});
      }
    }
    if (latestText.trim()) {
      state.output = latestText;
      if (!state.currentTool) {
        state.stage = 'Responding';
        state.progressText = oneLine(latestText).slice(0, 90);
      }
    }
    if (traceBlocks.length) {
      appendTraceLine(tracePath, {type: 'message', message: {role: 'assistant', content: traceBlocks}});
    }
    return true;
  }

  if (type === 'user') {
    const message =
      event.message && typeof event.message === 'object'
        ? (event.message as Record<string, unknown>)
        : undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'tool_result') {
        const id =
          typeof b.tool_use_id === 'string' ? b.tool_use_id : (state.activeTools.keys().next().value ?? '');
        finishTool(state, id);
        appendTraceLine(tracePath, {
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: id,
            isError: Boolean(b.is_error),
            content: typeof b.content === 'string' ? [{type: 'text', text: b.content}] : [],
          },
        });
      }
    }
    return true;
  }

  if (type === 'result') {
    state.stage = 'Finishing';
    state.receivedResult = true;
    state.activeTools.clear();
    state.currentTool = undefined;
    if (typeof event.num_turns === 'number' && event.num_turns > 0) state.turnCount = event.num_turns;
    if (typeof event.total_cost_usd === 'number') state.cost = event.total_cost_usd;
    const usage =
      event.usage && typeof event.usage === 'object' ? (event.usage as Record<string, unknown>) : undefined;
    if (usage) {
      if (typeof usage.input_tokens === 'number') state.inputTokens = usage.input_tokens;
      if (typeof usage.output_tokens === 'number') state.outputTokens = usage.output_tokens;
      if (typeof usage.cache_read_input_tokens === 'number')
        state.cacheReadTokens = usage.cache_read_input_tokens;
    }
    const isErr =
      Boolean(event.is_error) || (typeof event.subtype === 'string' && event.subtype.startsWith('error'));
    state.isError = isErr;
    if (typeof event.result === 'string' && event.result.trim()) {
      if (isErr) state.error = event.result;
      else state.output = event.result;
      state.progressText = oneLine(event.result).slice(0, 90);
    }
    return true;
  }

  return false;
}

export function runClaudeCli(options: ClaudeRunOptions) {
  return runCli('claude', options);
}

export function runCodexCli(options: CodexRunOptions) {
  return runCli('codex', options);
}

type CliOptions = ClaudeRunOptions & CodexRunOptions;

function cliArgs(target: 'claude' | 'codex', options: CliOptions, cwd: string, stdin: boolean): string[] {
  const model = options.model?.trim();
  const resume = options.resumeId?.trim();
  if (target === 'claude') {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (resume) args.push('--resume', resume);
    if (model) args.push('--model', model);
    if (options.permissionMode?.trim()) args.push('--permission-mode', options.permissionMode.trim());
    if (!stdin) args.push(options.task);
    return args;
  }
  const args = ['exec'];
  if (options.sandbox?.trim()) args.push('-s', options.sandbox.trim());
  if (resume) args.push('resume');
  args.push('--json', '--skip-git-repo-check');
  if (!resume) args.push('-C', cwd);
  if (model) args.push('-m', model);
  if (resume) args.push(resume);
  args.push(stdin ? '-' : options.task);
  return args;
}

const MAX_CLI_LINE_LENGTH = 16 * 1024 * 1024;

async function runCli(target: 'claude' | 'codex', options: CliOptions): Promise<CliTaskResult> {
  const runId = options.runId || `${target}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const startedAt = Date.now();
  const agentLabel = options.name ? `${target} · ${oneLine(options.name)}` : target;
  const label = target === 'claude' ? 'Claude' : 'Codex';
  const applyEvent = target === 'claude' ? applyClaudeStreamEvent : applyCodexStreamEvent;
  const configured = target === 'claude' ? process.env.PI_CHAT_CLAUDE_BIN : process.env.PI_CHAT_CODEX_BIN;
  const executable = options.executable || configured?.trim() || target;
  let execCwd = options.cwd;
  let worktreePath: string | undefined;

  if (options.worktree?.trim()) {
    try {
      worktreePath = await addWorktree(options.cwd, options.worktree.trim());
      execCwd = worktreePath;
    } catch (error) {
      return {
        runId,
        target,
        agent: agentLabel,
        task: options.task,
        status: 'failed',
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        output: '',
        error: tr('创建 Worktree 失败: ', 'Worktree creation failed: ') + errorText(error),
      };
    }
  }

  let tracePath = options.tracePath;
  if (!tracePath) {
    try {
      const dir = traceDir();
      await mkdir(dir, {recursive: true, mode: 0o700});
      tracePath = join(dir, `${runId}.jsonl`);
    } catch {
      tracePath = undefined;
    }
  }

  let traceStream: WriteStream | undefined;
  let traceDisabled = false;
  const writeTrace: ((line: string) => void) | undefined = tracePath
    ? (line: string) => {
        if (traceDisabled || !tracePath) return;
        if (!traceStream) {
          try {
            traceStream = createWriteStream(tracePath, {flags: 'a', mode: 0o600});
            traceStream.on('error', () => {
              traceDisabled = true;
            });
          } catch {
            traceDisabled = true;
            return;
          }
        }
        try {
          traceStream.write(line);
        } catch {
          traceDisabled = true;
        }
      }
    : undefined;
  const closeTrace = () => {
    const stream = traceStream;
    traceStream = undefined;
    if (!stream || stream.destroyed || stream.writableEnded) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(guard);
        resolve();
      };
      const guard = setTimeout(done, 500);
      guard.unref();
      stream.once('finish', done);
      stream.once('close', done);
      stream.once('error', done);
      try {
        stream.end();
      } catch {
        done();
      }
    });
  };

  const stdin = options.viaStdin || options.task.startsWith('-') || Buffer.byteLength(options.task) > 32_768;
  const args = cliArgs(target, options, execCwd, stdin);
  const streamState = target === 'claude' ? createClaudeStreamState() : createCodexStreamState();
  streamState.model = options.model?.trim() || undefined;
  options.onProgress?.(streamState);

  return new Promise<CliTaskResult>((resolve) => {
    const partialChunks: string[] = [];
    let partialLength = 0;
    let overflowError: string | undefined;
    let stderrText = '';
    let aborted = false;
    let settled = false;

    let timer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    const killChild = () => {
      if (child.killed || child.exitCode !== null) return;
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      clearTimeout(forceTimer);
      forceTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }
      }, 2000);
      forceTimer.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };

    const finish = (exitCode: number | null, err?: string, trailingText = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (overflowError) err = overflowError;
      const status: CliTaskResult['status'] = aborted
        ? 'stopped'
        : err || streamState.isError || exitCode !== 0 || !streamState.receivedResult
          ? 'failed'
          : 'done';
      const errorMsg =
        err ||
        streamState.error ||
        (status === 'failed'
          ? stderrText.trim() || tr(`${label} 退出码 ${exitCode}`, `${label} exited with ${exitCode}`)
          : undefined);
      const result: CliTaskResult = {
        runId,
        target,
        agent: agentLabel,
        task: options.task,
        status,
        exitCode: status === 'done' ? 0 : exitCode || (aborted ? 130 : 1),
        durationMs: Date.now() - startedAt,
        model: streamState.model ?? options.model,
        output: streamState.output || (status === 'done' ? trailingText.trim() : ''),
        error: errorMsg,
        sessionFile: tracePath,
        ...(target === 'claude'
          ? {claudeSessionId: streamState.sessionId}
          : {codexSessionId: streamState.sessionId}),
        worktreePath,
        usage: {
          input: streamState.inputTokens,
          output: streamState.outputTokens,
          cacheRead: streamState.cacheReadTokens,
          cost: streamState.cost,
          turns: Math.max(1, streamState.turnCount),
        },
      };
      void closeTrace().then(() => resolve(result));
    };

    if (options.signal?.aborted) {
      aborted = true;
      return finish(null, tr('已取消', 'Cancelled'));
    }
    const spawnError = (error: unknown) =>
      finish(
        1,
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? tr(
              `找不到 ${label} CLI (${executable})，请确认已安装并在 PATH 中`,
              `Cannot find ${label} CLI (${executable}). Check PATH`,
            )
          : errorText(error),
      );
    const launch = () => spawn(executable, args, {cwd: execCwd, stdio: 'pipe'});
    let child: ReturnType<typeof launch>;
    try {
      child = launch();
    } catch (error) {
      spawnError(error);
      return;
    }
    child.once('error', spawnError);
    options.signal?.addEventListener('abort', onAbort, {once: true});
    const timeoutMs = options.timeoutMs ?? 15 * 60_000;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        streamState.error = tr(
          `${label} 执行超时 (${Math.round(timeoutMs / 1000)}s)`,
          `${label} timeout (${Math.round(timeoutMs / 1000)}s)`,
        );
        onAbort();
      }, timeoutMs);
      timer.unref();
    }
    child.stdin.on('error', (error) => {
      if (!aborted && stdin) {
        streamState.isError = true;
        streamState.error = errorText(error);
        killChild();
      }
    });
    child.stdin.end(stdin ? options.task : undefined);
    let stdoutPaused = false;
    child.stdout.setEncoding('utf8');
    function exceedsLimit(length: number): boolean {
      if (partialLength + length <= MAX_CLI_LINE_LENGTH) return false;
      partialChunks.length = 0;
      partialLength = 0;
      overflowError = tr(
        `${label} 单行事件超过 ${MAX_CLI_LINE_LENGTH} 个字符，已终止任务，输出不完整`,
        `${label} exceeded ${MAX_CLI_LINE_LENGTH} characters per event. Output truncated`,
      );
      killChild();
      return true;
    }
    child.stdout.on('data', (chunk: string) => {
      if (overflowError || settled) return;
      let start = 0;
      for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
        if (exceedsLimit(nl - start)) return;
        const segment = chunk.slice(start, nl);
        start = nl + 1;
        let line: string;
        if (partialChunks.length > 0) {
          partialChunks.push(segment);
          line = partialChunks.join('');
          partialChunks.length = 0;
          partialLength = 0;
        } else {
          line = segment;
        }
        if (applyEvent(streamState, line, writeTrace)) {
          options.onProgress?.(streamState);
        }
      }
      if (start < chunk.length) {
        if (exceedsLimit(chunk.length - start)) return;
        partialChunks.push(chunk.slice(start));
        partialLength += chunk.length - start;
      }
      // Bound queued writes to the high-water mark plus the current stdout chunk.
      const stream = traceStream;
      if (!stdoutPaused && stream?.writableNeedDrain && !traceDisabled) {
        stdoutPaused = true;
        child.stdout.pause();
        const resume = () => {
          stdoutPaused = false;
          stream.off('drain', resume);
          stream.off('error', resume);
          stream.off('close', resume);
          child.stdout.resume();
        };
        stream.once('drain', resume);
        stream.once('error', resume);
        stream.once('close', resume);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrText = (stderrText + chunk).slice(-8192);
    });
    child.once('close', (code, signal) => {
      let trailing = '';
      if (partialChunks.length > 0) {
        trailing = partialChunks.join('');
        partialChunks.length = 0;
        partialLength = 0;
        if (trailing.trim() && applyEvent(streamState, trailing, writeTrace)) {
          options.onProgress?.(streamState);
          trailing = '';
        }
      }
      const reason = signal
        ? tr(`${label} 被信号 ${signal} 终止`, `${label} killed by signal ${signal}`)
        : code === 0 && !streamState.receivedResult
          ? tr(
              `${label} 退出时未返回最终 ${target === 'claude' ? 'result' : 'turn.completed'} 事件`,
              `${label} exited without final ${target === 'claude' ? 'result' : 'turn.completed'} event`,
            )
          : undefined;
      finish(code, aborted ? undefined : reason, trailing);
    });
  });
}

export function createCodexStreamState(): ClaudeStreamState {
  return {
    stage: 'Starting',
    turnCount: 0,
    toolCount: 0,
    activeTools: new Map(),
    progressText: tr('正在启动 Codex…', 'Starting Codex…'),
    output: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cost: 0,
    isError: false,
    receivedResult: false,
  };
}

// Parse a single JSONL event emitted by `codex exec --json`.
export function applyCodexStreamEvent(
  state: ClaudeStreamState,
  rawLine: string,
  tracePath?: TraceSink,
): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('{')) return false;
  let event: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    event = parsed as Record<string, unknown>;
  } catch {
    return false;
  }

  const type = typeof event.type === 'string' ? event.type : '';
  if (type === 'thread.started') {
    state.stage = 'Waiting';
    if (typeof event.thread_id === 'string' && event.thread_id) state.sessionId = event.thread_id;
    state.progressText = state.model
      ? tr(`Codex 已就绪 (${state.model})`, `Codex ready (${state.model})`)
      : tr('Codex 已就绪', 'Codex ready');
    return true;
  }
  if (type === 'turn.started') {
    state.stage = 'Thinking';
    state.turnCount++;
    state.progressText = tr('Codex 正在思考…', 'Codex thinking…');
    return true;
  }
  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item =
      event.item && typeof event.item === 'object' ? (event.item as Record<string, unknown>) : undefined;
    if (!item || typeof item.type !== 'string') return false;
    if (item.type === 'reasoning') {
      state.stage = 'Thinking';
      const text = typeof item.text === 'string' ? item.text : '';
      const preview = oneLine(text).slice(0, 80);
      if (preview) state.progressText = tr(`思考: ${preview}`, `Reasoning: ${preview}`);
      if (type === 'item.completed' && text.trim()) {
        appendTraceLine(tracePath, {
          type: 'message',
          message: {role: 'assistant', content: [{type: 'thinking', thinking: text}]},
        });
      }
      return true;
    }

    const trackTool = (summary: string, hasDetail: boolean) => {
      let itemId = typeof item.id === 'string' ? item.id : '';
      if (!itemId) {
        // Older streams can omit IDs. Prefer the same summary, then the oldest call of this type.
        const prefix = 'cx-' + item.type + '-';
        const candidates =
          type === 'item.started' ? [] : [...state.activeTools].filter(([id]) => id.startsWith(prefix));
        itemId =
          candidates.find(([, text]) => text === summary)?.[0] ??
          candidates[0]?.[0] ??
          prefix + (state.toolCount + 1);
      }
      if (type === 'item.completed') {
        if (!state.activeTools.has(itemId)) state.toolCount++;
        finishTool(state, itemId);
      } else {
        // Status-only updates can omit fields supplied by an earlier event.
        startTool(state, itemId, hasDetail ? summary : (state.activeTools.get(itemId) ?? summary));
      }
      return itemId;
    };
    if (item.type === 'command_execution') {
      const cmd = typeof item.command === 'string' ? item.command : '';
      const summary = cmd ? `Bash ${oneLine(cmd).slice(0, 60)}` : 'Bash';
      const itemId = trackTool(summary, !!cmd);
      if (type === 'item.started') {
        appendTraceLine(tracePath, {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{type: 'toolCall', id: itemId, name: 'Bash', arguments: {command: cmd}}],
          },
        });
      } else if (type === 'item.completed') {
        const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
        appendTraceLine(tracePath, {
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: itemId,
            isError: exitCode !== 0 || item.status === 'failed',
            content: output ? [{type: 'text', text: output}] : [],
          },
        });
      }
      return true;
    }

    if (item.type === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((c) =>
          c && typeof c === 'object' && typeof (c as {path?: unknown}).path === 'string'
            ? (c as {path: string}).path
            : '',
        )
        .filter(Boolean);
      const summary = paths.length ? `Edit ${oneLine(paths.slice(0, 3).join(', ')).slice(0, 60)}` : 'Edit';
      const itemId = trackTool(summary, paths.length > 0);
      if (type === 'item.completed') {
        state.progressText = state.currentTool ?? summary;
        appendTraceLine(tracePath, {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{type: 'toolCall', id: itemId, name: 'Edit', arguments: {paths}}],
          },
        });
        appendTraceLine(tracePath, {
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: itemId,
            isError: item.status === 'failed',
            content: [{type: 'text', text: paths.join('\n') || 'updated'}],
          },
        });
      }
      return true;
    }

    if (item.type === 'mcp_tool_call') {
      const server = typeof item.server === 'string' ? item.server : 'mcp';
      const tool = typeof item.tool === 'string' ? item.tool : 'call';
      const name = `${server}:${tool}`;
      const itemId = trackTool(name, typeof item.tool === 'string');
      if (type === 'item.started') {
        appendTraceLine(tracePath, {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{type: 'toolCall', id: itemId, name, arguments: item.arguments ?? {}}],
          },
        });
      } else if (type === 'item.completed') {
        const errObj =
          item.error && typeof item.error === 'object' ? (item.error as {message?: unknown}) : undefined;
        const text =
          typeof errObj?.message === 'string'
            ? errObj.message
            : typeof item.result === 'string'
              ? item.result
              : item.result
                ? JSON.stringify(item.result)
                : '';
        appendTraceLine(tracePath, {
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: itemId,
            isError: Boolean(errObj) || item.status === 'failed',
            content: text ? [{type: 'text', text}] : [],
          },
        });
      }
      return true;
    }

    if (item.type === 'web_search') {
      const q = typeof item.query === 'string' ? item.query : '';
      const summary = q ? `WebSearch ${oneLine(q).slice(0, 60)}` : 'WebSearch';
      trackTool(summary, !!q);
      return true;
    }

    if (item.type === 'agent_message') {
      state.stage = 'Responding';
      const text = typeof item.text === 'string' ? item.text : '';
      if (text.trim()) {
        state.output = text;
        state.progressText = oneLine(text).slice(0, 90);
        if (type === 'item.completed') {
          appendTraceLine(tracePath, {
            type: 'message',
            message: {role: 'assistant', content: [{type: 'text', text}]},
          });
        }
      }
      return true;
    }

    if (item.type === 'error' && typeof item.message === 'string') {
      state.stage = 'Finishing';
      state.isError = true;
      state.error = item.message;
      state.progressText = oneLine(item.message).slice(0, 90);
      return true;
    }
    return false;
  }

  if (type === 'turn.completed') {
    state.stage = 'Finishing';
    state.receivedResult = true;
    state.activeTools.clear();
    state.currentTool = undefined;
    const usage =
      event.usage && typeof event.usage === 'object' ? (event.usage as Record<string, unknown>) : undefined;
    if (usage) {
      if (typeof usage.input_tokens === 'number') state.inputTokens += usage.input_tokens;
      if (typeof usage.output_tokens === 'number') state.outputTokens += usage.output_tokens;
      if (typeof usage.cached_input_tokens === 'number') state.cacheReadTokens += usage.cached_input_tokens;
    }
    return true;
  }

  if (type === 'turn.failed' || type === 'error') {
    state.stage = 'Finishing';
    state.isError = true;
    state.activeTools.clear();
    state.currentTool = undefined;
    const errObj =
      event.error && typeof event.error === 'object' ? (event.error as {message?: unknown}) : undefined;
    const msg =
      typeof errObj?.message === 'string'
        ? errObj.message
        : typeof event.message === 'string'
          ? event.message
          : tr('Codex 执行失败', 'Codex failed');
    state.error = msg;
    state.progressText = oneLine(msg).slice(0, 90);
    return true;
  }

  return false;
}

export async function runPeerTask(options: {
  runId?: string;
  peerRef: string;
  task: string;
  fromName?: string;
  excludePeerId?: string;
  peersDir?: string;
  wait?: boolean;
  steerIfBusy?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onPeerResolved?: (peer: PeerInfo) => void;
}): Promise<OrchestratedTaskResult> {
  const runId = options.runId || `peer-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const startedAt = Date.now();
  if (options.signal?.aborted) {
    return {
      runId,
      target: 'peer',
      agent: `peer · ${oneLine(options.peerRef)}`,
      task: options.task,
      status: 'stopped',
      exitCode: 130,
      durationMs: Date.now() - startedAt,
      output: '',
      error: tr('已取消', 'Cancelled'),
    };
  }
  let peer: PeerInfo | undefined;
  try {
    peer = await findPeer(options.peerRef, {peersDir: options.peersDir, excludeId: options.excludePeerId});
  } catch (error) {
    return {
      runId,
      target: 'peer',
      agent: `peer · ${oneLine(options.peerRef)}`,
      task: options.task,
      status: 'failed',
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      output: '',
      error: errorText(error),
    };
  }
  if (options.signal?.aborted) {
    return {
      runId,
      target: 'peer',
      agent: `peer · ${peer ? peer.name : oneLine(options.peerRef)}`,
      task: options.task,
      status: 'stopped',
      exitCode: 130,
      durationMs: Date.now() - startedAt,
      model: peer?.model,
      output: '',
      error: tr('已取消', 'Cancelled'),
      peerId: peer?.id,
      peerName: peer?.name,
    };
  }
  if (!peer) {
    const available = await listPeers({
      peersDir: options.peersDir,
      excludeId: options.excludePeerId,
      verifySocket: true,
    });
    const hint = available.length
      ? `当前在线伙伴：${available.map((p) => `@${p.name} (${p.id})`).join(', ')}`
      : tr('当前没有其他在线的 Pi Chat 窗口', 'No peers online');
    return {
      runId,
      target: 'peer',
      agent: `peer · ${oneLine(options.peerRef)}`,
      task: options.task,
      status: 'failed',
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      output: '',
      error: tr(
        `找不到 Pi Chat 伙伴 "${options.peerRef}"。${hint}`,
        `Peer "${options.peerRef}" not found. ${hint}`,
      ),
    };
  }
  options.onPeerResolved?.(peer);
  const wait = options.wait !== false;
  const timeoutMs = options.timeoutMs ?? (wait ? 15 * 60_000 : 30_000);
  try {
    const res = await callPeer(
      peer.socketPath,
      {
        type: 'prompt',
        message: options.task,
        from: options.fromName,
        wait,
        steerIfBusy: options.steerIfBusy,
        timeoutMs,
      },
      timeoutMs + 5000,
      options.signal,
    );
    if (!res.ok) {
      return {
        runId,
        target: 'peer',
        agent: `peer · ${peer.name}`,
        task: options.task,
        status: 'failed',
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        model: peer.model,
        output: '',
        error: res.error || tr('伙伴执行失败', 'Peer task failed'),
        peerId: peer.id,
        peerName: peer.name,
      };
    }
    return {
      runId,
      target: 'peer',
      agent: `peer · ${peer.name}`,
      task: options.task,
      status: wait ? 'done' : 'delivered',
      exitCode: 0,
      durationMs: res.durationMs ?? Date.now() - startedAt,
      model: res.peer?.model ?? peer.model,
      output: wait
        ? (res.reply ?? tr('(伙伴已完成但未返回文本)', '(completed with no text)'))
        : tr(`已投递给 @${peer.name} 异步执行`, `Delivered to @${peer.name} asynchronously`),
      peerId: peer.id,
      peerName: peer.name,
    };
  } catch (error) {
    const aborted = Boolean(options.signal?.aborted) || isAbortError(error);
    return {
      runId,
      target: 'peer',
      agent: `peer · ${peer.name}`,
      task: options.task,
      status: aborted ? 'stopped' : 'failed',
      exitCode: aborted ? 130 : 1,
      durationMs: Date.now() - startedAt,
      model: peer.model,
      output: '',
      error: aborted ? tr('已取消', 'Cancelled') : errorText(error),
      peerId: peer.id,
      peerName: peer.name,
    };
  }
}

const MAX_TRACKED_RUNS = 12;

const initialProgress: Record<OrchestratedTaskSpec['target'], string> = {
  claude: tr('正在启动 Claude Code…', 'Starting Claude Code…'),
  codex: tr('正在启动 Codex…', 'Starting Codex…'),
  pi: tr('正在启动独立 Pi…', 'Starting independent Pi…'),
  peer: tr('正在连接 Pi Chat 伙伴…', 'Connecting to peer…'),
};

// Tracks live multi-runtime orchestration runs and emits PI_SUBAGENT_ASYNC_JSON snapshots for pi-chat's SubagentPanel.
export class OrchestratorWidgetTracker {
  private readonly runs = new Map<string, AsyncStatusNode>();

  clear(): void {
    this.runs.clear();
  }

  get runCount(): number {
    return this.runs.size;
  }

  startRun(
    runId: string,
    label: string,
    children: Array<{id: string; agent: string; kind: OrchestratedTaskSpec['target']; model?: string}>,
  ): void {
    if (!this.runs.has(runId)) {
      while (this.runs.size >= MAX_TRACKED_RUNS) {
        const oldest = this.runs.keys().next().value;
        if (oldest === undefined) break;
        this.runs.delete(oldest);
      }
    }
    const now = Date.now();
    this.runs.set(runId, {
      id: runId,
      kind: children.length > 1 ? 'parallel' : 'single',
      label,
      state: 'running',
      startedAt: now,
      updatedAt: now,
      children: children.map((child) => ({
        id: child.id,
        kind: child.kind,
        label: child.agent,
        agent: child.agent,
        model: child.model,
        state: 'running',
        startedAt: now,
        updatedAt: now,
        progressText: initialProgress[child.kind],
        activity: {state: 'running', turnCount: 0, toolCount: 0},
      })),
    });
  }

  updateChild(
    runId: string,
    childId: string,
    patch: {
      state?: string;
      model?: string;
      progressText?: string;
      currentTool?: string;
      turnCount?: number;
      toolCount?: number;
      endedAt?: number;
    },
  ): void {
    const run = this.runs.get(runId);
    if (!run?.children) return;
    const child = run.children.find((c) => c.id === childId);
    if (!child) return;
    const now = Date.now();
    run.updatedAt = now;
    child.updatedAt = now;
    if (patch.state) child.state = patch.state;
    if (patch.model) child.model = patch.model;
    if (patch.progressText !== undefined) child.progressText = patch.progressText;
    if (patch.endedAt !== undefined) child.endedAt = patch.endedAt;
    child.activity = {
      state: patch.state ?? child.activity?.state ?? 'running',
      currentTool: patch.currentTool,
      turnCount: patch.turnCount ?? child.activity?.turnCount,
      toolCount: patch.toolCount ?? child.activity?.toolCount,
    };
  }

  finishRun(runId: string, failed: boolean): void {
    const run = this.runs.get(runId);
    if (!run) return;
    const now = Date.now();
    const states = run.children?.map((child) => child.state) ?? [];
    run.state = failed
      ? 'failed'
      : states.includes('stopped')
        ? 'stopped'
        : states.includes('delivered')
          ? 'delivered'
          : 'completed';
    run.updatedAt = now;
    run.endedAt = now;
  }

  snapshot(): AsyncStatusSnapshot {
    return {
      kind: 'pi-chat-orchestrator',
      version: 1,
      generatedAt: Date.now(),
      runs: [...this.runs.values()].slice(-4).map((run) => ({
        ...run,
        ...(run.children
          ? {
              children: run.children.map((child) => ({
                ...child,
                ...(child.activity ? {activity: {...child.activity}} : {}),
              })),
            }
          : {}),
      })),
    };
  }

  widgetLines(): string[] {
    return [ASYNC_STATUS_WIDGET_PREFIX + JSON.stringify(this.snapshot())];
  }
}

export function buildOrchestrationDetails(results: readonly OrchestratedTaskResult[]) {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cost = 0;
  let turns = 0;
  for (const r of results) {
    if (r.usage) {
      input += r.usage.input;
      output += r.usage.output;
      cacheRead += r.usage.cacheRead;
      cost += r.usage.cost;
      turns += r.usage.turns;
    }
  }
  return {
    mode: results.length > 1 ? 'parallel' : 'single',
    results,
    totalChildUsage: {input, output, cacheRead, cost, turns},
    totalCost: cost,
  };
}
