import {promptRows} from './workbench.js';
import {controlLetters, defaultControls, defaultKeys, shortcutNames} from './shortcuts.js';
import {commandChoices} from './command-palette.js';
import {tr} from './locale.js';
import {basename} from 'node:path';
import {
  clamp,
  flattenSessionTree,
  helpChoices,
  MENU_NAMES,
  normalizeOffset,
  type Menu,
  type MenuKind,
} from './app-helpers.js';
import {draft, insert, type Draft} from './editor.js';
import {listWorktrees} from './git.js';
import {collectEnvironmentChoices, conversationOutline, rewindCheckpoints} from './inspector.js';
import {CHANGELOG, type Choice, type SlashItem} from './panels.js';
import {type createPeerReader, type PeerInfo} from './peer-bus.js';
import {readLocal, type Session} from './sessions.js';
import {modelKey} from './settings.js';
import {modelName, oneLine, thinkingName, userText} from './text.js';
import {contextDetails} from './views.js';
import {splitWorkspace} from './workspace.js';
import {type RefObject} from 'react';
import {type ActionContext} from './action-context.js';

type MenuActions = {
  peerTargetRef: RefObject<PeerInfo | undefined>;
  readPeers: ReturnType<typeof createPeerReader>;
  peerActions: (peers: PeerInfo[]) => Choice[];
  sessions: Session[];
  sessionTitle: string;
  offset?: number;
  copyText: (text: string, success: () => void) => void;
  insertQuote: (text: string) => void;
  restoreList: (previous: Menu, search: Draft, index: number) => void;
  runWithDraft: (item: SlashItem, saved: Draft) => void;
  planWarning: () => void;
};

