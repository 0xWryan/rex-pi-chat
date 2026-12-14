import {Box, Text} from 'ink';
import {homedir} from 'node:os';
import {sep} from 'node:path';
import {memo} from 'react';
import pkg from '../package.json' with {type: 'json'};

import {editorView, type Draft} from './editor.js';
import type {GitHead, GitStatus} from './git.js';
import {HitBox, LAYER, type Point} from './pointer.js';
import {sessionGroup, type Session} from './sessions.js';
import {cellWindow, clip, oneLine, widthOf, wrap} from './text.js';
import {Action, Between, color, Cut, Row, type ContextGauge, type Layout} from './views.js';
import {rexContext} from './workspace.js';

const IS_REX = Boolean(rexContext());

// Four logical pixels across, with half blocks to compensate for tall terminal cells.
const PI_MARK = ['█████████', '███▀▀▀███', '███   ███', '██████   ███', '███▀▀▀   ███', '███      ███'];

export function Welcome({width, height, onResume, onChangelog, onQuit}: {
  width: number; height: number; onResume: () => void; onChangelog: () => void; onQuit: () => void;
}) {
  const frame = height >= 8;
  const logo = height >= 10 && width >= 52;
  const gap = height >= 9;
  const actions = [
    ['Resume session', 'Ctrl+R', onResume],
    ['Changelog', '', onChangelog],
    ['Quit', 'Ctrl+Q', onQuit],
  ] as const;
  return <Box width={width} height={height} justifyContent="center" alignItems="center">
    {height >= 4 && <Box width={Math.min(68, width)} alignItems="center"
      borderStyle={frame ? 'round' : undefined} borderColor={color.border}
      paddingY={frame ? 1 : 0} paddingX={logo ? 4 : 2}>
      {logo && <Box marginRight={5}><Text color={color.secondary}>{PI_MARK.join('\n')}</Text></Box>}
      <Box flexDirection="column" flexGrow={1}>
        <Box marginBottom={gap ? 1 : 0}>
          <Text color={color.text} bold>Pi Chat</Text>
          <Text color={color.muted}>{'  v' + pkg.version}</Text>
        </Box>
        {actions.map(([label, shortcut, onPress]) =>
          <HitBox key={label} height={1} onPress={onPress} aria-role="button" aria-label={label}>
            <Between left={<Text color={color.brand}>{label}</Text>}
              right={<Text color={color.muted}>{shortcut}</Text>}/>
          </HitBox>)}
      </Box>
    </Box>}
  </Box>;
}

export const CHANGELOG = [
  {label: 'Pi Chat v' + pkg.version},
  {label: '新增启动页与更新记录'},
  {label: '底栏显示分支和用量'},
  {label: '弹窗沿用终端底色'},
  {label: '回复显示耗时和速率'},
  {label: '支持中文后输入 / 补全'},
];

export type Choice = {label: string; group?: string; tone?: keyof typeof color; detail?: string; search?: string; active?: boolean; action?: () => void};
export type ChoicePanel = {
  title?: string;
  groupLabel?: string;
  description?: string;
  search?: Draft;
  options?: Choice[];
  field?: Draft;
  fieldRows?: number;
  placeholder?: string;
  readonly?: boolean;
  gauge?: ContextGauge;
  metrics?: [string, string][];
  variant?: 'picker' | 'context' | 'actions';
  compact?: boolean;
  codeOffset?: number;
};

export type SlashItem = {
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
      <Action label={branchLabel} ariaLabel="切换 Git 分支" padding={0} tone={color.secondary} onPress={onBranch}/>
      <Text color={color.faint}> · </Text>
    </>}
    {onProject ? <Action label={folder} ariaLabel="切换 Rex 工作区" padding={0} tone={color.muted} onPress={onProject}/>
      : <Text color={color.muted}>{folder}</Text>}
  </Box>;
}

export function composerTriggerLayout(width: number, model: string, thinking: string) {
  const levelLabel = clip(thinking, 8);
  const levelOffset = width - 4 - widthOf(levelLabel);
  const modelLabel = clip(model, levelOffset - 8);
  const modelOffset = levelOffset - 3 - widthOf(modelLabel);
  return {modelLabel, levelLabel, levelOffset, modelOffset};
}

