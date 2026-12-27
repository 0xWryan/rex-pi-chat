import {tr} from './locale.js';
import type {OrchestratedTaskResult} from './orchestrator.js';
import {PiProcess} from './rpc.js';
import {errorText, oneLine, redactError} from './text.js';

type PiWorkerOptions = {
  runId: string;
  task: string;
  name?: string;
  cwd: string;
  model?: {id: string; provider: string};
  tools: string[];
  signal?: AbortSignal;
  onProgress: (state: {
    model?: string;
    progressText: string;
    currentTool?: string;
    turnCount: number;
    toolCount: number;
  }) => void;
};

// A fresh analysis worker never loads the parent's session or the orchestration extension.
export async function runPiWorker(options: PiWorkerOptions): Promise<OrchestratedTaskResult> {
  const {runId, task, name, cwd, model, signal, onProgress} = options;
  const start = Date.now();
  const agent = name ? 'pi · ' + oneLine(name) : 'pi';
  const base = {target: 'pi' as const, runId, task, agent, model: model?.id};
  let rpc: PiProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let cancel: (() => void) | undefined;
  const usage = {input: 0, output: 0, cacheRead: 0, cost: 0, turns: 0};
  try {
    signal?.throwIfAborted();
    if (!model) throw new Error(tr('当前 Pi 未选择模型', 'No Pi model selected'));
    const executable = process.env.PI_CHAT_PI_EXECUTABLE;
    if (!executable) throw new Error(tr('未找到 Pi 执行程序', 'Pi executable not configured'));
    const tools = ['read', 'grep', 'find', 'ls'].filter((tool) => options.tools.includes(tool));
    let toolCount = 0;
    let output = '';
    let failure: string | undefined;
    const progress = (progressText: string, currentTool?: string) =>
      onProgress({model: model.id, progressText, currentTool, turnCount: usage.turns, toolCount});
    progress(tr('正在启动独立 Pi…', 'Starting independent Pi…'));
    const result = await new Promise<string>((resolve, reject) => {
      cancel = () => reject(new Error(tr('已停止', 'Stopped')));
      signal?.addEventListener('abort', cancel, {once: true});
      timer = setTimeout(() => reject(new Error(tr('Pi 子任务超时', 'Pi task timed out'))), 600_000);
      const child = new PiProcess(
        {
          executable,
          cwd,
          review: {provider: model.provider, model: model.id, tools},
          env: {PI_CHAT_PEER_ID: '', PI_CHAT_PEER_NAME: ''},
        },
        (event) => {
          if (event.type === 'tool_execution_start') {
            toolCount++;
            progress(event.toolName, event.toolName);
          } else if (event.type === 'message_end' && event.message.role === 'assistant') {
            const message = event.message;
            usage.turns++;
            usage.input += message.usage?.input ?? 0;
            usage.output += message.usage?.output ?? 0;
            usage.cacheRead += message.usage?.cacheRead ?? 0;
            usage.cost += message.usage?.cost?.total ?? 0;
            failure =
              message.stopReason === 'error' || message.stopReason === 'aborted'
                ? message.errorMessage || message.stopReason
                : undefined;
            output = message.content
              .flatMap((block) => (block.type === 'text' ? [block.text] : []))
              .join('\n');
          } else if (
            event.type === 'agent_settled' ||
            (event.type === 'agent_end' && event.willRetry === undefined)
          ) {
            if (event.type === 'agent_settled' && event.aborted) return cancel?.();
            if (failure || !output.trim())
              reject(new Error(failure || tr('Pi 未返回文本', 'No Pi response')));
            else resolve(output);
          }
        },
        reject,
      );
      rpc = child;
      child.start();
      void child
        .call({type: 'get_state'})
        .then((state) => {
          if (state.model?.id !== model.id || state.model.provider !== model.provider)
            throw new Error(tr('子任务无法使用当前模型', 'Worker could not load the current model'));
          signal?.throwIfAborted();
          progress(tr('独立分析中', 'Analyzing independently'));
          return child.call({type: 'prompt', message: task}, 0);
        })
        .catch(reject);
    });
    return {...base, status: 'done', output: result, usage, exitCode: 0, durationMs: Date.now() - start};
  } catch (err) {
    return {
      ...base,
      status: signal?.aborted ? 'stopped' : 'failed',
      output: '',
      error: redactError(errorText(err)),
      usage,
      exitCode: 1,
      durationMs: Date.now() - start,
    };
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    await rpc?.close();
  }
}
