import {tr} from './locale.js';
import type {SlashItem} from './panels.js';

const registry: (SlashItem & {busy?: boolean})[] = [
  {command: '/new', description: tr('新建空白会话 (/clear)', 'New session (/clear)')},
  {command: '/clear', description: tr('清空并新建空白会话 (/new 别名)', 'Start a clean session (/new)')},
  {command: '/clone', description: tr('完整克隆当前会话开平行分支', 'Clone this session into a parallel branch')},
  {command: '/reload', description: tr('重载 Pi 扩展、Skills 与规则配置', 'Reload Pi extensions, skills and project rules')},
  {command: '/archive', description: tr('查看并恢复已归档会话', 'Browse and restore archived sessions'), busy: true},
  {command: '/context', description: tr('Context window 与占比拆解', 'Inspect context usage'), busy: true},
  {command: '/dashboard', description: tr('多会话总览与预览面板', 'Browse all sessions'), busy: true},
  {command: '/resume', description: tr('切换或搜索历史会话', 'Resume a previous session'), busy: true},
  {command: '/rewind', description: tr('回退到历史检查点 (Esc Esc)', 'Rewind to a checkpoint (Esc Esc)')},
  {command: '/model', description: tr('切换模型 (/model 关键词直切)', 'Choose a model or use /model keyword')},
  {command: '/thinking', description: tr('调整推理思考强度', 'Change reasoning effort')},
  {command: '/branch', description: tr('切换本地 Git 分支', 'Switch local Git branch')},
  {command: '/worktree', description: tr('查看或新建隔离 Git Worktree', 'Browse or create Git worktrees'), busy: true},
  {command: '/compact', description: tr('压缩上下文', 'Compact context')},
  {command: '/fork', description: tr('从历史消息分叉新会话', 'Fork from a previous message')},
  {command: '/tree', description: tr('查看并切换会话分支树', 'Switch branches in the session tree'), busy: true},
  {command: '/outline', description: tr('查看当前会话提问目录并快速跳转', 'Jump to a question'), busy: true},
  {command: '/plan', description: tr('只读 Plan 规划模式 (/plan 需求 · /plan review)', 'Plan without editing files (/plan review)')},
  {command: '/theme', description: tr('切换界面主题色板 (default/grok/tokyo/paper)', 'Switch color theme'), busy: true},
  {command: '/todos', description: tr('展开或收起当前任务进度清单', 'Show or hide task progress'), busy: true},
  {command: '/settings', description: tr('开关运行设置与通知偏好', 'Change runtime and notification settings'), busy: true},
  {command: '/inspect', description: tr('查看扩展、Skills、子代理与规则诊断', 'Inspect extensions, skills, agents and rules'), busy: true},
  {command: '/name', description: tr('重命名当前会话 (/name 标题)', 'Rename session')},
  {command: '/diff', description: tr('双栏审阅工作区 Git 变更', 'Review Git changes'), busy: true},
  {command: '/files', description: tr('按目录浏览并引用项目文件或目录', 'Reference project files or directories'), busy: true},
  {command: '/status', description: tr('查看 Git 工作区状态', 'Show Git status'), busy: true},
  {command: '/copy', description: tr('复制最近一条 AI 回复', 'Copy the latest reply'), busy: true},
  {command: '/export', description: tr('导出当前会话为 HTML', 'Export session as HTML')},
  {command: '/expand', description: tr('展开或折叠全部工具与思考', 'Toggle tools and reasoning'), busy: true},
  {command: '/edit', description: tr('在 $EDITOR 中编辑当前草稿 (Ctrl+X)', 'Edit the draft in $EDITOR (Ctrl+X)'), busy: true},
  {command: '/agents', description: tr('打开或收起子代理运行面板', 'Toggle the agent panel'), busy: true},
  {command: '/claude', description: tr('直连 Claude Code CLI 秒启（支持 --model/--worktree/--resume）', 'Run Claude Code (--model/--worktree/--resume)')},
  {command: '/codex', description: tr('直连 OpenAI Codex CLI 秒启（支持 --model/--sandbox/--worktree/--resume）', 'Run Codex (--model/--sandbox/--worktree/--resume)')},
  {command: '/peers', description: tr('查看并编排其他在线 Pi Chat 窗口', 'Discover and coordinate other Pi Chat windows'), busy: true},
  {command: '/peer', description: tr('设置当前窗口的 Peer 角色名 (/peer 名称)', 'Name this window (/peer name)'), busy: true},
  {command: '/peer-to-peer', description: tr('窗口间打包交接上下文 (/peer-to-peer [@伙伴] 目标)', 'Hand context to another window (/peer-to-peer @name goal)')},
  {command: '/notify', description: tr('开关长任务完成与确认提醒', 'Toggle desktop notifications'), busy: true},
  {command: '/split', description: tr('在 Rex 中打开右侧分屏终端', 'Open a Rex split pane'), busy: true, badge: 'Rex'},
  {command: '/help', description: tr('查看快捷键与会话用量', 'Show shortcuts and usage'), busy: true},
  {command: '/changelog', description: tr('查看 Pi Chat 更新记录', 'Show release notes'), busy: true},
  {command: '/quit', description: tr('退出 Pi Chat (Ctrl+Q)', 'Quit Pi Chat (Ctrl+Q)'), busy: true},
  {command: '/exit', description: tr('退出 Pi Chat (/quit 别名)', 'Quit Pi Chat (/quit)'), busy: true},
];

export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set(registry.map(item => item.command));
export const BUSY_SAFE_COMMANDS: ReadonlySet<string> = new Set(registry.filter(item => item.busy).map(item => item.command));

export function builtinSlashItems(hasWorkspace: boolean): SlashItem[] {
  return registry.filter(item => hasWorkspace || item.badge !== 'Rex').map(({busy: _busy, ...item}) => item);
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
