import {Box, Text} from 'ink';
import type {ReactNode} from 'react';

import type {Snapshot} from './chat.js';
import {renderDiffLines, renderMarkdown, type RenderedRow} from './markdown.js';
import {Icon, type IconName} from './icons.js';
import {HitBox} from './pointer.js';
import type {lineSelection} from './selection.js';
import {clip, formatDuration, modelName, oneLine, parseError, redactError, shortTokens, widthOf, wrap, wrapRows} from './text.js';
import {ansi, color, SPINNER_FRAMES} from './theme.js';
import {toolArguments, type Item, type ReplyDetails, type ToolItem} from './transcript.js';

export {color};

export type Layout = {
  columns: number; rows: number;
  sidebarWidth: number; mainLeft: number;
  lane: number; laneLeft: number;
  headerY: number; dividerY: number;
  inputRows: number; inputY: number; formY: number; formHeight: number; statusY: number;
  chatY: number; chatRows: number; roomy: boolean;
};

export const laneWidth = (columns: number) => Math.max(8, Math.min(columns - 4, Math.floor(columns * 0.91), 108));

export function layoutFor(columns: number, rows: number, lines = 1, sidebarWidth = 0, attachments = false): Layout {
  const sidebar = sidebarWidth > 0 && columns - sidebarWidth - 1 >= 34 ? sidebarWidth : 0;
  const mainLeft = sidebar > 0 ? sidebar + 1 : 0;
  const mainWidth = columns - mainLeft;
  const lane = laneWidth(mainWidth);
  const inputRows = Math.min(Math.max(1, lines), rows >= 24 ? 5 : rows >= 15 ? 2 : 1);
  const roomy = rows >= 22 || attachments;
  const formHeight = inputRows + (roomy ? 4 : 3);
  const formY = rows - formHeight - (rows >= 15 ? 1 : 0);
  const headerY = rows >= 18 ? 1 : 0;
  const dividerY = headerY + 1;
  const chatY = dividerY + 1;
  const statusY = formY - 1;
  return {
    columns, rows, sidebarWidth: sidebar, mainLeft,
    lane, laneLeft: mainLeft + Math.floor((mainWidth - lane) / 2),
    headerY, dividerY,
    inputRows, inputY: formY + 1, formY, formHeight, statusY,
    chatY, chatRows: Math.max(0, statusY - chatY), roomy,
  };
}

export function Row({width, children, background, padding = 0}: {
  width: number; children?: ReactNode; background?: string; padding?: number;
}) {
  return <Box width={width} height={1} flexShrink={0} overflow="hidden" paddingX={padding} backgroundColor={background}>
    {children}
  </Box>;
}

export function Cut({text, width, tone = color.text, bold = false, italic = false}: {
  text: string; width: number; tone?: string; bold?: boolean; italic?: boolean;
}) {
  return <Text color={tone} bold={bold} italic={italic} wrap="truncate-end">{clip(text, width)}</Text>;
}

export function Between({left, right}: {left?: ReactNode; right?: ReactNode}) {
  return <><Box flexGrow={1} flexShrink={1} overflow="hidden">{left}</Box><Box flexShrink={0}>{right}</Box></>;
}

export function Action({label, ariaLabel = label, onPress, scope = 'main', tone = color.secondary, bold, disabled, background, padding = 1}: {
  label: string; onPress?: () => void; scope?: 'main' | 'dialog'; tone?: string; bold?: boolean;
  disabled?: boolean; background?: string; padding?: number; ariaLabel?: string;
}) {
  return <HitBox scope={scope} onPress={disabled ? undefined : onPress} height={1} flexShrink={0} paddingX={padding}
    backgroundColor={background} aria-role="button" aria-label={ariaLabel} aria-state={{disabled}}>
    <Text color={disabled ? color.muted : tone} bold={bold}>{label}</Text>
  </HitBox>;
}

export type Feedback = {text: string; kind: 'info' | 'success' | 'warning' | 'input'; quote?: string};

