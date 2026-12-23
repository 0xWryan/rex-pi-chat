import {tr} from './locale.js';
import {Box, Text} from 'ink';
import {homedir} from 'node:os';
import {sep} from 'node:path';
import {memo} from 'react';
import pkg from '../package.json' with {type: 'json'};

import type {ExtensionWidget} from './chat.js';
import {editorView, type Draft} from './editor.js';
import type {GitHead, GitStatus} from './git.js';
import type {ContextSegment, TodoSummary} from './inspector.js';
import {HitBox, LAYER, type Point} from './pointer.js';
import {sessionGroup, type Session} from './sessions.js';
import {modalLineHighlight, type ModalDragRect, type Range} from './selection.js';
import {cellWindow, clip, oneLine, relativeTime, widthOf, wrap} from './text.js';
import {Action, Between, color, Cut, PromptText, Row, type ContextGauge, type Layout} from './views.js';
import {rexContext} from './workspace.js';
import {createDiffClassifier} from './turn-changes.js';

const IS_REX = Boolean(rexContext());

// Four logical pixels across, with half blocks to compensate for tall terminal cells.
const PI_MARK = ['█████████', '███▀▀▀███', '███   ███', '██████   ███', '███▀▀▀   ███', '███      ███'];

export const Welcome = memo(function Welcome({width, height, onResume, onCollab, onTools, onChangelog, onQuit, project, recent, onSelect, onWorktree, setupHint, listenStatus}: {
  width: number; height: number; onResume: () => void; onCollab?: () => void; onTools?: () => void; onChangelog: () => void; onQuit: () => void;
  project?: string; recent?: Session[]; onSelect?: (session: Session) => void; onWorktree?: () => void;
  setupHint?: boolean; listenStatus?: 'online' | 'auto' | 'disabled' | 'failed';
  theme?: typeof color;
}) {
  const card = Math.min(68, width);
  const hints: string[] = [];
  if (setupHint) {
    hints.push(width >= 56 ? tr('未选择模型 · Ctrl+P 选择模型', 'No model selected · Ctrl+P to choose') : tr('Ctrl+P 选择模型', 'Ctrl+P Choose model'));
    hints.push(width >= 56 ? tr('首次登录？退出后运行 pi-chat pi，再输入 /login', 'Sign in with pi-chat pi, then enter /login') : 'pi-chat pi → /login');
  }
  if (listenStatus === 'failed') hints.push(tr('窗口监听失败 · /peer 查看提示', 'Listener failed · /peer'));
  if (listenStatus === 'disabled') hints.push(tr('已关闭本窗口监听', 'Incoming tasks off'));
  if (listenStatus === 'online' && width >= 56) hints.push(tr('接收任务前确认 · --no-listen 关闭监听', 'Ask before running tasks · --no-listen to disable'));
  if (listenStatus === 'auto') hints.push(tr('本窗口自动接收任务', 'Auto-accept is on'));
  const visibleHints = width >= 24 && height >= 12 ? hints.slice(0, height - 11) : [];
  const showLinks = width >= 52 && height >= 18 + visibleHints.length && onCollab && onTools;
  const history = width >= 48 && height >= 16 && onSelect ? recent?.slice(0, Math.min(3, height - (showLinks ? 15 : 13) - visibleHints.length)) : undefined;
  const frame = height >= 8;
  const logo = height >= 10 && width >= 52;
  const gap = height >= 9;
  const actions: [string, string, () => void][] = [
    [tr('恢复会话', 'Resume session'), 'Ctrl+R', onResume],
    [tr('更新日志', 'Release notes'), '', onChangelog],
    [tr('退出', 'Quit'), 'Ctrl+Q', onQuit],
  ];
  if (showLinks) actions.splice(1,0,
    [tr('协作中心','Agent hub'),'/collab',onCollab],
    [tr('工具记录','Tool log'),'/tools',onTools]);
  if (onWorktree && height >= 10) actions.splice(1, 0, [tr('新建工作树', 'New worktree'), '', onWorktree]);
  return <Box width={width} height={height} flexDirection="column" justifyContent="center" alignItems="center">
    {height >= 4 && <Box width={Math.min(68, width)} alignItems="center"
      borderStyle={frame ? 'round' : undefined} borderColor={color.border}
      paddingY={frame ? 1 : 0} paddingX={logo ? 4 : 2}>
      {logo && <Box marginRight={5}><Text color={color.secondary}>{PI_MARK.join('\n')}</Text></Box>}
      <Box flexDirection="column" flexGrow={1}>
        <Box marginBottom={gap && !(logo && project) ? 1 : 0}>
          <Text color={color.text} bold>Pi Chat</Text>
          <Text color={color.muted}>{'  ' + (width >= 68 ? buildLabel : 'v' + pkg.version)}</Text>
        </Box>
        {logo && project && <Cut text={project} width={card - 27} tone={color.muted}/>}
        {actions.map(([label, shortcut, onPress]) =>
          <HitBox key={label} height={1} onPress={onPress} aria-role="button" aria-label={label}>
            <Between left={<Text color={color.brand}>{label}</Text>}
              right={<Text color={color.muted}>{shortcut}</Text>}/>
          </HitBox>)}
      </Box>
    </Box>}
    {!!visibleHints.length && <Box flexDirection="column" width={card} alignItems="center" marginTop={1}>
      {visibleHints.map(hint => <Cut key={hint} text={hint} width={Math.min(card, widthOf(hint))} tone={color.muted}/>)}
    </Box>}
    {!!history?.length && <Box flexDirection="column" width={card} paddingX={2} marginTop={1}>
      <Text color={color.muted}>{tr('最近会话', 'Recent sessions')}</Text>
      {history.map(session => {
        const time = relativeTime(session.modified);
        return <HitBox key={session.id} height={1} onPress={() => onSelect?.(session)} aria-role="button" aria-label={session.title}>
          <Between left={<Cut text={oneLine(session.title)} width={card - 6 - widthOf(time)}/>}
            right={<Text color={color.muted}>{time}</Text>}/>
        </HitBox>;
      })}
    </Box>}
  </Box>;
});

export const buildLabel = 'v' + pkg.version + ('gitHead' in pkg && typeof pkg.gitHead === 'string' ? ' · ' + pkg.gitHead.slice(0, 8) : '');

