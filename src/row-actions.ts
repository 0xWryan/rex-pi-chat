import {toolDetail, toolText} from './workbench.js';
import {tr} from './locale.js';
import {basename} from 'node:path';
import {normalizeOffset} from './app-helpers.js';
import {
  previewImage,
  readAttachments,
  recoverPrompt,
  tools as attachmentTools,
  type Picture,
} from './attachments.js';
import {draft, insert} from './editor.js';
import {type IconName} from './icons.js';
import type {Session} from './sessions.js';
import {renderMarkdown} from './markdown.js';
import {type Choice} from './panels.js';
import {openProjectFile, projectFilePath, targetAt} from './references.js';
import {changeStats, turnPreviews} from './turn-changes.js';
import {workflowResult} from './subagent-presentation.js';
import {findSubagentRun, type SubagentAgent, type SubagentRun} from './subagents.js';
import {cleanText, errorText, oneLine, redactError} from './text.js';
import {type ChatRow} from './views.js';
import type {Item} from './transcript.js';
import {openInRex} from './workspace.js';
import {diffChoices, type RowAction} from './chat-viewport.js';
import {type ActionContext} from './action-context.js';

type RowActions = {
  sessions: Session[];
  setExpandedReply: (reply: ChatRow['reply']) => void;
  setCheck: (check: {id: string; action: IconName}) => void;
  showImages: boolean;
  showPicture: (picture: Picture) => void;
  viewPicture: (picture: Picture) => void;
  expanded: Set<string>;
  setExpanded: (ids: Set<string>) => void;
  setToolFocus: (id: string) => void;
  subagentRuns: SubagentRun[];
  inspectSubagent: (agent: SubagentAgent) => void;
  openSupervisorDecision: (requestId: string, agent: string) => void;
  copyText: (text: string, success: () => void) => void;
  clearFeedback: () => void;
  runBuiltin: (cmd: string, arg: string) => void;
};

