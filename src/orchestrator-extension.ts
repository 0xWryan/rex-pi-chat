import {tr} from './locale.js';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

import {
  buildOrchestrationDetails,
  OrchestratorWidgetTracker,
  runClaudeCli,
  runCodexCli,
  runPeerTask,
  type OrchestratedTaskResult,
  type OrchestratedTaskSpec,
} from './orchestrator.js';
import {
  approveDelegationModes,
  claudeModes,
  codexSandboxes,
  currentRequest,
  delegationPrompt,
} from './delegation.js';
import {runPiWorker} from './pi-worker.js';
import {callPeer, findPeer, listPeers, peersDir} from './peer-bus.js';
import {errorText, oneLine} from './text.js';

const WIDGET_KEY = 'pi-chat-orchestrator';

type OrchestrateParams = {
  context?: OrchestratedTaskSpec['context'];
  target?: OrchestratedTaskSpec['target'];
  name?: string;
  task?: string;
  peer?: string;
  model?: string;
  resumeId?: string;
  permissionMode?: string;
  sandbox?: string;
  worktree?: string;
  wait?: boolean;
  steerIfBusy?: boolean;
  tasks?: OrchestratedTaskSpec[];
};

type MessagePeerParams = {
  peer: string;
  message: string;
  mode?: 'prompt' | 'steer';
  wait?: boolean;
};

type HandoffPeerParams = {
  peer: string;
  summary: string;
  goal?: string;
  newSession?: boolean;
  autoSend?: boolean;
};

const TASK_SPEC_SCHEMA = {
  type: 'object',
  properties: {
    target: {
      type: 'string',
      enum: ['claude', 'codex', 'pi', 'peer'],
      description:
        'Execution runtime: "claude" spawns local Claude Code CLI; "codex" spawns local OpenAI Codex CLI; "pi" runs a fresh read-only Pi task on the current model; "peer" sends task to another live pi-chat window.',
    },
    name: {type: 'string', description: 'Short display label for this worker (e.g. reviewer, coder).'},
    task: {type: 'string', description: 'Specific goal, scope and deliverable for this worker only.'},
    context: {
      type: 'object',
      description:
        'Summarize relevant prior context for this worker. Include it whenever the task depends on previous turns. Omit speculation, secrets and irrelevant history.',
      properties: {
        facts: {
          type: 'string',
          description: 'Relevant verified facts, confirmed decisions and completed work.',
        },
        constraints: {type: 'string', description: 'User requirements, exclusions and acceptance criteria.'},
        references: {
          type: 'string',
          description:
            'Relevant files, plans, changes or evidence. Do not include other answers during independent analysis.',
        },
      },
    },
    peer: {type: 'string', description: 'Target pi-chat peer name or id (required when target is "peer").'},
    model: {type: 'string', description: 'Optional model alias/id (for target "claude" or "codex").'},
    resumeId: {
      type: 'string',
      description: 'Optional session/thread id to resume a previous Claude or Codex worker.',
    },
    permissionMode: {
      type: 'string',
      enum: claudeModes,
      description:
        'Claude only. Omit to inherit local settings. Explicit overrides other than plan require user confirmation.',
    },
    sandbox: {
      type: 'string',
      enum: codexSandboxes,
      description: 'Codex only. Omit to inherit local settings. Write access requires user confirmation.',
    },
    worktree: {
      type: 'string',
      description: 'Optional Git worktree branch slug to isolate Claude or Codex edits.',
    },
    wait: {
      type: 'boolean',
      description: 'For target "peer": wait for reply (default true) or fire-and-forget (false).',
    },
    steerIfBusy: {type: 'boolean', description: 'For target "peer": steer if the peer is currently working.'},
  },
  required: ['target', 'task'],
} as const;

const ORCHESTRATE_PARAMS = {
  type: 'object',
  properties: {
    target: {
      type: 'string',
      enum: ['claude', 'codex', 'pi', 'peer'],
      description:
        'Single-task shortcut runtime ("claude", "codex", "pi", or "peer"). Omit when using `tasks`.',
    },
    name: {type: 'string', description: 'Single-task worker label.'},
    task: TASK_SPEC_SCHEMA.properties.task,
    context: TASK_SPEC_SCHEMA.properties.context,
    peer: {type: 'string', description: 'Single-task target peer name/id.'},
    model: {type: 'string', description: 'Single-task Claude or Codex model.'},
    resumeId: {type: 'string', description: 'Single-task Claude session_id or Codex thread_id to resume.'},
    permissionMode: TASK_SPEC_SCHEMA.properties.permissionMode,
    sandbox: TASK_SPEC_SCHEMA.properties.sandbox,
    worktree: {type: 'string', description: 'Single-task Git worktree branch slug.'},
    wait: {type: 'boolean', description: 'Wait for peer completion (default true).'},
    steerIfBusy: {type: 'boolean', description: 'Steer peer if currently busy.'},
    tasks: {
      type: 'array',
      items: TASK_SPEC_SCHEMA,
      description:
        'Run multiple claude, codex, pi, and/or peer tasks concurrently in one orchestrated batch.',
    },
  },
} as any;

