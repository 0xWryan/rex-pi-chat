import {fuzzyMatch} from './dialog-search.js';
import {tr} from './locale.js';
import {sessionTabs} from './workbench.js';
import {Box, Text} from 'ink';
import {homedir} from 'node:os';
import {sep} from 'node:path';
import {memo, useState, useEffect} from 'react';
import {Spinner} from './spinner.js';
import pkg from '../package.json' with {type: 'json'};

import type {ExtensionWidget} from './chat.js';
import {editorView, type Draft} from './editor.js';
import type {GitHead, GitStatus} from './git.js';
import type {ContextSegment, TodoSummary} from './inspector.js';
import {HitBox, LAYER, type Point} from './pointer.js';
import type {Session} from './sessions.js';
import {modalLineHighlight, type ModalDragRect, type Range} from './selection.js';
import {cellWindow, clip, oneLine, widthOf, wrap} from './text.js';
import {Action, Between, color, Cut, PromptText, Row, type ContextGauge, type Layout} from './views.js';
import {rexContext} from './workspace.js';
import {createDiffClassifier} from './turn-changes.js';

const IS_REX = Boolean(rexContext());

// Four logical pixels across, with half blocks to compensate for tall terminal cells.
const PI_MARK = ['█████████', '███▀▀▀███', '███   ███', '██████   ███', '███▀▀▀   ███', '███      ███'];

export const Welcome = memo(function Welcome({
  width,
  height,
  onResume,
  commandHint = true,
  project,
  setupHint,
  listenStatus,
  peerInvalid,
}: {
  width: number;
  height: number;
  onResume: () => void;
  commandHint?: boolean;
  project?: string;
  setupHint?: boolean;
  listenStatus?: 'online' | 'auto' | 'disabled' | 'failed';
  peerInvalid?: boolean;
  theme?: typeof color;
}) {
  const card = Math.min(68, width);
  const hints: string[] = [];
  if (setupHint) {
    hints.push(
      width >= 56
        ? tr('未选择模型 · Ctrl+P 选择模型', 'No model selected · Ctrl+P to choose')
        : tr('Ctrl+P 选择模型', 'Ctrl+P Choose model'),
    );
    hints.push(
      width >= 56
        ? tr('首次登录？退出后运行 pi-chat pi，再输入 /login', 'Sign in with pi-chat pi, then enter /login')
        : 'pi-chat pi → /login',
    );
  }
  if (peerInvalid)
    hints.push(
      width >= 56
        ? tr(
            '窗口协作配置异常，已关闭监听 · /window 或 F2 修复',
            'Window collaboration config invalid; listener off · /window or F2',
          )
        : tr('协作配置异常 · /window', 'Peer config invalid · /window'),
    );
  if (listenStatus === 'failed')
    hints.push(tr('窗口监听失败 · /window 查看提示', 'Listener failed · /window'));
  if (listenStatus === 'auto') hints.push(tr('本窗口自动接收任务', 'Auto-accept is on'));
  const visibleHints = width >= 24 && height >= 12 ? hints.slice(0, height - 11) : [];
  const keys = [
    commandHint && tr('Ctrl+K 命令', 'Ctrl+K Commands'),
    tr('F1 帮助', 'F1 Help'),
    tr('F2 设置', 'F2 Settings'),
  ]
    .filter(Boolean)
    .join(' · ');
  const frame = height >= 8;
  const logo = height >= 10 && width >= 52;
  return (
    <Box width={width} height={height} flexDirection="column" justifyContent="center" alignItems="center">
      {height >= 4 && (
        <Box
          width={Math.min(68, width)}
          alignItems="center"
          borderStyle={frame ? 'round' : undefined}
          borderColor={color.border}
          paddingY={frame ? 1 : 0}
          paddingX={logo ? 4 : 2}
        >
          {logo && (
            <Box marginRight={5}>
              <Text color={color.secondary}>{PI_MARK.join('\n')}</Text>
            </Box>
          )}
          <Box flexDirection="column" flexGrow={1}>
            <Box>
              <Text color={color.text} bold>
                Pi Chat
              </Text>
              <Text color={color.muted}>{'  ' + (width >= 68 ? buildLabel : 'v' + pkg.version)}</Text>
            </Box>
            {project && <Cut text={project} width={card - (logo ? 27 : frame ? 6 : 4)} tone={color.muted} />}
            <Box marginTop={height >= 9 ? 1 : 0}>
              <HitBox
                height={1}
                onPress={onResume}
                aria-role="button"
                aria-label={tr('恢复会话', 'Resume session')}
              >
                <Text color={color.brand}>{tr('恢复会话', 'Resume session')}</Text>
                <Text color={color.muted}>{'  Ctrl+R'}</Text>
              </HitBox>
            </Box>
            {logo && widthOf(keys) <= card - 27 && <Text color={color.muted}>{keys}</Text>}
          </Box>
        </Box>
      )}
      {!!visibleHints.length && (
        <Box flexDirection="column" width={card} alignItems="center" marginTop={1}>
          {visibleHints.map((hint) => (
            <Cut key={hint} text={hint} width={Math.min(card, widthOf(hint))} tone={color.muted} />
          ))}
        </Box>
      )}
    </Box>
  );
});

export const buildLabel =
  'v' +
  pkg.version +
  ('gitHead' in pkg && typeof pkg.gitHead === 'string' ? ' · ' + pkg.gitHead.slice(0, 8) : '');

export const CHANGELOG = [
  {label: 'Pi Chat v' + pkg.version},
  {label: tr('会话筛选和预览', 'Session filters')},
  {label: tr('协作任务中心', 'Live agent tasks')},
  {label: tr('工具耗时与错误', 'Tool log')},
  {label: tr('输入历史检索', 'Prompt history')},
  {label: tr('分类审阅变更', 'Git review')},
  {label: tr('F2 自定义快捷键', 'F2 Function keys')},
  {label: tr('工具分组与本轮变更', 'Tools and changes')},
  {label: tr('分屏提示与状态栏预设', 'Split and status bar')},
  {label: tr('多 Agent 协作中心菜单', 'Agent collaboration')},
  {label: tr('@ 委派独立任务', 'Delegate with @')},
  {label: tr('跨窗口交接', 'Window handoff')},
  {label: tr('@ 补全窗口与 Agent', 'Inline @ completion')},
  {label: tr('新增启动页与更新记录', 'Welcome screen')},
  {label: tr('底栏显示分支和用量', 'Branch and usage')},
  {label: tr('弹窗沿用终端底色', 'Terminal backgrounds')},
  {label: tr('回复显示耗时和速率', 'Timing and speed')},
  {label: tr('支持中文后输入 / 补全', 'CJK slash completion')},
];

export type InlineAction = {
  id: string;
  label: string;
  shortLabel?: string;
  tone?: keyof typeof color;
  disabled?: boolean;
  hitId?: string;
  action: () => void;
};

export type PanelAction = {
  id: string;
  key?: string;
  keyLabel?: string;
  label: string;
  shortLabel?: string;
  tone?: keyof typeof color;
  priority?: number;
  hitId?: string;
  action: () => void;
};

export type Choice = {
  collabRunId?: string;
  collabRunAliases?: string[];
  collabAgent?: import('./subagents.js').SubagentAgent;
  session?: Session;
  snippet?: string;
  inspectEntry?: import('./inspector.js').EnvironmentEntry;
  toolItem?: import('./transcript.js').ToolItem;
  diffFile?: import('./git.js').GitDiffFile;
  jobId?: number;
  logLineId?: number;
  queueItemId?: number;
  inlineActions?: InlineAction[];
  openFile?: () => void;
  anchor?: number;
  label: string;
  group?: string;
  tone?: keyof typeof color;
  bg?: keyof typeof color;
  detail?: string;
  search?: string;
  active?: boolean;
  keepOpen?: boolean;
  preview?: string[];
  action?: () => void;
};
export type ChoicePanel = {
  loading?: boolean;
  notice?: {text: string; kind: 'info' | 'warning' | 'success' | 'input'};
  patch?: boolean;
  viewerCount?: number;
  viewerIndex?: number;
  viewerHit?: {row: number; column: number; end: number};
  footerActions?: PanelAction[];
  sessionHub?: boolean;
  inspectOverview?: boolean;
  sessionTab?: number;
  tabLabels?: string[];
  title?: string;
  groupLabel?: string;
  description?: string;
  descriptionRows?: number;
  search?: Draft;
  options?: Choice[];
  field?: Draft;
  fieldRows?: number;
  emptyLabel?: string;
  placeholder?: string;
  readonly?: boolean;
  gauge?: ContextGauge;
  breakdown?: ContextSegment[];
  metrics?: [string, string][];
  variant?: 'picker' | 'context' | 'actions' | 'dashboard' | 'diff' | 'plan';
  compact?: boolean;
  codeOffset?: number;
};

export type SlashItem = {
  id?: string;
  command: string;
  description: string;
  badge?: string;
  fromPi?: boolean;
};

function workspacePath(cwd: string, width: number) {
  const home = homedir();
  const path = oneLine(cwd === home || cwd.startsWith(home + sep) ? '~' + cwd.slice(home.length) : cwd);
  if (widthOf(path) <= width) return path;

  // Keep complete trailing directories, including the project name, whenever possible.
  const parts = path.split(sep);
  let tail = parts.pop()!;
  if (widthOf(tail) + 2 > width) return clip(tail, width);
  while (parts.length > 1) {
    const next = parts.pop() + sep + tail;
    if (widthOf(next) + 2 > width) break;
    tail = next;
  }
  return '…' + sep + tail;
}

