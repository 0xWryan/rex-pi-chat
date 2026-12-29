import {spawn, type ChildProcess} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';

export const MAX_JOB_LOG_CHARS = 65536;

export type JobLogLine = {
  id: number;
  text: string;
  partial?: boolean;
};

export type Job = {
  id: number;
  command: string;
  start: number;
  end?: number;
  status: string;
  log: string;
  lines: JobLogLine[];
  droppedLines: number;
  truncated?: boolean;
};

// Advance past a leading low surrogate so UTF-16 truncation never splits an emoji.
function sliceTailSafe(text: string, drop: number): string {
  if (drop <= 0) return text;
  if (drop >= text.length) return '';
  const code = text.charCodeAt(drop);
  const start = code >= 0xdc00 && code <= 0xdfff ? drop + 1 : drop;
  return text.slice(start);
}

export function appendJobLog(
  job: Pick<Job, 'log' | 'lines' | 'droppedLines' | 'truncated'>,
  rawChunk: string,
  nextLineId: {current: number},
  limit = MAX_JOB_LOG_CHARS,
) {
  const clean = stripVTControlCharacters(rawChunk).replace(/[^\P{Cc}\n\t]/gu, '');
  if (!clean) return;
  const parts = clean.split('\n');
  if (!job.lines.length) {
    job.lines.push({id: ++nextLineId.current, text: parts[0]!});
  } else {
    job.lines[job.lines.length - 1]!.text += parts[0]!;
  }
  for (let i = 1; i < parts.length; i++) {
    job.lines.push({id: ++nextLineId.current, text: parts[i]!});
  }
  let total = 0;
  for (let i = 0; i < job.lines.length; i++) {
    total += job.lines[i]!.text.length + (i > 0 ? 1 : 0);
  }
  while (total > limit && job.lines.length > 0) {
    const head = job.lines[0]!;
    const headCost = head.text.length + (job.lines.length > 1 ? 1 : 0);
    if (job.lines.length > 1 && total - headCost >= limit) {
      job.lines.shift();
      job.droppedLines++;
      job.truncated = true;
      total -= headCost;
      continue;
    }
    const excess = total - limit;
    const trimmed = sliceTailSafe(head.text, excess);
    total -= head.text.length - trimmed.length;
    head.text = trimmed;
    head.partial = true;
    job.truncated = true;
    break;
  }
  job.log = job.lines.map((line) => line.text).join('\n');
}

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
    const lineSeq = {current: 0};
    const job: Job = {
      id: ++this.serial,
      command,
      status: 'running',
      start: Date.now(),
      log: '',
      lines: [],
      droppedLines: 0,
    };
    this.list = [job, ...this.list.filter((j) => !j.end || j.id > job.id - 32)];
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: this.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.children.set(job.id, child);
    const append = (chunk: string) => {
      appendJobLog(job, chunk, lineSeq);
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
