import {spawn, type ChildProcess} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';

export type Job = {
  id: number;
  command: string;
  start: number;
  end?: number;
  status: string;
  log: string;
  truncated?: boolean;
};
export class Jobs {
  list: Job[] = [];
  private children = new Map<number, ChildProcess>();
  private serial = 0;
  private timer?: NodeJS.Timeout;
  constructor(
    private cwd: string,
    private changed: (done?: Job) => void,
  ) {}

  start(command: string) {
    if (this.children.size >= 8 || !command.trim()) return;
    const job: Job = {id: ++this.serial, command, status: 'running', start: Date.now(), log: ''};
    this.list = [job, ...this.list.filter((j) => !j.end || j.id > job.id - 32)];
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: this.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.children.set(job.id, child);
    const append = (chunk: string) => {
      job.log += stripVTControlCharacters(chunk).replace(/[^\P{Cc}\n\t]/gu, '');
      if (job.log.length > 65536) {
        job.truncated = true;
        job.log = job.log.slice(-65536);
      }
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.changed();
      }, 180);
    };
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);
    child.on('error', (err) => append(err.message));
    child.once('close', (code, signal) => {
      this.children.delete(job.id);
      job.end = Date.now();
      job.status = job.status === 'stopping' ? 'stopped' : (signal ?? 'exit ' + code);
      this.changed(job);
    });
    this.changed();
    return job;
  }
  stop(id: number) {
    const child = this.children.get(id);
    if (!child?.pid) return;
    const job = this.list.find((j) => j.id === id)!;
    if (job.status === 'stopping') return;
    job.status = 'stopping';
    const pid = child.pid;
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        /* process group ended */
      }
    };
    kill('SIGTERM');
    setTimeout(() => kill('SIGKILL'), 1200);
    this.changed();
  }
  close() {
    this.changed = () => {};
    clearTimeout(this.timer);
    for (const id of this.children.keys()) this.stop(id);
  }
}
