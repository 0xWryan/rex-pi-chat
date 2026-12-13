import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import type {
  JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse,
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

export type PiOptions = {executable: string; cwd: string; session?: string};

export class PiProcess {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, Pending>();
  private sequence = 0;
  private partial = '';
  private stderr = '';
  private stopped = false;
  private closed = false;

  constructor(
    private readonly options: PiOptions,
    private readonly onEvent: (event: PiEvent) => void,
    private readonly onExit: (error: Error) => void,
  ) {}

  start(): void {
    const args = ['--mode', 'rpc'];
    if (this.options.session) args.push('--session', this.options.session);
    const child = spawn(this.options.executable, args, {cwd: this.options.cwd, stdio: 'pipe'});
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.read(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-8192);
    });
    child.stdin.on('error', (error: Error) => this.fail(error));
    child.once('error', (error: NodeJS.ErrnoException) => {
      this.fail(error.code === 'ENOENT'
        ? new Error('找不到 Pi，请确认 pi 在 PATH 中，或用 --pi 指定可执行文件。')
        : error);
    });
    child.once('close', (code, signal) => {
      this.closed = true;
      this.fail(new Error(['Pi 进程已退出 (' + (code ?? signal ?? 'unknown') + ')', errorText(this.stderr)].filter(Boolean).join('\n')));
    });
  }

  call<C extends RpcCommand>(command: C, timeout = 20_000): Promise<Data<C['type']>> {
    return new Promise((resolve, reject) => {
      if (!this.child || this.stopped || this.closed) {
        reject(new Error('Pi 未连接'));
        return;
      }
      const id = String(++this.sequence);
      const timer = timeout > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Pi 响应超时 · ' + command.type));
      }, timeout) : undefined;
      this.pending.set(id, {command: command.type, resolve: data => resolve(data as Data<C['type']>), reject, timer});
      this.write({...command, id});
    });
  }

  respond(response: RpcExtensionUIResponse): void {
    this.write(response);
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.fail(new Error('Pi 已关闭'));
    const child = this.child;
    if (!child || this.closed) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 1800);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    });
  }

  private write(record: RpcCommand | RpcExtensionUIResponse): void {
    this.child?.stdin.write(JSON.stringify(record) + '\n');
  }

  private read(chunk: string): void {
    // Pi's wire protocol splits on LF, including when a JSON string contains U+2028.
    const lines = (this.partial + chunk).split('\n');
    this.partial = lines.pop() ?? '';
    for (const line of lines) {
      let record: RpcResponse | PiEvent;
      try {
        record = JSON.parse(line) as RpcResponse | PiEvent;
      } catch {
        continue;
      }
      if (!record || typeof record.type !== 'string') continue;
      if (record.type === 'response') {
        if (!record.id) continue;
        const request = this.pending.get(record.id);
        if (!request || request.command !== record.command) continue;
        this.pending.delete(record.id);
        clearTimeout(request.timer);
        if (record.success) request.resolve('data' in record ? record.data : undefined);
        else request.reject(new Error(record.error));
      } else if (!this.stopped) {
        this.onEvent(record);
      }
    }
  }

  private fail(error: Error): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
    if (!this.stopped) {
      this.stopped = true;
      this.onExit(error);
    }
  }
}