export function WorkspaceLabel({
  width,
  cwd,
  branch,
  git,
  onBranch,
  onProject,
}: {
  width: number;
  cwd: string;
  branch?: GitHead;
  git?: GitStatus;
  onBranch: () => void;
  onProject?: () => void;
}) {
  const name =
    branch && width >= 14
      ? clip((branch.detached ? 'HEAD ' : '') + branch.name, Math.min(24, Math.floor(width / 2) - 1)) +
        (git?.dirty ? '*' : '')
      : '';
  const branchLabel = name && IS_REX && width >= 22 ? '\uf418 ' + name : name;
  const folder = workspacePath(cwd, width - (name ? widthOf(branchLabel) + 3 : 0));
  return (
    <Box>
      {name && (
        <>
          <Action
            label={branchLabel}
            ariaLabel={tr('切换 Git 分支', 'Switch Git branch')}
            padding={0}
            tone={color.secondary}
            onPress={onBranch}
          />
          <Text color={color.faint}> · </Text>
        </>
      )}
      {onProject ? (
        <Action
          label={folder}
          ariaLabel={tr('切换 Rex 工作区', 'Switch Rex workspace')}
          padding={0}
          tone={color.muted}
          onPress={onProject}
        />
      ) : (
        <Text color={color.muted}>{folder}</Text>
      )}
    </Box>
  );
}

export function composerTriggerLayout(width: number, model: string, thinking: string, reserve = 0) {
  const levelLabel = clip(thinking, Math.min(8, Math.max(2, width - reserve - 10)));
  const levelOffset = width - 4 - widthOf(levelLabel);
  const short = model.replace(
    /^claude[- ](sonnet|opus|haiku)[- ](\d+)[.-](\d+)(?:-\d{8})?$/i,
    (_, family: string, major, minor) =>
      family[0]!.toUpperCase() + family.slice(1) + ' ' + major + '.' + minor,
  );
  const modelLabel = clip(width < 60 ? short : model, Math.max(3, levelOffset - 3 - Math.max(5, reserve)));
  const modelOffset = levelOffset - 3 - widthOf(modelLabel);
  return {modelLabel, levelLabel, levelOffset, modelOffset};
}

const INLINE_GUIDE_LABEL_WIDTH =
  widthOf(tr('Enter 引导 · Alt+Enter 排队', 'Enter Steer · Alt+Enter Queue')) + 6;

export const Composer = memo(function Composer({
  layout,
  value,
  view,
  model,
  thinking,
  busy,
  canGuide = busy,
  stopping = false,
  ready,
  offline,
  focused = true,
  planMode = false,
  onEdit,
  onStash,
  onModel,
  onThinking,
  filenames = [],
  onManage,
}: {
  layout: Layout;
  value: string;
  view: ReturnType<typeof editorView>;
  model: string;
  thinking: string;
  busy: boolean;
  canGuide?: boolean;
  stopping?: boolean;
  ready: boolean;
  offline?: boolean;
  focused?: boolean;
  planMode?: boolean;
  theme?: typeof color;
  onStash?: () => void;
  onEdit: (point: Point) => void;
  filenames?: string[];
  onManage?: () => void;
  onModel: () => void;
  onThinking: () => void;
}) {
  const width = layout.lane;
  const inner = width - 2;
  const textWidth = inner - 4;
  const trimmedStart = value.trimStart();
  const isLocalShell = trimmedStart.startsWith('!!');
  const isShell = !isLocalShell && trimmedStart.startsWith('!');
  const blocked = busy && !canGuide;
  const modeBadge = blocked
    ? {
        labels: stopping
          ? [tr('正在停止', 'Stopping'), tr('停止中', 'Stop')]
          : [tr('任务运行中', 'Task running'), tr('运行中', 'Running')],
        glyph: '·',
        tone: color.muted,
      }
    : isLocalShell
      ? {labels: [tr('仅本地执行', 'Local only'), tr('仅本地', 'Local')], glyph: '$', tone: color.warning}
      : isShell
        ? {
            labels: [tr('! Shell · 写入上下文', '! Shell · Add to context'), tr('写入上下文', 'To context')],
            glyph: '$',
            tone: color.warning,
          }
        : planMode
          ? {
              labels: [tr('◇ Plan 只读', '◇ Plan read-only'), tr('只读', 'Read-only')],
              glyph: '◇',
              tone: color.codeKeyword,
            }
          : busy
            ? {
                labels: [
                  tr('Enter 引导 · Alt+Enter 排队', 'Enter Steer · Alt+Enter Queue'),
                  tr('Enter 引导', 'Enter Steer'),
                  tr('引导', 'Steer'),
                ],
                glyph: '▸',
                tone: color.inlineCode,
              }
            : undefined;
  const baseTrigger =
    canGuide && !value && !planMode && !filenames.length
      ? composerTriggerLayout(width, model, thinking)
      : undefined;
  const inlineGuide = Boolean(baseTrigger && baseTrigger.modelOffset < INLINE_GUIDE_LABEL_WIDTH);
  const hideBadge = inlineGuide || (blocked && !value);
  const minimum = modeBadge && !hideBadge ? widthOf(modeBadge.labels.at(-1)!) + 6 : 0;
  const {modelLabel, levelLabel, modelOffset} =
    !minimum && baseTrigger ? baseTrigger : composerTriggerLayout(width, model, thinking, minimum);
  const rule =
    isLocalShell || isShell
      ? color.warning
      : planMode
        ? color.codeKeyword
        : focused
          ? color.borderActive
          : color.border;
  const glyph = modeBadge ? modeBadge.glyph : '❯';
  const glyphTone = modeBadge ? modeBadge.tone : focused ? color.brand : color.muted;
  const statusHint = offline
    ? tr('可继续编辑草稿', 'Edit draft')
    : stopping
      ? tr('正在停止任务…', 'Stopping…')
      : blocked
        ? tr('任务运行中 · Esc 停止', 'Running · Esc Stop')
        : !ready && !busy
          ? tr('可继续编辑草稿', 'Edit draft')
          : filenames.length
            ? tr('添加说明或直接发送…', 'Add a note or send…')
            : planMode
              ? tr('Plan 模式 · 输入需求生成只读方案…', 'Plan · Describe a task…')
              : inlineGuide
                ? width < 30
                  ? tr('↵ 引导 · Alt+↵ 排队', '↵ Steer · Alt+↵ Queue')
                  : tr('Enter 引导 · Alt+↵ 排队', 'Enter Steer · Alt+↵ Queue')
                : busy
                  ? tr('输入补充要求…', 'Add instructions…')
                  : '';
  // The terminal draws IME preedit at the cursor before Ink receives any text.
  const shortcuts = tr('/ 命令 · @ 文件', '/ Commands · @ Files');
  const hint = value ? '' : statusHint || (textWidth >= widthOf(shortcuts) + 20 ? shortcuts : '');
  const side = <Text color={rule}>│</Text>;
  const draftCounter = view.canExpand
    ? tr('Alt+E 展开', 'Alt+E Expand')
    : value && (view.lineCount > 1 || value.length >= 120)
      ? tr(`${view.lineCount} 行 · ${value.length} 字`, `${view.lineCount} lines · ${value.length} chars`)
      : '';
  const badge = hideBadge ? undefined : modeBadge?.labels.find((label) => widthOf(label) + 6 <= modelOffset);
  const combined = [badge, draftCounter].filter(Boolean).join(' · ');
  const leftLabel = widthOf(combined) + 6 <= modelOffset ? combined : (badge ?? '');
  const leftTone = badge && modeBadge ? modeBadge.tone : color.muted;
  const showLeftBadge = Boolean(leftLabel);
  const direction =
    view.activeLine < view.top ? ' ↑' : view.activeLine >= view.top + layout.inputRows ? ' ↓' : '';
  const position =
    view.lineCount > 1 && inner >= 22 ? view.activeLine + 1 + '/' + view.lineCount + direction : '';
  const stashLabel = tr('暂存草稿 · Ctrl+S', 'Stashed · Ctrl+S');
  const ruleWidth = inner - (position ? widthOf(position) + 3 : 0);
  const stash = ruleWidth >= widthOf(stashLabel) + 3 ? stashLabel : 'Ctrl+S';
  const fill = Math.max(0, ruleWidth - (onStash ? widthOf(stash) + 3 : 0));

  return (
    <Box width={width} height={layout.formHeight} flexDirection="column">
      <Box height={1}>
        <Text color={rule}>
          {position ? '╭─ ' : '╭'}
          {position && <Text color={color.secondary}>{position} </Text>}
          {'─'.repeat(fill)}
        </Text>
        {onStash && <Action label={stash} onPress={onStash} />}
        <Text color={rule}>{onStash ? '─╮' : '╮'}</Text>
      </Box>
      <Box height={layout.inputRows}>
        <Text color={rule}>{Array(layout.inputRows).fill('│').join('\n')}</Text>
        <HitBox
          width={inner}
          height={layout.inputRows}
          flexDirection="column"
          onPress={onEdit}
          aria-role="textbox"
          aria-label={tr('消息', 'Message')}
          aria-state={{multiline: true}}
        >
          {Array.from({length: layout.inputRows}, (_, index) => (
            <Row key={index} width={inner}>
              <Text color={glyphTone}>{index === 0 ? ` ${glyph} ` : '   '}</Text>
              {index === 0 && hint ? (
                <Box width={textWidth} justifyContent="flex-end">
                  <Cut text={hint} width={Math.min(textWidth, widthOf(hint))} tone={color.muted} />
                </Box>
              ) : (
                <PromptText
                  text={view.rows[index] ?? ''}
                  width={textWidth}
                  isFirstLine={index === 0}
                  chips={view.chipRanges?.[index]}
                  highlight={view.highlights?.[index]}
                />
              )}
            </Row>
          ))}
        </HitBox>
        <Text color={rule}>{Array(layout.inputRows).fill('│').join('\n')}</Text>
      </Box>
      {filenames.length > 0 && (
        <Row width={width}>
          {side}
          <Row width={inner} padding={2}>
            <Action
              label={clip(
                filenames.length + tr(' 个附件 · ', ' attachments · ') + filenames.join('  '),
                textWidth - 7,
              )}
              padding={0}
              onPress={onManage}
              tone={color.text}
            />
            <Action label={tr('管理', 'Manage')} onPress={onManage} />
          </Row>
          {side}
        </Row>
      )}
      <Row width={width}>
        {showLeftBadge ? (
          <>
            <Text color={rule}>╰─ </Text>
            <Text color={leftTone}>{leftLabel}</Text>
            <Text color={rule}>
              {' ' + '─'.repeat(Math.max(0, modelOffset - 5 - widthOf(leftLabel))) + ' '}
            </Text>
          </>
        ) : (
          <Text color={rule}>{'╰' + '─'.repeat(Math.max(0, modelOffset - 2)) + ' '}</Text>
        )}
        <Action
          label={modelLabel}
          ariaLabel={tr('选择模型', 'Choose model')}
          padding={0}
          disabled={!ready}
          tone={ready ? color.secondary : color.muted}
          onPress={onModel}
        />
        <Text color={color.faint}> · </Text>
        <Action
          label={levelLabel}
          ariaLabel={tr('推理级别', 'Reasoning')}
          padding={0}
          disabled={!ready}
          tone={color.muted}
          onPress={onThinking}
        />
        <Text color={rule}> ──╯</Text>
      </Row>
    </Box>
  );
});

