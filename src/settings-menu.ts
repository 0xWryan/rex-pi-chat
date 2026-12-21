import type {PeerPolicy} from './peer-listener.js';
import type {Chat} from './chat.js';
import {tr} from './locale.js';
import type {Choice} from './panels.js';
import type {UiSettings} from './settings.js';
import {THEME_PRESETS, type ThemePreset} from './theme.js';

type SettingsActions = {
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
      label: tr('Peer 窗口协作', 'Peer collaboration'),
      detail: actions.peerLabel,
      action: actions.openPeerSettings,
    },
    {
      group: tr('Pi 运行设置', 'Pi settings'),
      label: tr('自动压缩上下文', 'Auto-compact context'),
      detail: autoCompaction ? tr('开启', 'On') : tr('关闭', 'Off'),
      active: autoCompaction,
      keepOpen: true,
      action: () => { if (guardReady(tr('修改设置', 'Change settings'))) void chat.setAutoCompaction(!autoCompaction); },
    },
    {
      group: tr('Pi 运行设置', 'Pi settings'),
      label: tr('引导消息模式', 'Steering'),
      detail: steering === 'all' ? tr('全部', 'All') : tr('逐条', 'One at a time'),
      keepOpen: true,
      action: () => { if (guardReady(tr('修改设置', 'Change settings'))) void chat.setSteeringMode(steering === 'all' ? 'one-at-a-time' : 'all'); },
    },
    {
      group: tr('Pi 运行设置', 'Pi settings'),
      label: tr('跟进队列模式', 'Follow-up queue'),
      detail: followUp === 'all' ? tr('全部', 'All') : tr('逐条', 'One at a time'),
      keepOpen: true,
      action: () => { if (guardReady(tr('修改设置', 'Change settings'))) void chat.setFollowUpMode(followUp === 'all' ? 'one-at-a-time' : 'all'); },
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
        showFeedback(next ? tr('已开启失败自动重试', 'Retries enabled') : tr('已关闭失败自动重试', 'Retries disabled'));
      },
    },
    {
      group: tr('界面与通知偏好（本地持久化）', 'Local preferences'),
      label: tr('底部状态栏', 'Status bar'),
      detail: {minimal: tr('极简', 'Minimal'), default: tr('默认', 'Default'), detailed: tr('详细', 'Detailed')}[uiSettings.statusLine],
      keepOpen: true,
      action: () => updateUiSettings({statusLine: uiSettings.statusLine === 'default' ? 'detailed' : uiSettings.statusLine === 'detailed' ? 'minimal' : 'default'}),
    },
    {
      group: tr('界面与通知偏好（本地持久化）', 'Local preferences'),
      label: tr('界面主题色板', 'Theme'),
      detail: THEME_PRESETS.find(t => t.id === uiSettings.theme)?.label ?? uiSettings.theme,
      keepOpen: true,
      action: () => {
        const curIdx = THEME_PRESETS.findIndex(t => t.id === uiSettings.theme);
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
        showFeedback(next ? tr('已开启桌面通知', 'Notifications on') : tr('已关闭桌面通知', 'Notifications off'));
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
        showFeedback(next ? tr('已开启自动展开子代理面板', 'Auto-open enabled') : tr('已关闭自动展开子代理面板', 'Auto-open disabled'));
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
        showFeedback(next ? tr('已开启安全退出确认', 'Quit confirmation enabled') : tr('已关闭安全退出确认', 'Quit confirmation disabled'));
      },
    },
  ];
}

export const policyLabels: Record<PeerPolicy, string> = {
  confirm: tr('逐次确认', 'Ask every time'),
  off: tr('关闭监听', 'Disable listener'),
  auto: tr('自动接收', 'Auto-accept'),
};

function peerSettingsChoices(saved: PeerPolicy, save: (policy: PeerPolicy) => void, confirmAuto: () => void): Choice[] {
  return (['confirm', 'off', 'auto'] as const).map(policy => ({
    label: policyLabels[policy],
    active: policy === saved,
    detail: saved === policy ? tr('默认', 'Default') : undefined,
    action: policy === 'auto' ? confirmAuto : () => save(policy),
  }));
}

export function showPeerMenu(params: {
  intro: boolean;
  savedPolicy: PeerPolicy;
  invalid?: boolean;
  override?: PeerPolicy;
  failure?: string;
  name?: string;
  peerLabel: string;
  showOptions: (kind: 'peerPolicy', options: Choice[], description: string) => void;
  save: (policy: PeerPolicy) => void;
  rename: () => void;
}) {
  const {intro, savedPolicy, invalid, override, failure, name, peerLabel, showOptions, save, rename} = params;
  const back = () => showPeerMenu(params);
  const privacy = tr('本机其他窗口可看到名称和目录。接收任务或共享回复前逐次确认。', 'Peers see your name and folder. Tasks and replies need approval.');
  const details = () => showOptions('peerPolicy', [
    {label: tr('返回', 'Back'), action: back},
  ], tr('发现信息还包括分支、模型和状态。关闭监听后仍能主动发送。设置适用于此窗口和以后启动的窗口。', 'Peers see name, branch, model and status. You can still send when off.'));
  const confirmAuto = () => showOptions('peerPolicy', [
    {label: tr('取消', 'Cancel'), action: back},
    {label: tr('信任本机窗口并自动接收', 'Trust local peers and enable'), action: () => save('auto')},
  ], tr('允许本机窗口直接执行任务、引导和读取最近回复。此选择会保存。', 'Allow local peers to run tasks and read replies without asking?'));
  const options: Choice[] = intro && !invalid && name ? [
    {label: tr('保持开启，逐次确认', 'Keep on and ask each time'), action: () => save('confirm')},
    {label: policyLabels.off, action: () => save('off')},
  ] : peerSettingsChoices(savedPolicy, save, confirmAuto);
  options.push({label: tr('了解详情', 'Learn more'), action: details});
  if (!intro && name) options.push({
    label: tr('修改本窗口名称', 'Rename this window'), detail: '@' + name,
    action: rename,
  });
  const description = invalid ? tr(`协作设置读取失败。当前${peerLabel}，请选择新默认值。`, `Cannot read preferences. Current: ${peerLabel}. Choose a default.`)
    : failure ? failure
    : intro ? privacy
    : override ? tr(`启动参数指定${peerLabel}。下方修改以后启动的默认值。`, `CLI override: ${peerLabel}. Changes affect future windows.`)
    : tr(`本机窗口 · 当前${peerLabel}。更改应用于本窗口和新窗口。`, `Local peers · ${peerLabel}. Changes apply here and to new windows.`);
  showOptions('peerPolicy', options, description);
}
