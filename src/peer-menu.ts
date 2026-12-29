import type {Chat} from './chat.js';
import type {ListenStatus} from './chat-viewport.js';
import {tr} from './locale.js';
import {
  buildHandoffPacket,
  callPeer,
  findPeer,
  listPeers,
  peerPhaseLabel,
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
    serial?: {current: number};
  },
) {
  const {chat, selfName, peerId, showFeedback, showOptions, guardReady, serial} = actions;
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
            tr(`找不到在线窗口 @${peerRef} · 用 /window 查看在线窗口`, `No peer @${peerRef} · Check /window`),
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
  const session = chat.snapshot().state?.sessionId;
  const reqId = serial ? ++serial.current : undefined;
  const stale = () =>
    (reqId !== undefined && serial?.current !== reqId) || chat.snapshot().state?.sessionId !== session;
  void listPeers({excludeId: peerId, verifySocket: true})
    .then((peers) => {
      if (stale()) return;
      if (!peers.length) {
        startLocalHandoff();
        return;
      }
      showOptions(
        'handoff',
        [
          ...peers.map<Choice>((peer) => ({
            group: tr('交接到在线窗口', 'Online peer'),
            label: tr(`交接到 @${peer.name}（请求执行）`, `Request handoff to @${peer.name}`),
            detail: peerPhaseLabel(peer.phase),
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
    .catch(() => {
      if (!stale()) startLocalHandoff();
    });
  return;
}

export function peerChoices(
  peers: readonly PeerInfo[],
  actions: PeerActions & {
    peerServer?: PeerServer;
    listenStatus: ListenStatus;
    noListener: string;
    message: (peer: PeerInfo) => void;
    rename: () => void;
    reply: (peer: PeerInfo, reply: string) => void;
    openSplit?: () => void;
    peerPrompt?: {kind: 'firstRun' | 'invalid'; open: () => void};
    serial?: {current: number};
  },
): Choice[] {
  const {chat, selfName, peerServer, listenStatus, noListener, showOptions, showFeedback, serial} = actions;
  const promptChoice: Choice[] = actions.peerPrompt
    ? [
        actions.peerPrompt.kind === 'invalid'
          ? {
              group: tr('窗口协作', 'Window collaboration'),
              label: tr('修复协作配置', 'Fix collaboration config'),
              detail: tr('配置异常', 'Invalid'),
              tone: 'warning',
              keepOpen: true,
              preview: [
                tr('窗口协作配置无法读取或格式异常', 'Window collaboration config is unreadable or invalid'),
                tr(
                  '为保证安全，本机监听已保持关闭。按 Enter 重新选择并保存策略。',
                  'Listening stays off for safety. Press Enter to choose and save a policy.',
                ),
              ],
              action: actions.peerPrompt.open,
            }
          : {
              group: tr('窗口协作', 'Window collaboration'),
              label: tr('开启窗口协作', 'Enable collaboration'),
              detail: tr('当前关闭', 'Off'),
              keepOpen: true,
              preview: [
                tr('本机窗口协作说明', 'About local window collaboration'),
                tr(
                  '开启后其他本机窗口可见名称、目录、分支与状态；接收任务和共享回复仍需逐次确认。',
                  'Other local windows can see name, folder, branch and status. Incoming tasks and replies still ask every time.',
                ),
                tr(
                  '关闭监听时仍可主动向其他在线窗口发送任务。',
                  'You can still send tasks while listening is off.',
                ),
              ],
              action: actions.peerPrompt.open,
            },
      ]
    : [];
  return [
    ...promptChoice,
    {
      group: tr('当前窗口', 'This window'),
      label: '@' + selfName,
      detail: tr('修改名称', 'Rename'),
      active: true,
      keepOpen: true,
      preview: [
        chat.options.cwd,
        peerServer?.isListening()
          ? listenStatus === 'auto'
            ? tr('自动接收', 'Auto-accept')
            : tr('逐次确认', 'Ask every time')
          : noListener,
        tr('按 Enter 修改当前窗口名称', 'Enter to rename this window'),
      ],
      action: actions.rename,
    },
    ...peers.map<Choice>((peer) => {
      const phaseLabel = peerPhaseLabel(peer.phase);
      const preview = [
        `@${peer.name} (${peer.id})`,
        `${phaseLabel} · ${peer.branch ?? tr('无分支', 'No branch')} · ${peer.model ?? tr('默认模型', 'Default model')}`,
        '',
        tr('工作目录', 'Directory'),
        peer.cwd,
        ...(peer.title ? ['', tr('当前会话', 'Current session'), peer.title] : []),
        '',
        tr(
          '按 Enter 选择发送任务、交接上下文或查看回复。',
          'Enter to send a task, hand off context or read a reply.',
        ),
      ];
      return {
        group: tr('在线窗口', 'Online windows'),
        keepOpen: true,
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
                label: tr('发送任务', 'Send task'),
                keepOpen: true,
                detail: tr('填写任务', 'Compose task'),
                action: () => {
                  actions.message(peer);
                },
              },
              {
                group: tr(`与 @${peer.name} 协作`, `Work with @${peer.name}`),
                label: tr('交接上下文', 'Hand off context'),
                detail: tr('选择交接方式', 'Choose how'),
                keepOpen: true,
                action: () =>
                  showOptions(
                    'handoff',
                    [
                      {
                        label: tr('只预填摘要', 'Prefill draft only'),
                        detail: tr('等对方发送', 'Wait for recipient to send'),
                        action: () => void sendHandoff(actions, peer, packetFor(chat, selfName), false),
                      },
                      {
                        label: tr('交接并请求执行', 'Hand off and request execution'),
                        detail: tr('请求运行', 'Request run'),
                        action: () => void sendHandoff(actions, peer, packetFor(chat, selfName), true),
                      },
                    ],
                    `@${peer.name} · ${peer.cwd}`,
                  ),
              },
              {
                group: tr(`与 @${peer.name} 协作`, `Work with @${peer.name}`),
                label: tr('查看 @', 'Read @') + peer.name + tr(' 最近一条回复', ' latest reply'),
                action: () => {
                  const reqId = serial?.current;
                  const session = chat.snapshot().state?.sessionId;
                  void callPeer(peer.socketPath, {type: 'status'}, 30000)
                    .then((res) => {
                      if (
                        (reqId !== undefined && serial?.current !== reqId) ||
                        chat.snapshot().state?.sessionId !== session
                      )
                        return;
                      if (!res.ok) {
                        showFeedback(
                          tr('读取状态失败 · ', 'Status failed · ') + (res.error ?? ''),
                          'warning',
                        );
                        return;
                      }
                      const reply = res.lastReply?.trim() || tr('(该窗口暂无回复内容)', '(no reply yet)');
                      actions.reply(peer, reply);
                    })
                    .catch((err) => {
                      if (
                        (reqId !== undefined && serial?.current !== reqId) ||
                        chat.snapshot().state?.sessionId !== session
                      )
                        return;
                      showFeedback(tr('读取失败 · ', 'Read failed · ') + errorText(err), 'warning');
                    });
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
            label: tr('+ 在 Rex 右分屏打开新窗口', '+ Open window in Rex split'),
            detail: '/split',
            preview: [
              tr('在 Rex 右侧新建终端分屏', 'New terminal on the right'),
              tr(
                '可在新窗口运行 pi-chat --name coder，并开启窗口协作',
                'Run pi-chat --name coder in the new pane',
              ),
            ],
            action: actions.openSplit,
          },
        ]
      : []),
  ];
}