export function slashBounds(layout: Layout, count: number) {
  const hint = Number(layout.formY >= 6);
  const height = Math.min(count, Math.max(1, Math.min(7, layout.formY - 3 - hint))) + 2 + hint;
  const width = Math.min(layout.lane, 58);
  return {
    x: layout.laneLeft + Math.floor((layout.lane - width) / 2),
    y: Math.max(0, layout.formY - height),
    width,
    height,
  };
}

export const SlashPopup = memo(function SlashPopup({
  layout,
  items,
  selected,
  onChoose,
}: {
  layout: Layout;
  items: SlashItem[];
  selected: number;
  theme?: typeof color;
  onChoose: (index: number) => void;
}) {
  if (!items.length) return null;
  const safeSelected = Math.max(0, Math.min(selected, items.length - 1));
  const {x, width, height, y: top} = slashBounds(layout, items.length);
  const hint =
    layout.formY < 6
      ? ''
      : width >= 47
        ? tr(
            '↑↓ 选择 · Tab 补全 · Enter 确认 · Esc 关闭',
            '↑↓ Move · Tab Complete · Enter Select · Esc Close',
          )
        : width >= 36
          ? tr('Tab 补全 · Enter 确认 · Esc 关闭', 'Tab Complete · Enter Select · Esc Close')
          : tr('Tab 补全 · Enter 确认', 'Tab Complete · Enter Select');
  const visible = height - 2 - Number(Boolean(hint));
  const first = Math.max(0, Math.min(safeSelected - Math.floor(visible / 2), items.length - visible));
  const slice = items.slice(first, first + visible);
  const inner = width - 2;
  const bodyWidth = inner - 2;
  const cmdCol = Math.min(
    Math.max(18, Math.floor(bodyWidth * 0.52)),
    Math.max(10, ...slice.map((item) => widthOf(item.command) + 2)),
  );
  return (
    <HitBox
      scope="main"
      layer={LAYER.popup}
      onPress={() => {
        /* Keep clicks within popup. */
      }}
      position="absolute"
      left={x}
      top={top}
      width={width}
      height={height}
      flexDirection="column"
      borderStyle="single"
      borderColor={color.borderActive}
    >
      {slice.map((item, idx) => {
        const actual = first + idx;
        const active = actual === safeSelected;
        const badge = item.badge ?? '';
        const descWidth = Math.max(4, bodyWidth - cmdCol - widthOf(badge) - (badge ? 2 : 0));
        return (
          <HitBox
            key={item.id ?? item.command}
            scope="main"
            layer={LAYER.popup}
            onPress={() => onChoose(actual)}
            width={inner}
            height={1}
            paddingX={1}
            backgroundColor={active ? color.selected : undefined}
          >
            <Between
              left={
                <Box>
                  <Box width={cmdCol}>
                    <Cut text={item.command} width={cmdCol - 1} tone={color.text} bold={active} />
                  </Box>
                  <Cut text={item.description} width={descWidth} tone={active ? color.text : color.muted} />
                </Box>
              }
              right={badge && <Text color={color.faint}>{badge}</Text>}
            />
          </HitBox>
        );
      })}
      {hint && (
        <Row width={inner} padding={1}>
          <Cut text={hint} width={bodyWidth} tone={color.muted} />
        </Row>
      )}
    </HitBox>
  );
});

// Group headings consume cells, but never occupy a keyboard or mouse selection index.
function choiceWindow(
  options: Choice[],
  selected: number,
  available: number,
  limit: number,
  scrollOnly: boolean,
) {
  const total = options.length;
  const count = Math.min(total, available, limit);
  const maxSelect = Math.max(0, total - (scrollOnly ? count : 1));
  const active = Math.max(0, Math.min(selected, maxSelect));
  const first = scrollOnly ? active : Math.max(0, Math.min(active - Math.floor(count / 2), total - count));
  const excerpts = Boolean(options[active]?.session && !options[active]?.group && !scrollOnly);
  const inlineBar = Boolean(!scrollOnly && options[active]?.inlineActions?.length);
  if ((!excerpts && !options[active]?.group && !inlineBar) || available < 2)
    return {first, count, maxSelect, headings: [], listHeight: Math.max(1, count)};
  if (scrollOnly) {
    const gap = available >= 12 ? 1 : 0;
    const fitFrom = (startIdx: number) => {
      let endIdx = startIdx;
      let usedRows = 0;
      while (endIdx < total && endIdx - startIdx < limit) {
        const add =
          endIdx === startIdx
            ? options[endIdx]?.group
              ? 2
              : 1
            : options[endIdx]?.group && options[endIdx]?.group !== options[endIdx - 1]?.group
              ? 2 + gap
              : 1;
        if (usedRows + add > available) break;
        usedRows += add;
        endIdx++;
      }
      return {shownCount: Math.max(1, endIdx - startIdx), usedRows: Math.max(1, usedRows)};
    };
    const probe = fitFrom(0);
    const scrollMax = Math.max(0, total - probe.shownCount);
    const startIdx = Math.max(0, Math.min(selected, scrollMax));
    const {shownCount, usedRows} = fitFrom(startIdx);
    const headings = options
      .slice(startIdx, startIdx + shownCount)
      .map((option, i) =>
        option.group && (i === 0 || option.group !== options[startIdx + i - 1]?.group)
          ? option.group
          : undefined,
      );
    return {
      first: startIdx,
      count: shownCount,
      maxSelect: Math.max(0, total - shownCount),
      headings,
      listHeight: usedRows,
    };
  }

  let start = active;
  let end = active + 1;
  const extraInline = inlineBar ? 1 : 0;
  const rowCost = (i: number) => (excerpts && options[i]?.snippet ? 2 : 1);
  let used = (excerpts ? rowCost(active) : options[active]?.group ? 2 : 1) + extraInline;
  const gap = available >= 12 ? 1 : 0;
  const cost = (i: number) =>
    options[i]?.group && options[i]?.group !== options[i - 1]?.group ? 2 + gap : 1;
  while (end - start < limit) {
    const before = start > 0 ? (excerpts ? rowCost(start - 1) : cost(start)) : Infinity;
    const after = end < total ? (excerpts ? rowCost(end) : cost(end)) : Infinity;
    if (used + Math.min(before, after) > available) break;
    if (used + after > available || (used + before <= available && active - start < end - active - 1)) {
      start--;
      used += before;
    } else {
      end++;
      used += after;
    }
  }
  const headings = options
    .slice(start, end)
    .map((option, i) =>
      option.group && (i === 0 || option.group !== options[start + i - 1]?.group) ? option.group : undefined,
    );
  return {first: start, count: end - start, maxSelect, headings, listHeight: used};
}

