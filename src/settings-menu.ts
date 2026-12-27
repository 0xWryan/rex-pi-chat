import type {PeerPolicy, PeerScope} from './peer-listener.js';
import type {Chat} from './chat.js';
import {readLanguage, saveLanguage, tr, type LanguagePreference} from './locale.js';
import type {Choice} from './panels.js';
import type {UiSettings} from './settings.js';
import {THEME_PRESETS, type ThemePreset} from './theme.js';

type SettingsActions = {
  openKeys: () => void;
  openLanguage: () => void;
  peerLabel: string;
  openPeerSettings: () => void;
  guardReady: (action: string) => boolean;
  updateUiSettings: (patch: Partial<UiSettings>) => void;
  selectThemePreset: (preset: ThemePreset) => void;
  showFeedback: (message: string) => void;
};

export function settingsMenu(chat: Chat, uiSettings: UiSettings, actions: SettingsActions): Choice[] {
  const {guardReady, updateUiSettings, selectThemePreset, showFeedback} = actions;
  const s = chat.snapshot().state;
  const autoCompaction = Boolean(s?.autoCompactionEnabled);
  const steering = s?.steeringMode ?? 'all';
  const followUp = s?.followUpMode ?? 'all';
  return [
    {
      group: tr('本机窗口', 'Local windows'),
      label: tr('窗口协作', 'Window collaboration'),
      detail: actions.peerLabel,
      action: actions.openPeerSettings,
    },
    {
      group: tr('界面与语言', 'Interface'),
      label: tr('界面语言', 'Interface language'),
      detail: languageNames[readLanguage()],
      action: actions.openLanguage,
    },
    {
      group: tr('界面与语言', 'Interface'),
      label: tr('自定义快捷键', 'Function keys'),
      detail: 'F3–F10',
      action: actions.openKeys,
    },
    {
      group: tr('Pi 运行设置', 'Pi settings'),
      label: tr('自动压缩上下文', 'Auto-compact context'),
      detail: autoCompaction ? tr('开启', 'On') : tr('关闭', 'Off'),
      active: autoCompaction,
      keepOpen: true,
      action: () => {
        if (guardReady(tr('修改设置', 'Change settings'))) void chat.setAutoCompaction(!autoCompaction);
      },
    },
    {
      group: tr('Pi 运行设置', 'Pi settings'),
      label: tr('引导消息模式', 'Steering'),
      detail: steering === 'all' ? tr('全部', 'All') : tr('逐条', 'One at a time'),
      keepOpen: true,
      action: () => {
        if (guardReady(tr('修改设置', 'Change settings')))
          void chat.setSteeringMode(steering === 'all' ? 'one-at-a-time' : 'all');
      },
    },
    {
      group: tr('Pi 运行设置', 'Pi settings'),
      label: tr('跟进队列模式', 'Follow-up queue'),
      detail: followUp === 'all' ? tr('全部', 'All') : tr('逐条', 'One at a time'),
      keepOpen: true,
      action: () => {
        if (guardReady(tr('修改设置', 'Change settings')))
          void chat.setFollowUpMode(followUp === 'all' ? 'one-at-a-time' : 'all');
      },
    },
    {
      group: tr('Pi 运行设置', 'Pi settings'),
      label: tr('失败自动重试', 'Retry on error'),
      detail: uiSettings.autoRetry ? tr('开启', 'On') : tr('关闭', 'Off'),
      active: uiSettings.autoRetry,
      keepOpen: true,
      action: () => {
        if (!guardReady(tr('修改设置', 'Change settings'))) return;
        const next = !uiSettings.autoRetry;
        updateUiSettings({autoRetry: next});
        void chat.setAutoRetry(next);
        showFeedback(
          next ? tr('已开启失败自动重试', 'Retries enabled') : tr('已关闭失败自动重试', 'Retries disabled'),
        );
      },
    },
    {
      group: tr('界面与通知偏好（本地持久化）', 'Local preferences'),
      label: tr('底部状态栏', 'Status bar'),
      detail: {
        minimal: tr('极简', 'Minimal'),
        default: tr('默认', 'Default'),
        detailed: tr('详细', 'Detailed'),
      }[uiSettings.statusLine],
      keepOpen: true,
      action: () =>
        updateUiSettings({
          statusLine:
            uiSettings.statusLine === 'default'
              ? 'detailed'
              : uiSettings.statusLine === 'detailed'
                ? 'minimal'
                : 'default',
        }),
    },
    {
      group: tr('界面与通知偏好（本地持久化）', 'Local preferences'),
      label: tr('界面主题色板', 'Theme'),
      detail: THEME_PRESETS.find((t) => t.id === uiSettings.theme)?.label ?? uiSettings.theme,
      keepOpen: true,
      action: () => {
        const curIdx = THEME_PRESETS.findIndex((t) => t.id === uiSettings.theme);
        const nextPreset = THEME_PRESETS[(curIdx + 1) % THEME_PRESETS.length]!;
        selectThemePreset(nextPreset.id);
      },
    },
    {
      group: tr('界面与通知偏好（本地持久化）', 'Local preferences'),
      label: tr('长任务完成与确认桌面通知', 'Desktop notifications'),
      detail: uiSettings.notifications ? tr('开启', 'On') : tr('关闭', 'Off'),
      active: uiSettings.notifications,
      keepOpen: true,
      action: () => {
        const next = !uiSettings.notifications;
        updateUiSettings({notifications: next});
        showFeedback(
          next ? tr('已开启桌面通知', 'Notifications on') : tr('已关闭桌面通知', 'Notifications off'),
        );
      },
    },
    {
      group: tr('界面与通知偏好（本地持久化）', 'Local preferences'),
      label: tr('多子代理启动时自动展开面板', 'Auto-open agent panel'),
      detail: uiSettings.autoOpenSubagents ? tr('开启', 'On') : tr('关闭', 'Off'),
      active: uiSettings.autoOpenSubagents,
      keepOpen: true,
      action: () => {
        const next = !uiSettings.autoOpenSubagents;
        updateUiSettings({autoOpenSubagents: next});
        showFeedback(
          next
            ? tr('已开启自动展开子代理面板', 'Auto-open enabled')
            : tr('已关闭自动展开子代理面板', 'Auto-open disabled'),
        );
      },
    },
    {
      group: tr('界面与通知偏好（本地持久化）', 'Local preferences'),
      label: tr('有任务或草稿时确认退出', 'Confirm before quitting with work or drafts'),
      detail: uiSettings.confirmQuitBusy ? tr('开启', 'On') : tr('关闭', 'Off'),
      active: uiSettings.confirmQuitBusy,
      keepOpen: true,
      action: () => {
        const next = !uiSettings.confirmQuitBusy;
        updateUiSettings({confirmQuitBusy: next});
        showFeedback(
          next
            ? tr('已开启安全退出确认', 'Quit confirmation enabled')
            : tr('已关闭安全退出确认', 'Quit confirmation disabled'),
        );
      },
    },
  ];
}