export const CHANGELOG = [
  {label: 'Pi Chat v' + pkg.version},
  {label: tr('会话筛选和预览', 'Session filters')},
  {label: tr('协作任务中心','Live agent tasks')},
  {label: tr('工具耗时与错误', 'Tool log')},
  {label: tr('输入历史检索','Prompt history')},
  {label: tr('分类审阅变更','Git review')},
  {label: tr('F2 自定义快捷键','F2 Function keys')},
  {label: tr('工具分组与本轮变更', 'Tools and changes')},
  {label: tr('分屏提示与状态栏预设', 'Split and status bar')},
  {label: tr('多 Agent 协作中心菜单', 'Agent collaboration')},
  {label: tr('/claude /codex 秒启', '/claude and /codex')},
  {label: tr('双窗口 Peer 互通交接', 'Window handoff')},
  {label: tr('行内 @ 补全伙伴与 CLI', 'Inline @ completion')},
  {label: tr('新增启动页与更新记录', 'Welcome screen')},
  {label: tr('底栏显示分支和用量', 'Branch and usage')},
  {label: tr('弹窗沿用终端底色', 'Terminal backgrounds')},
  {label: tr('回复显示耗时和速率', 'Timing and speed')},
  {label: tr('支持中文后输入 / 补全', 'CJK slash completion')},
];