export function measurePanel(layout: Layout, panel: ChoicePanel, selected: number, previewOffset = 0) {
  const actions = panel.variant === 'actions';
  const dashboard = panel.variant === 'dashboard';
  const diffView = panel.variant === 'diff';
  const planView = panel.variant === 'plan';
  const splitMode =
    !panel.sessionHub && panel.codeOffset === undefined && (dashboard || diffView || planView);
  const targetWidth = panel.compact
    ? 36
    : actions || panel.variant === 'context'
      ? 56
      : diffView
        ? 104
        : planView
          ? 98
          : panel.sessionHub
            ? 72
            : dashboard
              ? 92
              : panel.variant === 'picker'
                ? 72
                : 66;
  const width =
    panel.codeOffset !== undefined
      ? Math.max(layout.lane, layout.columns - 2)
      : Math.min(layout.lane, targetWidth);
  const padX = width >= 36 ? 3 : 2;
  const bodyWidth = width - 2 - padX * 2;
  const maxHeight = layout.rows - 2 * (layout.rows - layout.footerY);
  const roomy = maxHeight >= (panel.variant === 'context' ? 15 : 13);
  const topPad = roomy ? 1 : 0;
  const bottomPad = topPad;
  const hasFooter = Boolean(
    !panel.compact &&
      !panel.gauge &&
      (roomy || (diffView && maxHeight >= 10) || (panel.footerActions?.length && maxHeight >= 8)),
  );
  const searchY = 1 + topPad;
  const searchRows = panel.search ? 1 + topPad : 0;
  const descriptionRows =
    panel.variant === 'context' ? 1 : maxHeight >= 10 ? (panel.descriptionRows ?? 2) : 2;
  const hasTabs = Boolean(panel.tabLabels || panel.sessionHub);
  const description =
    panel.description && !panel.sessionHub
      ? wrap(panel.description, bodyWidth).slice(0, descriptionRows - Number(hasTabs))
      : [];
  const descriptionHeight = Number(hasTabs) + description.length;
  const stats = panel.metrics ?? [];
  const descriptionGap = descriptionHeight > 0 && !panel.gauge && !stats.length && topPad > 0 ? 1 : 0;
  const hasGroup = Boolean(panel.groupLabel && roomy);
  const leadingBase = searchY + searchRows + descriptionHeight + descriptionGap + Number(hasGroup);
  const noticeRows = panel.notice && !hasFooter ? 1 : 0;
  const footerRows = bottomPad + (hasFooter ? 2 : 0) + noticeRows + 1;
  const showMeter = maxHeight >= 9;
  const showBreakdown = Boolean(panel.breakdown?.length && showMeter && maxHeight >= 14);
  const gaugeRows = panel.gauge ? 1 + Number(showMeter) + (showBreakdown ? 2 : 0) + 2 * topPad : 0;
  const statsHeading = stats.length > 0 && maxHeight >= 10;
  const leading = leadingBase + gaugeRows + stats.length + Number(statsHeading) + (stats.length ? topPad : 0);
  const available = Math.max(1, maxHeight - leading - footerRows);
  const fieldRows = panel.field ? Math.min(panel.fieldRows ?? 1, available) : 0;
  const scrollOnly = Boolean(panel.readonly && panel.codeOffset === undefined);
  const limit =
    panel.codeOffset !== undefined || actions
      ? available
      : diffView
        ? Math.min(16, available)
        : dashboard
          ? Math.min(12, available)
          : panel.variant === 'picker'
            ? 14
            : 9;
  const window = choiceWindow(panel.options ?? [], selected, available, limit, scrollOnly);
  const splitActive = splitMode && bodyWidth >= 56 && (panel.options?.length ?? 0) > 0;
  const listWidth = splitActive
    ? Math.floor(bodyWidth * (planView ? 0.34 : diffView ? 0.38 : 0.5))
    : bodyWidth;
  const minSplitRows = diffView || planView ? 14 : 10;
  const dashboardRows = splitActive
    ? Math.min(available, Math.max(window.listHeight, minSplitRows))
    : window.listHeight;
  const height = leading + (fieldRows || dashboardRows) + footerRows;
  const x = layout.laneLeft + Math.floor((layout.lane - width) / 2);
  const y = Math.max(0, Math.floor((layout.rows - height) / 2));
  const previewWidth = Math.max(12, bodyWidth - listWidth - 3);
  const selectedOption = panel.options?.[Math.max(0, Math.min(selected, window.maxSelect))];
  const source = selectedOption?.preview;
  const previewLines = splitActive
    ? formatSplitPreview(source, previewWidth, diffView, previewOffset + dashboardRows + 1)
    : [];
  const previewTop = Math.max(0, Math.min(previewOffset, previewLines.length - dashboardRows));
  const splitPreview = splitActive
    ? {
        lines: previewLines.slice(previewTop, previewTop + dashboardRows),
        top: previewTop,
        more: previewLines.length > previewTop + dashboardRows,
        rect: {
          x: x + 1 + padX + listWidth + 3,
          y: y + leading,
          width: previewWidth,
          height: dashboardRows,
        },
      }
    : undefined;

  return {
    splitActive,
    splitPreview,
    listWidth,
    width,
    padX,
    bodyWidth,
    height,
    x,
    y,
    leading,
    description,
    descriptionGap,
    fieldRows,
    dashboardRows,
    ...window,
    stats,
    statsHeading,
    showMeter,
    showBreakdown,
    searchY,
    hasGroup,
    hasFooter,
    topPad,
    bottomPad,
    scrollOnly,
    groupGap: available >= 12,
  };
}

type SplitPreviewLine = {text: string; tone: keyof typeof color; bg?: keyof typeof color; bold?: boolean};

export function formatSplitPreview(
  lines: readonly string[] | undefined,
  width: number,
  diffMode: boolean,
  maxRows = Infinity,
): SplitPreviewLine[] {
  if (!lines?.length || width < 4 || maxRows <= 0) return [];
  const limit = Math.min(lines.length, maxRows);
  if (diffMode) {
    const classify = createDiffClassifier();
    const out: SplitPreviewLine[] = [];
    for (let i = 0; i < limit; i++) {
      const line = lines[i]!;
      if (i === 0) {
        out.push({text: clip(line, width), tone: 'text', bold: true});
        continue;
      }
      const kind = classify(line);
      if (kind === 'add') out.push({text: clip(line, width), tone: 'success', bg: 'diffAddBg'});
      else if (kind === 'remove') out.push({text: clip(line, width), tone: 'error', bg: 'diffDelBg'});
      else if (
        line.startsWith('@@') ||
        line.startsWith('diff --') ||
        line.startsWith('index ') ||
        kind === 'header'
      ) {
        out.push({text: clip(line, width), tone: 'muted'});
      } else {
        out.push({text: clip(line, width), tone: 'secondary'});
      }
    }
    return out;
  }
  const out: SplitPreviewLine[] = [];
  for (let i = 0; i < lines.length && out.length < maxRows; i++) {
    const line = lines[i]!;
    if (i === 0) out.push({text: clip(line, width), tone: 'text', bold: true});
    else if (i === 1) out.push({text: clip(line, width), tone: 'muted'});
    else if (!line) out.push({text: '', tone: 'secondary'});
    else {
      for (const wrapped of wrap(line, width)) {
        out.push({text: wrapped, tone: 'secondary'});
        if (out.length >= maxRows) break;
      }
    }
  }
  return out;
}

function DiffStatDetail({detail}: {detail: string}) {
  const parts = detail.split(' ');
  return (
    <Box>
      {parts.map((part, i) => {
        const tone = part.startsWith('+') ? color.success : part.startsWith('-') ? color.error : color.muted;
        return (
          <Text key={i} color={tone}>
            {(i > 0 ? ' ' : '') + part}
          </Text>
        );
      })}
    </Box>
  );
}

function GroupRule({label, width}: {label: string; width: number}) {
  const name = clip(label, width - 4);
  return (
    <Row width={width}>
      <Text color={color.muted} bold>
        {name}{' '}
      </Text>
      <Text color={color.borderActive}>{'─'.repeat(width - widthOf(name) - 1)}</Text>
    </Row>
  );
}

function ContextMeter({gauge, width, showMeter}: {gauge: ContextGauge; width: number; showMeter: boolean}) {
  const used =
    !showMeter && gauge.tokens ? gauge.tokens + ' · ' + gauge.label : (gauge.tokens ?? gauge.label);
  const length = width - widthOf(gauge.label) - 2;
  const filled = Math.round((length * parseInt(gauge.label, 10)) / 100);
  return (
    <>
      <Row width={width}>
        <Between
          left={<Text color={color.secondary}>{tr('已用', 'Used')}</Text>}
          right={<Cut text={used} width={width - 5} />}
        />
      </Row>
      {showMeter && (
        <Row width={width}>
          <Text color={gauge.tone}>{'━'.repeat(filled)}</Text>
          <Text color={color.border}>{'─'.repeat(length - filled)}</Text>
          <Text color={gauge.tone}> {gauge.label}</Text>
        </Row>
      )}
    </>
  );
}

function ContextBreakdownBar({segments, width}: {segments: readonly ContextSegment[]; width: number}) {
  if (!segments.length || width < 8) return null;
  let remaining = width;
  const widths = segments.map((seg, idx) => {
    if (idx === segments.length - 1) return Math.max(0, remaining);
    const w = Math.max(seg.percent > 0 ? 1 : 0, Math.round((width * seg.percent) / 100));
    const clamped = Math.min(w, Math.max(0, remaining - (segments.length - 1 - idx)));
    remaining -= clamped;
    return clamped;
  });
  const fullLegend = segments.map((s) => `${s.label} ${s.percent}%`).join(' · ');
  const legend =
    widthOf(fullLegend) <= width ? fullLegend : segments.map((s) => `${s.label}${s.percent}%`).join(' ');
  return (
    <>
      <Row width={width}>
        {segments.map((seg, idx) =>
          widths[idx]! > 0 ? (
            <Text key={seg.id} color={color[seg.tone]}>
              {'━'.repeat(widths[idx]!)}
            </Text>
          ) : null,
        )}
      </Row>
      <Row width={width}>
        <Cut text={legend} width={width} tone={color.muted} />
      </Row>
    </>
  );
}

export function modalDragSurface(
  metrics: ReturnType<typeof measurePanel>,
  panel: ChoicePanel,
): {rect: ModalDragRect; lines: string[]; scroll: number} | undefined {
  const {x, y, padX, bodyWidth, leading, count, first, splitPreview} = metrics;
  const options = panel.options?.slice(first, first + count) ?? [];
  if (splitPreview) return {rect: splitPreview.rect, lines: splitPreview.lines.map((l) => l.text), scroll: 0};
  if (panel.codeOffset !== undefined && options.length > 0) {
    const visible = options.map((o) => cellWindow(o.label, panel.codeOffset!, bodyWidth));
    return {
      rect: {x: x + 1 + padX, y: y + leading, width: bodyWidth, height: options.length},
      lines: visible,
      scroll: 0,
    };
  }
  return undefined;
}

function matchExcerpt(text: string, query: string, width: number) {
  const offset = text.toLowerCase().indexOf(query.trim().toLowerCase());
  if (offset <= 0) return clip(text, width);
  const before = widthOf(text.slice(0, offset));
  const start = Math.max(0, before - Math.max(0, Math.floor((width - widthOf(query) - 2) / 2)));
  return start ? '…' + cellWindow(text, start, width - 1) : clip(text, width);
}

