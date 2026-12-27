import {tr} from './locale.js';
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResponse,
} from '@earendil-works/pi-coding-agent';

import {errorText} from './text.js';

export type PiEvent = JsonAgentSessionEvent | RpcExtensionUIRequest;
type Success<K extends RpcCommand['type']> = Extract<RpcResponse, {command: K; success: true}>;
export type Data<K extends RpcCommand['type']> = Success<K> extends {data: infer T} ? T : undefined;

type Pending = {
  command: RpcCommand['type'];
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
};

export type PiOptions = {
  executable: string;
  timingSink?: (chunk: string) => void;
  cwd: string;
  session?: string;
  review?: {provider: string; model: string; tools: string[]};
  extensions?: string[];
  env?: Record<string, string>;
};

export class PiProcess {
  private static readonly MAX_LINE_LENGTH = 64 * 1024 * 1024;
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, Pending>();
  private sequence = 0;
  private partialChunks: string[] = [];
  private partialLength = 0;
  private partialOverflow = false;
  private stderr = '';
  private stopped = false;
  private exited = false;
  private closed = false;
  private stdinErrored = false;
  private writeQueue: string[] = [];
  private draining = false;
  private exitTimer?: NodeJS.Timeout;
  private stdinErrorTimer?: NodeJS.Timeout;
  private closePromise?: Promise<void>;

  constructor(
    private readonly options: PiOptions,
    private readonly onEvent: (event: PiEvent) => void,
    private readonly onExit: (error: Error) => void,
  ) {}