export const policyLabels: Record<PeerPolicy, string> = {
  confirm: tr('逐次确认', 'Ask every time'),
  off: tr('关闭监听', 'Disable listener'),
  auto: tr('自动接收', 'Auto-accept'),
};

type PeerMenu = {
  intro: boolean;
  current: PeerPolicy;
  savedPolicy?: PeerPolicy;
  invalid?: boolean;
  override?: PeerPolicy;
  temporary?: boolean;
  failure?: string;
  name?: string;
  showOptions: (kind: 'peerPolicy', options: Choice[], description: string) => void;
  save: (policy: PeerPolicy, scope: PeerScope) => void;
  rename: () => void;
};

export function showPeerMenu(params: PeerMenu) {
  const {
    intro,
    current,
    savedPolicy,
    invalid,
    override,
    temporary,
    failure,
    name,
    showOptions,
    save,
    rename,
  } = params;
  const back = () => showPeerMenu(params);
  const details = () =>
    showOptions(
      'peerPolicy',
      [{label: tr('返回', 'Back'), action: back}],
      tr(
        '本机窗口可见名称、目录、分支、模型与状态。关闭监听仍可发送任务。',
        'Windows share name, folder, branch, model and status. You can still send when off.',
      ),
    );
  const confirmAuto = (scope: PeerScope) =>
    showOptions(
      'peerPolicy',
      [
        {label: tr('取消', 'Cancel'), action: back},
        {
          label:
            scope === 'default'
              ? tr('信任本机窗口并设为默认', 'Trust local windows by default')
              : tr('仅本窗口信任本机窗口', 'Trust local windows this window'),
          action: () => save('auto', scope),
        },
      ],
      scope === 'default'
        ? tr(
            '为所有项目保存自动接收？本机窗口可直接执行任务、引导和读取最近回复。',
            'Save for all projects? Local windows can run tasks, steer and read replies without asking.',
          )
        : tr(
            '允许本机窗口在本窗口直接执行任务、引导和读取最近回复？',
            'Let local windows run tasks, steer and read replies in this window without asking?',
          ),
    );
  const more = {label: tr('了解详情', 'Learn more'), action: details};
  if (intro && !invalid && !savedPolicy) {
    showOptions(
      'peerPolicy',
      [
        {
          label: tr('开启协作，逐次确认', 'Enable and ask each time'),
          action: () => save('confirm', 'default'),
        },
        {label: tr('保持关闭', 'Stay off'), action: () => save('off', 'default')},
        more,
      ],
      tr(
        '开启后本机窗口可见名称和目录。接收任务和共享回复需确认。Esc 暂不开启。',
        'Share name and folder with local windows? Approve tasks and replies individually. Esc stays off.',
      ),
    );
    return;
  }

  const saved = invalid ? undefined : savedPolicy;
  const options: Choice[] = [];
  const addDefault = (policy: PeerPolicy) =>
    options.push({
      label: policy === 'auto' ? tr('自动接收 · 设为默认', 'Auto-accept by default') : policyLabels[policy],
      active: saved === policy,
      detail: saved === policy ? tr('默认', 'Default') : undefined,
      action: policy === 'auto' ? () => confirmAuto('default') : () => save(policy, 'default'),
    });
  addDefault('confirm');
  addDefault('off');
  if (!override)
    options.push({
      label: tr('自动接收 · 仅本窗口', 'Auto-accept this window'),
      action: () => confirmAuto('window'),
    });
  addDefault('auto');
  if (!override && saved && (current !== saved || temporary || failure))
    options.push({
      label: tr('应用最新默认策略', 'Apply saved default'),
      detail: policyLabels[saved],
      action: saved === 'auto' ? () => confirmAuto('sync') : () => save(saved, 'sync'),
    });
  if (!override && temporary && !saved)
    options.push({
      label: tr('关闭本窗口监听', 'Stop listening this window'),
      action: () => save('off', 'window'),
    });
  options.push(more);
  if (name)
    options.push({label: tr('修改本窗口名称', 'Rename this window'), detail: '@' + name, action: rename});

  const source = override
    ? tr('启动参数', 'CLI')
    : temporary
      ? tr('仅本窗口', 'This window')
      : tr('当前窗口', 'Current');
  const stored = invalid ? tr('配置无效', 'Invalid') : saved ? policyLabels[saved] : tr('未设置', 'Unset');
  const summary = tr(
    `${source}：${policyLabels[current]} · 默认：${stored}`,
    `${source}: ${policyLabels[current]} · Default: ${stored}`,
  );
  const note = override
    ? tr('仅修改新窗口的默认值', 'Only future launches change')
    : saved && saved !== current
      ? tr('当前窗口与默认值不同', 'Window differs from default')
      : tr('默认值适用于所有项目', 'Default applies across projects');
  showOptions('peerPolicy', options, failure || summary + ' · ' + note);
}

const languageNames = {auto: tr('跟随系统', 'System default'), 'zh-CN': '简体中文', en: 'English'};

export function languageChoices(feedback: (message: string) => void): Choice[] {
  const saved = readLanguage();
  return (['auto', 'zh-CN', 'en'] as LanguagePreference[]).map((value) => ({
    label: languageNames[value],
    active: saved === value,
    action: () => {
      try {
        saveLanguage(value);
        feedback(
          tr(
            '语言已保存，重启后生效。启动参数和环境变量优先。',
            'Restart to apply. CLI and environment overrides take priority.',
          ),
        );
      } catch {
        feedback(
          tr('语言保存失败，请检查配置目录权限', 'Cannot save language. Check directory permissions.'),
        );
      }
    },
  }));
}