function Matched({
  text,
  query,
  exact,
  active,
}: {
  text: string;
  query?: string;
  exact?: boolean;
  active?: number;
}) {
  if (!query) return <Text>{text}</Text>;
  const ranges = exact ? [] : (fuzzyMatch(text, query)?.ranges ?? []);
  if (exact) {
    const lower = text.toLowerCase(),
      needle = query.toLowerCase();
    if (active === 0 && lower && needle.startsWith(lower) && needle.length > lower.length)
      ranges.push({start: 0, end: text.length});
    for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + needle.length))
      ranges.push({start: i, end: i + needle.length});
  }
  let pos = 0;
  const nodes: React.ReactNode[] = [];
  for (const {start, end} of ranges) {
    const selected = active !== undefined && widthOf(text.slice(0, start)) === active;
    nodes.push(
      text.slice(pos, start),
      <Text
        key={start}
        bold
        underline
        color={selected ? color.canvas : color.codeType}
        backgroundColor={selected ? color.brand : undefined}
      >
        {text.slice(start, end)}
      </Text>,
    );
    pos = end;
  }
  return (
    <Text>
      {nodes}
      {text.slice(pos)}
    </Text>
  );
}
function ChoiceLabel({
  text,
  width,
  tone,
  bold,
  query,
  exact,
}: {
  exact?: boolean;
  text: string;
  width: number;
  tone?: string;
  bold?: boolean;
  query?: string;
}) {
  return (
    <Text color={tone} bold={bold} wrap="truncate-end">
      <Matched text={clip(text, width)} query={query} exact={exact} />
    </Text>
  );
}

function DelayedSpinner() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 150);
    return () => clearTimeout(timer);
  }, []);
  return visible ? <Spinner tone={color.brand} suffix=" " /> : <Text>{'  '}</Text>;
}