export function Toast({feedback, width, onQuote}: {
  feedback: Feedback; width: number; onQuote: (text: string) => void;
}) {
  const {text, kind, quote} = feedback;
  const icon = kind === 'success' ? '✓' : kind === 'warning' ? '!' : '·';
  const tone = kind === 'success' ? color.success : kind === 'warning' ? color.warning : color.muted;
  return <Box height={1} paddingX={1} backgroundColor={color.surfaceAlt} flexShrink={0}>
    <Text color={tone}>{icon} </Text>
    <Cut text={oneLine(text)} width={Math.max(1, width - 4 - (quote ? 6 : 0))} tone={color.text}/>
    {quote && <Action label="引用" onPress={() => onQuote(quote)}/>}
  </Box>;
}

// Use an existing empty line below the turn. Never insert activity into the
// transcript, where it could change scroll offsets or end up in copied text.
export function activityRow(layout: Layout, content: ChatRow[], top: number, stopping: boolean) {
  const end = top + layout.chatRows;
  if (content.length > end) return layout.statusY;
  if (!stopping && content.slice(top, end).some(row => row.running)) return undefined;
  if (content.length < end) return layout.chatY + content.length - top;
  const last = content.at(-1);
  return last && !last.text && last.anchor === undefined ? layout.statusY - 1 : layout.statusY;
}

export type ChatRow = RenderedRow & {
  bubble?: {width: number; turn: number; edge?: 'top' | 'bottom'};
  status?: {text: string; tone: string};
  copy?: string;
  reply?: ReplyDetails;
  errorAction?: boolean;
  retryTurn?: number;
  children?: string[];
  anchor?: number;
  running?: boolean;
  forkTurn?: number;
};

const markdownCache = new WeakMap<Item, {width: number; rows: ChatRow[]; expanded: ReadonlySet<string>; palette: typeof color}>();

function assistantRows(item: Item & {text: string}, width: number, expanded: ReadonlySet<string>): ChatRow[] {
  const cached = markdownCache.get(item);
  if (cached?.width === width && cached.expanded === expanded && cached.palette === color) return cached.rows;
  const rows = renderMarkdown(item.text, width, item.id, expanded);
  markdownCache.set(item, {width, rows, expanded, palette: color});
  return rows;
}

const TOOL_META: Record<string, {icon: string; label: string}> = {
  bash: {icon: '$', label: '命令'},
  read: {icon: '◎', label: '读取'},
  edit: {icon: '✎', label: '编辑'},
  write: {icon: '＋', label: '写入'},
  grep: {icon: '⌕', label: '搜索'},
  find: {icon: '⌕', label: '查找'},
  ls: {icon: '▤', label: '目录'},
};

function toolStatus(tool: ToolItem, spinner: string): NonNullable<ChatRow['status']> {
  switch (tool.status) {
    case 'failed': return {text: '✗ 失败', tone: color.error};
    case 'running': return {text: spinner + ' 运行中', tone: color.secondary};
    case 'done': return {
      text: tool.duration && tool.duration >= 100 ? '✓ ' + formatDuration(tool.duration) : '✓ 完成',
      tone: color.success,
    };
    case 'stopped': return {text: '已停止', tone: color.muted};
    case 'incomplete': return {text: '未完成', tone: color.muted};
    default: return {text: '准备中', tone: color.muted};
  }
}

type ActiveModel = NonNullable<Snapshot['state']>['model'];

function replyCaption(reply: ReplyDetails, model?: ActiveModel): string {
  const name = reply.model && reply.model !== 'unknown' ? oneLine(reply.model) : '';
  const display = model && model.id === reply.model && model.provider === reply.provider ? modelName(model) : name;
  return [display, reply.durationMs ? formatDuration(reply.durationMs) : ''].filter(Boolean).join(' · ');
}

type Step = Extract<Item, {kind: 'thinking' | 'tool'}>;

function isStep(item?: Item): item is Step {
  return item?.kind === 'thinking' || (item?.kind === 'tool' && !/^(local-bash-|shell-)/.test(item.id));
}

