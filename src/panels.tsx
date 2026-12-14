import {Box, Text} from 'ink';
import {memo} from 'react';

import {editorView, type Draft} from './editor.js';
import type {GitHead, GitStatus} from './git.js';
import {Icon, type IconName} from './icons.js';
import {HitBox, LAYER, type Point} from './pointer.js';
import {sessionGroup, type Session} from './sessions.js';
import {cellWindow, clip, widthOf, wrap} from './text.js';
import {Action, Between, color, Cut, Row, type ContextGauge, type Layout} from './views.js';
import {rexContext} from './workspace.js';

const IS_REX = Boolean(rexContext());

export type Choice = {label: string; icon?: IconName; tone?: keyof typeof color; detail?: string; search?: string; active?: boolean; action?: () => void};
export type ChoicePanel = {
  title?: string;
  reply?: {y: number; lines: string[]};
  groupLabel?: string;
  description?: string;
  search?: Draft;
  options?: Choice[];
  field?: Draft;
  fieldRows?: number;
  placeholder?: string;
  readonly?: boolean;
  metrics?: [string, string][];
  placement?: 'composer' | 'composerRight';
  compact?: boolean;
  anchorOffset?: number;
  codeOffset?: number;
};

export type SlashItem = {
  command: string;
  description: string;
  badge?: string;
  fromPi?: boolean;
};

export function composerTriggerLayout(width: number, model: string, thinking: string, branch?: GitHead, git?: GitStatus, isRex = IS_REX) {
  const compact = width < 58;
  const gap = compact ? 1 : width < 72 ? 2 : 3;
  // Rex ships the Nerd Fonts oct-paperclip. Keep Unicode for other terminals.
  const paperclip = isRex ? '\uf4fb' : '📎';
  const choose = (label: string) => label + (compact ? '' : ' ▾');
  const branchLabel = branch && width >= 40
    ? choose(clip((branch.detached ? 'HEAD ' : '') + branch.name, Math.min(18, Math.floor(width / 5))) + (git?.dirty ? '*' : ''))
    : '';
  const levelLabel = choose(clip(thinking, width < 38 ? 3 : 7));
  const branchOffset = 3 + widthOf(paperclip) + 2 + gap;
  const modelOffset = branchOffset + (branchLabel ? widthOf(branchLabel) + gap : 0);
  // Allow for the widest gauge, the gap before Stop and the toolbar gutter.
  const right = compact ? 6 : width < 72 ? 14 : 18;
  const room = width - modelOffset - gap - widthOf(levelLabel) - right - 3;
  const modelLabel = choose(clip(model, Math.max(3, room - (compact ? 0 : 2))));
  const levelOffset = modelOffset + widthOf(modelLabel) + gap;
  return {paperclip, modelLabel, levelLabel, branchLabel, levelOffset, branchOffset, modelOffset, gap};
}

