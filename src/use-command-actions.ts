import {diffLabels, diffTabs} from './workbench.js';
import {tr} from './locale.js';
import {useEffect, useEffectEvent, type Dispatch, type SetStateAction, type RefObject} from 'react';
import {
  BUILTIN_COMMANDS,
  clamp,
  isBuiltinOrBash,
  pushBoundedHistory,
  splitCommand,
  type MenuKind,
} from './app-helpers.js';
import {maxBytes} from './attachments.js';
import {draft, replaceSlash, prependDraft, type Draft} from './editor.js';
import {gitDiffIndex} from './git.js';
import {sendPlanPrompt, type PendingPlanReview} from './plan-review.js';
import type {StepPlan} from './plan-steps.js';
import {type Choice, type SlashItem} from './panels.js';
import {canExecute, executeBuiltin} from './command-executor.js';
import {handoffCommand} from './peer-menu.js';
import {readLocal} from './sessions.js';
import {findModelMatch, type UiSettings} from './settings.js';
import {type useSubagentPanel} from './use-subagent-panel.js';
import {errorText, modelName, oneLine} from './text.js';
import {THEME_PRESETS, type ThemePreset} from './theme.js';
import {writeLocalAsync} from './use-drafts.js';
import {openInRex} from './workspace.js';
import {type ActionContext} from './action-context.js';
import {type PeerServer} from './peer-bus.js';

type CommandActions = {
  review: () => void;
  ask: (question: string, command?: string) => void;
  planMode: boolean;
  setPlanMode: (on: boolean) => void;
  pendingPlanReviewRef: PendingPlanReview;
  picking: RefObject<boolean>;
  resolvingPastes: RefObject<number>;
  peerServer?: PeerServer;
  noListener: string;
  agentPanel: ReturnType<typeof useSubagentPanel>;
  hasSubagents: boolean;
  setTodoExpanded: Dispatch<SetStateAction<boolean>>;
  clearFeedback: () => void;
  updateUiSettings: (patch: Partial<UiSettings>) => void;
  runJob: (command: string) => void;
  renamePeer: (name: string) => void;
  pickReference: (relative?: string) => void;
  openMenu: (kind: MenuKind, back?: () => void) => void;
  openExternalEditor: (text: string) => void;
  selectThemePreset: (preset: ThemePreset) => void;
  openPlanReview: (text: string, resume?: StepPlan) => void;
  newSession: () => void;
  openRexSplit: () => void;
  copyLastAssistant: () => void;
  toggleAllExpand: () => void;
  showGitStatus: () => void;
  requestQuit: (draft?: Draft) => void;
};