function summarizeTools(tools: ToolItem[]): string {
  const read = new Set<string>(), changed = new Set<string>();
  let commands = 0, searches = 0, other = 0;
  for (const tool of tools) {
    const args = tool.args as {path?: string; file_path?: string} | undefined;
    const key = args?.path || args?.file_path || tool.id;
    switch (tool.name) {
      case 'read': read.add(key); break;
      case 'edit': case 'write': changed.add(key); break;
      case 'bash': commands++; break;
      case 'ls': case 'find': case 'grep': searches++; break;
      default: other++;
    }
  }
  return [
    read.size && '读取 ' + read.size + ' 个文件',
    searches && '检索 ' + searches + ' 次',
    changed.size && '修改 ' + changed.size + ' 个文件',
    commands && '执行 ' + commands + ' 条命令',
    other && '完成 ' + other + ' 项操作',
  ].filter(Boolean).join('，');
}

function stepSummary(steps: Step[], id: string, open: boolean, spinner: string): ChatRow {
  const tools = steps.filter((step): step is ToolItem => step.kind === 'tool');
  const failed = tools.filter(t => t.status === 'failed');
  const active = tools.find(t => t.status === 'running' || t.status === 'waiting');
  const thinking = steps.some(s => s.kind === 'thinking' && s.streaming);
  const interrupted = tools.some(t => t.status === 'stopped' || t.status === 'incomplete');
  const running = active || thinking;
  const label = active ? TOOL_META[active.name]?.label ?? oneLine(active.name) : '';
  const target = active && toolArguments(active.args).summary;
  const text = failed.length ? failed.length + ' 项操作失败 · ' + redactError(oneLine(failed[0]!.output || failed[0]!.name))
    : active ? '正在' + (label === '命令' ? '执行' : label) + (target ? ' ' + redactError(target) : '…')
    : thinking ? '正在思考…'
    : interrupted ? '操作未完成'
    : tools.length ? summarizeTools(tools) : '已思考';
  const tone = failed.length ? color.error : interrupted ? color.warning : color.muted;
  return {
    text,
    marker: running ? spinner : open ? '▾' : '▸', tone, markerTone: tone,
    tool: id, running: !!running, children: steps.map(s => s.id),
  };
}

function modelChanges(items: Item[], width: number, model?: ActiveModel) {
  const changes = new Map<number, string>();
  let last = '', previousName = '', start = -1;
  for (const [index,item] of items.entries()) {
    if (item.kind === 'user') start = index;
    if (item.kind !== 'assistant' || !item.reply?.model || item.reply.model === 'unknown') continue;
    const {provider, model: current} = item.reply;
    const key = provider + '/' + current;
    const name = model?.id === current && provider === model.provider ? modelName(model) : current;
    if (last && key !== last) {
      const label = clip(previousName + '  →  ' + name, width - 8);
      const rule = '─'.repeat(Math.max(1, Math.floor((width - widthOf(label) - 4) / 2)));
      changes.set(start < 0 ? index : start, rule + '  ' + label + '  ' + rule);
    }
    last = key;
    previousName = name;
    start = -1;
  }
  return changes;
}

const MAX_TOOL_OUTPUT_LINES = 80;

