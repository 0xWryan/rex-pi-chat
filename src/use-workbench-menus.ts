import {Jobs, type Job} from './jobs.js';
import {collaborationRows, agentRows, toolRows} from './workbench.js';
import {controlLetters, defaultControls, defaultKeys, shortcutNames, type Shortcut} from './shortcuts.js';
import {type PeerListener, type PeerPolicy} from './peer-listener.js';
import {languageChoices, settingsMenu, policyLabels} from './settings-menu.js';
import {tr} from './locale.js';
import {useEffect, useMemo, useRef, useState, type RefObject} from 'react';
import {MENU_NAMES, type MenuKind} from './app-helpers.js';
import {tools as attachmentTools} from './attachments.js';
import {draft, prependDraft} from './editor.js';
import {type Choice} from './panels.js';
import {type Session} from './sessions.js';
import {type UiSettings} from './settings.js';
import {notifyTerminal} from './terminal.js';
import {errorText, oneLine} from './text.js';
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
  pickWorkspace: () => void;
  ctxGauge: ReturnType<typeof contextGauge>;
  listenStatus: ReturnType<PeerListener['snapshot']>['status'];
  policy: PeerPolicy;
  hasActiveTool: boolean;
  tab: number;
  collabRun?: SubagentRun;
  collabRuns: SubagentRun[];
  manageAttachments: () => void;
  pickAttachment: (source: 'clipboard') => void;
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
    guardReady,
    showFeedback,
  } = context;
  const {files, setValue} = sessionEditor;
  const {layout} = viewport;
  const {menu, showOptions, setQuery, setMenu, serial, setSelection} = dialog;
  const {
    activeSession,
    sessions,
    sessionChoices,
    historySearch,
    changeArchive,
    pickWorkspace,
    ctxGauge,
    listenStatus,
    policy,
    hasActiveTool,
    tab,
    collabRun,
    collabRuns,
    manageAttachments,
    pickAttachment,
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
  const sessionActions = menu?.kind === 'actions' && !menu.options;
  function actionChoices() {
    const options: Choice[] = [
      {label: tr('新建会话', 'New session'), detail: 'Ctrl+N', action: newSession},
      {label: tr('搜索会话', 'Search sessions'), detail: 'Ctrl+R', action: () => openMenu('sessions')},
      {label: MENU_NAMES.inspect, detail: '/inspect', action: () => openMenu('inspect')},
      {label: tr('重命名', 'Rename'), action: () => openMenu('rename')},
      {label: tr('分叉会话', 'Fork session'), action: () => openMenu('fork')},
    ];
    if (activeSession && state.sessions.some((s) => s.id === activeSession.id)) {
      if (!activeSession.archived)
        options.push({
          label: activeSession.pinned ? tr('取消置顶', 'Unpin') : tr('置顶当前会话', 'Pin session'),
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
        label: activeSession.archived ? tr('取消归档', 'Restore') : tr('归档当前会话', 'Archive session'),
        action: () => void changeArchive(activeSession.id, !activeSession.archived),
      });
    }
    options.push({label: tr('已归档', 'Archived'), action: () => openMenu('archive')});
    for (const option of options) option.group = tr('会话', 'Session');
    if (workspace)
      options.push({
        group: tr('工作区', 'Workspace'),
        label: tr('切换 Rex 工作区', 'Switch Rex workspace'),
        detail: '⌘K',
        action: pickWorkspace,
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
    const fileAction =
      attachmentTools.disk || attachmentTools.clipboard
        ? tr('添加文件', 'Add file')
        : tr('引用项目路径', 'Reference path');
    options.push({
      group: tr('工作区', 'Workspace'),
      label: files.length ? tr('管理文件', 'Manage files') : fileAction,
      detail: 'Ctrl+G',
      action: manageAttachments,
    });
    if (attachmentTools.clipboard)
      options.push({
        group: tr('工作区', 'Workspace'),
        label: tr('粘贴图片', 'Paste image'),
        detail: 'Ctrl+V',
        action: () => void pickAttachment('clipboard'),
      });
    options.push(
      {
        group: tr('协作', 'Collaboration'),
        label: tr('协作中心', 'Collaboration'),
        detail: '/collab',
        action: () => openMenu('collab'),
      },
      {
        group: tr('协作', 'Collaboration'),
        label: tr('管理窗口', 'Manage windows'),
        detail: '/window',
        action: () => openMenu('peers'),
      },
      {
        group: tr('工具', 'Tools'),
        label: tr('工具记录', 'Tool log'),
        detail: '/tools',
        action: () => openMenu('tools'),
      },
      {
        group: tr('工具', 'Tools'),
        label: tr('输入历史', 'Prompt history'),
        detail: '/history',
        action: () => openMenu('history'),
      },
      {
        group: tr('工具', 'Tools'),
        label: tr('命令面板', 'Commands'),
        detail: 'Ctrl+K',
        action: () => openMenu('commands'),
      },
      {
        group: tr('工具', 'Tools'),
        label: tr('快捷键', 'Shortcuts'),
        detail: 'F1',
        action: () => openMenu('help'),
      },
    );
    return options;
  }

  const [toolClock, setToolClock] = useState(Date.now);
  const workbenchRows = useMemo(() => {
    if (menu?.kind === 'collab') {
      if (menu.collabRunId) return collabRun ? agentRows(collabRun) : [];
      return collaborationRows(collabRuns);
    }
    if (menu?.kind === 'tools') return toolRows(items, tab, toolClock);
    return undefined;
  }, [menu, items, tab, collabRun, collabRuns, toolClock]);
  const liveRows = sessionActions ? actionChoices() : workbenchRows;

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
  function jobActions(j: Job) {
    const log = j.log.trimEnd() || '…';
    const url = log.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+/)?.[0];
    const options: Choice[] = [
      {
        label: tr('查看日志', 'View log'),
        action: () => {
          setQuery(draft());
          setSelection(0);
          setMenu({
            id: ++serial.current,
            kind: 'taskLog',
            job: j.id,
            description: oneLine(j.command),
            back: () => jobActions(j),
          });
        },
      },
      {label: tr('引用末尾日志', 'Quote recent logs'), action: () => insertQuote(log.slice(-4000))},
      ...(url ? [{label: url, action: () => copyText(url, () => showFeedback('✓ ' + url))}] : []),
      ...(workspace
        ? [
            {
              label: tr('在 Rex 分屏打开工作目录', 'Split workspace'),
              action: () =>
                splitWorkspace(workspace, chat.options.cwd).catch((err) =>
                  showFeedback(errorText(err), 'warning'),
                ),
            },
          ]
        : []),
      j.end
        ? {label: tr('重新运行', 'Restart'), action: () => runJob(j.command)}
        : {label: tr('停止进程组', 'Stop process group'), action: () => jobs.stop(j.id)},
    ];
    showOptions('actions', options, '#' + j.id + ' ' + j.command);
  }
  function runJob(command: string) {
    if (chat.planning) return planWarning();
    if (!command.trim()) return setValue((old) => prependDraft(old, '/bg '));
    const job = jobs.start(command);
    showFeedback(job ? '#' + job.id + ' · /tasks' : tr('最多 8 个并发任务', 'Limit of 8 running jobs'));
  }

  const choices = historySearch
    ? sessionChoices
    : menu?.kind === 'settings'
      ? settingsChoices
      : menu?.kind === 'taskLog'
        ? (jobs.list
            .find((j) => j.id === menu.job)
            ?.log.trimEnd()
            .split('\n')
            .map(
              (label): Choice => ({
                label,
                action: () => {
                  setMenu(undefined);
                  insertQuote(label);
                },
              }),
            ) ?? [])
        : menu?.kind === 'tasks'
          ? jobs.list.map((j): Choice => {
              const lines = j.log.trimEnd().split('\n');
              const truncated = j.truncated || lines.length > 16;
              return {
                label: '#' + j.id + ' ' + oneLine(j.command),
                detail: j.status + ' · ' + Math.floor(((j.end ?? Date.now()) - j.start) / 1000) + 's',
                preview: [
                  j.status,
                  ...(truncated ? [tr('… 仅显示末尾日志', '… Log tail only')] : []),
                  ...lines.slice(-16),
                ],
                search: j.log,
                action: () => jobActions(j),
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
  return {choices, runJob, jobs};
}