export function useCommandActions(context: ActionContext, actions: CommandActions) {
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
    planMode,
    setPlanMode,
    pendingPlanReviewRef,
    picking,
    resolvingPastes,
    peerServer,
    noListener,
    agentPanel,
    hasSubagents,
    setTodoExpanded,
    clearFeedback,
    updateUiSettings,
    runJob,
    renamePeer,
    pickReference,
    openMenu,
    openExternalEditor,
    selectThemePreset,
    openPlanReview,
    newSession,
    openRexSplit,
    copyLastAssistant,
    toggleAllExpand,
    showGitStatus,
    requestQuit,
  } = actions;
  const {
    value,
    setValue,
    historyRef,
    historyIndex,
    setAttachments,
    attachmentKey,
    files,
    startupSend,
    setStartupSend,
    restoreRejected,
    clearDraftOrRestoreStash,
  } = sessionEditor;
  const {menu, setMenu, setSelection, setCodeOffset, setQuery, serial, showOptions, menuError} = dialog;
  const {enqueue} = queue;
  const {slash, slashMatches} = completions;
  const {turnTodos} = viewport;
  const {toggleSubagentPanel} = agentPanel;
  const extension = state.dialog;
  const busy = state.phase === 'working' || state.phase === 'stopping';
  const ready = state.phase === 'ready';
  function runBuiltin(cmd: string, arg: string, preserveDraft?: Draft) {
    if (preserveDraft) setValue(preserveDraft);
    if (cmd === '/side-question' || cmd === '/btw') return actions.ask(arg);
    if (cmd === '/code-review' || cmd === '/review') return actions.review();
    if (!canExecute(cmd, chat, guardReady)) return;
    dispatchBuiltin(cmd, arg, preserveDraft);
  }

  function dispatchBuiltin(cmd: string, arg: string, preserveDraft?: Draft) {
    if (
      planMode &&
      /^\/(bg|claude|codex|worktree|branch|reload|compact|collab|split|export|window|peers|peer-to-peer)$/.test(
        cmd,
      )
    )
      return planWarning();
    if (cmd !== '/commands') {
      const recent = new Set([cmd, ...readLocal('commands:recent').split('\n').filter(Boolean)]);
      void writeLocalAsync('commands:recent', [...recent].slice(0, 6).join('\n'));
    }
    executeBuiltin(cmd, arg, {
      chat,
      openMenu,
      showFeedback,
      prefill: (text) => {
        setValue(draft(text));
        setFocus('draft');
      },
      showExport: (path) => {
        if (workspace) void openInRex(workspace, path).catch(() => undefined);
      },
      runViewAction: (action) => runViewAction(action, arg, preserveDraft),
    });
  }

  function runViewAction(cmd: string, arg: string, preserveDraft?: Draft) {
    switch (cmd) {
      case '/bg':
        runJob(arg);
        return;
      case '/tasks':
        showOptions('tasks', [], '/bg <command>');
        return;
      case '/new':
        newSession();
        return;
      case '/model':
        if (arg) {
          const reqSerial = ++serial.current;
          const current = () =>
            serial.current === reqSerial && chat.snapshot().state?.sessionId === state.state?.sessionId;
          void chat
            .models()
            .then((models) => {
              if (!current() || chat.snapshot().phase !== 'ready') return;
              const match = findModelMatch(models, arg);
              if (match) {
                switchModelWithRecent(match.provider, match.id, modelName(match));
              } else {
                showFeedback(tr(`未找到匹配 "${arg}" 的模型`, `No model matching "${arg}"`), 'warning');
                openMenu('models');
                setQuery(draft(arg));
              }
            })
            .catch((error) => {
              if (current())
                showFeedback(tr('获取模型列表失败 · ', 'Model list failed · ') + errorText(error), 'warning');
            });
        } else {
          openMenu('models');
        }
        return;
      case '/plan':
        if (!guardReady(tr('管理计划', 'Manage plan'))) return;
        if (arg.toLowerCase() === 'cancel') {
          chat.clearPlan();
          setPlanMode(false);
          pendingPlanReviewRef.current = undefined;
          showFeedback(tr('已退出计划，已执行的操作不会撤销', 'Plan cleared. Existing changes remain.'));
          return;
        }
        if (
          arg.toLowerCase() === 'resume' ||
          (arg.toLowerCase() === 'review' && !planMode && chat.snapshot().stepPlan?.status === 'paused')
        ) {
          const saved = chat.snapshot().stepPlan;
          if (saved?.status === 'paused') openPlanReview(saved.text, saved);
          else showFeedback(tr('当前会话没有暂停的计划', 'No paused plan in this session'));
          return;
        }
        if (arg.toLowerCase() === 'review') {
          const latestPlan = [...items].reverse().find((i) => i.kind === 'assistant' && i.text.trim());
          if (latestPlan && latestPlan.kind === 'assistant') openPlanReview(latestPlan.text);
          else showFeedback(tr('当前会话暂无可审阅的回复方案', 'No plan in this session'));
          return;
        }
        if (arg) {
          if (!guardReady(tr('启动 Plan 规划', 'Start planning'))) return;
          // Keep paused progress until a replacement plan is approved.
          setPlanMode(true);
          void sendPlanPrompt(chat, pendingPlanReviewRef, arg);
          return;
        }
        {
          const next = !planMode;
          setPlanMode(next);
          if (!next) pendingPlanReviewRef.current = undefined;
          showFeedback(
            next
              ? tr(
                  '已开启 Plan 只读规划模式 · 发送需求将先生成方案待审阅',
                  'Plan mode on · Review before execution',
                )
              : tr('已关闭 Plan 规划模式', 'Plan mode off'),
          );
        }
        return;
      case '/theme':
        if (arg) {
          const needle = arg.toLowerCase();
          const matched = THEME_PRESETS.find(
            (t) => t.id === needle || t.label.toLowerCase().includes(needle),
          );
          if (matched) selectThemePreset(matched.id);
          else
            showFeedback(
              tr(
                `未找到主题 "${arg}" · 可选: ${THEME_PRESETS.map((t) => t.id).join(', ')}`,
                `Theme "${arg}" not found · ${THEME_PRESETS.map((t) => t.id).join(', ')}`,
              ),
              'warning',
            );
          return;
        }
        showOptions(
          'actions',
          THEME_PRESETS.map((preset) => ({
            group: tr('主题色板', 'Theme'),
            label: preset.label,
            detail: preset.description,
            active: uiSettings.theme === preset.id,
            action: () => selectThemePreset(preset.id),
          })),
          tr('选择界面主题色板（自动本地持久化）', 'Choose a theme · Saved locally'),
        );
        return;
      case '/todos':
        if (!turnTodos) {
          showFeedback(tr('当前轮次暂无任务清单', 'No tasks'));
          return;
        }
        setTodoExpanded((open) => !open);
        return;
      case '/quit':
        requestQuit(preserveDraft ?? draft());
        return;
      case '/copy':
        copyLastAssistant();
        return;
      case '/expand':
        toggleAllExpand();
        return;
      case '/edit':
        openExternalEditor(preserveDraft?.text ?? value.text);
        return;
      case '/agents':
        if (hasSubagents) toggleSubagentPanel();
        else openMenu('collab');
        return;
      case '/peer': {
        if (!peerServer) {
          showFeedback(noListener);
          return;
        }
        const nextName = arg.replace(/^@+/, '').trim();
        if (!nextName) {
          showFeedback(
            tr(
              `当前窗口角色名：@${peerName()} · 用法: /peer 新名称`,
              `@${peerName()} · /peer NAME to rename`,
            ),
          );
          return;
        }
        renamePeer(nextName);
        return;
      }
      case '/peer-to-peer':
        return handoffCommand(arg, {
          chat,
          selfName: peerName(),
          peerId: peerServer?.id,
          guardReady,
          showFeedback,
          showOptions,
          serial,
        });
      case '/notify': {
        const next = !uiSettings.notifications;
        updateUiSettings({notifications: next});
        showFeedback(
          next
            ? tr('已开启完成与确认通知', 'Notifications enabled')
            : tr('已关闭桌面通知', 'Notifications off'),
        );
        return;
      }
      case '/diff': {
        const id = ++serial.current;
        setCodeOffset(0);
        setSelection(0);
        setQuery(draft());
        setMenu({id, kind: 'diff'});
        void gitDiffIndex(chat.options.cwd)
          .then((diffFiles) => {
            if (serial.current !== id) return;
            if (!diffFiles.length) {
              setMenu({id, kind: 'diff', options: [], description: tr('工作区没有变更', 'No changes')});
              return;
            }
            const totalAdded = diffFiles.reduce((sum, f) => sum + f.added, 0);
            const totalDeleted = diffFiles.reduce((sum, f) => sum + f.deleted, 0);
            const diffDesc = tr(
              `${diffFiles.length} 个改动文件 · +${totalAdded} -${totalDeleted} · Enter 查看`,
              `${diffFiles.length} files · +${totalAdded} -${totalDeleted} · Enter to view`,
            );
            const options: Choice[] = diffFiles.map((file) => {
              const statParts = [
                file.added ? `+${file.added}` : '',
                file.deleted ? `-${file.deleted}` : '',
              ].filter(Boolean);
              const statLabel = statParts.join(' ') || (file.section === 'Untracked' ? 'new' : '0');
              return {
                group: diffLabels[diffTabs.indexOf(file.section)],
                label: oneLine(file.path),
                detail: statLabel,
                search: `${file.path} ${file.section}`,
                preview: [`${file.path}  (${statLabel})`],
                diffFile: file,
              };
            });
            setMenu((old) => (old?.id === id ? {...old, options, description: diffDesc} : old));
          })
          .catch((e) => menuError(e, id, 'diff'));
        return;
      }
      case '/files':
        pickReference();
        return;
      case '/status':
        showGitStatus();
        return;
      case '/split':
        openRexSplit();
        return;
    }
  }

  function isSideQuestion(cmd: string) {
    return (
      cmd === '/side-question' ||
      (cmd === '/btw' && !state.commands.some((c) => c.name.toLowerCase() === 'btw'))
    );
  }
  function executeCommand(rawText: string, mode: 'default' | 'followUp' = 'default', prevDraft?: Draft) {
    const text = rawText.trim();
    if (!text) return;
    const saved = prevDraft ?? draft(rawText);

    // Handle built-in slash commands (case-insensitive) BEFORE busy steer/followUp so they never leak to the LLM.
    const {cmd, arg} = splitCommand(text);
    if (isSideQuestion(cmd)) {
      if (cmd === '/btw' && !state.commandsReady)
        return showFeedback(
          tr('命令未加载，请用 /side-question', 'Use /side-question until commands load'),
          'warning',
        );
      return actions.ask(arg, rawText);
    }
    if (
      cmd === '/code-review' ||
      (cmd === '/review' && !state.commands.some((c) => c.name.toLowerCase() === 'review'))
    ) {
      if (cmd === '/review' && !state.commandsReady)
        return showFeedback(
          tr('命令未加载，请使用 /code-review', 'Commands unavailable. Use /code-review'),
          'warning',
        );
      if (arg) return showFeedback(tr('请在审查面板中选择范围', 'Choose scope in the review panel'), 'input');
      setValue(draft());
      return actions.review();
    }
    if (BUILTIN_COMMANDS.has(cmd)) {
      if (!canExecute(cmd, chat, guardReady)) return;
      pushBoundedHistory(historyRef.current, rawText);
      historyIndex.current = -1;
      setValue(draft());
      setFocus('draft');
      setOffset(undefined);
      dispatchBuiltin(cmd, arg);
      return;
    }

    // Direct shell execution: !cmd / !!cmd — never send to steer/followUp while busy.
    if (text.startsWith('!')) {
      if (!guardReady(tr('执行 Shell 命令', 'Run shell'))) return;
      const exclude = text.startsWith('!!');
      const shellCmd = text.slice(exclude ? 2 : 1).trim();
      if (!shellCmd) {
        showFeedback(
          tr(
            '用法: !命令（写入上下文）或 !!命令（仅本地执行）',
            '!command includes output in context, !!command runs locally',
          ),
        );
        return;
      }
      pushBoundedHistory(historyRef.current, rawText);
      historyIndex.current = -1;
      setValue(draft());
      setFocus('draft');
      setOffset(undefined);
      void chat.runBash(shellCmd, exclude);
      return;
    }

    const live = chat.snapshot();
    if (live.phase === 'stopping') {
      showFeedback(tr('正在停止，草稿已保留', 'Stopping. Draft saved'));
      return;
    }
    if (live.phase !== 'working' && !guardReady(tr('发送消息', 'Send message'))) return;

    const targetSession = live.state?.sessionId;
    const prevDraftSeq = live.draft?.sequence ?? 0;
    pushBoundedHistory(historyRef.current, rawText);
    historyIndex.current = -1;
    clearDraftOrRestoreStash();
    setFocus('draft');
    setOffset(undefined);

    if (live.phase === 'working') {
      const req = mode === 'followUp' ? chat.followUp(rawText) : chat.steer(rawText);
      void req.then((ok) => {
        if (ok) {
          if (chat.snapshot().state?.sessionId === targetSession) {
            showFeedback(
              mode === 'followUp' ? tr('已加入跟进队列', 'Queued') : tr('已发送实时引导', 'Steering sent'),
            );
          }
        } else restoreRejected(saved, [], targetSession, prevDraftSeq);
      });
      return;
    }
    agentPanel.closeFinished();
    const request = planMode ? sendPlanPrompt(chat, pendingPlanReviewRef, rawText) : chat.prompt(rawText);
    void request.then((ok) => {
      if (!ok) restoreRejected(saved, [], targetSession, prevDraftSeq);
    });
  }

  function planWarning() {
    showFeedback(
      tr('只读规划中，先用 /plan 退出规划模式', 'Read-only plan active. Leave with /plan first'),
      'warning',
    );
  }

  function submit(mode: 'default' | 'followUp' = 'default') {
    if (isSideQuestion(splitCommand(value.text.trimStart()).cmd)) return executeCommand(value.text);
    if (
      /^\/code-review(?:\s|$)/i.test(value.text.trim()) ||
      (/^\/review(?:\s|$)/i.test(value.text.trim()) &&
        !state.commands.some((c) => c.name.toLowerCase() === 'review'))
    )
      return executeCommand(value.text);
    if (
      planMode &&
      !/^\/(quit|exit)$/i.test(value.text.trim()) &&
      (busy ||
        (/^[!/]/.test(value.text.trimStart()) &&
          !/^\/(plan|help|quit|exit|diff|files|tasks)(?:\s|$)/i.test(value.text.trimStart())))
    )
      return planWarning();
    if (picking.current || resolvingPastes.current)
      return showFeedback(tr('正在添加附件…', 'Attaching…'), 'input');
    if (
      state.phase === 'connecting' &&
      !state.state &&
      (value.text.trim() || files.length) &&
      !/^[!/]/.test(value.text.trimStart())
    ) {
      clearFeedback();
      setStartupSend({text: value.text, files, plan: planMode});
      return;
    }
    if (chat.snapshot().stepPlan?.status === 'running' && (files.length || !isBuiltinOrBash(value.text))) {
      return showFeedback(
        tr('计划执行中，先按 Esc 暂停，草稿已保留', 'Press Esc to pause the plan. Draft retained.'),
        'input',
      );
    }
    if (
      mode === 'followUp' &&
      busy &&
      !files.length &&
      value.text.trim() &&
      !/^[!/]/.test(value.text.trimStart())
    )
      return enqueue();
    if (!files.length) return executeCommand(value.text, mode, value);
    const live = chat.snapshot();
    const liveSession = live.state?.sessionId;
    if (!liveSession || (live.phase !== 'ready' && live.phase !== 'working')) {
      return showFeedback(tr('请稍候，附件已保留', 'Please wait. Attachments retained'), 'input');
    }
    if (files.reduce((n, f) => n + f.size, 0) > maxBytes) {
      return showFeedback(
        tr('附件合计超过 16 MiB · Ctrl+G 移除附件', 'Over 16 MiB · Ctrl+G to remove files'),
        'input',
      );
    }
    const liveModel = live.state?.model;
    if (files.some((f) => 'image' in f) && liveModel?.input && !liveModel.input.includes('image')) {
      return showFeedback(
        tr(
          '当前模型不支持图片 · Ctrl+P 切换模型，附件已保留',
          'Images unsupported · Ctrl+P to change model. Files retained',
        ),
        'input',
      );
    }
    if (isBuiltinOrBash(value.text)) {
      return showFeedback(
        tr(
          '附件请随普通消息或技能发送，或按 Ctrl+G 移除',
          'Send attachments with messages or skills. Ctrl+G to remove',
        ),
        'input',
      );
    }

    if (mode === 'followUp' && live.phase === 'working' && !/^[!/]/.test(value.text.trimStart()))
      return enqueue();
    const prevDraft = value;
    const prevFiles = files;
    const prevDraftSeq = live.draft?.sequence ?? 0;
    setAttachments((old) => {
      const next = new Map(old);
      next.delete(attachmentKey(liveSession));
      return next;
    });
    if (value.text.trim()) pushBoundedHistory(historyRef.current, value.text);
    historyIndex.current = -1;
    clearFeedback();
    clearDraftOrRestoreStash();
    setFocus('draft');
    setOffset(undefined);

    if (live.phase === 'ready') {
      agentPanel.closeFinished();
      const request = planMode
        ? sendPlanPrompt(chat, pendingPlanReviewRef, prevDraft.text, prevFiles)
        : chat.prompt(prevDraft.text, prevFiles);
      void request.then((ok) => {
        if (!ok) restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
      });
    } else if (mode === 'followUp') {
      void chat.followUp(prevDraft.text, prevFiles).then((ok) => {
        if (ok) {
          if (chat.snapshot().state?.sessionId === liveSession) showFeedback(tr('已加入跟进队列', 'Queued'));
        } else restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
      });
    } else {
      void chat.steer(prevDraft.text, prevFiles).then((ok) => {
        if (ok) {
          if (chat.snapshot().state?.sessionId === liveSession)
            showFeedback(tr('已发送实时引导', 'Steering sent'));
        } else restoreRejected(prevDraft, prevFiles, liveSession, prevDraftSeq);
      });
    }
  }

  // Keep the submitted draft visible. Never send edits, restored drafts or
  // commands automatically, or carry an armed submission across a failed start.
  const submitStartup = useEffectEvent(() => submit());
  useEffect(() => {
    if (!startupSend) return;
    if (startupSend.text !== value.text || startupSend.files !== files || startupSend.plan !== planMode) {
      setStartupSend(undefined);
      return;
    }
    if (state.phase === 'connecting') return;
    setStartupSend(undefined);
    if (
      ready &&
      chat.snapshot().phase === 'ready' &&
      !extension &&
      !menu &&
      !picking.current &&
      !resolvingPastes.current
    )
      submitStartup();
  }, [
    startupSend,
    value.text,
    files,
    planMode,
    state.phase,
    extension,
    menu,
    chat,
    ready,
    setStartupSend,
    picking,
    resolvingPastes,
  ]);

  function runWithDraft(item: SlashItem, saved: Draft) {
    if (item.fromPi) {
      // Pi skills and templates go at the start of the draft so the user can review or add arguments before sending.
      const prefix = item.command + ' ';
      const next = prependDraft(saved, prefix);
      historyIndex.current = -1;
      setValue({...next, cursor: saved.cursor + prefix.length});
      return;
    }
    if (item.command === '/name') {
      if (guardReady(tr('重命名', 'Rename'))) openMenu('rename');
      setValue(saved);
      return;
    }
    runBuiltin(item.command.toLowerCase(), '', saved);
  }

  function chooseSlash(index: number, completeOnly = false) {
    const item = slashMatches[clamp(index, 0, Math.max(0, slashMatches.length - 1))];
    if (!item || !slash) return;
    const inline = slash.start > 0 || value.cursor < value.text.length;
    if (completeOnly) {
      historyIndex.current = -1;
      setValue(replaceSlash(value, slash.start, item.command + (inline ? '' : ' ')));
      return;
    }
    if (item.fromPi) {
      const withoutTrigger = replaceSlash(value, slash.start, '');
      runWithDraft(item, withoutTrigger);
      return;
    }
    if (inline) return runWithDraft(item, replaceSlash(value, slash.start, ''));
    if (item.command === '/btw' || item.command === '/side-question') return actions.ask('', value.text);
    if (item.command === '/name') {
      historyIndex.current = -1;
      setValue(draft('/name '));
      return;
    }
    executeCommand(item.command, 'default', value);
  }
  return {submit, runBuiltin, runWithDraft, planWarning, chooseSlash};
}