export function chatRows(
  items: Item[],
  width: number,
  expanded: ReadonlySet<string>,
  focused?: string,
  model?: ActiveModel,
  spinnerIndex = 0,
): ChatRow[] {
  const rows: ChatRow[] = [];
  const spinner = SPINNER_FRAMES[spinnerIndex % SPINNER_FRAMES.length]!;
  let endOfGroup = 0;
  let turn = -1;
  const changes = modelChanges(items, width, model);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const change = changes.get(i);
    if (change) rows.push({text: change, tone: color.muted, skipSelection: true}, {text: ''});
    const start = rows.length;
    if (i >= endOfGroup && isStep(item)) {
      endOfGroup = i + 1;
      while (isStep(items[endOfGroup])) endOfGroup++;
      const steps = items.slice(i, endOfGroup) as Step[];
      const id = 'steps:' + item.id;
      const open = expanded.has(id);
      rows.push({...stepSummary(steps, id, open, spinner), anchor: i, surface: focused === id ? color.selected : undefined});
      if (!open) {
        i = endOfGroup - 1;
        rows.push({text: ''});
        continue;
      }
    }
    switch (item.kind) {
      case 'user': {
        turn++;
        const lines = wrapRows(item.text, Math.max(4, Math.floor(width * 0.70) - 4));
        const bubble = {turn, width: Math.min(width, lines.reduce((w, line) => Math.max(w, widthOf(line.text)), 2) + 4)};
        rows.push({text: '', bubble: {...bubble, edge: 'top'}, skipSelection: true});
        for (const row of lines) rows.push({...row, bubble});
        rows.push({text: '', bubble: {...bubble, edge: 'bottom'}, skipSelection: true});
        if (item.failed) rows.push({text: 'Retry', retryTurn: turn, skipSelection: true});
        break;
      }
      case 'thinking': {
        const open = expanded.has(item.id);
        const lines = item.text.split('\n');
        rows.push({
          text: '思考 · ' + lines.length + ' 行',
          tone: item.streaming ? color.secondary : color.muted,
          italic: false,
          surface: focused === item.id ? color.selected : undefined,
          marker: item.streaming ? spinner : (open ? '▾' : '▸'),
          markerTone: color.muted,
          status: item.streaming
            ? {text: '思考中', tone: color.secondary}
            : {text: open ? '收起' : '展开', tone: color.faint},
          tool: item.id,
        });
        if (open) {
          const limit = lines.slice(0, MAX_TOOL_OUTPUT_LINES);
          for (const rawLine of limit) {
            for (const wrapped of wrap(rawLine, Math.max(8, width - 4))) {
              rows.push({
                text: wrapped,
                tone: color.secondary,
                surface: color.tool,
                marker: '│',
                markerTone: color.border,
              });
            }
          }
          if (lines.length > MAX_TOOL_OUTPUT_LINES) {
            rows.push({
              text: `… 已省略其余 ${lines.length - MAX_TOOL_OUTPUT_LINES} 行`,
              tone: color.muted,
              surface: color.tool,
              marker: '│',
              markerTone: color.border,
            });
          }
        }
        break;
      }
      case 'assistant':
        for (const line of assistantRows(item, width, expanded)) rows.push({...line});
        if (item.reply) {
          if (rows.at(-1)?.text) rows.push({text: ''});
          rows.push({text: replyCaption(item.reply, model), copy: item.text, reply: item.reply, forkTurn: item.reply.turnIndex});
        }
        break;
      case 'tool': {
        const open = expanded.has(item.id);
        const {summary, detail, diff} = toolArguments(item.args);
        const meta = TOOL_META[item.name] ?? {icon: '·', label: oneLine(item.name) || '工具'};
        const title = summary
          ? `${meta.label}  ${ansi.fgText}${summary}${ansi.fgReset}`
          : meta.label;
        const status = toolStatus(item, spinner);
        rows.push({
          text: title,
          tone: color.muted,
          surface: focused === item.id ? color.selected : undefined,
          marker: open ? '▾' : '▸',
          markerTone: color.muted,
          status,
          running: item.status === 'running' || item.status === 'waiting',
          tool: item.id,
        });
        if (open) {
          if (diff) {
            rows.push({text: '变更预览', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border});
            rows.push(...renderDiffLines(diff, width));
          }
          const outputText = (item.status === 'failed' ? redactError(item.output) : item.output).trimEnd();
          const hasUnifiedDiff = !diff && /(?:^|\n)[+-](?!\+\+|--)/.test(outputText) && outputText.includes('@@');
          if (outputText) {
            rows.push({text: '输出', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border});
            const allLines = outputText.split('\n');
            const shown = allLines.slice(0, MAX_TOOL_OUTPUT_LINES).join('\n');
            if (hasUnifiedDiff) {
              rows.push(...renderDiffLines(shown, width));
            } else {
              for (const text of wrap(shown, Math.max(8, width - 4), true)) {
                rows.push({text, tone: color.secondary, surface: color.tool, marker: '│', markerTone: color.border});
              }
            }
            if (allLines.length > MAX_TOOL_OUTPUT_LINES) {
              rows.push({
                text: `… 已省略其余 ${allLines.length - MAX_TOOL_OUTPUT_LINES} 行输出`,
                tone: color.muted,
                surface: color.tool,
                marker: '│',
                markerTone: color.border,
              });
            }
          } else if (!diff) {
            rows.push({text: '暂无输出', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border});
          }
          const argumentsVisible = !detail.includes('\n') && oneLine(detail) === summary
            && widthOf(title) <= width - 5 - widthOf(status.text);
          if (detail && !diff && !argumentsVisible) {
            rows.push({text: '参数', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border});
            for (const text of wrap(detail, Math.max(8, width - 4), true)) {
              rows.push({text, tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border});
            }
          }
        }
        break;
      }
      case 'error': {
        const parsed = parseError(item.text);
        const open = expanded.has(item.id);
        const auth = /API[_ ]?KEY|401|unauthorized/i.test(parsed.title + parsed.message);
        const summary = auth ? '模型认证失败' : parsed.title;
        const detail = auth ? '请检查 API 密钥或切换模型。' : parsed.hint || clip(oneLine(parsed.message), width - 5);
        const style = {surface: color.errorBg, marker: '│', markerTone: color.error};
        rows.push({...style, text: summary, tone: color.error, bold: true});
        for (const text of wrap(detail, width - 4)) rows.push({...style, text, tone: color.secondary});
        rows.push({text: open ? '收起' : '详情', tool: item.id, errorAction: true});
        if (open) {
          for (const text of wrap(parsed.title + '\n' + parsed.message, width - 4)) rows.push({...style, text, tone: color.secondary});
        }
        break;
      }
      case 'notice':
        for (const text of wrap(item.text, Math.max(8, width - 4))) {
          rows.push({
            text,
            tone: color.secondary,
            surface: color.surface,
            marker: '│',
            markerTone: color.borderActive,
          });
        }
        break;
    }
    for (let n = start; n < rows.length; n++) {
      const line = rows[n]!;
      line.anchor = i;
      if (line.tool && focused === line.tool) line.surface = color.selected;
    }
    if (i + 1 < endOfGroup) continue;
    const last = rows.at(-1);
    if (last?.text || last?.bubble || last?.copy || last?.surface) rows.push({text: ''});
  }
  return rows;
}

