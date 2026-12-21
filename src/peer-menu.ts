import type {Chat} from './chat.js';
import type {ListenStatus} from './chat-viewport.js';
import {tr} from './locale.js';
import {
  buildHandoffPacket,
  callPeer,
  findPeer,
  listPeers,
  type PeerServer,
  type PeerInfo,
} from './peer-bus.js';
import type {Choice} from './panels.js';
import {errorText} from './text.js';
import type {Feedback} from './views.js';

type PeerActions = {
  chat: Chat;
  selfName: string;
  showFeedback: (text: string, kind?: Feedback['kind']) => void;
  showOptions: (kind: 'handoff' | 'actions', options: Choice[], description?: string) => void;
};

function packetFor(chat: Chat, name: string, goal?: string) {
  const state = chat.snapshot();
  return buildHandoffPacket(state.items, state, chat.options.cwd, goal, name);
}

async function sendHandoff(
  actions: PeerActions,
  peer: PeerInfo,
  summary: string,
  autoSend: boolean,
  goal?: string,
) {
  const {showFeedback, selfName} = actions;
  try {
    const res = await callPeer(
      peer.socketPath,
      {type: 'handoff', summary, goal, from: selfName, autoSend},
      30_000,
    );
    if (!res.ok) throw new Error(res.error ?? tr('未知错误', 'Unknown error'));
    showFeedback(
      autoSend
        ? tr(`已交接给 @${peer.name} 并开始执行`, `Started task on @${peer.name}`)
        : tr(`已将交接摘要预填到 @${peer.name} 输入框`, `Draft sent to @${peer.name}`),
      'success',
    );
  } catch (error) {
    showFeedback(tr('交接失败 · ', 'Handoff failed · ') + errorText(error), 'warning');
  }
}

export function handoffCommand(
  arg: string,
  actions: PeerActions & {
    peerId?: string;
    guardReady: (action: string) => boolean;
  },
) {
  const {chat, selfName, peerId, showFeedback, showOptions, guardReady} = actions;
  const targetMatch = /^@(\S+)(?:\s+([\s\S]*))?$/.exec(arg);
  if (targetMatch) {
    const peerRef = targetMatch[1]!;
    const goal = (targetMatch[2] ?? '').trim() || undefined;
    const packet = packetFor(chat, selfName, goal);
    showFeedback(tr(`正在交接上下文到 @${peerRef}…`, `Handing off to @${peerRef}…`));
    void findPeer(peerRef, {excludeId: peerId})
      .then((peer) => {
        if (!peer) {
          showFeedback(
            tr(`找不到在线伙伴 @${peerRef} · 用 /peers 查看在线窗口`, `No peer @${peerRef} · Check /peers`),
            'warning',
          );
          return;
        }
        return sendHandoff(actions, peer, packet, Boolean(goal), goal);
      })
      .catch((err) => showFeedback(tr('交接失败 · ', 'Handoff failed · ') + errorText(err), 'warning'));
    return;
  }
  const goal = arg || undefined;
  const packet = packetFor(chat, selfName, goal);
  const startLocalHandoff = () => {
    if (!guardReady(tr('新建交接会话', 'New handoff'))) return;
    void chat.switchSession().then((ok) => {
      if (ok) {
        chat.prefillDraft(packet);
        showFeedback(
          tr('已新建干净会话并预填交接摘要（按 Enter 发送）', 'Summary ready in new session. Enter to send'),
          'success',
        );
      }
    });
  };
  void listPeers({excludeId: peerId, verifySocket: true})
    .then((peers) => {
      if (!peers.length) {
        startLocalHandoff();
        return;
      }
      showOptions(
        'handoff',
        [
          ...peers.map<Choice>((peer) => ({
            group: tr('交接到在线伙伴', 'Online peer'),
            label: tr(`交接到 @${peer.name}（请求执行）`, `Request handoff to @${peer.name}`),
            detail: peer.phase === 'working' ? tr('运行中', 'Running') : tr('空闲', 'Idle'),
            action: () => void sendHandoff(actions, peer, packet, true, goal),
          })),
          {
            group: tr('当前窗口交接', 'Current window'),
            label: tr('在本窗口开新会话并预填交接摘要', 'Prefill a new session'),
            detail: tr('释放上下文', 'Free context'),
            action: startLocalHandoff,
          },
        ],
        tr('选择交接目标（上下文将精炼打包后传递）', 'Choose target for summary'),
      );
    })
    .catch(() => startLocalHandoff());
  return;
}

