import {tr} from './locale.js';
import type {MenuKind} from './app-helpers.js';
import type {SlashItem} from './panels.js';

export const commandGroups = {
  common: tr('常用操作', 'Essentials'),
  sessions: tr('会话与工作流', 'Sessions and workflows'),
  workspace: tr('Git 与工作区', 'Git and workspace'),
  agents: tr('多 Agent 协作', 'Agents and windows'),
  settings: tr('设置与诊断', 'Settings and diagnostics'),
  extensions: tr('Pi 扩展与技能', 'Extensions and skills'),
};

type Entry = {
  command: string;
  group: keyof typeof commandGroups;
  zh: string;
  en: string;
  menu?: MenuKind;
  shortcut?: string;
  alias?: string;
  busy?: boolean;
  badge?: string;
  hidden?: boolean;
};

const registry: Entry[] = [
  {
    command: '/new',
    group: 'common',
    zh: '新建空白会话 (/clear)',
    en: 'New session (/clear)',
    shortcut: 'Ctrl+N',
  },
  {
    command: '/clear',
    group: 'common',
    zh: '清空并新建空白会话 (/new 别名)',
    en: 'Start a clean session (/new)',
    alias: '/new',
  },
  {
    command: '/clone',
    group: 'sessions',
    zh: '完整克隆当前会话开平行分支',
    en: 'Clone this session into a parallel branch',
  },
  {
    command: '/reload',
    group: 'settings',
    zh: '重载 Pi 扩展、Skills 与规则配置',
    en: 'Reload Pi extensions, skills and project rules',
  },
  {
    command: '/archive',
    group: 'sessions',
    zh: '查看并恢复已归档会话',
    en: 'Browse and restore archived sessions',
    menu: 'archive',
    busy: true,
  },
  {
    command: '/context',
    group: 'settings',
    zh: 'Context window 与占比拆解',
    en: 'Inspect context usage',
    menu: 'context',
    busy: true,
  },
  {
    command: '/dashboard',
    group: 'sessions',
    zh: '多会话总览与预览面板',
    en: 'Browse all sessions',
    menu: 'dashboard',
    alias: '/resume',
    busy: true,
  },
  {
    command: '/resume',
    group: 'common',
    zh: '切换或搜索历史会话',
    en: 'Resume a previous session',
    menu: 'sessions',
    shortcut: 'Ctrl+R',
    busy: true,
  },
  {
    command: '/rewind',
    group: 'sessions',
    zh: '从历史提问创建分支，不回滚文件 (Esc Esc)',
    en: 'Branch from a prompt without reverting files (Esc Esc)',
    menu: 'rewind',
    shortcut: 'Esc Esc',
  },
  {
    command: '/model',
    group: 'common',
    zh: '切换模型 (/model 关键词直切)',
    en: 'Choose a model or use /model keyword',
    shortcut: 'Ctrl+L',
  },
  {
    command: '/thinking',
    group: 'sessions',
    zh: '调整推理思考强度',
    en: 'Change reasoning effort',
    menu: 'levels',
    shortcut: 'Ctrl+T',
  },
  {
    command: '/branch',
    group: 'workspace',
    zh: '切换本地 Git 分支',
    en: 'Switch local Git branch',
    menu: 'branches',
  },
  {
    command: '/worktree',
    group: 'workspace',
    zh: '查看或新建隔离 Git Worktree',
    en: 'Browse or create Git worktrees',
    menu: 'worktree',
    busy: true,
  },
  {command: '/compact', group: 'sessions', zh: '压缩上下文', en: 'Compact context'},
  {
    command: '/fork',
    group: 'sessions',
    zh: '从历史提问创建分支 (/rewind 别名)',
    en: 'Branch from a prompt (/rewind)',
    menu: 'fork',
    alias: '/rewind',
  },
  {
    command: '/tree',
    group: 'sessions',
    zh: '查看并切换会话分支树',
    en: 'Switch branches in the session tree',
    menu: 'tree',
    busy: true,
  },
  {
    command: '/outline',
    group: 'sessions',
    zh: '查看当前会话提问目录并快速跳转',
    en: 'Jump to a question',
    menu: 'outline',
    busy: true,
  },
  {
    command: '/queue',
    group: 'common',
    zh: '编辑待发跟进',
    en: 'Manage queued follow-ups',
    menu: 'queue',
    busy: true,
  },
  {
    command: '/bg',
    group: 'workspace',
    zh: '后台执行 Shell 命令',
    en: 'Run a background shell command',
    busy: true,
  },
  {command: '/tasks', group: 'workspace', zh: '查看后台任务与日志', en: 'Manage background jobs', busy: true},
  {
    command: '/plan',
    group: 'sessions',
    zh: '只读规划与分步执行 (/plan 需求 · review 审阅 · resume 续跑 · cancel 清除)',
    en: 'Plan and run steps (/plan goal · review · resume · cancel)',
  },
  {
    command: '/theme',
    group: 'settings',
    zh: '切换界面主题色板 (default/grok/tokyo/paper)',
    en: 'Switch color theme',
    busy: true,
  },
  {
    command: '/todos',
    group: 'sessions',
    zh: '展开或收起当前任务进度清单',
    en: 'Show or hide task progress',
    busy: true,
  },
  {
    command: '/settings',
    group: 'common',
    zh: '开关运行设置与通知偏好',
    en: 'Change runtime and notification settings',
    menu: 'settings',
    shortcut: 'F2',
    busy: true,
  },
  {
    command: '/inspect',
    group: 'settings',
    zh: '环境与扩展，查看 MCP、Skills、扩展、Agents 和项目规则',
    en: 'Environment & extensions: MCP, skills, extensions, agents and rules',
    menu: 'inspect',
    busy: true,
  },
  {command: '/name', group: 'sessions', zh: '重命名当前会话 (/name 标题)', en: 'Rename session'},
  {
    command: '/side-question',
    group: 'workspace',
    zh: '临时追问 · 独立上下文',
    en: 'Side question · independent context',
    busy: true,
  },
  {command: '/diff', group: 'workspace', zh: '双栏审阅工作区 Git 变更', en: 'Review Git changes', busy: true},
  {
    command: '/code-review',
    group: 'workspace',
    zh: '代码审查 · 独立 Pi 模型',
    en: 'Code review · independent Pi model',
    busy: true,
  },
  {
    command: '/files',
    group: 'workspace',
    zh: '按目录浏览并引用项目文件或目录',
    en: 'Reference project files or directories',
    busy: true,
  },
  {command: '/status', group: 'workspace', zh: '查看 Git 工作区状态', en: 'Show Git status', busy: true},
  {command: '/copy', group: 'sessions', zh: '复制最近一条 AI 回复', en: 'Copy the latest reply', busy: true},
  {command: '/export', group: 'sessions', zh: '导出当前会话为 HTML', en: 'Export session as HTML'},
  {
    command: '/expand',
    group: 'sessions',
    zh: '展开或折叠全部工具与思考',
    en: 'Toggle tools and reasoning',
    shortcut: 'Ctrl+O',
    busy: true,
  },
  {
    command: '/edit',
    group: 'sessions',
    zh: '在 $EDITOR 中编辑当前草稿 (Ctrl+X)',
    en: 'Edit the draft in $EDITOR (Ctrl+X)',
    shortcut: 'Ctrl+X',
    busy: true,
  },
  {
    command: '/collab',
    group: 'agents',
    zh: '协作中心，查看任务进度和结果',
    en: 'Collaboration, task progress and results',
    menu: 'collab',
    busy: true,
  },
  {
    command: '/tools',
    group: 'agents',
    zh: '查看工具耗时、输出和失败详情',
    en: 'Inspect tool durations, output and failures',
    menu: 'tools',
    busy: true,
  },
  {
    command: '/history',
    group: 'sessions',
    zh: '搜索并插入本次输入历史',
    en: 'Search and insert recent prompts',
    menu: 'history',
    busy: true,
  },
  {
    command: '/agents',
    group: 'agents',
    zh: '打开或收起子代理运行面板',
    en: 'Toggle the agent panel',
    shortcut: 'Ctrl+A',
    busy: true,
  },
  {
    hidden: true,
    command: '/claude',
    group: 'agents',
    zh: '直连 Claude Code CLI（支持 --model/--worktree/--resume）',
    en: 'Run Claude Code (--model/--worktree/--resume)',
  },
  {
    hidden: true,
    command: '/codex',
    group: 'agents',
    zh: '直连 OpenAI Codex CLI（支持 --model/--sandbox/--worktree/--resume）',
    en: 'Run Codex (--model/--sandbox/--worktree/--resume)',
  },
  {
    command: '/window',
    group: 'agents',
    zh: '管理窗口、改名、发送任务与交接上下文',
    en: 'Manage windows, rename, send tasks and hand off context',
    menu: 'peers',
    busy: true,
  },
  {
    hidden: true,
    command: '/peers',
    group: 'agents',
    zh: '查看在线窗口并发送任务',
    en: 'Browse online windows and send tasks',
    menu: 'peers',
    busy: true,
  },
  {
    hidden: true,
    command: '/peer',
    group: 'agents',
    zh: '修改当前窗口名称 (/peer 名称)',
    en: 'Name this window (/peer name)',
    busy: true,
  },
  {
    hidden: true,
    command: '/peer-to-peer',
    group: 'agents',
    zh: '交接任务摘要 (/peer-to-peer @窗口 [目标])',
    en: 'Hand off a summary (/peer-to-peer @name [goal])',
  },
  {
    command: '/notify',
    group: 'settings',
    zh: '开关长任务完成与确认提醒',
    en: 'Toggle desktop notifications',
    busy: true,
  },
  {
    command: '/split',
    group: 'workspace',
    zh: '在 Rex 中打开右侧分屏终端',
    en: 'Open a Rex split pane',
    busy: true,
    badge: 'Rex',
  },
  {
    command: '/help',
    group: 'common',
    zh: '查看快捷键与会话用量',
    en: 'Show shortcuts and usage',
    menu: 'help',
    shortcut: 'F1',
    busy: true,
  },
  {
    command: '/changelog',
    group: 'settings',
    zh: '查看 Pi Chat 更新记录',
    en: 'Show release notes',
    menu: 'changelog',
    busy: true,
  },
  {
    command: '/quit',
    group: 'settings',
    zh: '退出 Pi Chat (Ctrl+Q)',
    en: 'Quit Pi Chat (Ctrl+Q)',
    shortcut: 'Ctrl+Q',
    busy: true,
  },
  {
    command: '/exit',
    group: 'settings',
    zh: '退出 Pi Chat (/quit 别名)',
    en: 'Quit Pi Chat (/quit)',
    alias: '/quit',
    busy: true,
  },
];

export const commandByName: ReadonlyMap<string, Entry> = new Map(
  registry.map((item) => [item.command, item]),
);
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set(registry.map((item) => item.command));
export const BUSY_SAFE_COMMANDS: ReadonlySet<string> = new Set(
  registry.filter((item) => item.busy).map((item) => item.command),
);

export function builtinSlashItems(hasWorkspace: boolean): SlashItem[] {
  return registry
    .filter((item) => !item.hidden && (hasWorkspace || item.badge !== 'Rex'))
    .map(({command, zh, en, badge}) => ({
      command,
      description: tr(zh, en),
      ...(badge ? {badge} : {}),
    }));
}

export function splitCommand(text: string) {
  const command = text.match(/^\S+/)?.[0] ?? '';
  return {cmd: command.toLowerCase(), arg: text.slice(command.length).trimStart()};
}

export function isBuiltinOrBash(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return false;
  if (trimmed.startsWith('!')) return true;
  if (!trimmed.startsWith('/')) return false;
  const cmd = trimmed.split(/\s+/, 1)[0]!.toLowerCase();
  return BUILTIN_COMMANDS.has(cmd);
}
