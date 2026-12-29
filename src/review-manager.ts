import {capture, hash, type Snapshot} from './review-snapshot.js';
import {randomUUID} from 'node:crypto';
import {saveRun} from './review-store.js';
import {reviewPi, type Reviewer, type ReviewModel} from './review-adapters.js';
import {reviewLimit, reviewPrompt, report, sanitized} from './review-protocol.js';
import {aggregate, currentAttempts, uniqueModels, type Group, type Attempt} from './review-sources.js';
import {tr} from './locale.js';

export type Run = {
  record: string;
  persist: boolean;
  session: string;
  model: ReviewModel;
  snapshot: Snapshot;
  paths: string[];
  id: string;
  status: Exclude<Attempt['status'], 'queued'> | 'partial';
  summary: string;
  findings: Group[];
  attempts: Attempt[];
  raw?: string;
};
export async function verify(run: Run, signal?: AbortSignal) {
  const latest = await capture(run.snapshot.root, run.snapshot.scope, run.snapshot.context, signal);
  if (latest.id !== run.snapshot.id)
    throw Error(tr('代码已变化，请重新审查', 'Changes detected. Start a new review.'));
}
export class ReviewManager {
  run?: Run;
  private controllers = new Map<string, AbortController>();
  private verification?: AbortController;
  private testing?: AbortController;
  private probeTask?: Promise<string>;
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
  start(
    session: string,
    selection: ReviewModel | ReviewModel[],
    snapshot: Snapshot,
    paths: string[],
    persist = false,
  ) {
    if (this.run?.status === 'running' || this.testing) throw Error(tr('审查正在进行', 'Review in progress'));
    const models = uniqueModels(Array.isArray(selection) ? selection : [selection]);
    const model = models[0];
    if (!model || models.length > 8) throw Error(tr('请选择 1 至 8 个来源', 'Select 1–8 reviewers'));
    const files = snapshot.files.filter((f) => !f.excluded && paths.includes(f.path));
    if (!files.length) throw Error(tr('没有可发送的文件', 'No files selected'));
    const prompt = reviewPrompt(files);
    if (Buffer.byteLength(prompt) > reviewLimit)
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
      attempts: [],
    };
    this.run = run;
    this.schedule(run, prompt, models);
  }
  retry(run: Run, id: string) {
    const source = currentAttempts(run.attempts).find((a) => a.id === id);
    if (
      this.run !== run ||
      run.status === 'running' ||
      this.testing ||
      !source ||
      source.status === 'complete'
    )
      throw Error('Cannot retry this attempt');
    const prompt = reviewPrompt(run.snapshot.files.filter((f) => run.paths.includes(f.path) && !f.excluded));
    if (hash(run.snapshot.id + prompt) !== run.id) throw Error('Review input changed');
    this.schedule(run, prompt, [source.model]);
  }
  private schedule(run: Run, prompt: string, models: ReviewModel[]) {
    const verification = new AbortController();
    this.verification = verification;
    run.status = 'running';
    const queue = models.map((model): Attempt => {
      const id = randomUUID();
      this.controllers.set(id, new AbortController());
      return {model, id, status: 'queued', summary: '', findings: []};
    });
    run.attempts.push(...queue);
    const drain = async () => {
      while (queue.length) {
        const attempt = queue.shift()!;
        const controller = this.controllers.get(attempt.id)!;
        if (controller.signal.aborted) continue;
        attempt.status = 'running';
        attempt.started = Date.now();
        this.notify();
        await this.execute(run, attempt, prompt, controller);
        this.controllers.delete(attempt.id);
        attempt.ended = Date.now();
        run.findings = aggregate(run.attempts, run.findings);
        this.notify();
      }
    };
    this.active = (async () => {
      try {
        await verify(run, verification.signal);
        await Promise.all([drain(), drain()]);
      } catch (error) {
        for (const attempt of queue) {
          if (attempt.status !== 'queued') continue;
          attempt.status = 'failed';
          attempt.ended = Date.now();
          attempt.summary = sanitized(error instanceof Error ? error.message : 'Error').slice(0, 300);
        }
      } finally {
        this.verification = undefined;
        this.controllers.clear();
        const all = currentAttempts(run.attempts);
        const ok = all.filter((a) => a.status === 'complete');
        const first = all[0]!;
        run.status =
          ok.length === all.length
            ? 'complete'
            : ok.length
              ? 'partial'
              : all.every((a) => a.status === 'cancelled')
                ? 'cancelled'
                : all.length === 1 && first.status !== 'queued' && first.status !== 'running'
                  ? first.status
                  : 'failed';
        run.summary =
          all.length === 1
            ? first.summary
            : ok.length + '/' + all.length + tr(' 份有效报告', ' valid reports');
        run.raw = all.length === 1 ? first.raw : undefined;
        this.save(run);
        this.notify();
      }
    })();
    this.notify();
  }
  private async execute(run: Run, attempt: Attempt, prompt: string, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeout)]);
    try {
      signal.throwIfAborted();
      const text = await this.reviewer(attempt.model, prompt, signal);
      signal.throwIfAborted();
      attempt.raw = sanitized(text);
      try {
        Object.assign(
          attempt,
          report(
            text,
            run.snapshot.files.filter((f) => run.paths.includes(f.path) && !f.excluded),
          ),
        );
        attempt.status = 'complete';
      } catch {
        attempt.status = 'unstructured';
        attempt.summary = tr('仅原文，无法统计问题', 'Raw report only. Findings unavailable.');
      }
    } catch (e) {
      attempt.status = signal.aborted
        ? signal.reason?.name === 'TimeoutError'
          ? 'timeout'
          : 'cancelled'
        : 'failed';
      attempt.summary = signal.aborted
        ? attempt.status
        : sanitized(e instanceof Error ? e.message : 'Error').slice(0, 300);
    }
  }
  cancel(id: string) {
    const attempt = this.run?.attempts.find((a) => a.id === id);
    this.controllers.get(id)?.abort();
    if ([...this.controllers.values()].every((c) => c.signal.aborted)) this.verification?.abort();
    if (attempt?.status === 'queued') {
      attempt.status = 'cancelled';
      attempt.ended = Date.now();
      this.notify();
    }
  }
  probe(model: ReviewModel) {
    if (this.testing || this.run?.status === 'running') throw Error('Review busy');
    this.testing = new AbortController();
    const signal = AbortSignal.any([this.testing.signal, AbortSignal.timeout(30000)]);
    this.probeTask = this.reviewer(model, 'Reply with OK only.', signal)
      .then((text) => {
        signal.throwIfAborted();
        if (!text.trim()) throw Error('Empty response');
        return tr('上次测试成功', 'Last test succeeded');
      })
      .finally(() => {
        this.testing = undefined;
      });
    return this.probeTask;
  }
  cancelProbe() {
    this.testing?.abort();
  }
  async close() {
    this.cancelProbe();
    for (const id of this.controllers.keys()) this.cancel(id);
    await this.probeTask?.catch(() => {});
    await this.active;
    await this.writes;
  }
}