const MESSAGE_PEER_PARAMS = {
  type: 'object',
  properties: {
    peer: {type: 'string', description: 'Target pi-chat peer name or id (from list_peers).'},
    message: {type: 'string', description: 'Prompt or steering guidance to send.'},
    mode: {
      type: 'string',
      enum: ['prompt', 'steer'],
      description: '"prompt" starts a turn (default); "steer" interrupts/guides a running turn.',
    },
    wait: {
      type: 'boolean',
      description: 'Wait for the peer turn to finish and return its reply (default true).',
    },
  },
  required: ['peer', 'message'],
} as any;

const HANDOFF_PEER_PARAMS = {
  type: 'object',
  properties: {
    peer: {type: 'string', description: 'Target pi-chat peer name or id (from list_peers).'},
    summary: {
      type: 'string',
      description: 'Concise structured handoff summary of current state, files changed, and findings.',
    },
    goal: {type: 'string', description: 'Next concrete goal for the target peer.'},
    newSession: {
      type: 'boolean',
      description: 'Start a fresh session on the target peer before handoff (default false).',
    },
    autoSend: {
      type: 'boolean',
      description: 'Immediately execute the handoff prompt (true) or prefill composer (false, default true).',
    },
  },
  required: ['peer', 'summary'],
} as any;

const EMPTY_PARAMS = {type: 'object', properties: {}} as any;

function selfPeerId(): string | undefined {
  return process.env.PI_CHAT_PEER_ID?.trim() || undefined;
}

async function selfPeerName(): Promise<string | undefined> {
  const id = selfPeerId();
  if (id) {
    try {
      const raw = JSON.parse(await readFile(join(peersDir(), `${id}.json`), 'utf8')) as {name?: unknown};
      if (typeof raw.name === 'string' && raw.name.trim()) return raw.name.trim();
    } catch {
      // Fall back to startup env var if metadata file is absent or unreadable.
    }
  }
  return process.env.PI_CHAT_PEER_NAME?.trim() || undefined;
}

