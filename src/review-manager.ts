import {capture, hash, type Snapshot} from './review-snapshot.js';
import {randomUUID} from 'node:crypto';
import {saveRun} from './review-store.js';
import {reviewPi, type Reviewer, type ReviewModel} from './review-adapters.js';
import {reviewPrompt, report, sanitized, type Finding} from './review-protocol.js';
import {tr} from './locale.js';

export type Run = {
  record: string;
  persist: boolean;
  session: string;
  model: ReviewModel;
  snapshot: Snapshot;
  paths: string[];
  id: string;
  status: 'running' | 'complete' | 'timeout' | 'cancelled' | 'failed' | 'unstructured';
  summary: string;
  findings: Finding[];
  raw?: string;
};
export async function verify(run: Run) {
  const latest = await capture(run.snapshot.root, run.snapshot.scope, run.snapshot.context);
  if (latest.id !== run.snapshot.id)
    throw Error(tr('代码已变化，请重新审查', 'Changes detected. Start a new review.'));
}
export class ReviewManager {
  run?: Run;
  private controller?: AbortController;
  private active?: Promise<void>;
  constructor(
    private notify: () => void,
    private reviewer: Reviewer = reviewPi,
    private timeout = 300000,
  ) {}
  private writes = Promise.resolve();
  save(run: Run) {
    if (run.persist)
      this.writes = this.writes
        .then(() => saveRun(run))
        .catch(() => {
          run.persist = false;
          run.summary += ' · ' + tr('保存失败，仅内存', 'Save failed, memory only');
          this.notify();
        });
  }
  start(session: string, model: ReviewModel, snapshot: Snapshot, paths: string[], persist = false) {
    if (this.controller) throw Error(tr('审查正在进行', 'Review in progress'));
    const files = snapshot.files.filter((f) => !f.excluded && paths.includes(f.path));
    if (!files.length) throw Error(tr('没有可发送的文件', 'No files selected'));
    const prompt = reviewPrompt(files);
    if (Buffer.byteLength(prompt) > 96 * 1024)
      throw Error(tr('超过 96 KiB，请减少文件', 'Over 96 KiB. Select fewer files.'));
    const run: Run = {
      record: Date.now() + '-' + randomUUID(),
      persist,
      session,
      model,
      snapshot,
      paths,
      id: hash(snapshot.id + prompt),
      status: 'running',
      summary: '',
      findings: [],
    };
    const controller = new AbortController();
    this.controller = controller;
    this.run = run;
    this.active = this.execute(run, prompt, controller);
    this.notify();
  }
  private async execute(run: Run, prompt: string, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeout)]);
    try {
      await verify(run);
      signal.throwIfAborted();
      const text = await this.reviewer(run.model, prompt, signal);
      signal.throwIfAborted();
      run.raw = sanitized(text);
      try {
        Object.assign(
          run,
          report(
            text,
            run.snapshot.files.filter((f) => run.paths.includes(f.path) && !f.excluded),
          ),
        );
        run.status = 'complete';
      } catch {
        run.status = 'unstructured';
        run.summary = tr('仅原文，无法统计问题', 'Raw report only. Findings unavailable.');
      }
    } catch (e) {
      run.status = signal.aborted
        ? signal.reason?.name === 'TimeoutError'
          ? 'timeout'
          : 'cancelled'
        : 'failed';
      run.summary = signal.aborted
        ? run.status
        : sanitized(e instanceof Error ? e.message : 'Error').slice(0, 300);
    } finally {
      this.controller = undefined;
      this.save(run);
      this.notify();
    }
  }
  async close() {
    this.controller?.abort();
    await this.active;
    await this.writes;
  }
}