export const DialogPanel = memo(function DialogPanel({
  panel,
  selected,
  focusedAction = 0,
  metrics,
  fieldView,
  searchView,
  modalSelection,
  onSessionTab,
  onNew,
  onMore,
  onClose,
  onChoose,
  onNavigate,
  onSearch,
  onField,
}: {
  panel: ChoicePanel;
  selected: number;
  focusedAction?: number;
  metrics: ReturnType<typeof measurePanel>;
  fieldView?: ReturnType<typeof editorView>;
  searchView?: ReturnType<typeof editorView>;
  modalSelection?: Range;
  theme?: typeof color;
  onSessionTab?: (tab: number) => void;
  onNew?: () => void;
  onMore?: (session: Session) => void;
  onClose: () => void;
  onNavigate: (index: number) => void;
  onChoose: (index: number) => void;
  onSearch: (point: Point) => void;
  onField: (point: Point) => void;
}) {
  const {
    width,
    padX,
    bodyWidth,
    description,
    fieldRows,
    count,
    first,
    x,
    y,
    height,
    hasGroup,
    hasFooter,
    topPad,
    bottomPad,
    headings,
    maxSelect,
  } = metrics;
  const safeSelected = Math.max(0, Math.min(selected, maxSelect));
  const field = fieldView ?? (panel.field ? editorView(panel.field, bodyWidth, fieldRows) : undefined);
  const search = panel.search?.text
    ? (searchView ?? editorView(panel.search, bodyWidth - 2, 1)).rows[0]
    : undefined;
  const options = panel.options?.slice(first, first + count) ?? [];
  const actions = panel.variant === 'actions';
  const diffView = panel.variant === 'diff';
  const planView = panel.variant === 'plan';
  const splitDashboard = metrics.splitActive;
  const {listWidth} = metrics;
  const previewWidth = splitDashboard ? Math.max(12, bodyWidth - listWidth - 3) : 0;
  const totalOptions = panel.options?.length ?? 0;
  const paged = count < totalOptions && !panel.sessionHub;
  const add = panel.sessionHub ? (width >= 40 ? tr('+ 新建', '+ New') : '[+]') : '';
  const addWidth = add ? widthOf(add) + 2 : 0;
  const split = metrics.splitPreview;
  const pageBadge = [
    panel.viewerCount !== undefined &&
      (panel.patch ? tr('本页 ', 'Page ') : '') +
        (panel.viewerCount ? ((panel.viewerIndex ?? 0) % panel.viewerCount) + 1 : 0) +
        '/' +
        panel.viewerCount,
    panel.codeOffset !== undefined &&
      (
        (panel.codeOffset ? '‹ ' : '') +
        (panel.codeOffset ? String(panel.codeOffset + 1) : '') +
        (options.some((o) => widthOf(o.label) > bodyWidth + panel.codeOffset!) ? ' ›' : '')
      ).trim(),
    paged && width >= 44 && `${first + 1}-${Math.min(totalOptions, first + count)}/${totalOptions}`,
    split &&
      (split.top || split.more) &&
      tr('预览 ', 'Preview ') +
        (split.top + 1) +
        '–' +
        (split.top + split.lines.length) +
        (split.more ? ' ↓' : ''),
  ]
    .filter(Boolean)
    .join(' · ');
  const loading = panel.loading || (!panel.options && !panel.field && !panel.gauge);
  const pageBadgeReserve = (pageBadge ? widthOf(pageBadge) + 2 : 0) + (loading ? 2 : 0);
  const title = clip(panel.title ?? '', Math.max(4, width - (paged ? 18 : 12) - pageBadgeReserve - addWidth));
  const rule = '─'.repeat(
    Math.max(0, width - widthOf(title) - (paged ? 17 : 11) - pageBadgeReserve - addWidth),
  );
  const hasDetailCol =
    !panel.readonly && !actions && !splitDashboard && options.some((o) => Boolean(o.detail));
  const showDetailArrows =
    panel.inspectOverview &&
    options.every((o) => widthOf(o.label) + widthOf(o.detail ?? '') + 5 <= bodyWidth);
  const checkReserve = options.some((o) => o.active) ? 3 : 0;
  const labelCol = hasDetailCol
    ? Math.min(
        Math.floor((listWidth - checkReserve) * 0.54),
        Math.max(12, ...options.map((o) => widthOf(o.label) + 3)),
      )
    : Math.max(4, listWidth - checkReserve);
  const blank = <Row width={bodyWidth} />;
  const hints = panel.sessionHub
    ? [
        ['↑↓', tr('选择', 'Move')],
        [
          'Enter',
          panel.options?.[safeSelected]?.session?.archived ? tr('恢复', 'Restore') : tr('切换', 'Open'),
        ],
        ['Tab', tr('分类', 'Tabs')],
      ]
    : panel.codeOffset !== undefined
      ? [
          ...(panel.viewerCount !== undefined
            ? [['Enter/⇧Enter', tr('跳转', 'Jump')]]
            : [
                ['Ctrl+F', tr('查找', 'Find')],
                ['c', tr('复制', 'Copy')],
                ['←→', tr('横移', 'Pan')],
              ]),
          ...(panel.patch && panel.viewerCount === undefined
            ? [
                ['[ ]', 'hunk'],
                ['< >', tr('翻页', 'Page')],
                ['O', tr('打开', 'Open')],
                ['R', tr('引用', 'Quote')],
              ]
            : []),
          ['Esc', panel.viewerCount === undefined ? tr('关闭', 'Close') : tr('退出查找', 'End find')],
        ]
      : planView
        ? [
            ['a', tr('批准', 'Approve')],
            ['s', tr('修改', 'Edit')],
            ['v', tr('全文', 'Full')],
            ['c', tr('复制', 'Copy')],
            ['Esc', tr('关闭', 'Close')],
          ]
        : diffView && panel.options?.some((o) => o.openFile)
          ? [
              ['Enter', tr('查看', 'View')],
              ['O', tr('打开文件', 'Open file')],
              ['Esc', tr('关闭', 'Close')],
            ]
          : diffView
            ? [
                ['↑↓', tr('文件', 'File')],
                ['Enter', tr('展开 Diff', 'Expand diff')],
                ['Esc', tr('关闭', 'Close')],
              ]
            : panel.readonly
              ? [
                  ['↑↓', tr('滚动', 'Scroll')],
                  ...(panel.tabLabels ? [['Tab', tr('切换', 'Tabs')]] : []),
                  ['Esc', tr('关闭', 'Close')],
                ]
              : panel.field
                ? [
                    ['Enter', tr('确认', 'Confirm')],
                    ['Esc', tr('取消', 'Cancel')],
                  ]
                : [
                    ['↑↓', tr('移动', 'Move')],
                    ['Enter', tr('选择', 'Select')],
                    ['Esc', tr('关闭', 'Close')],
                  ];
  if (metrics.splitPreview && (metrics.splitPreview.more || metrics.splitPreview.top))
    hints.splice(1, 0, ['PgUp/Dn', tr('预览', 'Preview')]);
  const footerActions =
    panel.viewerCount === undefined && panel.footerActions?.length ? panel.footerActions : undefined;
  const actionLayout = (() => {
    if (!footerActions) return undefined;
    const gap = bodyWidth >= 60 ? 2 : 1;
    const escFull = {key: 'Esc', label: tr('关闭', 'Close')};
    const escShort = {key: 'Esc', label: ''};
    const measure = (items: readonly PanelAction[], useShort: boolean, esc: {key: string; label: string}) => {
      const widths = items.map((item) => {
        const k = item.keyLabel ?? item.key ?? '';
        const text = useShort ? (item.shortLabel ?? item.label) : item.label;
        return (k ? widthOf(k) + (text ? 1 : 0) : 0) + widthOf(text);
      });
      const escWidth = widthOf(esc.key) + (esc.label ? 1 + widthOf(esc.label) : 0);
      const total = widths.reduce((sum, w) => sum + w, 0) + escWidth + gap * items.length;
      return total;
    };
    if (measure(footerActions, false, escFull) <= bodyWidth)
      return {items: footerActions, useShort: false, esc: escFull, gap};
    if (measure(footerActions, true, escFull) <= bodyWidth)
      return {items: footerActions, useShort: true, esc: escFull, gap};
    if (measure(footerActions, true, escShort) <= bodyWidth)
      return {items: footerActions, useShort: true, esc: escShort, gap};
    // Keep highest-priority actions (default priority = 0) when terminal is very narrow.
    const kept = [...footerActions];
    while (kept.length > 1 && measure(kept, true, escShort) > bodyWidth) {
      let dropIdx = kept.length - 1;
      let maxPriority = kept[dropIdx]!.priority ?? 0;
      for (let i = kept.length - 2; i >= 0; i--) {
        const p = kept[i]!.priority ?? 0;
        if (p > maxPriority) {
          maxPriority = p;
          dropIdx = i;
        }
      }
      kept.splice(dropIdx, 1);
    }
    return {items: kept, useShort: true, esc: escShort, gap};
  })();
  const compactHints = hints.reduce((sum, h) => sum + widthOf(h.join(' ')) + 3, 0) > bodyWidth + 3;
  const short = bodyWidth < (panel.sessionHub ? 38 : 32);
  const labels = panel.tabLabels ?? sessionTabs;
  const tabEdge = (n: number) => Math.round((n * bodyWidth) / labels.length);
  const tabSize = Math.floor(bodyWidth / labels.length);
  function sessionRow(option: Choice, index: number, hovered: boolean) {
    const session = option.session!;
    const prefix = (hovered ? '▸' : ' ') + (option.active ? '●' : ' ') + (session.pinned ? '★' : ' ') + ' ';
    const time = option.detail || '';
    const more = 5;
    const title = clip(option.label, Math.max(1, listWidth - widthOf(prefix + time) - more - 1));
    return (
      <Box
        key={'session:' + session.id}
        width={listWidth}
        height={1}
        backgroundColor={hovered ? color.selected : undefined}
      >
        <HitBox
          width={listWidth - (hovered ? more : 0)}
          height={1}
          scope="dialog"
          layer={LAYER.dialog}
          onPress={() => onChoose(index)}
          aria-role="menuitem"
          aria-state={{selected: hovered}}
        >
          <Between
            left={
              <Text color={hovered || option.active ? color.text : color.secondary} bold={hovered}>
                <Text color={color.brand}>{prefix}</Text>
                <Matched text={title} query={panel.search?.text} />
              </Text>
            }
            right={
              <Text color={color.muted}>
                {time}
                {!hovered ? '     ' : ''}
              </Text>
            }
          />
        </HitBox>
        {hovered && (
          <Action
            label="···"
            scope="dialog"
            layer={LAYER.dialog}
            tone={color.brand}
            ariaLabel={tr('会话操作', 'Session actions')}
            onPress={() => onMore?.(session)}
          />
        )}
      </Box>
    );
  }
  const compactReview = short && diffView && panel.options?.some((o) => o.openFile);
  const noticeRow = panel.notice ? (
    <Row width={bodyWidth}>
      <Text
        color={
          panel.notice.kind === 'success'
            ? color.success
            : panel.notice.kind === 'warning' || panel.notice.kind === 'input'
              ? color.warning
              : color.muted
        }
      >
        {panel.notice.kind === 'success'
          ? '✓ '
          : panel.notice.kind === 'warning' || panel.notice.kind === 'input'
            ? '! '
            : '· '}
      </Text>
      <Cut
        text={oneLine(panel.notice.text)}
        width={Math.max(1, bodyWidth - 2)}
        tone={panel.notice.kind === 'warning' || panel.notice.kind === 'input' ? color.warning : color.text}
      />
    </Row>
  ) : null;

  return (
    <HitBox
      scope="dialog"
      layer={LAYER.dialog}
      onPress={() => {
        /* Keep clicks within the panel. */
      }}
      aria-role="menu"
      position="absolute"
      left={x}
      top={y}
      width={width}
      height={height}
      flexDirection="column"
    >
      <Row width={width}>
        <Text color={color.borderActive}>┌─ </Text>
        {loading && <DelayedSpinner />}
        <Text color={color.text} bold>
          {title}
        </Text>
        <Text color={color.borderActive}> {rule}</Text>
        {pageBadge && <Text color={color.muted}> {pageBadge} </Text>}
        {paged && (
          <>
            <Action
              label="↑"
              ariaLabel={tr('上一页', 'Previous')}
              scope="dialog"
              layer={LAYER.dialog}
              disabled={first === 0}
              onPress={() => onNavigate(Math.max(0, first - (metrics.scrollOnly ? count : 1)))}
            />
            <Action
              label="↓"
              ariaLabel={tr('下一页', 'Next')}
              scope="dialog"
              layer={LAYER.dialog}
              disabled={first + count >= totalOptions}
              onPress={() => onNavigate(Math.min(maxSelect, first + count))}
            />
          </>
        )}
        {add && (
          <Action
            label={add}
            ariaLabel={tr('新建会话', 'New session')}
            scope="dialog"
            layer={LAYER.dialog}
            onPress={onNew}
            tone={color.brand}
          />
        )}
        <Action
          label="[×]"
          ariaLabel={tr('关闭', 'Close')}
          scope="dialog"
          layer={LAYER.dialog}
          onPress={onClose}
          tone={color.muted}
        />
        <Text color={color.borderActive}>─┐</Text>
      </Row>
      <Box
        width={width}
        height={height - 2}
        borderStyle="single"
        borderTop={false}
        borderBottom={false}
        borderColor={color.borderActive}
        flexDirection="column"
        paddingX={padX}
      >
        {topPad > 0 && blank}
        {panel.search && (
          <>
            <HitBox
              scope="dialog"
              layer={LAYER.dialog}
              onPress={onSearch}
              width={bodyWidth}
              height={1}
              aria-role="textbox"
              aria-label={panel.placeholder ?? tr('搜索', 'Search')}
            >
              <Text color={color.muted}>⌕ </Text>
              <Cut
                text={search ?? panel.placeholder ?? tr('搜索…', 'Search…')}
                width={bodyWidth - 2}
                tone={panel.search.text ? color.text : color.muted}
              />
            </HitBox>
            {topPad > 0 && blank}
          </>
        )}
        {(panel.sessionHub || panel.tabLabels) && (
          <Row width={bodyWidth}>
            {labels.map((label, i) => {
              const active = i === (panel.sessionTab ?? 0);
              const cells = tabEdge(i + 1) - tabEdge(i);
              const brackets = active && widthOf(label) + 2 < tabSize;
              const text =
                !panel.sessionHub || widthOf(label) < tabSize
                  ? label
                  : tr(['近', '藏', '叉', '档'][i]!, ['Rec.', 'Pins', 'Fork', 'Arch'][i]!);
              return (
                <HitBox
                  key={label}
                  width={cells}
                  height={1}
                  justifyContent="center"
                  scope="dialog"
                  layer={LAYER.dialog}
                  aria-role="button"
                  aria-label={label}
                  aria-state={{selected: active}}
                  onPress={() => onSessionTab?.(i)}
                >
                  <Text
                    color={active ? color.brand : color.muted}
                    bold={active}
                    underline={active && !brackets}
                  >
                    {brackets ? '[' + label + ']' : clip(text, cells)}
                  </Text>
                </HitBox>
              );
            })}
          </Row>
        )}
        {description.map((text, index) => (
          <Row width={bodyWidth} key={index}>
            <Cut text={text} width={bodyWidth} tone={color.muted} />
          </Row>
        ))}
        {metrics.descriptionGap > 0 && blank}
        {panel.gauge && (
          <>
            {topPad > 0 && <GroupRule label={tr('上下文窗口', 'Context window')} width={bodyWidth} />}
            <ContextMeter gauge={panel.gauge} width={bodyWidth} showMeter={metrics.showMeter} />
            {metrics.showBreakdown && panel.breakdown && (
              <ContextBreakdownBar segments={panel.breakdown} width={bodyWidth} />
            )}
            {topPad > 0 && blank}
          </>
        )}
        {metrics.stats.length > 0 && (
          <>
            {metrics.statsHeading && <GroupRule label={tr('用量', 'Usage')} width={bodyWidth} />}
            {metrics.stats.map(([name, value]) => (
              <Row key={name} width={bodyWidth}>
                <Between
                  left={<Text color={color.secondary}>{name}</Text>}
                  right={<Cut text={value} width={bodyWidth - widthOf(name) - 1} />}
                />
              </Row>
            ))}
            {topPad > 0 && blank}
          </>
        )}
        {hasGroup && <GroupRule label={panel.groupLabel!} width={bodyWidth} />}
        {field && (
          <HitBox
            scope="dialog"
            layer={LAYER.dialog}
            onPress={onField}
            width={bodyWidth}
            height={fieldRows}
            flexDirection="column"
            aria-role="textbox"
          >
            {Array.from({length: fieldRows}, (_, index) => (
              <Row width={bodyWidth} key={index}>
                <Cut
                  text={
                    field.rows[index] || (index === 0 && !panel.field?.text ? (panel.placeholder ?? '') : '')
                  }
                  width={bodyWidth}
                  tone={panel.field?.text ? color.text : color.muted}
                />
              </Row>
            ))}
          </HitBox>
        )}
        {splitDashboard
          ? (() => {
              const listNodes: React.ReactNode[] = [];
              options.forEach((option, index) => {
                const hovered = first + index === safeSelected;
                const detailBudget = Math.max(0, Math.floor(listWidth * (diffView ? 0.36 : 0.34)));
                const detail = option.detail && detailBudget > 2 ? clip(option.detail, detailBudget) : '';
                const labelWidth = Math.max(4, listWidth - checkReserve - (detail ? widthOf(detail) + 2 : 0));
                if (headings[index]) {
                  if (index > 0 && metrics.groupGap)
                    listNodes.push(<Row key={'gap:' + index} width={listWidth} />);
                  listNodes.push(
                    <GroupRule key={'head:' + index} label={headings[index]!} width={listWidth} />,
                  );
                }
                if (option.session) {
                  listNodes.push(sessionRow(option, first + index, hovered));
                  if (option.snippet && metrics.listHeight > count)
                    listNodes.push(
                      <HitBox
                        key={'snippet' + index}
                        scope="dialog"
                        layer={LAYER.dialog}
                        width={listWidth}
                        height={1}
                        onPress={() => onChoose(first + index)}
                      >
                        <Text color={color.muted}>
                          {' '}
                          ↳{' '}
                          <Matched
                            text={matchExcerpt(option.snippet, panel.search?.text ?? '', listWidth - 4)}
                            query={panel.search?.text}
                          />
                        </Text>
                      </HitBox>,
                    );
                  return;
                }
                listNodes.push(
                  <HitBox
                    key={'opt:' + (first + index)}
                    scope="dialog"
                    layer={LAYER.dialog}
                    onPress={
                      option.action ||
                      option.collabRunId ||
                      option.collabAgent ||
                      option.inspectEntry ||
                      option.diffFile ||
                      option.toolItem ||
                      option.jobId !== undefined
                        ? () => onChoose(first + index)
                        : undefined
                    }
                    width={listWidth}
                    height={1}
                    backgroundColor={hovered ? color.selected : undefined}
                    aria-role={
                      option.action ||
                      option.collabRunId ||
                      option.collabAgent ||
                      option.inspectEntry ||
                      option.diffFile ||
                      option.toolItem ||
                      option.jobId !== undefined
                        ? 'menuitem'
                        : undefined
                    }
                    aria-state={{selected: hovered}}
                  >
                    <Between
                      left={
                        <ChoiceLabel
                          query={panel.search?.text}
                          text={option.label}
                          width={labelWidth}
                          tone={
                            option.tone
                              ? color[option.tone]
                              : hovered || option.active
                                ? color.text
                                : color.secondary
                          }
                          bold={hovered}
                        />
                      }
                      right={
                        <Box>
                          {detail &&
                            (diffView ? (
                              <DiffStatDetail detail={detail} />
                            ) : (
                              <Text color={color.muted}>
                                <Matched text={detail} query={panel.search?.text} />
                              </Text>
                            ))}
                          {option.active && <Text color={color.text}> ✓</Text>}
                        </Box>
                      }
                    />
                  </HitBox>,
                );
              });
              const totalRows = Math.max(listNodes.length, metrics.dashboardRows);
              const previewLines = metrics.splitPreview!.lines;
              return (
                <Box width={bodyWidth} flexDirection="column">
                  {Array.from({length: totalRows}, (_, rowIdx) => {
                    const pLine = previewLines[rowIdx];
                    const hl =
                      pLine && modalSelection
                        ? modalLineHighlight(pLine.text, rowIdx, modalSelection)
                        : undefined;
                    return (
                      <Row key={'dash:' + rowIdx} width={bodyWidth}>
                        {listNodes[rowIdx] ?? <Row width={listWidth} />}
                        <Text color={color.line}> │ </Text>
                        <Box
                          width={previewWidth}
                          height={1}
                          flexShrink={0}
                          overflow="hidden"
                          backgroundColor={pLine?.bg ? color[pLine.bg] : undefined}
                        >
                          {hl ? (
                            <Text
                              color={pLine ? color[pLine.tone] : color.secondary}
                              bold={Boolean(pLine?.bold)}
                            >
                              {hl.before}
                              <Text color={color.canvas} backgroundColor={color.brand}>
                                {hl.selected}
                              </Text>
                              {hl.after}
                            </Text>
                          ) : (
                            <ChoiceLabel
                              query={panel.search?.text.trim()}
                              exact
                              text={pLine?.text ?? ''}
                              width={previewWidth}
                              tone={pLine ? color[pLine.tone] : color.secondary}
                              bold={Boolean(pLine?.bold)}
                            />
                          )}
                        </Box>
                      </Row>
                    );
                  })}
                </Box>
              );
            })()
          : options.map((option, index) => {
              const hovered =
                (!panel.readonly || panel.codeOffset !== undefined) && first + index === safeSelected;
              const detailBudget = panel.inspectOverview
                ? bodyWidth - widthOf(option.label) - 2
                : panel.readonly || actions
                  ? Math.floor(bodyWidth * 0.55)
                  : Math.max(0, bodyWidth - labelCol - checkReserve);
              const detail =
                option.detail && detailBudget > 2
                  ? clip(option.detail, detailBudget) + (showDetailArrows ? '  ›' : '')
                  : '';
              const labelWidth = hasDetailCol
                ? labelCol - 2
                : bodyWidth - checkReserve - (detail ? widthOf(detail) + 2 : 0);
              const rowBg = hovered ? color.selected : option.bg ? color[option.bg] : undefined;
              return (
                <Box key={first + index} flexDirection="column">
                  {headings[index] && (
                    <>
                      {index > 0 && metrics.groupGap && blank}
                      <GroupRule label={headings[index]!} width={bodyWidth} />
                    </>
                  )}
                  {option.session ? (
                    <>
                      {sessionRow(option, first + index, hovered)}
                      {option.snippet && metrics.listHeight > count && (
                        <HitBox
                          scope="dialog"
                          layer={LAYER.dialog}
                          width={bodyWidth}
                          height={1}
                          onPress={() => onChoose(first + index)}
                          backgroundColor={rowBg}
                        >
                          <Text color={color.muted}>
                            {' '}
                            ↳{' '}
                            <Matched
                              text={matchExcerpt(option.snippet, panel.search?.text ?? '', bodyWidth - 6)}
                              query={panel.search?.text}
                            />
                          </Text>
                        </HitBox>
                      )}
                    </>
                  ) : (
                    <HitBox
                      scope="dialog"
                      layer={LAYER.dialog}
                      hitId={option.logLineId !== undefined ? 'log:' + option.logLineId : undefined}
                      onPress={
                        option.action ||
                        option.inlineActions?.length ||
                        option.collabRunId ||
                        option.collabAgent ||
                        option.inspectEntry ||
                        option.diffFile ||
                        option.toolItem ||
                        option.jobId !== undefined
                          ? () =>
                              option.inlineActions?.length
                                ? onNavigate(first + index)
                                : onChoose(first + index)
                          : undefined
                      }
                      width={bodyWidth}
                      height={1}
                      backgroundColor={rowBg}
                      aria-role={
                        option.action ||
                        option.inlineActions?.length ||
                        option.collabRunId ||
                        option.collabAgent ||
                        option.inspectEntry ||
                        option.diffFile ||
                        option.toolItem ||
                        option.jobId !== undefined
                          ? 'menuitem'
                          : undefined
                      }
                      aria-state={{selected: hovered}}
                    >
                      <Between
                        left={
                          <Box>
                            {panel.codeOffset !== undefined ? (
                              (() => {
                                const shown = cellWindow(option.label, panel.codeOffset, bodyWidth);
                                const hl = modalSelection
                                  ? modalLineHighlight(shown, index, modalSelection)
                                  : undefined;
                                return hl ? (
                                  <Text color={color[option.tone ?? 'text']}>
                                    {hl.before}
                                    <Text color={color.canvas} backgroundColor={color.brand}>
                                      {hl.selected}
                                    </Text>
                                    {hl.after}
                                  </Text>
                                ) : (
                                  <Text color={color[option.tone ?? 'text']}>
                                    <Matched
                                      text={shown}
                                      query={panel.search?.text}
                                      exact
                                      active={
                                        panel.viewerHit?.row === first + index
                                          ? panel.viewerHit.column - panel.codeOffset
                                          : undefined
                                      }
                                    />
                                  </Text>
                                );
                              })()
                            ) : (
                              <Box width={hasDetailCol ? labelCol : undefined}>
                                <ChoiceLabel
                                  query={panel.search?.text}
                                  text={option.label}
                                  width={Math.max(1, labelWidth)}
                                  tone={
                                    option.tone
                                      ? color[option.tone]
                                      : hovered || option.active
                                        ? color.text
                                        : color.secondary
                                  }
                                  bold={hovered}
                                />
                              </Box>
                            )}
                            {hasDetailCol && detail && (
                              <Text color={color.muted}>
                                <Matched text={detail} query={panel.search?.text} />
                              </Text>
                            )}
                          </Box>
                        }
                        right={
                          <Box>
                            {!hasDetailCol && detail && (
                              <Text color={color.muted}>
                                <Matched text={detail} query={panel.search?.text} />
                              </Text>
                            )}
                            {option.active && <Text color={color.text}>✓</Text>}
                          </Box>
                        }
                      />
                    </HitBox>
                  )}
                  {hovered &&
                    option.inlineActions?.length &&
                    (() => {
                      const acts = option.inlineActions;
                      const indent = bodyWidth >= 44 ? 3 : 2;
                      const gap = bodyWidth >= 48 ? 2 : 1;
                      const fullW =
                        indent +
                        acts.reduce((sum, a) => sum + widthOf(a.label), 0) +
                        gap * Math.max(0, acts.length - 1);
                      const useShort = fullW > bodyWidth;
                      return (
                        <Row width={bodyWidth}>
                          <Box paddingLeft={indent} columnGap={gap}>
                            {acts.map((act, aIdx) => {
                              const label = useShort ? (act.shortLabel ?? act.label) : act.label;
                              const isFocused = !act.disabled && aIdx === focusedAction;
                              const tone = act.disabled
                                ? color.faint
                                : isFocused
                                  ? color.text
                                  : act.tone
                                    ? color[act.tone]
                                    : color.secondary;
                              return (
                                <HitBox
                                  key={act.id}
                                  scope="dialog"
                                  layer={LAYER.dialog}
                                  hitId={act.disabled ? undefined : act.hitId}
                                  onPress={act.disabled ? undefined : act.action}
                                  backgroundColor={isFocused ? color.selected : undefined}
                                  aria-role="button"
                                  aria-label={act.label}
                                  aria-state={{disabled: Boolean(act.disabled), selected: isFocused}}
                                >
                                  <Text color={tone} bold={isFocused}>
                                    {label}
                                  </Text>
                                </HitBox>
                              );
                            })}
                          </Box>
                        </Row>
                      );
                    })()}
                </Box>
              );
            })}
        {!field && !options.length && (
          <Row width={bodyWidth}>
            <Cut
              text={
                panel.options
                  ? (panel.emptyLabel ?? tr('没有匹配项', 'No matches'))
                  : tr('正在读取…', 'Loading…')
              }
              width={bodyWidth}
              tone={color.muted}
            />
          </Row>
        )}
        {hasFooter && (
          <>
            {noticeRow ?? blank}
            <Box
              width={bodyWidth}
              height={1}
              justifyContent="center"
              columnGap={actionLayout ? actionLayout.gap : short ? 1 : 3}
            >
              {actionLayout ? (
                <>
                  {actionLayout.items.map((act) => {
                    const keyText = act.keyLabel ?? act.key ?? '';
                    const text = actionLayout.useShort ? (act.shortLabel ?? act.label) : act.label;
                    return (
                      <HitBox
                        key={act.id}
                        scope="dialog"
                        layer={LAYER.dialog}
                        hitId={act.hitId}
                        onPress={act.action}
                        aria-role="button"
                        aria-label={act.label}
                      >
                        {keyText && (
                          <Text color={act.tone ? color[act.tone] : color.secondary} bold>
                            {keyText}
                            {text ? ' ' : ''}
                          </Text>
                        )}
                        {text && <Text color={act.tone ? color[act.tone] : color.muted}>{text}</Text>}
                      </HitBox>
                    );
                  })}
                  <HitBox
                    scope="dialog"
                    layer={LAYER.dialog}
                    onPress={onClose}
                    aria-role="button"
                    aria-label={tr('关闭', 'Close')}
                  >
                    <Text color={color.secondary} bold>
                      {actionLayout.esc.key}
                    </Text>
                    {actionLayout.esc.label && (
                      <Text color={color.muted}>{' ' + actionLayout.esc.label}</Text>
                    )}
                  </HitBox>
                </>
              ) : panel.sessionHub && short ? (
                <Cut width={bodyWidth} text="↑↓  Enter  Tab" tone={color.secondary} />
              ) : compactReview ? (
                <Text color={color.secondary}>{tr('Enter 查看 · O 打开', 'Enter View · O Open')}</Text>
              ) : (
                hints.map(([key, label]) => (
                  <Text key={key} color={color.secondary} bold>
                    {key}
                    {!short && !compactHints && (
                      <Text color={color.muted} bold={false}>
                        {' '}
                        {label}
                      </Text>
                    )}
                  </Text>
                ))
              )}
            </Box>
          </>
        )}
        {!hasFooter && noticeRow}
        {bottomPad > 0 && blank}
      </Box>
      <Text color={color.borderActive}>{'└' + '─'.repeat(width - 2) + '┘'}</Text>
    </HitBox>
  );
});