export const Composer = memo(function Composer({
  layout, value, view, branch, git, model, thinking, busy, ready, offline, focused = true, context,
  triggers, onEdit, onAdd, onBranch, onModel, onThinking, onContext, onSend, onStop, filenames = [], onManage,
}: {
  layout: Layout;
  value: string;
  view: ReturnType<typeof editorView>;
  branch?: GitHead;
  git?: GitStatus;
  model: string;
  thinking: string;
  busy: boolean;
  ready: boolean;
  offline?: boolean;
  focused?: boolean;
  context?: ContextGauge;
  triggers?: ReturnType<typeof composerTriggerLayout>;
  theme?: typeof color;
  onEdit: (point: Point) => void;
  onAdd: () => void;
  filenames?: string[];
  onManage?: () => void;
  onBranch: () => void;
  onModel: () => void;
  onThinking: () => void;
  onContext?: () => void;
  onSend: () => void;
  onStop?: () => void;
}) {
  const width = layout.lane;
  const inner = width - 2;
  const textWidth = Math.max(4, inner - 4);
  const {paperclip, modelLabel, levelLabel, branchLabel, gap} = triggers ?? composerTriggerLayout(width, model, thinking, branch, git);
  const hasDraft = Boolean(value.trim() || filenames.length);
  const showSteer = busy && hasDraft;
  const canSend = busy || (ready && hasDraft);
  const sendLabel = showSteer
    ? (width >= 72 ? '↳ 引导' : '↳')
    : busy
      ? (width >= 72 ? '■ 停止' : '■')
      : '↑';
  const showContext = context && width >= 58 && !showSteer;
  const placeholder = busy
    ? ' 输入内容实时引导，Alt+Enter 排队…'
    : ready
      ? filenames.length ? ' 添加说明或直接发送…' : width >= 62 ? ' 想问点什么？  @ 引用文件，/ 查看命令' : ' 想问点什么？'
      : offline ? ' 可继续编辑草稿' : '正在连接…';

  return <Box width={width} height={layout.formHeight} flexDirection="column" backgroundColor={color.field}
    borderStyle="round" borderColor={focused ? color.borderActive : color.border} borderBackgroundColor={color.field}>
    <HitBox width={inner} height={layout.inputRows} paddingX={2} flexDirection="column" onPress={onEdit}
      aria-role="textbox" aria-label="消息" aria-state={{multiline: true}}>
      {Array.from({length: layout.inputRows}, (_, index) => <Row key={index} width={textWidth}>
        <Cut text={index === 0 && !value ? placeholder : view.rows[index] ?? ''}
          width={textWidth} tone={value ? color.text : color.muted}/>
      </Row>)}
    </HitBox>
    {filenames.length > 0 ? <Row width={inner} padding={2}>
      <Action label={clip(filenames.length + ' 个附件 · ' + filenames.join('  '), textWidth - 7)}
        padding={0} onPress={onManage} tone={color.text}/>
      <Action label="管理" padding={1} onPress={onManage}/>
    </Row> : layout.roomy && <Row width={inner}/>}
    <Row width={inner} padding={2}>
      <Between
        left={<Box columnGap={gap}>
          <Action label={paperclip} ariaLabel="从磁盘选择文件" tone={color.secondary} onPress={onAdd}/>
          {branchLabel && <Action label={branchLabel} ariaLabel="切换 Git 分支" padding={0}
            tone={!ready ? color.muted : git?.dirty ? color.warning : color.secondary} onPress={onBranch}/>}
          <Action label={modelLabel} ariaLabel="选择模型" padding={0}
            tone={ready ? color.text : color.muted} onPress={onModel}/>
          <Action label={levelLabel} ariaLabel="推理级别" padding={0}
            tone={ready ? color.secondary : color.muted} onPress={onThinking}/>
        </Box>}
        right={<Box columnGap={showContext ? 4 : 1}>
          {showContext && <Action label={context.icon + ' ' + context.label}
            ariaLabel={'Context window · ' + context.label + ' used'} padding={0}
            tone={context.tone} onPress={onContext}/>}
          {showSteer && onStop && <Action label="■" ariaLabel="停止生成" padding={0}
            tone={color.error} onPress={onStop}/>}
          <Action label={sendLabel} ariaLabel={showSteer ? '立即引导' : busy ? '停止生成' : '发送消息'}
            disabled={!canSend} onPress={canSend ? onSend : undefined} bold={canSend}
            padding={busy ? 0 : 1}
            tone={showSteer ? color.canvas : busy ? color.error : canSend ? color.canvas : color.faint}
            background={busy ? (showSteer ? color.send : undefined) : canSend ? color.send : color.pill}/>
        </Box>}
      />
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
  width, height, topPad, lines, activeId, offset, ready, isRex = IS_REX,
  onNew, onSelect, onCollapse, onSearch, onActions, onArchive,
}: {
  width: number; height: number; topPad: number; lines: SidebarLine[];
  activeId?: string; offset: number; ready: boolean; isRex?: boolean; theme?: typeof color;
  onNew: () => void; onSelect: (session: Session) => void; onCollapse: () => void;
  onSearch: () => void; onActions: () => void; onArchive: () => void;
}) {
  const inner = width - 2;
  const available = Math.max(1, height - topPad - 5);
  const start = Math.max(0, Math.min(offset, lines.length - available));
  const slice = lines.slice(start, start + available);
  return <Box width={width} height={height} flexDirection="column" backgroundColor={isRex ? undefined : color.sidebar} overflow="hidden">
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
  return {x: layout.laneLeft, y: Math.max(0, layout.formY - height), width: Math.min(layout.lane, 58), height};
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
  const {width, height, y: top} = slashBounds(layout, items.length);
  const visible = height - 2;
  const first = Math.max(0, Math.min(safeSelected - Math.floor(visible / 2), items.length - visible));
  const slice = items.slice(first, first + visible);
  const inner = width - 2;
  const bodyWidth = inner - 2;
  const cmdCol = Math.min(18, Math.max(10, ...slice.map(item => widthOf(item.command) + 2)));
  return <HitBox scope="main" layer={LAYER.popup} onPress={() => { /* Keep clicks within popup. */ }}
    position="absolute" left={layout.laneLeft} top={top} width={width} height={height}
    flexDirection="column" backgroundColor={color.surface}
    borderStyle="round" borderColor={color.borderActive} borderBackgroundColor={color.surface}>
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

export function measurePanel(layout: Layout, panel: ChoicePanel, selected: number) {
  const atComposer = panel.placement !== undefined;
  const alignRight = panel.placement === 'composerRight';
  const compact = Boolean(panel.compact);
  const width = panel.reply ? Math.min(layout.lane, 40) : panel.codeOffset !== undefined ? layout.lane : compact
    ? Math.min(layout.lane, 24)
    : Math.min(layout.lane, alignRight ? 46 : atComposer ? 64 : 66);
  const padX = width >= 22 ? 2 : 1;
  const bodyWidth = width - 2 - padX * 2;
  const maxHeight = atComposer ? Math.max(4, layout.formY) : layout.rows;
  const hasHeader = Boolean(panel.title && !panel.search && !compact);
  const description = panel.description
    ? wrap(panel.description, bodyWidth).slice(0, Math.max(0, Math.min(2, maxHeight - 7)))
    : [];
  const stats = panel.metrics?.slice(0, Math.max(0, layout.formY - description.length - 8)) ?? [];
  const searchY = 1 + (hasHeader ? 1 : 0);
  const hasDivider = Boolean(panel.search || hasHeader);
  const hasGroup = Boolean(panel.groupLabel);
  const topPad = compact || hasDivider ? 1 : 0;
  const leading = 1
    + (hasHeader ? 1 : 0)
    + (panel.search ? 1 : 0)
    + (hasDivider ? 1 : 0)
    + topPad
    + description.length + stats.length
    + (hasGroup ? 1 : 0);
  const hasFooter = Boolean(panel.readonly || panel.field);
  const bottomPad = hasFooter || panel.reply || maxHeight <= leading + 2 ? 0 : 1;
  const details = panel.reply?.lines.slice(0, Math.max(0, maxHeight - leading - 4)) ?? [];
  const footerRows = details.length ? details.length + 1 : hasFooter ? 1 : 0;
  const available = Math.max(1, maxHeight - leading - bottomPad - footerRows - 1);
  const fieldRows = panel.field ? Math.min(panel.fieldRows ?? 1, available) : 0;
  const total = panel.options?.length ?? 0;
  const spaced = compact && total > 0 && total <= 5 && total * 2 - 1 <= available;
  const maxRows = panel.codeOffset !== undefined ? available : 9;
  const count = panel.field ? 0 : Math.min(total, spaced ? total : available, maxRows);
  const scrollOnly = Boolean(panel.readonly && panel.codeOffset === undefined);
  const maxSelect = scrollOnly ? Math.max(0, total - count) : Math.max(0, total - 1);
  const clampedSelected = Math.max(0, Math.min(selected, maxSelect));
  const first = scrollOnly
    ? clampedSelected
    : Math.max(0, Math.min(clampedSelected - Math.floor(count / 2), total - count));
  const listHeight = panel.field ? fieldRows : Math.max(1, spaced ? count * 2 - 1 : count);
  const height = leading + listHeight + bottomPad + footerRows + 1;
  const maxOffset = Math.max(0, layout.lane - width);
  const x = layout.laneLeft + (panel.reply ? Math.min(maxOffset, 9) : alignRight ? maxOffset : atComposer
    ? Math.min(maxOffset, Math.max(0, panel.anchorOffset ?? 0))
    : Math.floor((layout.lane - width) / 2));
  const y = panel.reply
    ? Math.max(0, Math.min(layout.rows - height, panel.reply.y >= height ? panel.reply.y - height : panel.reply.y + 1))
    : Math.max(0, atComposer ? layout.formY - height : Math.floor((layout.rows - height) / 3));
  return {
    width, padX, bodyWidth, height, x, y, leading, description, fieldRows, count, first,
    stats, details, searchY, hasHeader, hasDivider, hasGroup, hasFooter, topPad, bottomPad, spaced,
    scrollOnly, maxSelect,
  };
}

export const DialogPanel = memo(function DialogPanel({
  panel, selected, metrics, fieldView, searchView, onClose, onChoose, onSearch, onField,
}: {
  panel: ChoicePanel;
  selected: number;
  metrics: ReturnType<typeof measurePanel>;
  fieldView?: ReturnType<typeof editorView>;
  searchView?: ReturnType<typeof editorView>;
  theme?: typeof color;
  onClose: () => void;
  onChoose: (index: number) => void;
  onSearch: (point: Point) => void;
  onField: (point: Point) => void;
}) {
  const {
    width, padX, bodyWidth, description, fieldRows, count, first, x, y, height,
    hasHeader, hasDivider, hasGroup, hasFooter, topPad, bottomPad, spaced, maxSelect,
  } = metrics;
  const safeSelected = Math.max(0, Math.min(selected, maxSelect));
  const inner = width - 2;
  const field = fieldView ?? (panel.field ? editorView(panel.field, bodyWidth, fieldRows) : undefined);
  const search = panel.search?.text ? (searchView ?? editorView(panel.search, bodyWidth - 2, 1)).rows[0] : undefined;
  const options = panel.options?.slice(first, first + count) ?? [];
  const hint = panel.codeOffset !== undefined ? '← → 横移  ↑ ↓ 滚动' : panel.readonly ? 'Esc 关闭' : 'Enter 确认 · Esc 取消';
  const hasDetailCol = !panel.readonly && options.some(o => Boolean(o.detail));
  const checkReserve = options.some(o => o.active) ? 3 : 0;
  const labelCol = hasDetailCol
    ? Math.min(Math.floor((bodyWidth - checkReserve) * 0.54), Math.max(12, ...options.map(o => widthOf(o.label) + 3)))
    : Math.max(4, bodyWidth - checkReserve);

  return <HitBox scope="dialog" layer={LAYER.dialog} onPress={() => { /* Keep clicks within the panel. */ }} aria-role="menu"
    position="absolute" left={x} top={y} width={width} height={height} flexDirection="column" backgroundColor={color.surface}
    borderStyle="round" borderColor={color.borderActive} borderBackgroundColor={color.surface}>
    {hasHeader && <Row width={inner} padding={padX} background={color.surface}>
      <Between left={<Cut text={panel.title ?? ''} width={bodyWidth - 6} tone={color.text} bold/>}
        right={<Action label="×" ariaLabel="关闭" scope="dialog" layer={LAYER.dialog} onPress={onClose} tone={color.muted} padding={1}/>}/>
    </Row>}
    {panel.search && <HitBox scope="dialog" layer={LAYER.dialog} onPress={onSearch} width={inner} height={1}
      paddingX={padX} backgroundColor={color.surface} aria-role="textbox" aria-label={panel.placeholder ?? '搜索'}>
      <Text color={color.muted}>⌕ </Text>
      <Cut text={search ?? panel.placeholder ?? '搜索…'} width={bodyWidth - 2}
        tone={panel.search.text ? color.text : color.muted}/>
    </HitBox>}
    {hasDivider && <Row width={inner} padding={padX} background={color.surface}>
      <Cut text={'─'.repeat(bodyWidth)} width={bodyWidth} tone={color.line}/>
    </Row>}
    {topPad > 0 && <Row width={inner} background={color.surface}/>}
    {description.map((text, index) => <Row width={inner} padding={padX} background={color.surface} key={index}>
      <Cut text={text} width={bodyWidth} tone={color.muted}/>
    </Row>)}
    {metrics.stats.map(([name, value]) => <Row key={name} width={inner} padding={padX}>
      <Between left={<Text color={color.secondary}>{name}</Text>} right={<Text color={color.text}>{value}</Text>}/>
    </Row>)}
    {hasGroup && <Row width={inner} padding={padX} background={color.surface}>
      <Cut text={panel.groupLabel ?? ''} width={bodyWidth} tone={color.muted}/>
    </Row>}
    {field && <HitBox scope="dialog" layer={LAYER.dialog} onPress={onField} width={inner} height={fieldRows}
      paddingX={padX} flexDirection="column" backgroundColor={color.surfaceAlt} aria-role="textbox">
      {Array.from({length: fieldRows}, (_, index) => <Row width={bodyWidth} key={index} background={color.surfaceAlt}>
        <Cut text={field.rows[index] || (index === 0 && !panel.field?.text ? panel.placeholder ?? '输入…' : '')}
          width={bodyWidth} tone={panel.field?.text ? color.text : color.muted}/>
      </Row>)}
    </HitBox>}
    {options.map((option, index) => {
      const hovered = (!panel.readonly || panel.codeOffset !== undefined) && first + index === safeSelected;
      const rowBg = hovered ? color.selected : color.surface;
      const detailBudget = panel.readonly ? Math.floor(bodyWidth * 0.55) : Math.max(0, bodyWidth - labelCol - checkReserve);
      const detail = option.detail && detailBudget > 2 ? clip(option.detail, detailBudget) : '';
      return <Box key={index} flexDirection="column">
        <HitBox scope="dialog" layer={LAYER.dialog} onPress={option.action ? () => onChoose(first + index) : undefined}
          width={inner} height={1} paddingX={padX} backgroundColor={rowBg}
          aria-role={option.action ? 'menuitem' : undefined} aria-state={{selected: hovered}}>
          <Between
            left={<Box>
              {option.icon && <Box marginRight={1}><Icon name={option.icon}/></Box>}
              {panel.codeOffset !== undefined ? <Text color={color[option.tone ?? 'text']}>{cellWindow(option.label, panel.codeOffset, bodyWidth)}</Text> : hasDetailCol ? <>
                <Box width={labelCol}>
                  <Cut text={option.label} width={Math.max(1, labelCol - 2)} tone={hovered || option.active ? color.text : color.secondary} bold={hovered}/>
                </Box>
                {detail && <Cut text={detail} width={detailBudget} tone={color.muted}/>}
              </> : <Cut text={option.label} width={Math.max(1, bodyWidth - checkReserve - (option.icon ? 3 : 0) - (panel.readonly && detail ? widthOf(detail) + 2 : 0))}
                tone={hovered || option.active ? color.text : color.secondary} bold={hovered}/>}
            </Box>}
            right={<Box>
              {panel.readonly && detail && <Text color={color.muted}>{detail}</Text>}
              {option.active && <Text color={color.text}>✓</Text>}
            </Box>}
          />
        </HitBox>
        {spaced && index < options.length - 1 && <Row width={inner} background={color.surface}/>}
      </Box>;
    })}
    {!field && !options.length && <Row width={inner} padding={padX} background={color.surface}>
      <Cut text={panel.options ? '没有匹配项' : '正在读取…'} width={bodyWidth} tone={color.muted}/>
    </Row>}
    {metrics.details.length > 0 && <Row width={inner} padding={padX} background={color.surface}>
      <Cut text={'─'.repeat(bodyWidth)} width={bodyWidth} tone={color.line}/>
    </Row>}
    {metrics.details.map((text, index) => <Row key={index} width={inner} padding={padX} background={color.surface}>
      <Cut text={text} width={bodyWidth} tone={color.muted}/>
    </Row>)}
    {bottomPad > 0 && <Row width={inner} background={color.surface}/>}
    {hasFooter && <Row width={inner} padding={padX} background={color.surface}>
      <Between left={<Cut text={hint} width={bodyWidth - 8} tone={color.muted}/>}
        right={count < (panel.options?.length ?? 0) && <Text color={color.muted}>{first + 1}–{first + count}</Text>}/>
    </Row>}
  </HitBox>;
});