function formatResultsText(results: readonly OrchestratedTaskResult[]): string {
  return results
    .map((r, i) => {
      const resumeId = r.claudeSessionId ?? r.codexSessionId;
      const header = [
        `${results.length > 1 ? `[${i + 1}] ` : ''}${r.agent} (${r.status})`,
        r.model ? `model=${r.model}` : '',
        resumeId ? `resumeId=${resumeId}` : '',
        r.worktreePath ? `worktree=${r.worktreePath}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const body =
        r.status === 'done' || r.status === 'delivered'
          ? r.output || tr('(无文本输出)', '(no text)')
          : tr('错误: ', 'Error: ') + (r.error || tr('执行失败', 'Failed'));
      return `${header}\n${body}`;
    })
    .join('\n\n---\n\n');
}

export default function piChatOrchestratorExtension(pi: ExtensionAPI) {
  const tracker = new OrchestratorWidgetTracker();
  if (typeof pi.on === 'function' && typeof pi.registerCommand === 'function') {
    let planning = false;
    const allowed = new Set(['read', 'grep', 'find', 'ls']);
    pi.on('tool_call', (event) => {
      if (planning && !allowed.has(event.toolName)) {
        return {block: true, reason: 'Plan mode permits only read, grep, find and ls'};
      }
      return undefined;
    });
    pi.registerCommand('__pi_chat_plan', {
      description: 'Internal plan tool guard',
      handler: async (args) => {
        planning = args.trim() !== 'off';
      },
    });
  }

  // Internal silent context-sync bridge used by pi-chat direct `/claude` and `/codex` commands (zero LLM turn cost).
  if (typeof pi.registerCommand === 'function') {
    pi.registerCommand('__orch_record', {
      description: 'Internal direct-worker context recorder',
      handler: async (args, ctx) => {
        const parsed = JSON.parse(args) as {command?: unknown; summary?: unknown; toolId?: unknown};
        if (
          typeof parsed.command !== 'string' ||
          typeof parsed.summary !== 'string' ||
          typeof parsed.toolId !== 'string' ||
          !parsed.toolId.startsWith('direct-')
        ) {
          throw new Error(tr('直连任务记录格式不正确', 'Invalid direct task record'));
        }
        // Pi 1.10 exposes the concrete manager through a read-only context type.
        // A native user entry creates the session file and anchors fork/rewind.
        const manager = ctx.sessionManager;
        if (!('appendMessage' in manager) || typeof manager.appendMessage !== 'function') {
          throw new Error(tr('当前 Pi 不支持直连任务记录', 'This Pi version cannot record direct tasks'));
        }
        const userEntryId = manager.appendMessage({
          role: 'user',
          content: [{type: 'text', text: parsed.command}],
          timestamp: Date.now(),
        });
        pi.sendMessage(
          {
            customType: 'pi-chat-direct-worker',
            content: parsed.summary,
            display: false,
            details: {...parsed, userEntryId},
          },
          {triggerTurn: false},
        );
      },
    });
  }

  pi.registerTool({
    name: 'list_peers',
    label: 'List Peers',
    description: 'Discover online sibling pi-chat windows connected to the local Peer Bus.',
    promptSnippet: 'List live pi-chat peer windows available for collaboration or handoff',
    parameters: EMPTY_PARAMS,
    async execute() {
      const peers = await listPeers({excludeId: selfPeerId(), verifySocket: true});
      const text = peers.length
        ? peers
            .map(
              (p) =>
                `- @${p.name} (id=${p.id}, phase=${p.phase}, branch=${p.branch ?? '-'}, cwd=${p.cwd}, model=${p.model ?? '-'})`,
            )
            .join('\n')
        : tr(
            '当前没有其他在线的 pi-chat 窗口（仍可直接用 orchestrate_agents target="claude" 或 target="codex" 委派给本地 CLI）。',
            'No other Pi Chat windows are online. Use orchestrate_agents with target="claude" or target="codex" to delegate to a local CLI.',
          );
      return {
        content: [{type: 'text', text}],
        details: {peers, selfId: selfPeerId(), selfName: await selfPeerName()},
      };
    },
  });

  pi.registerTool({
    name: 'orchestrate_agents',
    label: 'Orchestrate Agents',
    description:
      'Delegate explicit tasks, optionally in parallel. @claude uses target="claude", @codex uses "codex", @pi uses "pi" (fresh read-only Pi context on current model, no window needed). Summarize prior facts, constraints and references in context for each worker. The host appends the user’s current text automatically for explicitly named local workers, so do not repeat it. Do not delegate private material to other workers. Other named windows use "peer". Never delegate just because a mention is being discussed.',
    promptSnippet:
      'Delegate to @pi (independent read-only review), @claude, @codex or named Pi Chat windows. Use one task per requested worker.',
    parameters: ORCHESTRATE_PARAMS,
    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      const params = rawParams as OrchestrateParams;
      const specs: OrchestratedTaskSpec[] = params.tasks?.length
        ? params.tasks
        : params.target && params.task
          ? [
              {
                target: params.target,
                name: params.name,
                task: params.task,
                context: params.context,
                peer: params.peer,
                model: params.model,
                resumeId: params.resumeId,
                permissionMode: params.permissionMode,
                sandbox: params.sandbox,
                worktree: params.worktree,
                wait: params.wait,
                steerIfBusy: params.steerIfBusy,
              },
            ]
          : [];

      if (!specs.length) {
        return {
          content: [
            {
              type: 'text',
              text: tr(
                '请提供 `target` + `task`，或提供非空的 `tasks` 数组。',
                'Provide target and task, or a nonempty tasks array.',
              ),
            },
          ],
          details: buildOrchestrationDetails([]),
        };
      }

      await approveDelegationModes(specs, ctx, signal);
      const batchId = _toolCallId || `orch-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
      const childMeta = specs.map((spec, idx) => ({
        id: `${batchId}-${idx}`,
        kind: spec.target,
        agent:
          spec.target === 'peer'
            ? `peer · ${oneLine(spec.peer || spec.name || `peer-${idx + 1}`)}`
            : spec.name
              ? `${spec.target} · ${oneLine(spec.name)}`
              : spec.target,
        model: spec.target === 'pi' ? ctx.model?.id : spec.model,
      }));
      const batchLabel = specs.length > 1 ? `Orchestration (${specs.length} agents)` : childMeta[0]!.agent;

      tracker.startRun(batchId, batchLabel, childMeta);
      let active = true;
      let emitTimer: NodeJS.Timeout | undefined;
      let pendingUpdate: {text: string; progress: string} | undefined;
      const emitWidgetNow = () => {
        clearTimeout(emitTimer);
        emitTimer = undefined;
        if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, tracker.widgetLines());
        if (pendingUpdate) {
          const next = pendingUpdate;
          pendingUpdate = undefined;
          onUpdate?.({
            content: [{type: 'text', text: next.text}],
            details: {mode: specs.length > 1 ? 'parallel' : 'single', progress: next.progress},
          });
        }
      };
      const scheduleEmit = (updateText?: string, progress?: string) => {
        if (updateText !== undefined && progress !== undefined) {
          pendingUpdate = {text: updateText, progress};
        }
        if (emitTimer) return;
        emitTimer = setTimeout(emitWidgetNow, 50);
        emitTimer.unref?.();
      };
      emitWidgetNow();

      const request = specs.some((s) => s.target !== 'peer') ? currentRequest(ctx.sessionManager) : '';
      const fromName = specs.some((s) => s.target === 'peer') ? await selfPeerName() : undefined;
      const runSpec = async (spec: OrchestratedTaskSpec, idx: number): Promise<OrchestratedTaskResult> => {
        const childId = childMeta[idx]!.id;
        if (spec.target !== 'peer') {
          const task = delegationPrompt(spec, request);
          const onProgress = (st: {
            model?: string;
            progressText: string;
            currentTool?: string;
            turnCount: number;
            toolCount: number;
          }) => {
            if (!active) return;
            tracker.updateChild(batchId, childId, {
              state: 'running',
              model: st.model,
              progressText: st.progressText,
              currentTool: st.currentTool,
              turnCount: st.turnCount,
              toolCount: st.toolCount,
            });
            scheduleEmit(`${childMeta[idx]!.agent}: ${st.progressText}`, st.progressText);
          };
          const res =
            spec.target === 'pi'
              ? await runPiWorker({
                  runId: childId,
                  task,
                  name: spec.name,
                  cwd: ctx.cwd,
                  model: ctx.model,
                  tools: pi.getActiveTools(),
                  signal,
                  onProgress,
                })
              : spec.target === 'claude'
                ? await runClaudeCli({
                    runId: childId,
                    task,
                    viaStdin: task !== spec.task,
                    cwd: ctx.cwd,
                    name: spec.name,
                    model: spec.model,
                    resumeId: spec.resumeId,
                    permissionMode: spec.permissionMode,
                    worktree: spec.worktree,
                    signal,
                    onProgress,
                  })
                : await runCodexCli({
                    runId: childId,
                    task,
                    viaStdin: task !== spec.task,
                    cwd: ctx.cwd,
                    name: spec.name,
                    model: spec.model,
                    resumeId: spec.resumeId,
                    sandbox: spec.sandbox,
                    worktree: spec.worktree,
                    signal,
                    onProgress,
                  });
          if (task !== spec.task) {
            res.delegatedPrompt = task;
            res.task = spec.task;
          }
          if (!active) return res;
          tracker.updateChild(batchId, childId, {
            state: res.status === 'done' ? 'completed' : res.status,
            model: res.model,
            progressText:
              res.status === 'done'
                ? oneLine(res.output).slice(0, 80)
                : res.error || tr('执行失败', 'Failed'),
            endedAt: Date.now(),
          });
          emitWidgetNow();
          return res;
        }

        const peerRef = spec.peer || spec.name || '';
        const res = await runPeerTask({
          runId: childId,
          peerRef,
          task: spec.task,
          fromName,
          excludePeerId: selfPeerId(),
          wait: spec.wait,
          steerIfBusy: spec.steerIfBusy,
          signal,
          onPeerResolved: (peer) => {
            if (!active) return;
            tracker.updateChild(batchId, childId, {
              state: 'running',
              model: peer.model,
              progressText: tr(`正在 @${peer.name} 窗口执行…`, `Running in @${peer.name}…`),
              currentTool: `peer:${peer.name}`,
            });
            emitWidgetNow();
          },
        });
        if (!active) return res;
        tracker.updateChild(batchId, childId, {
          state: res.status === 'done' ? 'completed' : res.status,
          model: res.model,
          progressText:
            res.status === 'done' || res.status === 'delivered'
              ? oneLine(res.output).slice(0, 80)
              : res.error || tr('执行失败', 'Failed'),
          endedAt: Date.now(),
        });
        emitWidgetNow();
        return res;
      };

      try {
        const results = await Promise.all(specs.map(runSpec));
        tracker.finishRun(
          batchId,
          results.some((r) => r.status === 'failed'),
        );
        emitWidgetNow();
        return {
          content: [{type: 'text', text: formatResultsText(results)}],
          details: buildOrchestrationDetails(results),
        };
      } catch (error) {
        tracker.finishRun(batchId, true);
        throw error;
      } finally {
        // Other branches may still report progress after Promise.all rejects.
        active = false;
        clearTimeout(emitTimer);
        pendingUpdate = undefined;
      }
    },
  });

  pi.registerTool({
    name: 'message_peer',
    label: 'Message Peer',
    description: 'Send a direct prompt or live steering message to another running pi-chat window.',
    promptSnippet: 'Send a prompt or live steer to another visible pi-chat peer window',
    parameters: MESSAGE_PEER_PARAMS,
    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      const params = rawParams as MessagePeerParams;
      if (params.mode === 'steer') {
        try {
          const peer = await findPeer(params.peer, {excludeId: selfPeerId()});
          if (!peer)
            throw new Error(tr(`找不到在线伙伴 "${params.peer}"`, `No online peer "${params.peer}"`));
          const res = await callPeer(
            peer.socketPath,
            {
              type: 'steer',
              message: params.message,
              from: await selfPeerName(),
            },
            30_000,
            signal,
          );
          return {
            content: [
              {
                type: 'text',
                text: res.ok
                  ? tr(`已向 @${peer.name} 发送实时引导`, `Sent steering to @${peer.name}`)
                  : tr(`引导失败: ${res.error}`, `Steering failed: ${res.error}`),
              },
            ],
            details: res,
          };
        } catch (error) {
          return {
            content: [
              {type: 'text', text: tr('发送引导失败: ', 'Could not send steering: ') + errorText(error)},
            ],
            details: {ok: false},
          };
        }
      }

      const batchId = _toolCallId || `peermsg-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
      const childId = `${batchId}-0`;
      const agent = `peer · ${oneLine(params.peer)}`;
      tracker.startRun(batchId, agent, [{id: childId, kind: 'peer', agent}]);
      const emitWidget = () => {
        if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, tracker.widgetLines());
      };
      emitWidget();

      const res = await runPeerTask({
        runId: childId,
        peerRef: params.peer,
        task: params.message,
        fromName: await selfPeerName(),
        excludePeerId: selfPeerId(),
        wait: params.wait,
        signal,
        onPeerResolved: (peer) => {
          tracker.updateChild(batchId, childId, {
            state: 'running',
            model: peer.model,
            progressText: tr(`正在 @${peer.name} 窗口执行…`, `Running in @${peer.name}…`),
            currentTool: `peer:${peer.name}`,
          });
          emitWidget();
        },
      });
      tracker.updateChild(batchId, childId, {
        state: res.status === 'done' ? 'completed' : res.status,
        model: res.model,
        progressText:
          res.status === 'done' || res.status === 'delivered'
            ? oneLine(res.output).slice(0, 80)
            : res.error || tr('执行失败', 'Failed'),
        endedAt: Date.now(),
      });
      tracker.finishRun(batchId, res.status === 'failed');
      emitWidget();

      return {
        content: [{type: 'text', text: formatResultsText([res])}],
        details: buildOrchestrationDetails([res]),
      };
    },
  });

  pi.registerTool({
    name: 'handoff_to_peer',
    label: 'Handoff to Peer',
    description: 'Hand off structured task context and next goal to another running pi-chat window.',
    promptSnippet: 'Hand off summarized context and next goal to another live pi-chat peer window',
    parameters: HANDOFF_PEER_PARAMS,
    async execute(_toolCallId, rawParams, signal) {
      const params = rawParams as HandoffPeerParams;
      try {
        const peer = await findPeer(params.peer, {excludeId: selfPeerId()});
        if (!peer) throw new Error(tr(`找不到在线伙伴 "${params.peer}"`, `No online peer "${params.peer}"`));
        const res = await callPeer(
          peer.socketPath,
          {
            type: 'handoff',
            summary: params.summary,
            goal: params.goal,
            from: await selfPeerName(),
            newSession: params.newSession,
            autoSend: params.autoSend ?? true,
          },
          30_000,
          signal,
        );
        return {
          content: [
            {
              type: 'text',
              text: res.ok
                ? tr(`已成功将任务交接给 @${peer.name}`, `Handed off to @${peer.name}`)
                : tr(`交接失败: ${res.error}`, `Handoff failed: ${res.error}`),
            },
          ],
          details: res,
        };
      } catch (error) {
        return {
          content: [{type: 'text', text: tr('交接失败: ', 'Handoff failed: ') + errorText(error)}],
          details: {ok: false},
        };
      }
    },
  });
}