export function emptyStateRows(width: number, height: number): ChatRow[] {
  if (height < 5) return [];
  const center = (text: string) => ' '.repeat(Math.max(0, Math.floor((width - widthOf(text)) / 2))) + text;
  return [
    ...Array.from({length: Math.max(0, Math.floor(height / 2) - 1)}, () => ({text: ''})),
    {text: center('今天想做点什么？'), tone: color.secondary},
  ];
}

export function TranscriptRow({row, width, highlight, onPress, onCopy, onFork, onInfo, onRetry, onModel, done, nativeSelect}: {
  nativeSelect?: boolean;
  highlight?: ReturnType<typeof lineSelection>;
  row: ChatRow; width: number; onPress?: (point: {x: number; y: number}) => void; onCopy?: () => void; onFork?: () => void; onInfo?: () => void; onRetry?: () => void; onModel?: () => void; done?: IconName;
}) {
  const highlighted = highlight && <Text color={row.tone ?? color.text}>
    {highlight.before}<Text color={color.canvas} backgroundColor={color.brand}>{highlight.selected}</Text>{highlight.after}
  </Text>;
  if (row.bubble) {
    const {width: w, edge} = row.bubble;
    // Half-cell padding stays flush with the body, even on a one-line prompt.
    const drawEdge = edge && !nativeSelect;
    return <Row width={width}>
      <Box flexGrow={1}/>
      <HitBox width={w} height={1} paddingX={drawEdge ? 0 : 2} flexShrink={0} backgroundColor={drawEdge ? undefined : color.bubble}
        onPress={onInfo} aria-role="button" aria-label="消息操作">
        {drawEdge ? <Text color={color.bubble}>{(edge === 'top' ? '▄' : '▀').repeat(w)}</Text>
          : highlighted ?? <Cut text={row.text} width={w - 4}/>}
      </HitBox>
    </Row>;
  }
  if (row.retryTurn !== undefined) {
    return <Row width={width}><Box flexGrow={1}/><Action label="Retry" tone={color.secondary} onPress={onRetry}/></Row>;
  }
  if (row.code) {
    return <Row width={width} padding={2} background={color.surface}>
      <Between left={<Cut text={row.code.language} width={Math.max(2, width - 18)} tone={color.muted}/>}
        right={<Box columnGap={2}>
          <Action label="view" padding={0} tone={color.muted} onPress={onInfo} ariaLabel="查看完整代码"/>
          <HitBox width={3} height={1} onPress={onCopy} aria-role="button" aria-label="复制代码">
            <Icon name="copy" done={done === 'copy'}/>
          </HitBox>
        </Box>}/>
    </Row>;
  }
  if (row.errorAction) {
    return <Row width={width} background={row.surface || color.errorBg} padding={1}>
      {onModel && <Action label="切换模型" onPress={onModel}/>}
      <Action label={row.text} padding={0} onPress={() => onPress?.({x: 0, y: 0})}/>
    </Row>;
  }
  if (row.copy) {
    return <Row width={width}>
      <HitBox width={4} height={1} aria-role="button" aria-label="复制回复" onPress={onCopy}>
        <Icon name="copy" done={done === 'copy'}/>
      </HitBox>
      {row.forkTurn !== undefined && <HitBox width={4} height={1} aria-role="button" aria-label="从此回复分叉会话" onPress={onFork}>
        <Icon name="fork" done={done === 'fork'}/>
      </HitBox>}
      <Box>
        <Action label="···" ariaLabel="回复详情" tone={color.faint} padding={0} onPress={onInfo}/>
      </Box>
    </Row>;
  }
  const prefix = row.marker ? 3 : 0;
  const suffix = row.status ? widthOf(row.status.text) + 4 : 0;
  return <HitBox width={width} height={1} flexShrink={0} overflow="hidden" backgroundColor={row.surface}
    onPress={onPress} aria-role={onPress ? 'button' : undefined}>
    {row.marker && <Text color={row.markerTone ?? row.status?.tone ?? color.border}> {row.marker} </Text>}
    <Between left={highlighted ?? <Cut text={row.text} width={Math.max(1, width - prefix - suffix)} tone={row.tone} bold={row.bold} italic={row.italic}/>}
      right={row.status && <Text color={row.status.tone}>  {row.status.text}  </Text>}/>
  </HitBox>;
}

