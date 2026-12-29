import {Jobs} from './jobs.js';
import {collaborationRows, agentRows, toolRows} from './workbench.js';
import {controlLetters, defaultControls, defaultKeys, shortcutNames, type Shortcut} from './shortcuts.js';
import {type PeerListener, type PeerPolicy} from './peer-listener.js';
import {languageChoices, settingsMenu, policyLabels} from './settings-menu.js';
import {tr} from './locale.js';
import {useEffect, useMemo, useRef, useState, type RefObject} from 'react';
import {helpChoices, MENU_NAMES, type MenuKind} from './app-helpers.js';
import {tools as attachmentTools} from './attachments.js';
import {draft, prependDraft} from './editor.js';
import {type Choice, type PanelAction} from './panels.js';
import {type Session} from './sessions.js';
import {type UiSettings} from './settings.js';
import {notifyTerminal} from './terminal.js';
import {userText, errorText, oneLine} from './text.js';
import {type ThemePreset} from './theme.js';
import {contextGauge} from './views.js';
import {splitWorkspace} from './workspace.js';
import {footerMetrics, footerWidth} from './chat-viewport.js';
import {type ActionContext} from './action-context.js';
import {type SubagentRun} from './subagents.js';

type WorkbenchOptions = {
  activeSession?: Session;
  sessions: Session[];
  sessionChoices: Choice[];
  historySearch: boolean;
  changeArchive: (id: string, archived: boolean) => void;
  confirmArchive: (session: Session, back: () => void) => void;
  pickWorkspace: () => void;
  ctxGauge: ReturnType<typeof contextGauge>;
  listenStatus: ReturnType<PeerListener['snapshot']>['status'];
  policy: PeerPolicy;
  hasActiveTool: boolean;
  tab: number;
  collabRun?: SubagentRun;
  collabRuns: SubagentRun[];
  manageAttachments: () => void;
  newSession: () => void;
  openMenu: (kind: MenuKind) => void;
  openPeerSettings: (intro: boolean) => void;
  uiSettingsRef: RefObject<UiSettings>;
  updateUiSettings: (patch: Partial<UiSettings>) => void;
  selectThemePreset: (theme: ThemePreset) => void;
  insertQuote: (text: string) => void;
  copyText: (text: string, onSuccess: () => void) => void;
  planWarning: () => void;
};
export function useWorkbenchMenus(context: ActionContext, options: WorkbenchOptions) {
  const {
    chat,
    state,
    items,
    sessionEditor,
    viewport,
    workspace,
    uiSettings,
    dialog,
    queue,
    guardReady,
    showFeedback,
    setFocus,
  } = context;
  const {files, setValue} = sessionEditor;
  const {layout} = viewport;
  const {menu, showOptions, setQuery, setMenu, serial, setSelection, setCodeOffset} = dialog;
  const {
    localQueue,
    paused,
    setPaused,
    editPending,
    movePending,
    deletePending,
    sendPendingNow,
    clearLocalQueue,
  } = queue;
  const {
    activeSession,
    sessions,
    sessionChoices,
    historySearch,
    changeArchive,
    confirmArchive,
    pickWorkspace,
    ctxGauge,
    listenStatus,
    policy,
    hasActiveTool,
    tab,
    collabRun,
    collabRuns,
    manageAttachments,
    newSession,
    openMenu,
    openPeerSettings,
    uiSettingsRef,
    updateUiSettings,
    selectThemePreset,
    insertQuote,
    copyText,
    planWarning,
  } = options;
  function actionChoices() {
    const options: Choice[] = [
      {label: tr('新建会话', 'New session'), detail: 'Ctrl+N', action: newSession},
      {label: tr('重命名', 'Rename'), action: () => openMenu('rename')},
      {label: tr('从历史提问创建分支', 'Branch from a prompt'), action: () => openMenu('fork')},
    ];
    if (activeSession && state.sessions.some((s) => s.id === activeSession.id)) {
      if (!activeSession.archived)
        options.push({
          label: activeSession.pinned ? tr('取消置顶', 'Unpin') : tr('置顶', 'Pin'),
          action: () =>
            void Promise.resolve(chat.setPinned(activeSession, !activeSession.pinned)).catch((error) =>
              showFeedback(errorText(error), 'warning'),
            ),
        });
      const related = sessions.filter(
        (s) => s.path && (s.path === activeSession.parent || s.parent === activeSession.path),
      );
      if (related.length)
        options.push({
          label: tr('关联会话', 'Related sessions'),
          detail: String(related.length),
          action: () =>
            showOptions(
              'related',
              related.map((s) => ({
                label: s.title,
                detail: s.path === activeSession.parent ? tr('原会话', 'Parent session') : tr('分叉', 'Fork'),
                action: () => {
                  if (guardReady(tr('切换会话', 'Switch session'))) void chat.switchSession(s.path);
                },
              })),
            ),
        });
      options.push({
        label: activeSession.archived ? tr('恢复归档', 'Restore session') : tr('归档…', 'Archive…'),
        keepOpen: !activeSession.archived,
        action: () =>
          activeSession.archived
            ? void changeArchive(activeSession.id, false)
            : confirmArchive(activeSession, () => openActionsMenu()),
      });
    }
    for (const option of options) option.group = tr('当前会话', 'Session');
    const fileAction =
      attachmentTools.disk || attachmentTools.clipboard
        ? tr('添加文件', 'Add file')
        : tr('引用项目路径', 'Reference path');
    options.push({
      group: tr('工作区', 'Workspace'),
      label: files.length ? tr('管理附件', 'Manage attachments') : fileAction,
      detail: 'Ctrl+G',
      action: manageAttachments,
    });
    if (
      state.branch &&
      footerMetrics(
        footerWidth(layout.lane),
        ctxGauge,
        uiSettings.statusLine,
        state.git,
        state.stats?.cost,
        undefined,
        listenStatus === 'auto',
      ).workspaceWidth < 14
    )
      options.push({
        group: tr('工作区', 'Workspace'),
        label: tr('切换分支', 'Switch branch'),
        action: () => openMenu('branches'),
      });
    if (workspace)
      options.push({
        group: tr('工作区', 'Workspace'),
        label: tr('切换 Rex 工作区', 'Switch Rex workspace'),
        detail: '⌘K',
        action: pickWorkspace,
      });
    options.push(
      {
        group: tr('更多', 'More'),
        label: MENU_NAMES.inspect,
        detail: '/inspect',
        action: () => openMenu('inspect'),
      },
      {
        group: tr('更多', 'More'),
        label: tr('全部命令', 'All commands'),
        detail: 'Ctrl+K',
        action: () => openMenu('commands'),
      },
      {
        group: tr('更多', 'More'),
        label: tr('设置', 'Settings'),
        detail: 'F2',
        action: () => openMenu('settings'),
      },
    );
    return options;
  }

  function openActionsMenu() {
    showOptions('actions', actionChoices());
  }

  const [toolClock, setToolClock] = useState(Date.now);
  const workbenchRows = useMemo(() => {
    if (menu?.kind === 'help') {
      if (tab === 1) {
        const keys = uiSettings.keys ?? defaultKeys;
        const controls = uiSettings.controls ?? defaultControls;
        return [
          ...controls.map((key, index) => ({
            group: tr('Ctrl 快捷键 · F2', 'Ctrl shortcuts · F2'),
            label: shortcutNames[key],
            detail: 'Ctrl+' + controlLetters[index]!.toUpperCase(),
          })),
          ...keys.map((key, index) => ({
            group: tr('功能键 F3–F10 · F2', 'Function keys F3–F10 · F2'),
            label: shortcutNames[key],
            detail: 'F' + (index + 3),
          })),
        ];
      }
      return helpChoices();
    }
    if (menu?.kind === 'collab') {
      if (menu.collabRunId) return collabRun ? agentRows(collabRun) : [];
      return collaborationRows(collabRuns);
    }
    if (menu?.kind === 'tools') return toolRows(items, tab, toolClock);
    return undefined;
  }, [menu, items, tab, collabRun, collabRuns, toolClock, uiSettings.keys, uiSettings.controls]);
  const liveRows = workbenchRows;

  const peerLabel = listenStatus === 'failed' ? tr('监听失败', 'Listener failed') : policyLabels[policy];
  const settingsChoices =
    menu?.kind === 'settings'
      ? settingsMenu(chat, uiSettings, {
          openKeys: () => openKeys(),
          openLanguage: () =>
            showOptions('language', languageChoices(showFeedback), tr('重启后生效', 'Applies on restart')),
          peerLabel,
          openPeerSettings: () => openPeerSettings(false),
          guardReady,
          updateUiSettings,
          selectThemePreset,
          showFeedback,
        })
      : [];

  const viewingJobs = useRef(false);
  viewingJobs.current = menu?.kind === 'tasks' || menu?.kind === 'taskLog';
  const [, refreshJobs] = useState(0);
  const [jobs] = useState(
    () =>
      new Jobs(chat.options.cwd, (done) => {
        if (viewingJobs.current) refreshJobs((n) => n + 1);
        if (done) {
          showFeedback('#' + done.id + ' · ' + done.status + ' · /tasks');
          if (uiSettingsRef.current.notifications && Date.now() - done.start >= 10000)
            notifyTerminal('Pi Chat · /tasks', '#' + done.id + ' · ' + done.status);
        }
      }),
  );
  useEffect(() => () => jobs.close(), [jobs]);
  const tickClock =
    menu?.kind === 'tasks'
      ? jobs.list.some((job) => job.status === 'running')
      : menu?.kind === 'tools' && hasActiveTool;
  useEffect(() => {
    if (!tickClock) return;
    setToolClock(Date.now());
    const timer = setInterval(() => setToolClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tickClock]);
  function openTaskLog(jobId: number, back?: () => void) {
    const j = jobs.list.find((item) => item.id === jobId);
    if (!j) return;
    setCodeOffset(0);
    setQuery(draft());
    setSelection(Math.max(0, j.lines.length - 1));
    setMenu({
      id: ++serial.current,
      kind: 'taskLog',
      job: j.id,
      jobFollow: true,
      back,
    });
  }
  function runJob(command: string) {
    if (chat.planning) return planWarning();
    if (!command.trim()) {
      setValue((old) => prependDraft(old, '/bg '));
      return undefined;
    }
    const job = jobs.start(command);
    showFeedback(job ? '#' + job.id + ' · /tasks' : tr('最多 8 个并发任务', 'Limit of 8 running jobs'));
    return job;
  }

  const activeJob = menu?.kind === 'taskLog' ? jobs.list.find((j) => j.id === menu.job) : undefined;
  const taskLogInfo: {
    options: Choice[];
    description?: string;
    sourceText?: string;
    footerActions?: PanelAction[];
  } = (() => {
    if (menu?.kind !== 'taskLog') return {options: []};
    if (!activeJob) {
      return {
        options: [],
        description: tr('找不到该后台任务', 'Job unavailable'),
      };
    }
    const j = activeJob;
    const following = menu.jobFollow !== false;
    const evicted = Boolean(menu.jobAnchorEvicted);
    const quoteLine = (line: {id: number; text: string}, fromEnter = false) => {
      if (fromEnter && evicted) {
        showFeedback(
          tr(
            '原选中行已被日志缓冲覆盖，请重新选行或按 G 跟随最新',
            'Anchored line was evicted; select a line or press G to follow',
          ),
          'warning',
        );
        return;
      }
      serial.current++;
      setMenu(undefined);
      setFocus('draft');
      insertQuote(line.text);
    };
    const options: Choice[] = j.lines.length
      ? j.lines.map((line) => ({
          label: line.partial ? '…' + line.text : line.text,
          logLineId: line.id,
          action: () => quoteLine(line, false),
        }))
      : [{label: j.end ? tr('(无输出)', '(no output)') : tr('等待输出…', 'Waiting for output…')}];
    const url = j.log.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+/)?.[0];
    const statusParts = [
      '#' + j.id + ' ' + oneLine(j.command),
      j.status,
      evicted
        ? tr('旧日志已被覆盖 · 重新选行或按 G 跟随', 'Old lines evicted · reselect or press G')
        : !j.end
          ? following
            ? tr('● 跟随最新 · ↑ 暂停', '● Following · ↑ pause')
            : tr('Ⅱ 已暂停跟随 · G 恢复', 'Ⅱ Paused · G follow')
          : j.truncated
            ? tr('仅保留末尾 64 KiB', 'Tail 64 KiB only')
            : '',
    ].filter(Boolean);
    const footerActions: PanelAction[] = [
      {
        id: 'quote-line',
        keyLabel: 'Enter',
        label: tr('引用此行', 'Quote line'),
        shortLabel: tr('引用行', 'Line'),
        priority: 0,
        action: () => {
          if (evicted) {
            showFeedback(
              tr(
                '原选中行已被日志缓冲覆盖，请重新选行或按 G 跟随最新',
                'Anchored line was evicted; select a line or press G to follow',
              ),
              'warning',
            );
            return;
          }
          const idx = Math.max(0, Math.min(dialog.selection, j.lines.length - 1));
          const target = j.lines[idx];
          if (target) quoteLine(target, true);
        },
      },
      {
        id: 'quote-tail',
        key: 'q',
        label: tr('引用末尾', 'Quote tail'),
        shortLabel: tr('末尾', 'Tail'),
        priority: 0,
        action: () => {
          serial.current++;
          setMenu(undefined);
          setFocus('draft');
          insertQuote((j.log.trimEnd() || '…').slice(-4000));
        },
      },
      ...(url
        ? [
            {
              id: 'copy-url',
              key: 'u',
              label: tr('复制地址', 'Copy URL'),
              shortLabel: tr('地址', 'URL'),
              tone: 'brand' as const,
              priority: 1,
              action: () => copyText(url, () => showFeedback('✓ ' + url, 'success')),
            },
          ]
        : []),
      ...((!j.end && !following) || evicted
        ? [
            {
              id: 'follow',
              key: 'g',
              keyLabel: 'G',
              label: j.end ? tr('跳到末尾', 'Jump to end') : tr('恢复跟随', 'Follow'),
              shortLabel: j.end ? tr('末尾', 'End') : tr('跟随', 'Follow'),
              tone: 'brand' as const,
              priority: 1,
              action: () => {
                setMenu((old) =>
                  old?.id === menu.id
                    ? {...old, jobFollow: true, jobAnchorId: undefined, jobAnchorEvicted: false}
                    : old,
                );
                setSelection(Math.max(0, j.lines.length - 1));
              },
            },
          ]
        : []),
      j.end
        ? {
            id: 'restart',
            key: 'r',
            label: tr('重新运行', 'Restart'),
            shortLabel: tr('重启', 'Restart'),
            tone: 'brand' as const,
            priority: 0,
            action: () => {
              const next = runJob(j.command);
              if (next) openTaskLog(next.id, menu.back);
            },
          }
        : {
            id: 'stop',
            key: 'x',
            label: tr('停止进程组', 'Stop job'),
            shortLabel: tr('停止', 'Stop'),
            tone: 'warning' as const,
            priority: 0,
            action: () => jobs.stop(j.id),
          },
      ...(workspace
        ? [
            {
              id: 'split',
              key: 's',
              label: tr('分屏打开', 'Split'),
              shortLabel: tr('分屏', 'Split'),
              priority: 2,
              action: () =>
                void splitWorkspace(workspace, chat.options.cwd).catch((err) =>
                  showFeedback(errorText(err), 'warning'),
                ),
            },
          ]
        : []),
    ];
    return {
      options,
      description: statusParts.join(' · '),
      sourceText: j.log,
      footerActions,
    };
  })();

  const queueInfo: {
    options: Choice[];
    description?: string;
    footerActions?: PanelAction[];
  } = (() => {
    if (menu?.kind !== 'queue') return {options: []};
    const sessionId = state.state?.sessionId ?? '';
    const options: Choice[] = [];
    const localGroup = tr(`本地跟进 · ${localQueue.length} 条`, `Local follow-up · ${localQueue.length}`);
    for (let i = 0; i < localQueue.length; i++) {
      const p = localQueue[i]!;
      const text = oneLine(p.text) || p.files.map((f) => f.name).join(', ');
      options.push({
        queueItemId: p.id,
        group: localGroup,
        label: `${i + 1}  ${text}`,
        detail: p.files.length ? tr(`${p.files.length} 个附件`, `${p.files.length} files`) : undefined,
        keepOpen: true,
        inlineActions: [
          {
            id: 'edit',
            label: tr('编辑', 'Edit'),
            shortLabel: tr('编辑', 'Edit'),
            hitId: `queue:${sessionId}:${p.id}:edit`,
            action: () => {
              if (editPending(p.id)) {
                serial.current++;
                setMenu(undefined);
                setFocus('draft');
              }
            },
          },
          {
            id: 'up',
            label: tr('上移', 'Up'),
            shortLabel: tr('上移', 'Up'),
            disabled: i === 0,
            hitId: `queue:${sessionId}:${p.id}:up`,
            action: () => {
              movePending(p.id, -1);
            },
          },
          {
            id: 'down',
            label: tr('下移', 'Down'),
            shortLabel: tr('下移', 'Down'),
            disabled: i === localQueue.length - 1,
            hitId: `queue:${sessionId}:${p.id}:down`,
            action: () => {
              movePending(p.id, 1);
            },
          },
          {
            id: 'send',
            label: tr('立即发送', 'Send now'),
            shortLabel: tr('立即发', 'Send'),
            tone: 'brand',
            hitId: `queue:${sessionId}:${p.id}:send`,
            action: () => {
              sendPendingNow(p.id);
            },
          },
          {
            id: 'delete',
            label: tr('删除', 'Delete'),
            shortLabel: tr('删', 'Del'),
            tone: 'warning',
            hitId: `queue:${sessionId}:${p.id}:delete`,
            action: () => {
              deletePending(p.id);
            },
          },
        ],
      });
    }
    const piQueue = state.queue;
    const piLabels = [...(piQueue?.steering ?? []), ...(piQueue?.followUp ?? [])].map(userText);
    const piCount = Math.max(piLabels.length, state.queuedCount);
    if (piCount > 0) {
      const piGroup = tr(`Pi 已接收 · ${piCount} 条`, `Pi queue · ${piCount}`);
      for (let i = 0; i < piLabels.length; i++) {
        const text = piLabels[i]!;
        options.push({
          group: piGroup,
          label: oneLine(text) || tr('[图片]', '[image]'),
          detail:
            i < (piQueue?.steering.length ?? 0)
              ? tr('引导 · 引用', 'Steer · quote')
              : tr('跟进 · 引用', 'Follow-up · quote'),
          action: () => insertQuote(text),
        });
      }
      options.push(
        {
          group: piGroup,
          label: tr('撤回全部文字到草稿', 'Restore Pi text to draft'),
          detail: tr('仅文字/文本附件', 'Text & docs only'),
          action: () => void chat.clearQueue(true),
        },
        {
          group: piGroup,
          label: tr('取消全部 Pi 待发消息', 'Clear Pi queue'),
          tone: 'warning',
          action: () => void chat.clearQueue(false),
        },
      );
    }
    const hasDraft = Boolean(sessionEditor.value.text || files.length);
    const baseDescription = paused
      ? tr('本地队列已暂停 · 关闭后保持暂停', 'Local queue paused · stays paused on close')
      : localQueue.length > 0
        ? tr('整理中（已临时阻断派发）· 关闭后按条件继续', 'Organizing (dispatch paused) · resumes on close')
        : piCount > 0
          ? tr(
              'Pi 队列撤回仅恢复文字与文本附件，图片需重新添加',
              'Restore applies to Pi queue text and documents; attach images again',
            )
          : tr(
              '运行中按 Alt+Enter 排队跟进，Enter 实时引导',
              'Alt+Enter queues follow-ups while busy; Enter steers',
            );
    const description =
      localQueue.length > 0 && hasDraft
        ? baseDescription + tr(' · 输入框有草稿，清空后可编辑', ' · Clear draft to edit')
        : baseDescription;
    const footerActions: PanelAction[] = [
      ...(paused
        ? [
            {
              id: 'resume',
              key: 'p',
              label: tr('恢复队列（关闭后继续）', 'Resume queue'),
              shortLabel: tr('恢复队列', 'Resume'),
              tone: 'brand' as const,
              priority: 0,
              hitId: `queue:${sessionId}:resume`,
              action: () => setPaused(false),
            },
          ]
        : localQueue.length > 0
          ? [
              {
                id: 'pause',
                key: 'p',
                label: tr('暂停队列', 'Pause queue'),
                shortLabel: tr('暂停', 'Pause'),
                priority: 0,
                hitId: `queue:${sessionId}:pause`,
                action: () => setPaused(true),
              },
            ]
          : []),
      ...(localQueue.length > 0
        ? [
            {
              id: 'clear-local',
              key: 'x',
              label: tr('清空本地', 'Clear local'),
              shortLabel: tr('清空', 'Clear'),
              tone: 'warning' as const,
              priority: 1,
              hitId: `queue:${sessionId}:clear`,
              action: clearLocalQueue,
            },
          ]
        : []),
    ];
    return {options, description, footerActions};
  })();

  const choices = historySearch
    ? sessionChoices
    : menu?.kind === 'settings'
      ? settingsChoices
      : menu?.kind === 'queue'
        ? queueInfo.options
        : menu?.kind === 'taskLog'
          ? taskLogInfo.options
          : menu?.kind === 'tasks'
            ? jobs.list.map((j): Choice => {
                const lines = j.log.trimEnd().split('\n');
                const truncated = j.truncated || lines.length > 16;
                return {
                  jobId: j.id,
                  label: '#' + j.id + ' ' + oneLine(j.command),
                  detail: j.status + ' · ' + Math.floor(((j.end ?? Date.now()) - j.start) / 1000) + 's',
                  preview: [
                    j.status,
                    ...(truncated ? [tr('… 仅显示末尾日志', '… Log tail only')] : []),
                    ...lines.slice(-16),
                  ],
                  search: j.log,
                };
              })
            : (liveRows ?? menu?.options);
  function openKeys() {
    const keys = [
      ...(uiSettingsRef.current.keys ?? defaultKeys),
      ...(uiSettingsRef.current.controls ?? defaultControls),
    ];
    const keyLabel = (i: number) =>
      i < defaultKeys.length
        ? 'F' + (i + 3)
        : 'Ctrl+' + controlLetters[i - defaultKeys.length]!.toUpperCase();
    showOptions(
      'keys',
      [
        ...keys.map((key, i) => ({
          label: keyLabel(i),
          detail: shortcutNames[key],
          action: () => {
            setMenu({
              id: ++serial.current,
              kind: 'keys',
              description: keyLabel(i),
              back: () => {
                openKeys();
                setSelection(i);
              },
              options: Object.entries(shortcutNames).map(([id, label]) => ({
                label,
                detail:
                  id !== 'none' && keys.some((other, j) => j !== i && other === id)
                    ? tr('重复绑定 ', 'Also bound to ') +
                      keys.flatMap((k, j) => (k === id && j !== i ? [keyLabel(j)] : [])).join(', ')
                    : undefined,
                active: key === id,
                keepOpen: true,
                action: () => {
                  const next = keys.slice();
                  next[i] = id as Shortcut;
                  updateUiSettings({keys: next.slice(0, 8), controls: next.slice(8)});
                  openKeys();
                  setSelection(i);
                },
              })),
            });
            setSelection(0);
            setQuery(draft());
          },
        })),
        {
          label: tr('恢复默认快捷键', 'Restore defaults'),
          action: () => {
            updateUiSettings({keys: defaultKeys, controls: defaultControls});
            openKeys();
          },
        },
      ],
      tr('选择功能键或 Ctrl 组合键修改', 'Choose a function key or Ctrl shortcut.'),
    );
  }
  return {choices, runJob, jobs, openActionsMenu, openTaskLog, taskLogInfo, queueInfo};
}
