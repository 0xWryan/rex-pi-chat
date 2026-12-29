import type {Chat} from './chat.js';
import type {MenuKind} from './app-helpers.js';
import {commandByName} from './commands.js';
import {parseDirectWorkerArgs} from './orchestrator.js';
import {tr} from './locale.js';
import type {Feedback} from './views.js';

export function canExecute(cmd: string, chat: Chat, ready: (action: string) => boolean) {
  const entry = commandByName.get(cmd);
  return Boolean(
    entry &&
      (entry.busy ||
        (cmd === '/reload' &&
          (chat.snapshot().phase === 'offline' || chat.snapshot().phase === 'stopping')) ||
        ready(tr('执行命令', 'Run command'))),
  );
}

type CommandActions = {
  chat: Chat;
  openMenu: (kind: MenuKind) => void;
  showFeedback: (message: string, kind?: Feedback['kind']) => void;
  prefill: (text: string) => void;
  showExport: (path: string) => void;
  runViewAction: (cmd: string) => void;
};

// Keep the busy check ahead of draft clearing for both typed and palette commands.
export function executeBuiltin(command: string, arg: string, actions: CommandActions) {
  const {chat, openMenu, showFeedback, prefill, showExport, runViewAction} = actions;
  const entry = commandByName.get(command);
  if (!entry) return;
  if (entry.menu) return openMenu(entry.menu);
  const cmd = entry.alias ?? command;
  switch (cmd) {
    case '/clone':
      void chat.cloneSession().then((ok) => {
        if (ok && !chat.snapshot().notice?.error)
          showFeedback(tr('已克隆当前会话', 'Session cloned'), 'success');
      });
      return;
    case '/reload':
      showFeedback(tr('正在重载 Pi 配置与扩展…', 'Reloading Pi…'));
      void chat.reload().then((ok) => {
        if (ok) showFeedback(tr('已重载 Pi 配置与扩展', 'Pi reloaded'), 'success');
      });
      return;
    case '/claude':
    case '/codex': {
      const target = cmd === '/codex' ? 'codex' : 'claude';
      const label = target === 'codex' ? 'Codex' : 'Claude Code';
      if (!arg) {
        prefill(`${cmd} `);
        showFeedback(
          target === 'codex'
            ? tr(
                '用法: /codex [--model 模型] [--sandbox 模式] [--worktree 分支] [--resume ID] <任务>',
                'Usage: /codex [--model MODEL] [--sandbox MODE] [--worktree BRANCH] [--resume ID] TASK',
              )
            : tr(
                '用法: /claude [--model 模型] [--worktree 分支] [--resume ID] <任务>',
                'Usage: /claude [--model MODEL] [--worktree BRANCH] [--resume ID] TASK',
              ),
        );
        return;
      }
      const parsed = parseDirectWorkerArgs(arg);
      if (!parsed.task) {
        prefill(`${cmd} ${arg} `);
        showFeedback(tr(`请补充要交给 ${label} 执行的任务内容`, `Enter a task for ${label}`), 'warning');
        return;
      }
      void chat.runDirectWorker(target, {...parsed, rawCommand: `${cmd} ${arg}`});
      return;
    }
    case '/compact':
      void chat.compact(arg || undefined);
      return;
    case '/name':
      if (!arg) {
        showFeedback(tr('用法: /name 新会话名称', 'Usage: /name TITLE'));
        return;
      }
      void chat.renameSession(arg).then((ok) => {
        if (ok) showFeedback(tr('已重命名为 ', 'Renamed to ') + arg);
      });
      return;
    case '/export':
      showFeedback(tr('正在导出 HTML…', 'Exporting HTML…'));
      void chat.exportHtml().then((path) => {
        if (!path) return;
        showFeedback(tr('已导出到 ', 'Exported to ') + path, 'success');
        showExport(path);
      });
      return;
    default:
      runViewAction(cmd);
  }
}