export type ContextGauge = {icon: string; label: string; tone: string};

export function contextGauge(state: Snapshot): ContextGauge | undefined {
  const percent = state.stats?.contextUsage?.percent;
  if (percent == null || !Number.isFinite(percent)) return undefined;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const tone = clamped >= 85 ? color.error : clamped >= 70 ? color.warning : color.muted;
  const icon = ['○', '◔', '◑', '◕', '●'][Math.round(clamped / 25)]!;
  return {icon, label: `${clamped}%`, tone};
}

export function contextDetails(state: Snapshot): string {
  const usage = state.stats?.contextUsage;
  const gauge = contextGauge(state);
  if (!gauge || !usage) return 'Context usage unavailable';
  const tokens = usage.tokens != null && usage.contextWindow > 0
    ? usage.tokens.toLocaleString('en-US') + ' / ' + usage.contextWindow.toLocaleString('en-US') + ' tokens'
    : '';
  return [gauge.label + ' used', tokens].filter(Boolean).join(' · ');
}

export function usageSummary(state: Snapshot, width: number): string {
  let text = '';
  const stats = state.stats;
  if (stats && (state.items.length > 0 || stats.tokens.total > 0 || stats.cost > 0)) {
    const percent = stats.contextUsage?.percent;
    const context = percent == null ? '' : Math.round(percent) + '%';
    const tokens = shortTokens(stats.tokens.total);
    const cost = '$' + Number(stats.cost.toPrecision(4));
    const full = [context && 'Context ' + context, tokens + ' tok', cost].filter(Boolean).join(' · ');
    const compact = [context, tokens + ' tok', cost].filter(Boolean).join(' · ');
    text = [full, compact, tokens + ' tok · ' + cost, cost].find(value => widthOf(value) <= width) ?? clip(cost, width);
  }
  return text;
}