  start(): void {
    const args = ['--mode', 'rpc'];
    if (this.options.review) {
      const {provider, model, tools} = this.options.review;
      args.push(
        '--no-session',
        '--no-extensions',
        '--no-mcp',
        '--no-skills',
        '--no-prompt-templates',
        '--provider',
        provider,
        '--model',
        model,
      );
      if (tools.length) args.push('--tools', tools.join(','));
      else args.push('--no-tools');
    }
    if (this.options.session) args.push('--session', this.options.session);
    if (this.options.extensions?.length) {
      for (const ext of this.options.extensions) args.push('--extension', ext);
    }
    const env = this.options.env ? {...process.env, ...this.options.env} : process.env;
    const child = spawn(this.options.executable, args, {cwd: this.options.cwd, stdio: 'pipe', env});
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.read(chunk));
    child.stdout.on('end', () => this.flushPartial());
    child.stdout.on('error', () => {
      /* ignore teardown stream errors */
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.options.timingSink?.(chunk);
      this.stderr = (this.stderr + chunk).slice(-8192);
    });
    child.stderr.on('error', () => {
      /* ignore teardown stream errors */
    });
    child.stdin.on('error', (error: Error) => {
      this.stdinErrored = true;
      this.writeQueue.length = 0;
      this.draining = false;
      if (this.stopped || this.exited || this.closed) return;
      // Delay failing on EPIPE/stream error briefly so 'exit'/'close' and trailing stderr win.
      clearTimeout(this.stdinErrorTimer);
      this.stdinErrorTimer = setTimeout(() => {
        if (this.stopped || this.exited || this.closed) return;
        this.fail(
          new Error(
            [tr('Pi 输入管道异常 (', 'Pi input error (') + errorText(error) + ')', errorText(this.stderr)]
              .filter(Boolean)
              .join('\n'),
          ),
        );
      }, 150);
      this.stdinErrorTimer.unref();
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(this.stdinErrorTimer);
      clearTimeout(this.exitTimer);
      this.exited = true;
      this.closed = true;
      this.fail(
        error.code === 'ENOENT'
          ? new Error(
              tr(
                '找不到 Pi，请确认 pi 在 PATH 中，或用 --pi 指定可执行文件。',
                'Pi not found. Check PATH or use --pi.',
              ),
            )
          : error,
      );
    });
    const finishExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(this.stdinErrorTimer);
      clearTimeout(this.exitTimer);
      this.exited = true;
      this.closed = true;
      this.flushPartial();
      this.fail(
        new Error(
          [tr('Pi 进程已退出 (', 'Pi exited (') + (code ?? signal ?? 'unknown') + ')', errorText(this.stderr)]
            .filter(Boolean)
            .join('\n'),
        ),
      );
    };
    child.once('exit', (code, signal) => {
      this.exited = true;
      clearTimeout(this.stdinErrorTimer);
      if (this.closed || this.stopped) return;
      // Wait briefly for stdout/stderr to drain into 'close'; if a grandchild holds stdio open,
      // fail promptly and destroy the pipes instead of hanging forever.
      this.exitTimer = setTimeout(() => {
        if (this.closed) return;
        child.stdout.destroy();
        child.stderr.destroy();
        finishExit(code, signal);
      }, 100);
      this.exitTimer.unref();
    });
    child.once('close', (code, signal) => {
      finishExit(code, signal);
    });
  }

  call<C extends RpcCommand>(command: C, timeout = 20_000): Promise<Data<C['type']>> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (
        !this.child ||
        !stdin ||
        this.stopped ||
        this.exited ||
        this.closed ||
        this.stdinErrored ||
        stdin.destroyed ||
        !stdin.writable
      ) {
        reject(new Error(tr('Pi 未连接', 'Pi disconnected')));
        return;
      }
      const id = String(++this.sequence);
      let line: string;
      try {
        line = JSON.stringify({...command, id}) + '\n';
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const timer =
        timeout > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(tr('Pi 响应超时 · ', 'Pi timed out · ') + command.type));
            }, timeout)
          : undefined;
      this.pending.set(id, {
        command: command.type,
        resolve: (data) => resolve(data as Data<C['type']>),
        reject,
        timer,
      });
      try {
        this.enqueueWrite(line);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  respond(response: RpcExtensionUIResponse): void {
    const stdin = this.child?.stdin;
    if (
      !this.child ||
      !stdin ||
      this.stopped ||
      this.exited ||
      this.closed ||
      this.stdinErrored ||
      stdin.destroyed ||
      !stdin.writable
    ) {
      return;
    }
    try {
      this.enqueueWrite(JSON.stringify(response) + '\n');
    } catch {
      // Ignore post-close write errors.
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopped = true;
    clearTimeout(this.stdinErrorTimer);
    clearTimeout(this.exitTimer);
    this.writeQueue.length = 0;
    this.draining = false;
    this.child?.stdin.off('drain', this.flushWrites);
    this.fail(new Error(tr('Pi 已关闭', 'Pi closed')));
    const child = this.child;
    if (!child || this.exited || this.closed || child.exitCode !== null || child.signalCode !== null) {
      this.exited = true;
      this.closed = true;
      child?.stdin.destroy();
      child?.stdout.destroy();
      child?.stderr.destroy();
      return;
    }
    this.closePromise = new Promise<void>((resolve) => {
      let done = false;
      let sigtermTimer: NodeJS.Timeout | undefined;
      let sigkillTimer: NodeJS.Timeout | undefined;
      let finalTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        this.exited = true;
        this.closed = true;
        clearTimeout(sigtermTimer);
        clearTimeout(sigkillTimer);
        clearTimeout(finalTimer);
        child.off('exit', finish);
        child.off('close', finish);
        child.off('error', finish);
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        resolve();
      };
      child.once('exit', finish);
      child.once('close', finish);
      child.once('error', finish);
      try {
        if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end();
      } catch {
        /* ignore */
      }
      // Escalate to SIGTERM so Pi's rpc-mode runs shutdown() & killTrackedDetachedChildren().
      sigtermTimer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
      }, 400);
      sigtermTimer.unref();
      // Hard-kill if Pi still ignores shutdown; guarantee Promise resolution even if pipes linger.
      sigkillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        finalTimer = setTimeout(finish, 300);
        finalTimer.unref();
      }, 1800);
      sigkillTimer.unref();
    });
    return this.closePromise;
  }

  private enqueueWrite(line: string): void {
    const stdin = this.child?.stdin;
    if (
      !stdin ||
      this.stopped ||
      this.exited ||
      this.closed ||
      this.stdinErrored ||
      stdin.destroyed ||
      !stdin.writable
    ) {
      throw new Error(tr('Pi 未连接', 'Pi disconnected'));
    }
    if (this.draining) {
      this.writeQueue.push(line);
      return;
    }
    if (!stdin.write(line)) {
      this.draining = true;
      stdin.once('drain', this.flushWrites);
    }
  }

  private flushWrites = (): void => {
    this.draining = false;
    const stdin = this.child?.stdin;
    if (
      !stdin ||
      this.stopped ||
      this.exited ||
      this.closed ||
      this.stdinErrored ||
      stdin.destroyed ||
      !stdin.writable
    ) {
      this.writeQueue.length = 0;
      return;
    }
    while (this.writeQueue.length > 0) {
      const next = this.writeQueue.shift()!;
      if (!stdin.write(next)) {
        this.draining = true;
        stdin.once('drain', this.flushWrites);
        return;
      }
    }
  };

  private read(chunk: string): void {
    // Pi's wire protocol splits on LF, including when a JSON string contains U+2028.
    // Scan only the incoming chunk so large single-line payloads remain O(N).
    let start = 0;
    for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
      const segment = chunk.slice(start, nl);
      start = nl + 1;
      if (this.partialOverflow) {
        this.partialChunks.length = 0;
        this.partialLength = 0;
        this.partialOverflow = false;
        continue;
      }
      let line: string;
      if (this.partialChunks.length > 0) {
        this.partialChunks.push(segment);
        line = this.partialChunks.join('');
        this.partialChunks.length = 0;
        this.partialLength = 0;
      } else {
        line = segment;
      }
      this.processLine(line);
    }
    if (start < chunk.length && !this.partialOverflow) {
      const tail = chunk.slice(start);
      if (this.partialLength + tail.length > PiProcess.MAX_LINE_LENGTH) {
        this.partialChunks.length = 0;
        this.partialLength = 0;
        this.partialOverflow = true;
      } else {
        this.partialChunks.push(tail);
        this.partialLength += tail.length;
      }
    }
  }

  private flushPartial(): void {
    if (this.partialOverflow) {
      this.partialChunks.length = 0;
      this.partialLength = 0;
      this.partialOverflow = false;
      return;
    }
    if (this.partialChunks.length > 0) {
      const line = this.partialChunks.join('');
      this.partialChunks.length = 0;
      this.partialLength = 0;
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    if (!line) return;
    let record: RpcResponse | PiEvent;
    try {
      record = JSON.parse(line) as RpcResponse | PiEvent;
    } catch {
      return;
    }
    if (!record || typeof record.type !== 'string') return;
    if (record.type === 'response') {
      if (!record.id) return;
      const request = this.pending.get(record.id);
      if (!request || request.command !== record.command) return;
      this.pending.delete(record.id);
      clearTimeout(request.timer);
      if (record.success) request.resolve('data' in record ? record.data : undefined);
      else request.reject(new Error(record.error || tr('Pi RPC 错误', 'Pi RPC error')));
    } else if (!this.stopped) {
      try {
        this.onEvent(record);
      } catch {
        // Isolate event handler failures so stdout stream callbacks cannot crash teardown.
      }
    }
  }

  private fail(error: Error): void {
    this.writeQueue.length = 0;
    this.draining = false;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
    if (!this.stopped) {
      this.stopped = true;
      try {
        this.onExit(error);
      } catch {
        // Isolate exit callback errors.
      }
    }
  }
}