export const Composer = memo(function Composer({
  layout, value, view, model, thinking, busy, ready, offline, focused = true,
  onEdit, onModel, onThinking, filenames = [], onManage,
}: {
  layout: Layout;
  value: string;
  view: ReturnType<typeof editorView>;
  model: string;
  thinking: string;
  busy: boolean;
  ready: boolean;
  offline?: boolean;
  focused?: boolean;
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
  const {modelLabel, levelLabel, modelOffset} = composerTriggerLayout(width, model, thinking);
  const rule = focused ? color.borderActive : color.border;
  const hint = offline ? ' 可继续编辑草稿' : !ready && !busy ? ' 正在连接…' : filenames.length ? ' 添加说明或直接发送…' : '';
  const side = <Text color={rule}>│</Text>;

  return <Box width={width} height={layout.formHeight} flexDirection="column">
    <Text color={rule}>{'╭' + '─'.repeat(inner) + '╮'}</Text>
    <Box height={layout.inputRows}>
      <Text color={rule}>{Array(layout.inputRows).fill('│').join('\n')}</Text>
      <HitBox width={inner} height={layout.inputRows} flexDirection="column" onPress={onEdit}
        aria-role="textbox" aria-label="消息" aria-state={{multiline: true}}>
        {Array.from({length: layout.inputRows}, (_, index) => <Row key={index} width={inner}>
          <Text color={focused ? color.brand : color.muted}>{index === 0 ? ' ❯ ' : '   '}</Text>
          <Cut text={index === 0 && !value ? hint : view.rows[index] ?? ''}
            width={textWidth} tone={value ? color.text : color.muted}/>
        </Row>)}
      </HitBox>
      <Text color={rule}>{Array(layout.inputRows).fill('│').join('\n')}</Text>
    </Box>
    {filenames.length > 0 && <Row width={width}>
      {side}
      <Row width={inner} padding={2}>
        <Action label={clip(filenames.length + ' 个附件 · ' + filenames.join('  '), textWidth - 7)}
          padding={0} onPress={onManage} tone={color.text}/>
        <Action label="管理" onPress={onManage}/>
      </Row>
      {side}
    </Row>}
    <Row width={width}>
      <Text color={rule}>{'╰' + '─'.repeat(modelOffset - 2) + ' '}</Text>
      <Action label={modelLabel} ariaLabel="选择模型" padding={0}
        tone={ready ? color.secondary : color.muted} onPress={onModel}/>
      <Text color={color.faint}> · </Text>
      <Action label={levelLabel} ariaLabel="推理级别" padding={0} tone={color.muted} onPress={onThinking}/>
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
    const group = session.pinned ? '置顶' : sessionGroup(session.modified, now);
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
      <Between left={<Action label="+ 新建会话" tone={ready ? color.text : color.muted} onPress={onNew}/>}
        right={<Action label="«" ariaLabel="收起侧边栏" tone={color.muted} onPress={onCollapse}/>}/>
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
          {active && <Action label="···" padding={0} ariaLabel="会话操作" tone={color.secondary} onPress={onActions}/>}
        </Row>;
      })}
      {!slice.length && <Row width={inner} padding={1}><Text color={color.muted}>暂无会话</Text></Row>}
    </Box>
    <Row width={width} padding={1}>
      <Between left={<Action label="搜索会话" onPress={onSearch} tone={color.secondary}/>}
        right={<Action label="已归档" onPress={onArchive} tone={color.muted}/>}/>
    </Row>
    <Row width={width}/>
  </Box>;
});