export type Choice = {
  session?: Session;
  toolItem?: import('./transcript.js').ToolItem;
  diffFile?: import('./git.js').GitDiffFile;
  openFile?: () => void;
  anchor?: number;
  label: string; group?: string; tone?: keyof typeof color; bg?: keyof typeof color; detail?: string; search?: string;
  active?: boolean; keepOpen?: boolean; preview?: string[]; action?: () => void;
};
export type ChoicePanel = {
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

export function WorkspaceLabel({width, cwd, branch, git, onBranch, onProject}: {
  width: number; cwd: string; branch?: GitHead; git?: GitStatus; onBranch: () => void; onProject?: () => void;
}) {
  const name = branch && width >= 14
    ? clip((branch.detached ? 'HEAD ' : '') + branch.name, Math.min(24, Math.floor(width / 2) - 1)) + (git?.dirty ? '*' : '')
    : '';
  const branchLabel = name && IS_REX && width >= 22 ? '\uf418 ' + name : name;
  const folder = workspacePath(cwd, width - (name ? widthOf(branchLabel) + 3 : 0));
  return <Box>
    {name && <>
      <Action label={branchLabel} ariaLabel={tr('切换 Git 分支', 'Switch Git branch')} padding={0} tone={color.secondary} onPress={onBranch}/>
      <Text color={color.faint}> · </Text>
    </>}
    {onProject ? <Action label={folder} ariaLabel={tr('切换 Rex 工作区', 'Switch Rex workspace')} padding={0} tone={color.muted} onPress={onProject}/>
      : <Text color={color.muted}>{folder}</Text>}
  </Box>;
}

export function composerTriggerLayout(width: number, model: string, thinking: string, reserve = 0) {
  const levelLabel = clip(thinking, Math.min(8, Math.max(2, width - reserve - 10)));
  const levelOffset = width - 4 - widthOf(levelLabel);
  const short = model.replace(/^claude[- ](sonnet|opus|haiku)[- ](\d+)[.-](\d+)(?:-\d{8})?$/i,
    (_, family: string, major, minor) => family[0]!.toUpperCase() + family.slice(1) + ' ' + major + '.' + minor);
  const modelLabel = clip(width < 60 ? short : model, Math.max(3, levelOffset - 3 - Math.max(5, reserve)));
  const modelOffset = levelOffset - 3 - widthOf(modelLabel);
  return {modelLabel, levelLabel, levelOffset, modelOffset};
}

const INLINE_GUIDE_LABEL_WIDTH = widthOf(tr('Enter 引导 · Alt+Enter 排队', 'Enter Steer · Alt+Enter Queue')) + 6;

export const Composer = memo(function Composer({
  layout, value, view, model, thinking, busy, canGuide = busy, stopping = false, ready, offline, focused = true, planMode = false,
  onEdit, onModel, onThinking, filenames = [], onManage,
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
    ? {labels: stopping ? [tr('正在停止', 'Stopping'), tr('停止中', 'Stop')] : [tr('任务运行中', 'Task running'), tr('运行中', 'Running')], glyph: '·', tone: color.muted}
    : isLocalShell
    ? {labels: [tr('仅本地执行', 'Local only'), tr('仅本地', 'Local')], glyph: '$', tone: color.warning}
    : isShell
      ? {labels: [tr('! Shell · 写入上下文', '! Shell · Add to context'), tr('写入上下文', 'To context')], glyph: '$', tone: color.warning}
      : planMode
        ? {labels: [tr('◇ Plan 只读', '◇ Plan read-only'), tr('只读', 'Read-only')], glyph: '◇', tone: color.codeKeyword}
        : busy
          ? {labels: [tr('Enter 引导 · Alt+Enter 排队', 'Enter Steer · Alt+Enter Queue'), tr('Enter 引导', 'Enter Steer'), tr('引导', 'Steer')], glyph: '▸', tone: color.inlineCode}
          : undefined;
  const baseTrigger = canGuide && !value && !planMode && !filenames.length
    ? composerTriggerLayout(width, model, thinking)
    : undefined;
  const inlineGuide = Boolean(baseTrigger && baseTrigger.modelOffset < INLINE_GUIDE_LABEL_WIDTH);
  const hideBadge = inlineGuide || (blocked && !value);
  const minimum = modeBadge && !hideBadge ? widthOf(modeBadge.labels.at(-1)!) + 6 : 0;
  const {modelLabel, levelLabel, modelOffset} = !minimum && baseTrigger
    ? baseTrigger
    : composerTriggerLayout(width, model, thinking, minimum);
  const rule = isLocalShell || isShell
    ? color.warning
    : planMode
      ? color.codeKeyword
      : focused ? color.borderActive : color.border;
  const glyph = modeBadge ? modeBadge.glyph : '❯';
  const glyphTone = modeBadge ? modeBadge.tone : (focused ? color.brand : color.muted);
  const statusHint = offline
    ? tr('可继续编辑草稿', 'Edit draft')
    : stopping ? tr('正在停止任务…', 'Stopping…')
    : blocked ? tr('任务运行中 · Esc 停止', 'Running · Esc Stop')
    : !ready && !busy
      ? tr('可继续编辑草稿', 'Edit draft')
      : filenames.length
        ? tr('添加说明或直接发送…', 'Add a note or send…')
        : planMode
          ? tr('Plan 模式 · 输入需求生成只读方案…', 'Plan · Describe a task…')
          : inlineGuide ? (width < 30 ? tr('↵ 引导 · Alt+↵ 排队', '↵ Steer · Alt+↵ Queue') : tr('Enter 引导 · Alt+↵ 排队', 'Enter Steer · Alt+↵ Queue'))
          : busy ? tr('输入补充要求…', 'Add instructions…') : '';
  // The terminal draws IME preedit at the cursor before Ink receives any text.
  const shortcuts = tr('/ 命令 · @ 文件', '/ Commands · @ Files');
  const hint = value ? '' : statusHint || (textWidth >= widthOf(shortcuts) + 20 ? shortcuts : '');
  const side = <Text color={rule}>│</Text>;
  const draftCounter = value && (view.lineCount > 1 || value.length >= 120)
    ? tr(`${view.lineCount} 行 · ${value.length} 字`, `${view.lineCount} lines · ${value.length} chars`)
    : '';
  const badge = hideBadge ? undefined
    : modeBadge?.labels.find(label => widthOf(label) + 6 <= modelOffset);
  const combined = [badge, draftCounter].filter(Boolean).join(' · ');
  const leftLabel = widthOf(combined) + 6 <= modelOffset ? combined : badge ?? '';
  const leftTone = badge && modeBadge ? modeBadge.tone : color.muted;
  const showLeftBadge = Boolean(leftLabel);
  const position = view.lineCount > 1 && inner >= 22 ? (view.activeLine+1)+'/'+view.lineCount : '';

  return <Box width={width} height={layout.formHeight} flexDirection="column">
    {position
      ? <Text color={rule}>{'╭─ '}<Text color={color.secondary}>{position}</Text>{' ' + '─'.repeat(Math.max(0, inner - 3 - position.length)) + '╮'}</Text>
      : <Text color={rule}>{'╭' + '─'.repeat(inner) + '╮'}</Text>}
    <Box height={layout.inputRows}>
      <Text color={rule}>{Array(layout.inputRows).fill('│').join('\n')}</Text>
      <HitBox width={inner} height={layout.inputRows} flexDirection="column" onPress={onEdit}
        aria-role="textbox" aria-label={tr('消息', 'Message')} aria-state={{multiline: true}}>
        {Array.from({length: layout.inputRows}, (_, index) => <Row key={index} width={inner}>
          <Text color={glyphTone}>{index === 0 ? ` ${glyph} ` : '   '}</Text>
          {index === 0 && hint
            ? <Box width={textWidth} justifyContent="flex-end">
              <Cut text={hint} width={Math.min(textWidth, widthOf(hint))} tone={color.muted}/>
            </Box>
            : <PromptText text={view.rows[index] ?? ''} width={textWidth} isFirstLine={index === 0} highlight={view.highlights?.[index]}/>}
        </Row>)}
      </HitBox>
      <Text color={rule}>{Array(layout.inputRows).fill('│').join('\n')}</Text>
    </Box>
    {filenames.length > 0 && <Row width={width}>
      {side}
      <Row width={inner} padding={2}>
        <Action label={clip(filenames.length + tr(' 个附件 · ', ' attachments · ') + filenames.join('  '), textWidth - 7)}
          padding={0} onPress={onManage} tone={color.text}/>
        <Action label={tr('管理', 'Manage')} onPress={onManage}/>
      </Row>
      {side}
    </Row>}
    <Row width={width}>
      {showLeftBadge
        ? <>
          <Text color={rule}>╰─ </Text>
          <Text color={leftTone}>{leftLabel}</Text>
          <Text color={rule}>{' ' + '─'.repeat(Math.max(0, modelOffset - 5 - widthOf(leftLabel))) + ' '}</Text>
        </>
        : <Text color={rule}>{'╰' + '─'.repeat(Math.max(0, modelOffset - 2)) + ' '}</Text>}
      <Action label={modelLabel} ariaLabel={tr('选择模型', 'Choose model')} padding={0} disabled={!ready}
        tone={ready ? color.secondary : color.muted} onPress={onModel}/>
      <Text color={color.faint}> · </Text>
      <Action label={levelLabel} ariaLabel={tr('推理级别', 'Reasoning')} padding={0} disabled={!ready} tone={color.muted} onPress={onThinking}/>
      <Text color={rule}> ──╯</Text>
    </Row>
  </Box>;
});

export type SidebarLine = {group?: string; session?: Session; suffix?: string};

export function sidebarLines(sessions: Session[], activeId?: string, now = new Date()): SidebarLine[] {
  const visible = sessions.filter(s => !s.archived)
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  const counts = new Map<string, number>();
  for (const s of visible) counts.set(s.title, (counts.get(s.title) ?? 0) + 1);
  let previous = '';
  const lines: SidebarLine[] = [];
  for (const session of visible) {
    const group = session.pinned ? tr('置顶', 'Pinned') : sessionGroup(session.modified, now);
    if (group !== previous) {
      if (previous) lines.push({});
      lines.push({group});
      previous = group;
    }
    const stamp = new Date(session.modified).toTimeString().slice(0, 5);
    const suffix = counts.get(session.title)! > 1 && session.id !== activeId ? stamp : '';
    lines.push({}, {session, suffix});
  }
  return lines;
}

export const Sidebar = memo(function Sidebar({
  width, height, topPad, lines, activeId, offset, ready,
  onNew, onSelect, onCollapse, onSearch, onActions, onArchive,
}: {
  width: number; height: number; topPad: number; lines: SidebarLine[];
  activeId?: string; offset: number; ready: boolean; theme?: typeof color;
  onNew: () => void; onSelect: (session: Session) => void; onCollapse: () => void;
  onSearch: () => void; onActions: () => void; onArchive: () => void;
}) {
  const inner = width - 2;
  const available = Math.max(1, height - topPad - 5);
  const start = Math.max(0, Math.min(offset, lines.length - available));
  const slice = lines.slice(start, start + available);
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    {topPad > 0 && <Row width={width}/>}
    <Row width={width} padding={1}>
      <Between left={<Action label={tr('+ 新建会话', '+ New session')} tone={ready ? color.text : color.muted} onPress={onNew}/>}
        right={<Action label="«" ariaLabel={tr('收起侧边栏', 'Hide sidebar')} tone={color.muted} onPress={onCollapse}/>}/>
    </Row>
    <Row width={width}/>
    <Box flexDirection="column" flexGrow={1} overflow="hidden" paddingX={1}>
      {slice.map(({session, group, suffix}, index) => {
        if (!session) return <Row key={index} width={inner} padding={1}>
          {group && <>
            <Text bold color={color.text}>{group}</Text>
            <Text color={color.border}>  {'─'.repeat(Math.max(0, inner - 4 - widthOf(group)))}</Text>
          </>}
        </Row>;
        const active = session.id === activeId;
        const bg = active ? color.selected : undefined;
        const titleWidth = inner - 2 - (active ? 4 : 0) - (suffix ? widthOf(suffix) + 1 : 0);
        return <Row key={session.id} width={inner} background={bg}>
          <HitBox scope="main" width={inner - (active ? 4 : 0)} height={1} paddingX={1}
            onPress={() => onSelect(session)} aria-role="button" aria-label={session.title} aria-state={{selected: active}}>
            <Between left={<Cut text={session.title} width={titleWidth} tone={active ? color.text : color.secondary} bold={active}/>}
              right={suffix && <Text color={color.muted}>{suffix}</Text>}/>
          </HitBox>
          {active && <Action label="···" padding={0} ariaLabel={tr('会话操作', 'Session actions')} tone={color.secondary} onPress={onActions}/>}
        </Row>;
      })}
      {!slice.length && <Row width={inner} padding={1}><Text color={color.muted}>{tr('暂无会话', 'No sessions')}</Text></Row>}
    </Box>
    <Row width={width} padding={1}>
      <Between left={<Action label={tr('搜索会话', 'Search sessions')} onPress={onSearch} tone={color.secondary}/>}
        right={<Action label={tr('已归档', 'Archived')} onPress={onArchive} tone={color.muted}/>}/>
    </Row>
    <Row width={width}/>
  </Box>;
});

export function slashBounds(layout: Layout, count: number) {
  const hint = Number(layout.formY >= 6);
  const height = Math.min(count, Math.max(1, Math.min(7, layout.formY - 3 - hint))) + 2 + hint;
  const width = Math.min(layout.lane, 58);
  return {x: layout.laneLeft + Math.floor((layout.lane - width) / 2), y: Math.max(0, layout.formY - height), width, height};
}

export const SlashPopup = memo(function SlashPopup({
  layout, items, selected, onChoose,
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
  const hint = layout.formY < 6 ? '' : width >= 47 ? tr('↑↓ 选择 · Tab 补全 · Enter 确认 · Esc 关闭', '↑↓ Move · Tab Complete · Enter Select · Esc Close')
    : width >= 36 ? tr('Tab 补全 · Enter 确认 · Esc 关闭', 'Tab Complete · Enter Select · Esc Close') : tr('Tab 补全 · Enter 确认', 'Tab Complete · Enter Select');
  const visible = height - 2 - Number(Boolean(hint));
  const first = Math.max(0, Math.min(safeSelected - Math.floor(visible / 2), items.length - visible));
  const slice = items.slice(first, first + visible);
  const inner = width - 2;
  const bodyWidth = inner - 2;
  const cmdCol = Math.min(Math.max(18, Math.floor(bodyWidth * 0.52)), Math.max(10, ...slice.map(item => widthOf(item.command) + 2)));
  return <HitBox scope="main" layer={LAYER.popup} onPress={() => { /* Keep clicks within popup. */ }}
    position="absolute" left={x} top={top} width={width} height={height}
    flexDirection="column" borderStyle="single" borderColor={color.borderActive}>
    {slice.map((item, idx) => {
      const actual = first + idx;
      const active = actual === safeSelected;
      const badge = item.badge ?? '';
      const descWidth = Math.max(4, bodyWidth - cmdCol - widthOf(badge) - (badge ? 2 : 0));
      return <HitBox key={item.id ?? item.command} scope="main" layer={LAYER.popup} onPress={() => onChoose(actual)}
        width={inner} height={1} paddingX={1} backgroundColor={active ? color.selected : undefined}>
        <Between
          left={<Box>
            <Box width={cmdCol}><Cut text={item.command} width={cmdCol - 1} tone={color.text} bold={active}/></Box>
            <Cut text={item.description} width={descWidth} tone={active ? color.text : color.muted}/>
          </Box>}
          right={badge && <Text color={color.faint}>{badge}</Text>}
        />
      </HitBox>;
    })}
    {hint && <Row width={inner} padding={1}><Cut text={hint} width={bodyWidth} tone={color.muted}/></Row>}
  </HitBox>;
});

// Group headings consume cells, but never occupy a keyboard or mouse selection index.
function choiceWindow(options: Choice[], selected: number, available: number, limit: number, scrollOnly: boolean) {
  const total = options.length;
  const count = Math.min(total, available, limit);
  const maxSelect = Math.max(0, total - (scrollOnly ? count : 1));
  const active = Math.max(0, Math.min(selected, maxSelect));
  const first = scrollOnly ? active : Math.max(0, Math.min(active - Math.floor(count / 2), total - count));
  if (!options[active]?.group || available < 2) return {first, count, maxSelect, headings: [], listHeight: Math.max(1, count)};
  if (scrollOnly) {
    const gap = available >= 12 ? 1 : 0;
    const fitFrom = (startIdx: number) => {
      let endIdx = startIdx;
      let usedRows = 0;
      while (endIdx < total && endIdx - startIdx < limit) {
        const add = endIdx === startIdx ? (options[endIdx]?.group ? 2 : 1)
          : (options[endIdx]?.group && options[endIdx]?.group !== options[endIdx - 1]?.group ? 2 + gap : 1);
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
    const headings = options.slice(startIdx, startIdx + shownCount).map((option, i) =>
      option.group && (i === 0 || option.group !== options[startIdx + i - 1]?.group) ? option.group : undefined);
    return {first: startIdx, count: shownCount, maxSelect: Math.max(0, total - shownCount), headings, listHeight: usedRows};
  }

  let start = active;
  let end = active + 1;
  let used = 2;
  const gap = available >= 12 ? 1 : 0;
  const cost = (i: number) => options[i]?.group === options[i - 1]?.group ? 1 : 2 + gap;
  while (end - start < limit) {
    const before = start > 0 ? cost(start) : Infinity;
    const after = end < total ? cost(end) : Infinity;
    if (used + Math.min(before, after) > available) break;
    if (used + after > available || (used + before <= available && active - start < end - active - 1)) {
      start--;
      used += before;
    } else {
      end++;
      used += after;
    }
  }
  const headings = options.slice(start, end).map((option, i) =>
    i === 0 || option.group !== options[start + i - 1]?.group ? option.group : undefined);
  return {first: start, count: end - start, maxSelect, headings, listHeight: used};
}

export function measurePanel(layout: Layout, panel: ChoicePanel, selected: number) {
  const actions = panel.variant === 'actions';
  const dashboard = panel.variant === 'dashboard';
  const diffView = panel.variant === 'diff';
  const planView = panel.variant === 'plan';
  const splitMode = dashboard || diffView || planView;
  const targetWidth = panel.compact ? 36 : actions || panel.variant === 'context' ? 56 : diffView ? 104 : planView ? 98 : dashboard ? 92 : panel.variant === 'picker' ? 72 : 66;
  const width = panel.codeOffset !== undefined
    ? Math.max(layout.lane, layout.columns - layout.mainLeft - 2)
    : Math.min(layout.lane, targetWidth);
  const padX = width >= 36 ? 3 : 2;
  const bodyWidth = width - 2 - padX * 2;
  const maxHeight = layout.rows - 2 * (layout.rows - layout.footerY);
  const roomy = maxHeight >= (panel.variant === 'context' ? 15 : 13);
  const topPad = roomy ? 1 : 0;
  const bottomPad = topPad;
  const hasFooter = Boolean(!panel.compact && !panel.gauge && (roomy || (diffView && maxHeight >= 10)));
  const searchY = 1 + topPad;
  const searchRows = panel.search ? 1 + topPad : 0;
  const descriptionRows = panel.variant === 'context' ? 1 : maxHeight >= 10 ? panel.descriptionRows ?? 2 : 2;
  const description = panel.description ? wrap(panel.description, bodyWidth).slice(0, descriptionRows) : [];
  const stats = panel.metrics ?? [];
  const descriptionGap = description.length > 0 && !panel.gauge && !stats.length && topPad > 0 ? 1 : 0;
  const hasGroup = Boolean(panel.groupLabel && roomy);
  const leadingBase = searchY + searchRows + description.length + descriptionGap + Number(hasGroup);
  const footerRows = bottomPad + (hasFooter ? 2 : 0) + 1;
  const showMeter = maxHeight >= 9;
  const showBreakdown = Boolean(panel.breakdown?.length && showMeter && maxHeight >= 14);
  const gaugeRows = panel.gauge ? 1 + Number(showMeter) + (showBreakdown ? 2 : 0) + 2 * topPad : 0;
  const statsHeading = stats.length > 0 && maxHeight >= 10;
  const leading = leadingBase + gaugeRows + stats.length + Number(statsHeading) + (stats.length ? topPad : 0);
  const available = Math.max(1, maxHeight - leading - footerRows);
  const fieldRows = panel.field ? Math.min(panel.fieldRows ?? 1, available) : 0;
  const scrollOnly = Boolean(panel.readonly && panel.codeOffset === undefined);
  const limit = panel.codeOffset !== undefined || actions ? available : diffView ? Math.min(16, available) : dashboard ? Math.min(12, available) : panel.variant === 'picker' ? 14 : 9;
  const window = choiceWindow(panel.options ?? [], selected, available, limit, scrollOnly);
  const splitActive = splitMode && bodyWidth >= 56 && (panel.options?.length ?? 0) > 0;
  const minSplitRows = diffView || planView ? 14 : 10;
  const dashboardRows = splitActive ? Math.min(available, Math.max(window.listHeight, minSplitRows)) : window.listHeight;
  const height = leading + (fieldRows || dashboardRows) + footerRows;
  const x = layout.laneLeft + Math.floor((layout.lane - width) / 2);
  const y = Math.max(0, Math.floor((layout.rows - height) / 2));
  return {
    width, padX, bodyWidth, height, x, y, leading, description, descriptionGap, fieldRows, dashboardRows, ...window,
    stats, statsHeading, showMeter, showBreakdown, searchY, hasGroup, hasFooter, topPad, bottomPad, scrollOnly, groupGap: available >= 12,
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
      else if (line.startsWith('@@') || line.startsWith('diff --') || line.startsWith('index ') || kind === 'header') {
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
  return <Box>{parts.map((part, i) => {
    const tone = part.startsWith('+') ? color.success : part.startsWith('-') ? color.error : color.muted;
    return <Text key={i} color={tone}>{(i > 0 ? ' ' : '') + part}</Text>;
  })}</Box>;
}

function GroupRule({label, width}: {label: string; width: number}) {
  const name = clip(label, width - 4);
  return <Row width={width}>
    <Text color={color.muted} bold>{name} </Text>
    <Text color={color.borderActive}>{'─'.repeat(width - widthOf(name) - 1)}</Text>
  </Row>;
}

function ContextMeter({gauge, width, showMeter}: {gauge: ContextGauge; width: number; showMeter: boolean}) {
  const used = !showMeter && gauge.tokens ? gauge.tokens + ' · ' + gauge.label : gauge.tokens ?? gauge.label;
  const length = width - widthOf(gauge.label) - 2;
  const filled = Math.round(length * parseInt(gauge.label, 10) / 100);
  return <>
    <Row width={width}><Between left={<Text color={color.secondary}>Used</Text>}
      right={<Cut text={used} width={width - 5}/>}/></Row>
    {showMeter && <Row width={width}>
      <Text color={gauge.tone}>{'━'.repeat(filled)}</Text>
      <Text color={color.border}>{'─'.repeat(length - filled)}</Text>
      <Text color={gauge.tone}>  {gauge.label}</Text>
    </Row>}
  </>;
}

function ContextBreakdownBar({segments, width}: {segments: readonly ContextSegment[]; width: number}) {
  if (!segments.length || width < 8) return null;
  let remaining = width;
  const widths = segments.map((seg, idx) => {
    if (idx === segments.length - 1) return Math.max(0, remaining);
    const w = Math.max(seg.percent > 0 ? 1 : 0, Math.round(width * seg.percent / 100));
    const clamped = Math.min(w, Math.max(0, remaining - (segments.length - 1 - idx)));
    remaining -= clamped;
    return clamped;
  });
  const fullLegend = segments.map(s => `${s.label} ${s.percent}%`).join(' · ');
  const legend = widthOf(fullLegend) <= width
    ? fullLegend
    : segments.map(s => `${s.label}${s.percent}%`).join(' ');
  return <>
    <Row width={width}>
      {segments.map((seg, idx) => widths[idx]! > 0
        ? <Text key={seg.id} color={color[seg.tone]}>{'━'.repeat(widths[idx]!)}</Text>
        : null)}
    </Row>
    <Row width={width}>
      <Cut text={legend} width={width} tone={color.muted}/>
    </Row>
  </>;
}

export function modalDragSurface(
  metrics: ReturnType<typeof measurePanel>,
  panel: ChoicePanel,
  selected: number,
): {rect: ModalDragRect; lines: string[]; scroll: number} | undefined {
  const {x, y, padX, bodyWidth, leading, count, first, maxSelect, dashboardRows, headings, groupGap} = metrics;
  const safeSelected = Math.max(0, Math.min(selected, maxSelect));
  const options = panel.options?.slice(first, first + count) ?? [];
  const diffView = panel.variant === 'diff';
  const planView = panel.variant === 'plan';
  const splitDashboard = (panel.variant === 'dashboard' || diffView || planView) && bodyWidth >= 56 && options.length > 0;
  if (splitDashboard) {
    const listWidth = Math.floor(bodyWidth * (planView ? 0.34 : diffView ? 0.38 : 0.5));
    const previewWidth = Math.max(12, bodyWidth - listWidth - 3);
    let listRowCount = options.length;
    for (let i = 0; i < options.length; i++) {
      if (headings[i]) listRowCount += 1 + (i > 0 && groupGap ? 1 : 0);
    }
    const totalRows = Math.max(listRowCount, dashboardRows);
    const currentOption = panel.options?.[safeSelected];
    const previewLines = formatSplitPreview(currentOption?.preview, previewWidth, diffView, totalRows);
    return {
      rect: {x: x + 1 + padX + listWidth + 3, y: y + leading, width: previewWidth, height: totalRows},
      lines: previewLines.map(l => l.text),
      scroll: 0,
    };
  }
  if (panel.codeOffset !== undefined && options.length > 0) {
    const visible = options.map(o => cellWindow(o.label, panel.codeOffset!, bodyWidth));
    return {
      rect: {x: x + 1 + padX, y: y + leading, width: bodyWidth, height: options.length},
      lines: visible,
      scroll: 0,
    };
  }
  return undefined;
}

export const DialogPanel = memo(function DialogPanel({
  panel, selected, metrics, fieldView, searchView, modalSelection, onClose, onChoose, onNavigate, onSearch, onField,
}: {
  panel: ChoicePanel;
  selected: number;
  metrics: ReturnType<typeof measurePanel>;
  fieldView?: ReturnType<typeof editorView>;
  searchView?: ReturnType<typeof editorView>;
  modalSelection?: Range;
  theme?: typeof color;
  onClose: () => void;
  onNavigate: (index: number) => void;
  onChoose: (index: number) => void;
  onSearch: (point: Point) => void;
  onField: (point: Point) => void;
}) {
  const {
    width, padX, bodyWidth, description, fieldRows, count, first, x, y, height,
    hasGroup, hasFooter, topPad, bottomPad, headings, maxSelect,
  } = metrics;
  const safeSelected = Math.max(0, Math.min(selected, maxSelect));
  const field = fieldView ?? (panel.field ? editorView(panel.field, bodyWidth, fieldRows) : undefined);
  const search = panel.search?.text ? (searchView ?? editorView(panel.search, bodyWidth - 2, 1)).rows[0] : undefined;
  const options = panel.options?.slice(first, first + count) ?? [];
  const actions = panel.variant === 'actions';
  const diffView = panel.variant === 'diff';
  const planView = panel.variant === 'plan';
  const splitDashboard = (panel.variant === 'dashboard' || diffView || planView) && bodyWidth >= 56 && options.length > 0;
  const listWidth = splitDashboard ? Math.floor(bodyWidth * (planView ? 0.34 : diffView ? 0.38 : 0.5)) : bodyWidth;
  const previewWidth = splitDashboard ? Math.max(12, bodyWidth - listWidth - 3) : 0;
  const totalOptions = panel.options?.length ?? 0;
  const paged = count < totalOptions;
  const pageBadge = paged && width >= 44 ? `${first + 1}-${Math.min(totalOptions, first + count)}/${totalOptions}` : '';
  const pageBadgeReserve = pageBadge ? widthOf(pageBadge) + 1 : 0;
  const title = clip(panel.title ?? '', Math.max(4, width - (paged ? 18 : 12) - pageBadgeReserve));
  const rule = '─'.repeat(Math.max(0, width - widthOf(title) - (paged ? 17 : 11) - pageBadgeReserve));
  const hasDetailCol = !panel.readonly && !actions && !splitDashboard && options.some(o => Boolean(o.detail));
  const checkReserve = options.some(o => o.active) ? 3 : 0;
  const labelCol = hasDetailCol
    ? Math.min(Math.floor((listWidth - checkReserve) * 0.54), Math.max(12, ...options.map(o => widthOf(o.label) + 3)))
    : Math.max(4, listWidth - checkReserve);
  const blank = <Row width={bodyWidth}/>;
  const hints = panel.options?.[safeSelected]?.session && !panel.options[safeSelected]?.session?.archived && bodyWidth>=52
    ? [['Ctrl+P',tr('置顶','Pin')],['Ctrl+D',tr('归档','Archive')],['Enter',tr('切换','Switch')]]
    : panel.codeOffset !== undefined ? [['←→',tr('横移', 'Pan')],['↑↓',tr('滚动', 'Scroll')],['Esc',tr('关闭', 'Close')]]
    : planView ? [['a',tr('批准', 'Approve')],['s',tr('修改', 'Edit')],['v',tr('全文', 'Full')],['c',tr('复制', 'Copy')],['Esc',tr('关闭', 'Close')]]
    : diffView && panel.options?.some(o => o.openFile) ? [['Enter',tr('查看', 'View')],['O',tr('打开文件', 'Open file')],['Esc',tr('关闭', 'Close')]]
    : diffView ? [['↑↓',tr('文件', 'File')],['Enter',tr('展开 Diff', 'Expand diff')],['Esc',tr('关闭', 'Close')]]
    : panel.readonly ? [['↑↓',tr('滚动', 'Scroll')],['Esc',tr('关闭', 'Close')]]
    : panel.field ? [['Enter',tr('确认', 'Confirm')],['Esc',tr('取消', 'Cancel')]]
    : [['↑↓',tr('移动', 'Move')],['Enter',tr('选择', 'Select')],['Esc',tr('关闭', 'Close')]];
  const short = bodyWidth < 32;
  const compactReview = short && diffView && panel.options?.some(o => o.openFile);

  return <HitBox scope="dialog" layer={LAYER.dialog} onPress={() => { /* Keep clicks within the panel. */ }} aria-role="menu"
    position="absolute" left={x} top={y} width={width} height={height} flexDirection="column">
    <Row width={width}>
      <Text color={color.borderActive}>┌─ </Text>
      <Text color={color.text} bold>{title}</Text>
      <Text color={color.borderActive}> {rule}</Text>
      {pageBadge && <Text color={color.muted}>{pageBadge} </Text>}
      {paged && <>
        <Action label="↑" ariaLabel={tr('上一页', 'Previous')} scope="dialog" layer={LAYER.dialog} disabled={first === 0}
          onPress={() => onNavigate(Math.max(0, first - (metrics.scrollOnly ? count : 1)))}/>
        <Action label="↓" ariaLabel={tr('下一页', 'Next')} scope="dialog" layer={LAYER.dialog} disabled={first + count >= totalOptions}
          onPress={() => onNavigate(Math.min(maxSelect, first + count))}/>
      </>}
      <Action label="[×]" ariaLabel={tr('关闭', 'Close')} scope="dialog" layer={LAYER.dialog} onPress={onClose} tone={color.muted}/>
      <Text color={color.borderActive}>─┐</Text>
    </Row>
    <Box width={width} height={height - 2} borderStyle="single" borderTop={false} borderBottom={false}
      borderColor={color.borderActive} flexDirection="column" paddingX={padX}>
      {topPad > 0 && blank}
      {panel.search && <>
        <HitBox scope="dialog" layer={LAYER.dialog} onPress={onSearch} width={bodyWidth} height={1}
          aria-role="textbox" aria-label={panel.placeholder ?? tr('搜索', 'Search')}>
          <Text color={color.muted}>⌕ </Text>
          <Cut text={search ?? panel.placeholder ?? tr('搜索…', 'Search…')} width={bodyWidth - 2}
            tone={panel.search.text ? color.text : color.muted}/>
        </HitBox>
        {topPad > 0 && blank}
      </>}
      {description.map((text, index) => <Row width={bodyWidth} key={index}>
        <Cut text={text} width={bodyWidth} tone={color.muted}/>
      </Row>)}
      {metrics.descriptionGap > 0 && blank}
      {panel.gauge && <>
        {topPad > 0 && <GroupRule label="Context window" width={bodyWidth}/>}
        <ContextMeter gauge={panel.gauge} width={bodyWidth} showMeter={metrics.showMeter}/>
        {metrics.showBreakdown && panel.breakdown && <ContextBreakdownBar segments={panel.breakdown} width={bodyWidth}/>}
        {topPad > 0 && blank}
      </>}
      {metrics.stats.length > 0 && <>
        {metrics.statsHeading && <GroupRule label="Usage" width={bodyWidth}/>}
        {metrics.stats.map(([name, value]) => <Row key={name} width={bodyWidth}>
          <Between left={<Text color={color.secondary}>{name}</Text>} right={<Cut text={value} width={bodyWidth - widthOf(name) - 1}/>}/>
        </Row>)}
        {topPad > 0 && blank}
      </>}
      {hasGroup && <GroupRule label={panel.groupLabel!} width={bodyWidth}/>}
      {field && <HitBox scope="dialog" layer={LAYER.dialog} onPress={onField} width={bodyWidth} height={fieldRows}
        flexDirection="column" aria-role="textbox">
        {Array.from({length: fieldRows}, (_, index) => <Row width={bodyWidth} key={index}>
          <Cut text={field.rows[index] || (index === 0 && !panel.field?.text ? panel.placeholder ?? '' : '')}
            width={bodyWidth} tone={panel.field?.text ? color.text : color.muted}/>
        </Row>)}
      </HitBox>}
      {splitDashboard ? (() => {
        const currentOption = panel.options?.[safeSelected];
        const listNodes: React.ReactNode[] = [];
        options.forEach((option, index) => {
          const hovered = first + index === safeSelected;
          const detailBudget = Math.max(0, Math.floor(listWidth * (diffView ? 0.36 : 0.34)));
          const detail = option.detail && detailBudget > 2 ? clip(option.detail, detailBudget) : '';
          const labelWidth = Math.max(4, listWidth - checkReserve - (detail ? widthOf(detail) + 2 : 0));
          if (headings[index]) {
            if (index > 0 && metrics.groupGap) listNodes.push(<Row key={'gap:' + index} width={listWidth}/>);
            listNodes.push(<GroupRule key={'head:' + index} label={headings[index]!} width={listWidth}/>);
          }
          listNodes.push(<HitBox key={'opt:' + (first + index)} scope="dialog" layer={LAYER.dialog}
            onPress={option.action || option.diffFile || option.toolItem ? () => onChoose(first + index) : undefined}
            width={listWidth} height={1} backgroundColor={hovered ? color.selected : undefined}
            aria-role={option.action || option.diffFile || option.toolItem ? 'menuitem' : undefined} aria-state={{selected: hovered}}>
            <Between left={<Cut text={option.label} width={labelWidth} tone={option.tone ? color[option.tone] : hovered || option.active ? color.text : color.secondary} bold={hovered}/>}
              right={<Box>
                {detail && (diffView ? <DiffStatDetail detail={detail}/> : <Text color={color.muted}>{detail}</Text>)}
                {option.active && <Text color={color.text}> ✓</Text>}
              </Box>}/>
          </HitBox>);
        });
        const totalRows = Math.max(listNodes.length, metrics.dashboardRows);
        const previewLines = formatSplitPreview(currentOption?.preview, previewWidth, diffView, totalRows);
        return <Box width={bodyWidth} flexDirection="column">
          {Array.from({length: totalRows}, (_, rowIdx) => {
            const pLine = previewLines[rowIdx];
            const hl = pLine && modalSelection ? modalLineHighlight(pLine.text, rowIdx, modalSelection) : undefined;
            return <Row key={'dash:' + rowIdx} width={bodyWidth}>
              {listNodes[rowIdx] ?? <Row width={listWidth}/>}
              <Text color={color.line}> │ </Text>
              <Box width={previewWidth} height={1} flexShrink={0} overflow="hidden"
                backgroundColor={pLine?.bg ? color[pLine.bg] : undefined}>
                {hl
                  ? <Text color={pLine ? color[pLine.tone] : color.secondary} bold={Boolean(pLine?.bold)}>
                    {hl.before}<Text color={color.canvas} backgroundColor={color.brand}>{hl.selected}</Text>{hl.after}
                  </Text>
                  : <Cut text={pLine?.text ?? ''} width={previewWidth}
                    tone={pLine ? color[pLine.tone] : color.secondary}
                    bold={Boolean(pLine?.bold)}/>}
              </Box>
            </Row>;
          })}
        </Box>;
      })() : options.map((option, index) => {
        const hovered = (!panel.readonly || panel.codeOffset !== undefined) && first + index === safeSelected;
        const detailBudget = panel.readonly || actions ? Math.floor(bodyWidth * 0.55) : Math.max(0, bodyWidth - labelCol - checkReserve);
        const detail = option.detail && detailBudget > 2 ? clip(option.detail, detailBudget) : '';
        const labelWidth = hasDetailCol ? labelCol - 2 : bodyWidth - checkReserve - (detail ? widthOf(detail) + 2 : 0);
        const rowBg = hovered ? color.selected : option.bg ? color[option.bg] : undefined;
        return <Box key={first + index} flexDirection="column">
          {headings[index] && <>
            {index > 0 && metrics.groupGap && blank}
            <GroupRule label={headings[index]!} width={bodyWidth}/>
          </>}
          <HitBox scope="dialog" layer={LAYER.dialog} onPress={option.action || option.diffFile || option.toolItem ? () => onChoose(first + index) : undefined}
            width={bodyWidth} height={1} backgroundColor={rowBg}
            aria-role={option.action || option.diffFile || option.toolItem ? 'menuitem' : undefined} aria-state={{selected: hovered}}>
            <Between left={<Box>
              {panel.codeOffset !== undefined
                ? (() => {
                  const shown = cellWindow(option.label, panel.codeOffset, bodyWidth);
                  const hl = modalSelection ? modalLineHighlight(shown, index, modalSelection) : undefined;
                  return hl
                    ? <Text color={color[option.tone ?? 'text']}>{hl.before}<Text color={color.canvas} backgroundColor={color.brand}>{hl.selected}</Text>{hl.after}</Text>
                    : <Text color={color[option.tone ?? 'text']}>{shown}</Text>;
                })()
                : <Box width={hasDetailCol ? labelCol : undefined}>
                  <Cut text={option.label} width={Math.max(1,labelWidth)} tone={option.tone ? color[option.tone] : hovered || option.active ? color.text : color.secondary} bold={hovered}/>
                </Box>}
              {hasDetailCol && detail && <Text color={color.muted}>{detail}</Text>}
            </Box>} right={<Box>
              {!hasDetailCol && detail && <Text color={color.muted}>{detail}</Text>}
              {option.active && <Text color={color.text}>✓</Text>}
            </Box>}/>
          </HitBox>
        </Box>;
      })}
      {!field && !options.length && <Row width={bodyWidth}>
        <Cut text={panel.options ? panel.emptyLabel ?? tr('没有匹配项', 'No matches') : tr('正在读取…', 'Loading…')} width={bodyWidth} tone={color.muted}/>
      </Row>}
      {hasFooter && <>
        {blank}
        <Box width={bodyWidth} height={1} justifyContent="center" columnGap={short ? 1 : 3}>
          {compactReview ? <Text color={color.secondary}>{tr('Enter 查看 · O 打开', 'Enter View · O Open')}</Text> : hints.map(([key, label]) => <Text key={key} color={color.secondary} bold>{key}
            {!short && <Text color={color.muted} bold={false}> {label}</Text>}
          </Text>)}
        </Box>
      </>}
      {bottomPad > 0 && blank}
    </Box>
    <Text color={color.borderActive}>{'└' + '─'.repeat(width - 2) + '┘'}</Text>
  </HitBox>;
});

export function todoDockHeight(summary: TodoSummary | undefined, expanded: boolean): number {
  if (!summary || !summary.total) return 0;
  return expanded ? Math.min(4, 1 + summary.items.length) : 1;
}

export const TodoDock = memo(function TodoDock({
  summary, width, expanded, onToggle,
}: {
  summary: TodoSummary;
  width: number;
  expanded: boolean;
  theme?: typeof color;
  onToggle: () => void;
}) {
  const inner = Math.max(4, width - 4);
  const doneAll = summary.done === summary.total;
  const badge = `${doneAll ? '✓' : '◌'} ${summary.done}/${summary.total}`;
  const headline = summary.active
    ? `${badge} · ${summary.active.status === 'in_progress' ? '● ' : ''}${summary.active.text}`
    : tr(`${badge} · 全部任务已完成`, `${badge} · All tasks done`);
  let visible: typeof summary.items = [];
  if (expanded) {
    const total = summary.items.length;
    if (total <= 3) {
      visible = summary.items;
    } else {
      const activeIdx = summary.items.findIndex(e => e.status === 'in_progress' || e.status === 'pending');
      const start = activeIdx < 0 ? Math.max(0, total - 3) : Math.max(0, Math.min(activeIdx - 1, total - 3));
      visible = summary.items.slice(start, start + 3);
    }
  }
  const hiddenCount = expanded ? Math.max(0, summary.items.length - visible.length) : 0;
  const toggleLabel = expanded ? (hiddenCount > 0 ? tr(`+${hiddenCount} [收起]`, `+${hiddenCount} [Hide]`) : tr('[收起]', '[Hide]')) : tr('[展开]', '[Show]');
  return <Box width={width} flexDirection="column" paddingX={2} flexShrink={0}>
    <Row width={inner} background={color.surface}>
      <Between
        left={<Cut text={' ' + headline} width={Math.max(4, inner - widthOf(toggleLabel) - 2)} tone={doneAll ? color.success : color.secondary}/>}
        right={<Action label={toggleLabel} padding={0} tone={color.muted} onPress={onToggle} ariaLabel={tr('展开或收起任务清单', 'Toggle tasks')}/>}
      />
    </Row>
    {visible.map((entry, idx) => {
      const icon = entry.status === 'completed' ? '✓' : entry.status === 'in_progress' ? '●' : entry.status === 'cancelled' ? '×' : '○';
      const tone = entry.status === 'completed' ? color.success : entry.status === 'in_progress' ? color.inlineCode : color.muted;
      return <Row key={idx} width={inner} background={color.surface}>
        <Text color={tone}>  {icon} </Text>
        <Cut text={entry.text} width={Math.max(4, inner - 4)} tone={entry.status === 'completed' ? color.muted : color.text}/>
      </Row>;
    })}
  </Box>;
});

const MAX_WIDGET_LINES = 4;

export function extensionWidgetsHeight(widgets: readonly ExtensionWidget[]): number {
  if (!widgets.length) return 0;
  let total = 0;
  for (const widget of widgets) total += widget.lines.length;
  return Math.min(MAX_WIDGET_LINES, total);
}

export const ExtensionWidgets = memo(function ExtensionWidgets({
  widgets, width,
}: {
  widgets: readonly ExtensionWidget[]; width: number; theme?: typeof color;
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
  return <Box width={width} flexDirection="column" flexShrink={0} paddingX={2}>
    {allLines.map((line, index) => (
      <Row key={index} width={Math.max(1, width - 4)} background={color.surface}>
        <Text color={color.borderActive}>│ </Text>
        <Cut text={line} width={inner} tone={color.secondary}/>
      </Row>
    ))}
  </Box>;
});
