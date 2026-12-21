import type {Choice} from './panels.js';
import type {Session} from './sessions.js';
import type {SubagentRun, SubagentAgent} from './subagents.js';
import type {PeerInfo} from './peer-bus.js';
import {toolArguments, type Item, type ToolItem} from './transcript.js';
import {cleanText, formatDuration, oneLine, redactError, relativeTime} from './text.js';
import {tr} from './locale.js';

export const sessionTabs = [
  tr('最近', 'Recent'),
  tr('置顶', 'Pinned'),
  tr('分叉', 'Forks'),
  tr('归档', 'Archived'),
];
export const diffTabs = ['All', 'Unstaged', 'Staged', 'Untracked'];
export const diffLabels = [
  tr('全部', 'All'),
  tr('未暂存', 'Unstaged'),
  tr('已暂存', 'Staged'),
  tr('未跟踪', 'Untracked'),
];
export const toolTabs = [
  tr('全部', 'All'),
  tr('运行中', 'Active'),
  tr('失败', 'Failed'),
  tr('已完成', 'Done'),
];

export function tabs(labels: string[], active: number, width: number) {
  const full = labels.map((l, i) => (i === active ? '[' + l + ']' : l)).join(' · ');
  return 'Tab  ' + (width >= 55 ? full : active + 1 + '/' + labels.length + '  ' + labels[active]);
}

export function sessionRows(
  sessions: Session[],
  current: string | undefined,
  tab: number,
  choose: (s: Session) => void,
): Choice[] {
  const byPath = new Map(sessions.map((s) => [s.path, s.title]));
  const list = sessions.filter((s) =>
    tab === 3 ? s.archived : !s.archived && (tab === 1 ? s.pinned : tab === 2 ? s.parent : true),
  );
  const rank = (s: Session) => (tab === 3 ? 0 : s.id === current ? 0 : s.pinned ? 1 : 2);
  return list
    .sort((a, b) => rank(a) - rank(b))
    .map((s) => {
      const here = s.id === current;
      const date = relativeTime(s.modified);
      const title = s.title;
      const parent = s.parent && byPath.get(s.parent);
      const meta = [s.pinned ? '★' : '', s.parent ? '⑂' : '', date].filter(Boolean).join(' ');
      return {
        session: s,
        label: title,
        detail: meta,
        active: here,
        search: [s.preview, parent, s.id].join(' '),
        group:
          tab === 3
            ? sessionTabs[3]
            : here
              ? tr('当前会话', 'Current')
              : tab === 0 && s.pinned
                ? sessionTabs[1]
                : sessionTabs[tab],
        preview: [
          title,
          meta + (s.messages === undefined ? '' : ' · ' + s.messages + tr(' 条消息', ' messages')),
          ...(s.parent ? [tr('分叉自 ', 'From ') + (parent || s.parent.split('/').pop())] : []),
          s.archived
            ? tr('Enter 恢复归档', 'Enter to restore')
            : here
              ? tr('正在查看', 'Current session')
              : tr('Enter 切换', 'Enter to switch'),
          '',
          oneLine(s.preview || tr('暂无预览', 'No preview')),
        ],
        action: () => choose(s),
      };
    });
}

const statusLabels = {
  waiting: tr('等待', 'Waiting'),
  pending: tr('排队', 'Queued'),
  running: tr('运行中', 'Running'),
  done: tr('完成', 'Done'),
  failed: tr('失败', 'Failed'),
  stopped: tr('停止', 'Stopped'),
  incomplete: tr('未完成', 'Incomplete'),
  delivered: tr('已投递', 'Delivered'),
};
function elapsed(ms?: number) {
  return ms === undefined ? '' : ' · ' + formatDuration(ms);
}
export function toolDetail(t: ToolItem, now = Date.now()) {
  const args = toolArguments(t.args);
  const output = cleanText(t.output.trimEnd());
  const active = t.status === 'running' || t.status === 'waiting';
  const duration = t.duration ?? (active && t.startedAt ? Math.max(0, now - t.startedAt) : undefined);
  return [
    t.name + ' · ' + statusLabels[t.status] + elapsed(duration),
    redactError(cleanText(args.detail || args.summary || '')),
    '',
    t.status === 'failed' ? tr('错误详情', 'Error details') : tr('执行结果', 'Result'),
    redactError(output || '—'),
  ]
    .join('\n')
    .split('\n');
}
export function toolRows(items: Item[], tab: number, now = Date.now()): Choice[] {
  const rows: Choice[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const t = items[i];
    if (t?.kind !== 'tool') continue;
    const active = t.status === 'running' || t.status === 'waiting';
    if ((tab === 1 && !active) || (tab === 2 && t.status !== 'failed') || (tab === 3 && t.status !== 'done'))
      continue;
    const summary = redactError(oneLine(toolArguments(t.args).summary || ''));
    const failed = t.status === 'failed';
    const timing = elapsed(
      t.duration ?? (active && t.startedAt ? Math.max(0, now - t.startedAt) : undefined),
    );
    const title = oneLine(t.name) + (summary ? '  ' + summary : '');
    rows.push({
      label: title,
      detail: statusLabels[t.status] + timing,
      tone: failed ? 'error' : active ? 'accent' : undefined,
      search: t.status,
      preview: [
        statusLabels[t.status] + timing,
        title,
        '',
        ...redactError(cleanText(t.output.slice(0, 1600)))
          .split('\n')
          .slice(0, 16),
      ],
      toolItem: t,
    });
  }
  return rows;
}

export function activityRows(
  runs: SubagentRun[],
  peers: readonly PeerInfo[],
  inspect: (a: SubagentAgent) => void,
  openPeer: (p: PeerInfo) => void,
): Choice[] {
  const rows: Choice[] = [];
  for (const run of [...runs].reverse()) {
    for (const a of run.agents) {
      const state = statusLabels[a.status] + elapsed(a.durationMs);
      const task = redactError(oneLine(a.task));
      rows.push({
        group: tr('会话任务', 'Session tasks'),
        label: a.name + ' · ' + task,
        detail: state,
        tone: a.status === 'failed' ? 'error' : a.status === 'running' ? 'accent' : undefined,
        search: a.status,
        preview: [
          a.name + ' · ' + state,
          run.title,
          task,
          a.model || '',
          ...a.activities.slice(-3).map((act) => redactError(oneLine(act.label))),
          oneLine(redactError(a.error || a.output)).slice(-600),
        ],
        action: () => inspect(a),
      });
    }
  }
  const priority = (row: Choice) => (row.search === 'running' || row.search === 'pending' ? 0 : 1);
  rows.sort((a, b) => priority(a) - priority(b));
  for (const p of peers)
    rows.push({
      group: tr('在线窗口', 'Live windows'),
      label: '@' + p.name,
      detail: p.phase,
      search: [p.cwd, p.branch, p.model].join(' '),
      preview: [
        '@' + p.name + ' · ' + p.phase,
        oneLine(p.title || ''),
        p.cwd,
        p.branch || '',
        p.model || '',
        tr('Enter 查看可用操作', 'Enter for actions'),
      ],
      action: () => openPeer(p),
    });
  return rows;
}
export function promptRows(history: readonly string[], insert: (text: string) => void): Choice[] {
  return Array.from(new Set([...history].reverse()))
    .filter(Boolean)
    .map((text) => ({
      label: oneLine(text),
      preview: text.split('\n').slice(0, 24),
      action: () => insert(text),
    }));
}