function todoDockWindow(summary: TodoSummary, expanded: boolean, width?: number) {
  if (!expanded)
    return {rows: [] as Array<{entry: TodoSummary['items'][number]; lines: string[]}>, hidden: 0};
  const total = summary.items.length;
  const activeIdx = summary.items.findIndex((e) => e.status === 'in_progress' || e.status === 'pending');
  const start =
    total <= 3 ? 0 : activeIdx < 0 ? Math.max(0, total - 3) : Math.max(0, Math.min(activeIdx - 1, total - 3));
  const visible = summary.items.slice(start, start + 3);
  const textWidth = width !== undefined ? Math.max(4, Math.max(4, width - 4) - 4) : undefined;
  const activeVisibleIdx = visible.findIndex(
    (entry) =>
      entry === summary.active ||
      (summary.active && entry.text === summary.active.text && entry.status === summary.active.status),
  );
  const rows = visible.map((entry, idx) => {
    if (textWidth === undefined || idx !== activeVisibleIdx) {
      return {entry, lines: [textWidth !== undefined ? clip(entry.text, textWidth) : entry.text]};
    }
    const wrapped = wrap(entry.text, textWidth);
    const lines =
      wrapped.length <= 2
        ? wrapped.length
          ? wrapped
          : ['']
        : [wrapped[0]!, clip(wrapped.slice(1).join(' '), textWidth)];
    return {entry, lines};
  });
  return {rows, hidden: Math.max(0, total - visible.length)};
}