export function createMenuActions(context: ActionContext, actions: MenuActions) {
  const {
    chat,
    state,
    items,
    sessionEditor,
    dialog,
    queue,
    viewport,
    completions,
    workspace,
    uiSettings,
    peerName,
    guardReady,
    showFeedback,
    setFocus,
    setOffset,
    switchModelWithRecent,
  } = context;
  const {
    peerTargetRef,
    readPeers,
    peerActions,
    sessions,
    sessionTitle,
    offset,
    copyText,
    insertQuote,
    restoreList,
    runWithDraft,
    planWarning,
  } = actions;
  const {value, historyRef, historyIndex, setValue} = sessionEditor;
  const {setMenu, setSelection, setQuery, setField, serial, outlineRestoreRef, showOptions, menuError} =
    dialog;
  const {localQueue, paused, setPaused, queueActions, clearLocalQueue} = queue;
  const {content, top, bottom} = viewport;
  const {allSlashItems} = completions;
  function openMenu(kind: MenuKind, back?: () => void) {
    if (chat.planning && ['collab', 'worktree', 'branches', 'peers', 'peerMessage', 'handoff'].includes(kind))
      return planWarning();
    if (kind === 'history') {
      const history = historyRef.current.filter((text) => text.trim() !== '/history');
      return showOptions(
        kind,
        promptRows(history, (text) => {
          historyIndex.current = -1;
          setValue((old) => insert(old, text));
          setFocus('draft');
        }),
        tr('本次运行 · Enter 插入光标处，不会发送', 'This run · Enter inserts at cursor without sending'),
      );
    }
    if (kind === 'changelog') return showOptions(kind, CHANGELOG);
    if (kind === 'help') {
      const keys = uiSettings.keys ?? defaultKeys;
      const controls = uiSettings.controls ?? defaultControls;
      return showOptions(kind, [
        ...controls.map((key, index) => ({
          group: tr('当前快捷键 · F2', 'Current keys · F2'),
          label: shortcutNames[key],
          detail: 'Ctrl+' + controlLetters[index]!.toUpperCase(),
        })),
        ...helpChoices(),
        ...keys.map((key, index) => ({
          group: tr('自定义快捷键 · F2', 'Function keys · F2'),
          label: shortcutNames[key],
          detail: 'F' + (index + 3),
        })),
      ]);
    }
    if (kind === 'queue') {
      const queue = state.queue;
      const labels = [...(queue?.steering ?? []), ...(queue?.followUp ?? [])].map(userText);
      return showOptions(
        kind,
        [
          ...localQueue.map((p) => ({
            label: oneLine(p.text) || p.files.map((f) => f.name).join(', '),
            detail: tr('编辑 / 移动', 'Edit / move'),
            action: () => queueActions(p),
          })),
          {
            label: paused
              ? tr('恢复本地队列', 'Resume local queue')
              : tr('暂停本地队列', 'Pause local queue'),
            action: () => setPaused(!paused),
          },
          {label: tr('清空本会话本地队列', 'Clear local queue'), action: clearLocalQueue},
          {label: tr('保留队列', 'Keep queue'), action: () => {}},
          {
            label: tr('撤回全部文字到草稿', 'Restore text to draft'),
            action: () => void chat.clearQueue(true),
          },
          {label: tr('取消全部待发消息', 'Clear queue'), action: () => void chat.clearQueue(false)},
          ...labels.map((text, i) => ({
            label: oneLine(text) || '[图片]',
            detail: i < (queue?.steering.length ?? 0) ? tr('引导', 'Steer') : tr('跟进', 'Follow-up'),
            action: () => insertQuote(text),
          })),
        ],
        tr(
          '下方撤回仅影响 Pi 队列。撤回会恢复文字和文本附件，图片需要重新添加。',
          'Restore applies to Pi queue only. Restore text and documents, then attach images again.',
        ),
      );
    }
    if (kind === 'collab') {
      showOptions('collab', []);
      return;
    }
    if (kind === 'rename') {
      if (!guardReady(tr('重命名', 'Rename'))) return;
      setField(draft(sessionTitle));
      return showOptions(kind, []);
    }
    if (kind === 'worktreeAdd') {
      setField(draft());
      return showOptions(
        kind,
        [],
        tr(
          '在仓库同级目录创建隔离 Git Worktree 并切出对应分支',
          'Create a sibling worktree with a new branch',
        ),
      );
    }
    if (kind === 'peerMessage') {
      setField(draft());
      const target = peerTargetRef.current;
      return showOptions(
        kind,
        [],
        target
          ? tr(`向 @${target.name} 投递任务指令`, `Send a local task to @${target.name}`)
          : tr('向窗口发送指令', 'Send task'),
      );
    }
    if (kind === 'settings') {
      return showOptions(
        kind,
        [],
        tr('Enter 切换 · 界面偏好自动保存', 'Enter to toggle · Saved automatically'),
      );
    }
    if (kind === 'outline') {
      const entries = conversationOutline(items);
      if (!entries.length) {
        showFeedback(tr('当前会话暂无对话大纲', 'No messages yet'));
        return;
      }
      const formatClock = (ts?: number) => {
        if (!ts || !Number.isFinite(ts)) return '';
        const d = new Date(ts);
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      };
      let visibleAnchor: number | undefined;
      for (let i = top; i < content.length; i++) {
        if (content[i]?.anchor !== undefined) {
          visibleAnchor = content[i]!.anchor;
          break;
        }
      }
      let currentIdx = entries.length - 1;
      if (visibleAnchor !== undefined) {
        const found = entries.findLastIndex((entry) => entry.anchor <= visibleAnchor);
        if (found >= 0) currentIdx = found;
      }
      outlineRestoreRef.current = {saved: offset, initialIndex: currentIdx, moved: false};
      const options: Choice[] = entries.map((entry, idx) => {
        const clock = formatClock(entry.timestamp);
        const badges = [
          clock,
          entry.changedFiles.length
            ? tr(`改${entry.changedFiles.length}文`, `${entry.changedFiles.length} files`)
            : entry.toolCount
              ? tr(`${entry.toolCount}工具`, `${entry.toolCount} tools`)
              : '',
          entry.hasError ? tr('报错', 'Error') : '',
        ]
          .filter(Boolean)
          .join(' · ');
        const meta = [
          clock,
          entry.toolCount
            ? tr(`${entry.toolCount} 次工具调用`, `${entry.toolCount} calls`)
            : tr('纯对话', 'Chat'),
          entry.changedFiles.length
            ? tr(`修改 ${entry.changedFiles.length} 个文件`, `${entry.changedFiles.length} files changed`)
            : '',
          entry.hasError ? tr('含错误', 'Errors') : '',
        ]
          .filter(Boolean)
          .join(' · ');
        const title = `#${entry.turnIndex + 1} ${oneLine(entry.text) || tr('(空消息)', '(empty)')}`;
        const preview: string[] = [
          title,
          meta,
          '',
          tr('提问', 'Prompt'),
          oneLine(entry.text).slice(0, 220) || tr('(空消息)', '(empty)'),
          ...(entry.changedFiles.length
            ? ['', tr('改动文件', 'Changed files'), entry.changedFiles.slice(0, 6).join(' · ')]
            : []),
          ...(entry.replyPreview
            ? ['', tr('回复摘要', 'Reply summary'), oneLine(entry.replyPreview).slice(0, 260)]
            : []),
          '',
          tr('按 Enter 跳转到此轮位置', 'Enter to jump'),
        ];
        return {
          label: title,
          detail: badges || undefined,
          search: `${entry.text} ${entry.replyPreview} ${entry.changedFiles.join(' ')}`,
          active: idx === currentIdx,
          anchor: entry.anchor,
          preview,
          action: () => {
            outlineRestoreRef.current = undefined;
            const rowIdx = content.findIndex((row) => row.anchor === entry.anchor);
            if (rowIdx >= 0) {
              setOffset(normalizeOffset(clamp(rowIdx, 0, bottom), bottom));
              showFeedback(
                tr(`已定位到第 #${entry.turnIndex + 1} 轮`, `Jumped to turn ${entry.turnIndex + 1}`),
              );
            } else {
              setOffset(undefined);
            }
            setFocus('draft');
          },
        };
      });
      showOptions(
        kind,
        options,
        tr(
          `共 ${entries.length} 轮对话 · 回车跳转，支持搜索提问、回复与改动文件`,
          `${entries.length} turns · Search and press Enter`,
        ),
      );
      setSelection(currentIdx);
      return;
    }
    if (kind === 'fork' || kind === 'rewind') {
      const checkpoints = rewindCheckpoints(chat.snapshot().items);
      if (!checkpoints.length) {
        showFeedback(tr('当前会话暂无可回退的检查点', 'No checkpoints'));
        return;
      }
      const options: Choice[] = [...checkpoints].reverse().map((cp) => {
        const meta = [
          `#${cp.turnIndex + 1}`,
          cp.changedFiles ? tr(`改 ${cp.changedFiles} 文件`, `${cp.changedFiles} files`) : '',
          cp.toolCount ? tr(`${cp.toolCount} 工具`, `${cp.toolCount} tools`) : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return {
          label: oneLine(cp.text) || tr('(空消息)', '(empty)'),
          detail: meta,
          action: () => {
            if (guardReady(tr('回退检查点', 'Rewind'))) void chat.revisit(cp.turnIndex, false);
          },
        };
      });
      return showOptions(
        kind,
        options,
        tr('分叉并恢复提问，保留原会话，不回滚磁盘文件', 'Fork and restore the prompt. Files stay unchanged'),
      );
    }
    if (kind === 'commands') {
      const rows = commandChoices(allSlashItems, (item) => runWithDraft(item, value));
      const fav = readLocal('commands:favorites').split('\n');
      const recent = readLocal('commands:recent').split('\n');
      const sorted = [...new Set([...fav, ...recent])].flatMap((label) => {
        const row = rows.find((r) => r.label === label);
        return row
          ? [{...row, group: fav.includes(label) ? tr('★ 收藏', '★ Favorites') : tr('最近', 'Recent')}]
          : [];
      });
      return showOptions(
        kind,
        [...sorted, ...rows.filter((r) => !sorted.some((x) => x.label === r.label))],
        tr('Ctrl+P 收藏或取消', 'Ctrl+P toggle favorite'),
      );
    }
    if (kind === 'context') {
      return showOptions(
        kind,
        [
          {
            label: tr('压缩上下文', 'Compact'),
            action: () => {
              if (guardReady(tr('压缩上下文', 'Compact'))) void chat.compact();
            },
          },
        ],
        contextDetails(state),
      );
    }
    if ((kind === 'models' || kind === 'levels' || kind === 'branches') && !guardReady(MENU_NAMES[kind]))
      return;
    if (kind === 'branches' && !state.branch) {
      showFeedback(tr('当前工作目录没有 Git 分支', 'No Git branch'));
      return;
    }
    const id = ++serial.current;
    setMenu({id, kind, back});
    setQuery(draft());
    setSelection(0);
    if (kind === 'inspect') {
      void chat
        .sessionCommands()
        .then((commands) => {
          if (serial.current !== id) return;
          return collectEnvironmentChoices(chat.options.cwd, commands);
        })
        .then((sections) => {
          if (!sections || serial.current !== id) return;
          const overview: Menu = {id, kind};
          overview.options = sections.map((section, index) => ({
            label: section.label,
            detail: section.detail,
            keepOpen: true,
            action: () => {
              setSelection(0);
              setQuery(draft());
              setMenu({
                id: ++serial.current,
                kind: 'inspectList',
                inspectSection: section,
                description: section.note,
                options: section.entries.map((entry) => ({
                  label: entry.label,
                  detail: entry.detail,
                  search: entry.info,
                  inspectEntry: entry,
                })),
                back: () => restoreList(overview, draft(), index),
              });
            },
          }));
          setMenu(overview);
        })
        .catch((error) => menuError(error, id, kind));
    }
    if (kind === 'peers') {
      void readPeers(true)
        .then((peers) => {
          if (serial.current !== id) return;
          const selfName = peerName();
          const options = peerActions(peers);
          setMenu({
            id,
            kind,
            options,
            back,
            description: peers.length
              ? tr(
                  `${peers.length} 个在线窗口 · 当前窗口 @${selfName}`,
                  `${peers.length} windows · @${selfName}`,
                )
              : tr(
                  `另开终端运行 pi-chat --name coder 并开启监听`,
                  `Run pi-chat --name coder in another window and enable listening`,
                ),
          });
        })
        .catch((error) => menuError(error, id, kind));
    }
    if (kind === 'worktree') {
      void listWorktrees(chat.options.cwd)
        .then((trees) => {
          if (serial.current !== id) return;
          const options: Choice[] = [
            {
              group: tr('操作', 'Actions'),
              label: tr('+ 新建隔离 Worktree', '+ New worktree'),
              detail: tr('创建新分支工作树', 'Create branch and worktree'),
              action: () => openMenu('worktreeAdd'),
            },
            ...trees.map((wt) => ({
              group: tr('已有 Worktrees', 'Existing worktrees'),
              label: wt.branch + (wt.detached ? ' (detached)' : ''),
              detail: basename(wt.path),
              active: wt.current,
              action: () => {
                if (wt.current) {
                  showFeedback(tr('已在当前 Worktree · ', 'Already here · ') + wt.path);
                  return;
                }
                if (workspace) {
                  void splitWorkspace(workspace, wt.path, 'right')
                    .then(() =>
                      showFeedback(
                        tr('已在 Rex 分屏打开 ', 'Opened Rex split ') + basename(wt.path),
                        'success',
                      ),
                    )
                    .catch(() =>
                      copyText(wt.path, () =>
                        showFeedback(tr('已复制路径 · ', 'Copied path · ') + wt.path, 'success'),
                      ),
                    );
                } else {
                  copyText(wt.path, () =>
                    showFeedback(tr('已复制路径 · ', 'Copied path · ') + wt.path, 'success'),
                  );
                }
              },
            })),
          ];
          setMenu({
            id,
            kind,
            options,
            description: trees.length
              ? tr('回车在 Rex 分屏打开或复制 Worktree 路径', 'Enter to open a Rex split or copy path')
              : tr('当前目录不是 Git 仓库', 'Not a Git repository'),
          });
        })
        .catch((error) => menuError(error, id, kind));
    }
    if (kind === 'branches') {
      void chat
        .branches()
        .then(({head, names}) => {
          if (serial.current !== id) return;
          const current = head?.detached ? undefined : head?.name;
          const options = names.map((name) => ({
            label: oneLine(name),
            active: name === current,
            action: () => {
              if (name === current) showFeedback(tr('已在当前分支', 'Already on this branch'));
              else if (guardReady(tr('切换分支', 'Switch branch'))) void chat.switchBranch(name);
            },
          }));
          setMenu({
            id,
            kind,
            options,
            description: options.length ? undefined : tr('暂无可切换的本地分支', 'No other branches'),
          });
          setSelection(
            Math.max(
              0,
              names.findIndex((name) => name === current),
            ),
          );
        })
        .catch((error) => menuError(error, id, kind));
    }
    if (kind === 'models') {
      void chat
        .models()
        .then((models) => {
          if (serial.current !== id) return;
          const currentModel = chat.snapshot().state?.model;
          const byKey = new Map(models.map((item) => [modelKey(item.provider, item.id), item]));
          const recentKeys = new Set<string>();
          const recentOptions: Choice[] = [];
          for (const key of uiSettings.recentModels) {
            const item = byKey.get(key);
            if (!item || recentKeys.has(key)) continue;
            recentKeys.add(key);
            recentOptions.push({
              label: modelName(item),
              group: tr('最近使用', 'Recent'),
              detail: oneLine(item.provider),
              search: item.id + ' ' + item.provider,
              active: item.id === currentModel?.id && item.provider === currentModel?.provider,
              action: () => switchModelWithRecent(item.provider, item.id, modelName(item)),
            });
          }
          const ordered = [...models]
            .filter((item) => !recentKeys.has(modelKey(item.provider, item.id)))
            .sort((a, b) => a.provider.localeCompare(b.provider));
          const providerOptions: Choice[] = ordered.map((item) => ({
            label: modelName(item),
            group: oneLine(item.provider),
            search: item.id + ' ' + item.provider,
            active: item.id === currentModel?.id && item.provider === currentModel?.provider,
            action: () => switchModelWithRecent(item.provider, item.id, modelName(item)),
          }));
          const options = [...recentOptions, ...providerOptions];
          setMenu({
            id,
            kind,
            options,
            description: options.length
              ? tr(
                  '回车切换 · 也可用 /model 关键词直切或 Ctrl+P 轮换',
                  'Enter to switch · /model keyword or Ctrl+P to cycle',
                )
              : tr('先在 Pi 中登录或配置模型。', 'Run pi-chat pi and enter /login, then restart Pi Chat.'),
          });
          setSelection(
            Math.max(
              0,
              options.findIndex((item) => item.active),
            ),
          );
        })
        .catch((error) => menuError(error, id, kind));
    }
    if (kind === 'levels') {
      void chat
        .levels()
        .then((levels) => {
          if (serial.current !== id) return;
          const currentLevel = chat.snapshot().state?.thinkingLevel;
          setMenu({
            id,
            kind,
            options: levels.map((level) => ({
              label: thinkingName(level),
              active: level === currentLevel,
              action: () => {
                if (guardReady(tr('调整推理级别', 'Change reasoning'))) void chat.setLevel(level);
              },
            })),
          });
          setSelection(
            Math.max(
              0,
              levels.findIndex((level) => level === currentLevel),
            ),
          );
        })
        .catch((error) => menuError(error, id, kind));
    }
    if (kind === 'tree') {
      void chat
        .sessionTree()
        .then(({tree, leafId}) => {
          if (serial.current !== id) return;
          const flat = flattenSessionTree(tree, leafId);
          const options: Choice[] = flat.map((node) => ({
            label: node.label,
            detail: node.detail,
            active: node.active,
            group: tr('当前会话分支', 'Current session branch'),
            action: () => {
              if (node.isLeaf) showFeedback(tr('已在当前分支节点', 'Already here'));
              else if (!node.canFork) showFeedback(tr('该节点不可分叉', 'Cannot fork here'));
              else if (guardReady(tr('切换分支节点', 'Switch node'))) void chat.forkAtEntry(node.entryId);
            },
          }));
          if (state.forkOrigin?.parent) {
            const parentPath = state.forkOrigin.parent;
            const parentSession = sessions.find((s) => s.path === parentPath);
            options.push({
              label: '↑ ' + (parentSession?.title || basename(parentPath)),
              detail: tr('原会话', 'Parent session'),
              group: tr('关联会话', 'Related sessions'),
              action: () => {
                if (guardReady(tr('切换会话', 'Switch session'))) void chat.switchSession(parentPath);
              },
            });
          }
          setMenu({
            id,
            kind,
            options,
            description: options.length ? undefined : tr('当前会话暂无分支节点', 'No branches'),
          });
          setSelection(
            Math.max(
              0,
              options.findIndex((o) => o.active),
            ),
          );
        })
        .catch((error) => menuError(error, id, kind));
    }
  }

  return openMenu;
}