export function peerChoices(
  peers: readonly PeerInfo[],
  actions: PeerActions & {
    peerServer?: PeerServer;
    listenStatus: ListenStatus;
    noListener: string;
    message: (peer: PeerInfo) => void;
    prefill: (text: string) => void;
    reply: (peer: PeerInfo, reply: string) => void;
    openSplit?: () => void;
  },
): Choice[] {
  const {chat, selfName, peerServer, listenStatus, noListener, showOptions, showFeedback} = actions;
  return [
    ...peers.map<Choice>((peer) => {
      const phaseLabel =
        peer.phase === 'working'
          ? tr('运行中', 'Running')
          : peer.phase === 'ready'
            ? tr('空闲', 'Idle')
            : peer.phase;
      const preview = [
        `@${peer.name} (${peer.id})`,
        `${phaseLabel} · ${peer.branch ?? tr('无分支', 'No branch')} · ${peer.model ?? tr('默认模型', 'Default model')}`,
        '',
        tr('工作目录', 'Directory'),
        peer.cwd,
        ...(peer.title ? ['', tr('当前会话', 'Current session'), peer.title] : []),
        '',
        tr('按 Enter 选择协作操作（发任务 / Handoff / 查看回复 / AI 编排）', 'Enter for peer actions'),
      ];
      return {
        group: tr('在线伙伴', 'Online peers'),
        label: `@${peer.name}`,
        detail: `${phaseLabel}${peer.branch ? ' · ' + peer.branch : ''}`,
        search: `${peer.name} ${peer.id} ${peer.cwd} ${peer.branch ?? ''} ${peer.title ?? ''}`,
        preview,
        action: () => {
          showOptions(
            'actions',
            [
              {
                group: tr(`与 @${peer.name} 协作`, `Work with @${peer.name}`),
                label: tr('直接发送任务指令', 'Send task'),
                detail: 'Socket',
                action: () => {
                  actions.message(peer);
                },
              },
              {
                group: tr(`与 @${peer.name} 协作`, `Work with @${peer.name}`),
                label: tr('交接当前上下文并请求执行', 'Hand off and request execution'),
                detail: tr('请求运行', 'Request run'),
                action: () => void sendHandoff(actions, peer, packetFor(chat, selfName), true),
              },
              {
                group: tr(`与 @${peer.name} 协作`, `Work with @${peer.name}`),
                label: tr('交接当前上下文（预填到对方输入框）', 'Prefill peer draft'),
                detail: tr('待对方确认', 'Pending approval'),
                action: () => void sendHandoff(actions, peer, packetFor(chat, selfName), false),
              },
              {
                group: tr(`与 @${peer.name} 协作`, `Work with @${peer.name}`),
                label: tr('让本窗口 Pi 编排它执行任务', 'Delegate via Pi'),
                detail: 'orchestrate_agents',
                action: () => {
                  actions.prefill(
                    tr(
                      `请用 orchestrate_agents 委派给 @${peer.name}：`,
                      `Use orchestrate_agents to delegate to @${peer.name}: `,
                    ),
                  );
                },
              },
              {
                group: tr(`与 @${peer.name} 协作`, `Work with @${peer.name}`),
                label: tr('查看 @', 'Read @') + peer.name + tr(' 最近一条回复', ' latest reply'),
                action: () => {
                  void callPeer(peer.socketPath, {type: 'status'}, 30000)
                    .then((res) => {
                      if (!res.ok) {
                        showFeedback(
                          tr('读取状态失败 · ', 'Status failed · ') + (res.error ?? ''),
                          'warning',
                        );
                        return;
                      }
                      const reply = res.lastReply?.trim() || tr('(该伙伴暂无回复内容)', '(no reply yet)');
                      actions.reply(peer, reply);
                    })
                    .catch((err) =>
                      showFeedback(tr('读取失败 · ', 'Read failed · ') + errorText(err), 'warning'),
                    );
                },
              },
            ],
            `@${peer.name} · ${peer.cwd}`,
          );
        },
      };
    }),
    ...(actions.openSplit
      ? [
          {
            group: tr('操作', 'Actions'),
            label: tr('+ 在 Rex 右分屏打开新伙伴窗口', '+ Open peer in Rex split'),
            detail: '/split',
            preview: [
              tr('在 Rex 右侧新建终端分屏', 'New terminal on the right'),
              tr(
                '可在新窗口运行 pi-chat --name coder，自动接入本地 Peer 总线',
                'Run pi-chat --name coder in the new pane',
              ),
            ],
            action: actions.openSplit,
          },
        ]
      : []),
    {
      group: tr('本窗口身份', 'This window'),
      label: tr(`当前窗口：@${selfName}`, `This window: @${selfName}`),
      detail: peerServer?.isListening()
        ? tr('在线', 'Online')
        : listenStatus === 'failed'
          ? tr('监听失败', 'Listener failed')
          : tr('已关闭监听', 'Listener disabled'),
      active: true,
      preview: [
        tr(`本窗口角色名：@${selfName}`, `Window name: @${selfName}`),
        peerServer
          ? peerServer.isListening()
            ? `Peer ID: ${peerServer.id}`
            : tr(`Peer Bus 未监听 (${peerServer.id})`, `Not listening (${peerServer.id})`)
          : noListener,
        '',
        tr('用法提示', 'Tips'),
        ...(peerServer ? [tr('• /peer coder  修改本窗口角色名', '• /peer coder  Rename')] : []),
        tr('• /peer-to-peer @伙伴 下一步目标  直接交接', '• /peer-to-peer @peer goal  Request handoff'),
        tr('• /claude <任务> 或 /codex <任务>  直连 CLI 秒启', '• /claude or /codex  Direct CLI'),
      ],
      action: () => {
        if (!peerServer) return showFeedback(noListener);
        actions.prefill('/peer ');
      },
    },
  ];
}