export function todoDockHeight(summary: TodoSummary | undefined, expanded: boolean, width?: number): number {
  if (!summary || !summary.total) return 0;
  if (!expanded) return 1;
  const {rows} = todoDockWindow(summary, true, width);
  return 1 + rows.reduce((sum, item) => sum + item.lines.length, 0);
}

export const TodoDock = memo(function TodoDock({
  summary,
  width,
  expanded,
  onToggle,
  onResumePlan,
}: {
  summary: TodoSummary;
  width: number;
  expanded: boolean;
  theme?: typeof color;
  onToggle: () => void;
  onResumePlan?: () => void;
}) {
  const inner = Math.max(4, width - 4);
  const doneAll = summary.done === summary.total;
  const kindLabel = summary.planLabel ?? tr('清单', 'Tasks');
  const headerText = ` ${expanded ? '▾' : '▸'} ${kindLabel} ${summary.done}/${summary.total}${doneAll ? ' ✓' : ''}`;
  const {rows, hidden} = todoDockWindow(summary, expanded, width);
  const moreLabel = expanded && hidden > 0 ? `+${hidden}` : '';
  const resumeLabel = onResumePlan ? tr('继续', 'Resume') : '';
  const resumeReserve = resumeLabel ? widthOf(resumeLabel) + 2 : 0;
  const toggleWidth = Math.max(4, inner - resumeReserve);
  const headerWidth = Math.max(4, toggleWidth - (moreLabel ? widthOf(moreLabel) + 1 : 0));
  return (
    <Box width={width} flexDirection="column" paddingX={2} flexShrink={0}>
      <Row width={inner} background={color.surface}>
        <Between
          left={
            <HitBox
              width={toggleWidth}
              height={1}
              onPress={onToggle}
              aria-role="button"
              aria-label={
                expanded ? tr('收起任务清单', 'Collapse tasks') : tr('展开任务清单', 'Expand tasks')
              }
              aria-state={{expanded}}
            >
              <Between
                left={
                  <Cut
                    text={headerText}
                    width={headerWidth}
                    tone={doneAll ? color.success : color.secondary}
                  />
                }
                right={moreLabel && <Text color={color.muted}>{moreLabel}</Text>}
              />
            </HitBox>
          }
          right={
            onResumePlan && (
              <Action
                label={resumeLabel}
                padding={0}
                tone={color.brand}
                onPress={onResumePlan}
                ariaLabel={tr('继续暂停的计划', 'Resume paused plan')}
              />
            )
          }
        />
      </Row>
      {rows.flatMap(({entry, lines}, idx) => {
        const icon =
          entry.status === 'completed'
            ? '✓'
            : entry.status === 'in_progress'
              ? '●'
              : entry.status === 'cancelled'
                ? '×'
                : '○';
        const tone =
          entry.status === 'completed'
            ? color.success
            : entry.status === 'in_progress'
              ? color.inlineCode
              : color.muted;
        const textTone = entry.status === 'completed' ? color.muted : color.text;
        return lines.map((line, lineIdx) => (
          <Row key={`${idx}:${lineIdx}`} width={inner} background={color.surface}>
            <Text color={tone}>{lineIdx === 0 ? ` ${icon} ` : '   '}</Text>
            <Cut text={line} width={Math.max(4, inner - 4)} tone={textTone} />
          </Row>
        ));
      })}
    </Box>
  );
});

const MAX_WIDGET_LINES = 4;

export function extensionWidgetsHeight(widgets: readonly ExtensionWidget[]): number {
  if (!widgets.length) return 0;
  let total = 0;
  for (const widget of widgets) total += widget.lines.length;
  return Math.min(MAX_WIDGET_LINES, total);
}

export const ExtensionWidgets = memo(function ExtensionWidgets({
  widgets,
  width,
}: {
  widgets: readonly ExtensionWidget[];
  width: number;
  theme?: typeof color;
}) {
  if (!widgets.length) return null;
  const allLines: string[] = [];
  for (const widget of widgets) {
    for (const line of widget.lines) {
      allLines.push(line);
      if (allLines.length >= MAX_WIDGET_LINES) break;
    }
    if (allLines.length >= MAX_WIDGET_LINES) break;
  }
  const inner = Math.max(1, width - 6);
  return (
    <Box width={width} flexDirection="column" flexShrink={0} paddingX={2}>
      {allLines.map((line, index) => (
        <Row key={index} width={Math.max(1, width - 4)} background={color.surface}>
          <Text color={color.borderActive}>│ </Text>
          <Cut text={line} width={inner} tone={color.secondary} />
        </Row>
      ))}
    </Box>
  );
});