export function createRowActions(context: ActionContext, actions: RowActions) {
  const {
    chat,
    state,
    items,
    workspace,
    sessionEditor,
    dialog,
    viewport,
    showFeedback,
    guardReady,
    setOffset,
    setFocus,
  } = context;
  const {
    sessions,
    setExpandedReply,
    setCheck,
    showImages,
    showPicture,
    viewPicture,
    expanded,
    setExpanded,
    setToolFocus,
    subagentRuns,
    inspectSubagent,
    openSupervisorDecision,
    copyText,
    clearFeedback,
    runBuiltin,
  } = actions;
  const {historyIndex, setValue} = sessionEditor;
  const {showOptions, serial, setSelection, setCodeOffset, setQuery, setMenu} = dialog;
  const {content, layout, top, bottom} = viewport;
  const ready = state.phase === 'ready';
  const sessionId = state.state?.sessionId;
  function reviewTurn(row: ChatRow) {
    const files = row.turnFiles;
    if (!files || row.anchor === undefined) return;
    const previews = turnPreviews(items, row.anchor);
    const showList = (index: number) => {
      setSelection(index);
      setCodeOffset(0);
      setQuery(draft());
      setMenu({
        id: ++serial.current,
        kind: 'diff',
        turnReview: true,
        options,
        description: files.length + tr(' 个文件 · 操作累计 ', ' files · actions ') + changeStats(files),
      });
    };
    const options: Choice[] = files.map((file, index) => {
      const lines = previews.get(file.path) ?? [];
      const label = oneLine(file.path);
      const openFile = () =>
        void openProjectFile(chat.options.cwd, file.path).catch(() =>
          showFeedback(tr('无法打开 ', 'Cannot open ') + label, 'warning'),
        );
      return {
        label,
        detail: changeStats([file]),
        openFile,
        preview: [label, ...lines],
        action: () => {
          setCodeOffset(0);
          setSelection(0);
          setMenu({
            id: ++serial.current,
            kind: 'code',
            description: label + tr(' · Esc 返回本轮变更', ' · Esc Back'),
            back: () => showList(index),
            options: diffChoices(lines),
          });
        },
      };
    });
    options.push({
      label: tr('工作区 Diff', 'Workspace diff'),
      detail: '/diff',
      action: () => runBuiltin('/diff', ''),
    });
    showList(0);
  }

  function toggleTool(id: string) {
    const index = content.findIndex((line) => line.tool === id);
    const target = content[index];
    if (target?.turnFiles) return reviewTurn(target);
    if (target?.subagentRunId && (target.workflowResult || target.subagentAgentId)) {
      const run = findSubagentRun(subagentRuns, target.subagentRunId);
      if (!run) return;
      const agent = target.workflowResult
        ? workflowResult(run)
        : run.agents.find((a) => a.id === target.subagentAgentId);
      if (agent) inspectSubagent(agent);
      return;
    }
    const next = new Set(expanded);
    if (next.delete(id)) {
      if (target?.children && id.startsWith('steps:')) {
        for (const child of target.children) next.delete(child);
      }
    } else {
      next.add(id);
      if (index >= 0) {
        const desired = index - Math.max(0, layout.chatRows - 6);
        if (desired > top) setOffset(normalizeOffset(desired, bottom));
      }
    }
    setExpanded(next);
  }

  function insertQuote(text: string) {
    const quoted =
      text
        .split('\n')
        .map((line) => '> ' + line)
        .join('\n') + '\n\n';
    historyIndex.current = -1;
    setValue((old) => insert(old, (old.cursor ? '\n' : '') + quoted));
    setFocus('draft');
    clearFeedback();
  }

  function retry(turn: number, item: Item) {
    if (!guardReady(tr('重试', 'Retry'))) return;
    let closed = false;
    function confirm(fork: boolean) {
      if (closed) return;
      closed = true;
      const live = chat.snapshot();
      if (!sessionId || live.state?.sessionId !== sessionId || !live.items.includes(item))
        return showFeedback(
          tr('会话或消息已变化，请重新选择', 'Session or message changed. Select again.'),
          'warning',
        );
      if (!guardReady(tr('重试', 'Retry'))) return;
      if (fork) void chat.revisit(turn, true);
      else {
        setOffset(undefined);
        chat.retryInPlace(item);
      }
    }
    showOptions(
      'retry',
      [
        {
          label: tr('取消', 'Cancel'),
          action: () => {
            closed = true;
          },
        },
        {label: tr('在当前会话重发原文', 'Resend in current session'), action: () => confirm(false)},
        {label: tr('分叉并重新发送', 'Fork and resend'), action: () => confirm(true)},
      ],
      tr(
        '当前会话会追加一轮，分叉会新建会话。文件修改不会撤销，命令和工具可能再次执行。',
        'Resend adds a turn. Fork creates a session. File changes remain. Commands and tools may run again.',
      ),
    );
  }

  async function onRowAction(row: ChatRow, action: RowAction, x = 0) {
    if (action === 'stats') {
      setExpandedReply(row.reply);
    } else if (action === 'copy') {
      const id = row.code?.id ?? items[row.anchor ?? -1]?.id;
      copyText(row.code?.source ?? row.copy ?? '', () => {
        if (id) setCheck({id, action: 'copy'});
      });
    } else if (action === 'fork') {
      const turn = row.forkTurn;
      if (turn === undefined || !guardReady(tr('分叉会话', 'Fork session'))) return;
      if (!(await chat.forkFromTurn(turn))) return;
      // Loading a fork rebuilds the transcript with new message IDs.
      const item = chat
        .snapshot()
        .items.findLast((i) => i.kind === 'assistant' && i.reply?.turnIndex === turn);
      if (item) setCheck({id: item.id, action: 'fork'});
    } else if (action === 'info') {
      if (row.bubble) {
        const turn = row.bubble.turn;
        const item = items[row.anchor ?? -1];
        if (item?.kind !== 'user') return;
        const options: Choice[] = [
          {
            label: tr('复制', 'Copy'),
            action: () =>
              copyText(item.text, () => showFeedback(tr('已复制消息', 'Message copied'), 'success')),
          },
        ];
        options.push(
          {label: tr('引用到草稿', 'Quote in draft'), action: () => insertQuote(item.text)},
          {
            label: tr('全屏查看', 'View fullscreen'),
            action: () => void onRowAction({text: '', copy: item.text}, 'info'),
          },
        );
        if (ready && !item.localOnly)
          options.unshift({
            label: tr('编辑', 'Edit'),
            detail: tr('分叉并编辑', 'Fork and edit'),
            action: () => void chat.revisit(turn, false),
          });
        if (!item.localOnly && item.failed)
          options.unshift({label: tr('重试', 'Retry'), action: () => retry(turn, item)});
        if ((showImages || attachmentTools.preview) && item.pictures?.length) {
          const pictures = item.pictures;
          options.push({
            label: tr('预览图片', 'Preview image'),
            action: () => {
              if (pictures.length === 1) return viewPicture(pictures[0]!);
              showOptions(
                'message',
                pictures.map((file) => ({label: file.name, action: () => viewPicture(file)})),
              );
            },
          });
        } else if (
          attachmentTools.preview &&
          !item.localOnly &&
          item.text.includes('[图片]') &&
          item.id !== 'pending-prompt'
        ) {
          options.push({
            label: tr('预览图片', 'Preview image'),
            action: () => {
              const reqId = ++serial.current;
              const reqSession = chat.snapshot().state?.sessionId;
              void chat
                .forkMessages()
                .then((messages) => {
                  if (serial.current !== reqId || chat.snapshot().state?.sessionId !== reqSession) return;
                  const pictures = recoverPrompt(messages[turn]?.content).files.filter((f) => 'image' in f);
                  if (!pictures.length) return showFeedback(tr('没有可预览的图片', 'No images'));
                  if (pictures.length === 1) return previewImage(pictures[0]!);
                  showOptions(
                    'message',
                    pictures.map((file) => ({
                      label: file.name,
                      action: () =>
                        void previewImage(file).catch((e) => showFeedback(errorText(e), 'warning')),
                    })),
                  );
                })
                .catch((e) => {
                  if (serial.current === reqId) showFeedback(errorText(e), 'warning');
                });
            },
          });
        }
        return showOptions('message', options);
      }
      if (row.forkBanner && state.forkOrigin) {
        const parentPath = state.forkOrigin.parent;
        const parentSession = sessions.find((s) => s.path === parentPath);
        const options: Choice[] = [
          {
            label: parentSession?.title || basename(parentPath),
            detail: tr('原会话', 'Parent session'),
            action: () => {
              if (guardReady(tr('切换会话', 'Switch session'))) void chat.switchSession(parentPath);
            },
          },
        ];
        return showOptions('related', options);
      }
      if (row.code) {
        setCodeOffset(0);
        const subtitle = (row.code.language || 'text') + ' · ' + row.code.lines + tr(' 行', ' lines');
        return showOptions(
          'code',
          row.code.source.split('\n').map((label) => ({label})),
          subtitle,
        );
      }
      if (row.copy) {
        setCodeOffset(0);
        const fullPane = Math.max(layout.lane, layout.columns - 2);
        const viewerWidth = Math.max(20, fullPane - 2 - (fullPane >= 36 ? 6 : 4));
        const rendered = renderMarkdown(row.copy, viewerWidth);
        const subtitle = tr(
          `全屏查看 · ${rendered.length} 行 · ←→ 横移 · Esc 返回`,
          `Fullscreen · ${rendered.length} lines · ←→ Pan · Esc Back`,
        );
        showOptions(
          'code',
          rendered.map((r) => ({label: cleanText(r.text)})),
          subtitle,
        );
        setMenu((old) => (old ? {...old, sourceText: row.copy} : old));
        return;
      }
    } else if (action === 'press') {
      if (row.picture) return viewPicture(row.picture);
      if (row.supervisor && !row.supervisor.resolved) {
        return openSupervisorDecision(row.supervisor.requestId, row.supervisor.agent);
      }
      if (row.turnFiles?.length) return reviewTurn(row);
      if (row.tool) {
        setToolFocus(row.tool);
        return toggleTool(row.tool);
      }
      const target = targetAt(row.text, x - (row.marker ? 3 : 0));
      if (!target) return;
      if (showImages && !/^https?:/.test(target) && /\.(png|jpe?g|gif|webp)$/i.test(target)) {
        const req = ++serial.current;
        try {
          const [file] = await readAttachments([await projectFilePath(chat.options.cwd, target)]);
          if (!file || !('image' in file))
            throw new Error(tr('图片格式不受支持', 'Unsupported image format'));
          if (req === serial.current && sessionId === chat.snapshot().state?.sessionId) showPicture(file);
        } catch (error) {
          showFeedback(errorText(error), 'warning');
        }
        return;
      }
      const opening = /^https?:/.test(target)
        ? workspace
          ? openInRex(workspace, target)
          : undefined
        : openProjectFile(chat.options.cwd, target);
      if (opening)
        void opening.catch(() => showFeedback(tr('无法打开 ', 'Cannot open ') + target, 'warning'));
    }
  }

  function onChatContext(index: number) {
    const row = content[index];
    if (!row) return;
    if (row.bubble) return void onRowAction(row, 'info');
    if (row.turnFiles) return reviewTurn(row);
    const item = items[row.anchor ?? -1];
    const options: Choice[] = [];
    function addCopy(label: string, text: string) {
      if (text)
        options.push({
          label,
          action: () => copyText(text, () => showFeedback(tr('已复制', 'Copied'), 'success')),
        });
    }
    function quote(text: string) {
      if (text) options.push({label: tr('引用到草稿', 'Quote in draft'), action: () => insertQuote(text)});
    }
    if (item?.kind === 'tool') {
      const {args, output} = toolText(item);
      if (row.tool)
        options.push({label: tr('展开 / 收起', 'Expand / collapse'), action: () => toggleTool(row.tool!)});
      options.push({
        label: tr('查看完整输出', 'View output'),
        action: () => {
          setCodeOffset(0);
          showOptions(
            'code',
            toolDetail(item).map((label) => ({label})),
            item.name,
          );
        },
      });
      addCopy(tr('复制输出', 'Copy output'), output);
      addCopy(tr('复制工具参数', 'Copy arguments'), args);
      quote(output);
    } else if (item?.kind === 'assistant') {
      let header = row;
      if (row.codeLine !== undefined || row.codeEnd) {
        for (let i = index - 1; i >= 0 && content[i]?.anchor === row.anchor; i--) {
          if (content[i]!.code) {
            header = content[i]!;
            break;
          }
        }
      }
      const block = header.code;
      const text = block?.source ?? item.text;
      addCopy(block ? tr('复制代码', 'Copy code') : tr('复制回复', 'Copy reply'), text);
      options.push({
        label: tr('全屏查看', 'View fullscreen'),
        action: () => void onRowAction(block ? header : {...row, copy: item.text}, 'info'),
      });
      quote(text);
      if (block) addCopy(tr('复制完整回复', 'Copy entire reply'), item.text);
      if (item.reply && ready)
        options.push({
          label: tr('从此轮分叉', 'Fork from turn'),
          action: () => void onRowAction({...row, forkTurn: item.reply?.turnIndex}, 'fork'),
        });
    } else if (item?.kind === 'error' || item?.kind === 'notice') {
      const text = redactError(cleanText(item.text));
      addCopy(tr('复制', 'Copy'), text);
      quote(text);
      if (item.kind === 'error')
        options.push({label: tr('展开 / 收起', 'Expand / collapse'), action: () => toggleTool(item.id)});
    } else if (row.tool)
      options.push({label: tr('展开 / 收起', 'Expand / collapse'), action: () => toggleTool(row.tool!)});
    if (options.length) showOptions('message', options);
  }
  return {onRowAction, onChatContext, insertQuote, toggleTool};
}