export function slashBounds(layout: Layout, count: number) {
  const height = Math.min(count, Math.max(1, Math.min(7, layout.formY - 3))) + 2;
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
  const visible = height - 2;
  const first = Math.max(0, Math.min(safeSelected - Math.floor(visible / 2), items.length - visible));
  const slice = items.slice(first, first + visible);
  const inner = width - 2;
  const bodyWidth = inner - 2;
  const cmdCol = Math.min(18, Math.max(10, ...slice.map(item => widthOf(item.command) + 2)));
  return <HitBox scope="main" layer={LAYER.popup} onPress={() => { /* Keep clicks within popup. */ }}
    position="absolute" left={x} top={top} width={width} height={height}
    flexDirection="column" borderStyle="single" borderColor={color.borderActive}>
    {slice.map((item, idx) => {
      const actual = first + idx;
      const active = actual === safeSelected;
      const badge = item.badge ?? '';
      const descWidth = Math.max(4, bodyWidth - cmdCol - widthOf(badge) - (badge ? 2 : 0));
      return <HitBox key={item.command} scope="main" layer={LAYER.popup} onPress={() => onChoose(actual)}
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
  const targetWidth = panel.compact ? 36 : actions || panel.variant === 'context' ? 54 : panel.variant === 'picker' ? 72 : 66;
  const width = panel.codeOffset !== undefined ? layout.lane : Math.min(layout.lane, targetWidth);
  const padX = width >= 36 ? 3 : 2;
  const bodyWidth = width - 2 - padX * 2;
  const maxHeight = layout.rows - 2 * (layout.rows - layout.footerY);
  const roomy = maxHeight >= (panel.variant === 'context' ? 15 : 13);
  const topPad = roomy ? 1 : 0;
  const bottomPad = topPad;
  const hasFooter = Boolean(!panel.compact && !panel.gauge && roomy);
  const searchY = 1 + topPad;
  const searchRows = panel.search ? 1 + topPad : 0;
  const description = panel.description ? wrap(panel.description, bodyWidth).slice(0, panel.variant === 'context' ? 1 : 2) : [];
  const stats = panel.metrics ?? [];
  const descriptionGap = description.length > 0 && !panel.gauge && !stats.length && topPad > 0 ? 1 : 0;
  const hasGroup = Boolean(panel.groupLabel && roomy);
  const leadingBase = searchY + searchRows + description.length + descriptionGap + Number(hasGroup);
  const footerRows = bottomPad + (hasFooter ? 2 : 0) + 1;
  const showMeter = maxHeight >= 9;
  const gaugeRows = panel.gauge ? 1 + Number(showMeter) + 2 * topPad : 0;
  const statsHeading = stats.length > 0 && maxHeight >= 10;
  const leading = leadingBase + gaugeRows + stats.length + Number(statsHeading) + (stats.length ? topPad : 0);
  const available = Math.max(1, maxHeight - leading - footerRows);
  const fieldRows = panel.field ? Math.min(panel.fieldRows ?? 1, available) : 0;
  const scrollOnly = Boolean(panel.readonly && panel.codeOffset === undefined);
  const limit = panel.codeOffset !== undefined || actions ? available : panel.variant === 'picker' ? 14 : 9;
  const window = choiceWindow(panel.options ?? [], selected, available, limit, scrollOnly);
  const height = leading + (fieldRows || window.listHeight) + footerRows;
  const x = layout.laneLeft + Math.floor((layout.lane - width) / 2);
  const y = Math.max(0, Math.floor((layout.rows - height) / 2));
  return {
    width, padX, bodyWidth, height, x, y, leading, description, descriptionGap, fieldRows, ...window,
    stats, statsHeading, showMeter, searchY, hasGroup, hasFooter, topPad, bottomPad, scrollOnly, groupGap: available >= 12,
  };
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

export const DialogPanel = memo(function DialogPanel({
  panel, selected, metrics, fieldView, searchView, onClose, onChoose, onNavigate, onSearch, onField,
}: {
  panel: ChoicePanel;
  selected: number;
  metrics: ReturnType<typeof measurePanel>;
  fieldView?: ReturnType<typeof editorView>;
  searchView?: ReturnType<typeof editorView>;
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
  const paged = count < (panel.options?.length ?? 0);
  const title = clip(panel.title ?? '', width - (paged ? 18 : 12));
  const rule = '─'.repeat(width - widthOf(title) - (paged ? 17 : 11));
  const hasDetailCol = !panel.readonly && !actions && options.some(o => Boolean(o.detail));
  const checkReserve = options.some(o => o.active) ? 3 : 0;
  const labelCol = hasDetailCol
    ? Math.min(Math.floor((bodyWidth - checkReserve) * 0.54), Math.max(12, ...options.map(o => widthOf(o.label) + 3)))
    : Math.max(4, bodyWidth - checkReserve);
  const blank = <Row width={bodyWidth}/>;
  const hints = panel.codeOffset !== undefined ? [['←→','横移'],['↑↓','滚动'],['Esc','关闭']]
    : panel.readonly ? [['↑↓','滚动'],['Esc','关闭']]
    : panel.field ? [['Enter','确认'],['Esc','取消']]
    : [['↑↓','移动'],['Enter','选择'],['Esc','关闭']];
  const short = bodyWidth < 32;

  return <HitBox scope="dialog" layer={LAYER.dialog} onPress={() => { /* Keep clicks within the panel. */ }} aria-role="menu"
    position="absolute" left={x} top={y} width={width} height={height} flexDirection="column">
    <Row width={width}>
      <Text color={color.borderActive}>┌─ </Text>
      <Text color={color.text} bold>{title}</Text>
      <Text color={color.borderActive}> {rule}</Text>
      {paged && <>
        <Action label="↑" ariaLabel="上一页" scope="dialog" layer={LAYER.dialog} disabled={first === 0}
          onPress={() => onNavigate(Math.max(0, first - (metrics.scrollOnly ? count : 1)))}/>
        <Action label="↓" ariaLabel="下一页" scope="dialog" layer={LAYER.dialog} disabled={first + count >= (panel.options?.length ?? 0)}
          onPress={() => onNavigate(Math.min(maxSelect, first + count))}/>
      </>}
      <Action label="[×]" ariaLabel="关闭" scope="dialog" layer={LAYER.dialog} onPress={onClose} tone={color.muted}/>
      <Text color={color.borderActive}>─┐</Text>
    </Row>
    <Box width={width} height={height - 2} borderStyle="single" borderTop={false} borderBottom={false}
      borderColor={color.borderActive} flexDirection="column" paddingX={padX}>
      {topPad > 0 && blank}
      {panel.search && <>
        <HitBox scope="dialog" layer={LAYER.dialog} onPress={onSearch} width={bodyWidth} height={1}
          aria-role="textbox" aria-label={panel.placeholder ?? '搜索'}>
          <Text color={color.muted}>⌕ </Text>
          <Cut text={search ?? panel.placeholder ?? '搜索…'} width={bodyWidth - 2}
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
      {options.map((option, index) => {
        const hovered = (!panel.readonly || panel.codeOffset !== undefined) && first + index === safeSelected;
        const detailBudget = panel.readonly || actions ? Math.floor(bodyWidth * 0.55) : Math.max(0, bodyWidth - labelCol - checkReserve);
        const detail = option.detail && detailBudget > 2 ? clip(option.detail, detailBudget) : '';
        const labelWidth = hasDetailCol ? labelCol - 2 : bodyWidth - checkReserve - (detail ? widthOf(detail) + 2 : 0);
        return <Box key={first + index} flexDirection="column">
          {headings[index] && <>
            {index > 0 && metrics.groupGap && blank}
            <GroupRule label={headings[index]!} width={bodyWidth}/>
          </>}
          <HitBox scope="dialog" layer={LAYER.dialog} onPress={option.action ? () => onChoose(first + index) : undefined}
            width={bodyWidth} height={1} backgroundColor={hovered ? color.selected : undefined}
            aria-role={option.action ? 'menuitem' : undefined} aria-state={{selected: hovered}}>
            <Between left={<Box>
              {panel.codeOffset !== undefined
                ? <Text color={color[option.tone ?? 'text']}>{cellWindow(option.label, panel.codeOffset, bodyWidth)}</Text>
                : <Box width={hasDetailCol ? labelCol : undefined}>
                  <Cut text={option.label} width={Math.max(1,labelWidth)} tone={hovered || option.active ? color.text : color.secondary} bold={hovered}/>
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
        <Cut text={panel.options ? '没有匹配项' : '正在读取…'} width={bodyWidth} tone={color.muted}/>
      </Row>}
      {hasFooter && <>
        {blank}
        <Box width={bodyWidth} height={1} justifyContent="center" columnGap={short ? 1 : 3}>
          {hints.map(([key, label]) => <Text key={key} color={color.secondary} bold>{key}
            {!short && <Text color={color.muted} bold={false}> {label}</Text>}
          </Text>)}
        </Box>
      </>}
      {bottomPad > 0 && blank}
    </Box>
    <Text color={color.borderActive}>{'└' + '─'.repeat(width - 2) + '┘'}</Text>
  </HitBox>;
});
