import {Box, Text} from 'ink';
import {memo, type ReactNode} from 'react';

import type {Snapshot} from './chat.js';
import {renderDiffLines, renderHistoryMarkdown, renderMarkdown, type RenderedRow} from './markdown.js';
import {Icon, type IconName} from './icons.js';
import {HitBox} from './pointer.js';
import type {lineSelection} from './selection.js';
import {Spinner} from './spinner.js';
import {clip, formatDuration, modelName, oneLine, parseError, redactError, shortTokens, widthOf, wrap, wrapRows, type WrappedRow} from './text.js';
import {ansi, color, SPINNER_FRAMES} from './theme.js';
import {toolArguments, type Item, type ReplyDetails, type ThinkingItem, type ToolItem} from './transcript.js';

export {color};

export type Layout = {
  columns: number; rows: number;
  sidebarWidth: number; mainLeft: number;
  lane: number; laneLeft: number;
  footerY: number;
  inputRows: number; inputY: number; formY: number; formHeight: number; statusY: number;
  chatY: number; chatRows: number;
};

export const laneWidth = (columns: number) => Math.max(8, Math.min(columns - 4, Math.floor(columns * 0.91), 108));

export function layoutFor(columns: number, rows: number, lines = 1, sidebarWidth = 0, attachments = false): Layout {
  const sidebar = sidebarWidth > 0 && columns - sidebarWidth - 1 >= 34 ? sidebarWidth : 0;
  const mainLeft = sidebar > 0 ? sidebar + 1 : 0;
  const mainWidth = columns - mainLeft;
  const lane = laneWidth(mainWidth);
  const inputRows = Math.min(Math.max(1, lines), rows >= 24 ? 5 : rows >= 15 ? 2 : 1);
  const formHeight = inputRows + 2 + Number(attachments);
  const footerY = rows - (rows >= 15 ? 2 : 1);
  const formY = footerY - formHeight - 1;
  const chatY = rows >= 18 ? 1 : 0;
  const statusY = formY - 1;
  return {
    columns, rows, sidebarWidth: sidebar, mainLeft,
    lane, laneLeft: mainLeft + Math.floor((mainWidth - lane) / 2),
    footerY,
    inputRows, inputY: formY + 1, formY, formHeight, statusY,
    chatY, chatRows: Math.max(0, statusY - chatY),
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

export function Action({label, ariaLabel = label, onPress, scope = 'main', layer = 0, tone = color.secondary, bold, disabled, background, padding = 1}: {
  label: string; onPress?: () => void; scope?: 'main' | 'dialog'; layer?: number; tone?: string; bold?: boolean;
  disabled?: boolean; background?: string; padding?: number; ariaLabel?: string;
}) {
  return <HitBox scope={scope} layer={layer} onPress={disabled ? undefined : onPress} height={1} flexShrink={0} paddingX={padding}
    backgroundColor={background} aria-role="button" aria-label={ariaLabel} aria-state={{disabled}}>
    <Text color={disabled ? color.muted : tone} bold={bold}>{label}</Text>
  </HitBox>;
}

export type Feedback = {text: string; kind: 'info' | 'success' | 'warning' | 'input'; quote?: string};

export const Toast = memo(function Toast({feedback, width, onQuote}: {
  feedback: Feedback; width: number; onQuote: (text: string) => void; theme?: typeof color;
}) {
  const {text, kind, quote} = feedback;
  const icon = kind === 'success' ? '✓' : kind === 'warning' ? '!' : '·';
  const tone = kind === 'success' ? color.success : kind === 'warning' ? color.warning : color.muted;
  return <Box height={1} paddingX={1} backgroundColor={color.surfaceAlt} flexShrink={0}>
    <Text color={tone}>{icon} </Text>
    <Cut text={oneLine(text)} width={Math.max(1, width - 4 - (quote ? 6 : 0))} tone={color.text}/>
    {quote && <Action label="引用" onPress={() => onQuote(quote)}/>}
  </Box>;
});

export type ChatRow = RenderedRow & {
  bubble?: {textWidth: number; turn: number; edge?: 'top' | 'bottom'; first?: boolean; time?: string};
  status?: {text: string; tone: string};
  copy?: string;
  reply?: ReplyDetails;
  errorAction?: boolean;
  children?: string[];
  anchor?: number;
  running?: boolean;
  spinMarker?: boolean;
  spinStatus?: boolean;
  forkTurn?: number;
};

const MAX_TOOL_OUTPUT_LINES = 80;

const markdownCache = new WeakMap<Item, {width: number; expandKey: string; palette: typeof color; rows: ChatRow[]}>();
const userCache = new WeakMap<Item, {width: number; lines: WrappedRow[]; textWidth: number; time?: string}>();
const thinkingCache = new WeakMap<Item, {width: number; open: boolean; palette: typeof color; spinner: string; rows: ChatRow[]}>();
const toolCache = new WeakMap<Item, {width: number; open: boolean; palette: typeof color; spinner: string; rows: ChatRow[]}>();
const errorCache = new WeakMap<Item, {width: number; open: boolean; palette: typeof color; rows: ChatRow[]}>();
const noticeCache = new WeakMap<Item, {width: number; palette: typeof color; rows: ChatRow[]}>();

function codeExpandKey(messageId: string, expanded: ReadonlySet<string>): string {
  if (!expanded.size) return '';
  const prefix = 'code:' + messageId + ':';
  const hits: string[] = [];
  if (expanded.has('search:code')) hits.push('search:code');
  for (const id of expanded) {
    if (id.startsWith(prefix)) hits.push(id);
  }
  return hits.length > 1 ? hits.sort().join('\0') : (hits[0] ?? '');
}

function assistantRows(item: Item & {text: string}, width: number, expanded: ReadonlySet<string>): ChatRow[] {
  const expandKey = codeExpandKey(item.id, expanded);
  const cached = markdownCache.get(item);
  if (cached?.width === width && cached.expandKey === expandKey && cached.palette === color) return cached.rows;
  const rendered = item.id === 'stream' ? renderMarkdown(item.text, width, item.id, expanded)
    : renderHistoryMarkdown(item, width, expanded);
  const rows = rendered.map(line =>
    line.continued === undefined ? {...line, continued: false} : line,
  );
  markdownCache.set(item, {width, expandKey, palette: color, rows});
  return rows;
}

function userRows(item: Item & {text: string}, width: number) {
  const cached = userCache.get(item);
  if (cached?.width === width) return cached;
  const date = width >= 48 && item.kind === 'user' && item.timestamp ? new Date(item.timestamp) : undefined;
  const time = date && Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 5) : undefined;
  const textWidth = Math.max(4, width - 6 - (time ? 7 : 0));
  const entry = {width, lines: wrapRows(item.text, textWidth), textWidth, time};
  userCache.set(item, entry);
  return entry;
}

function thinkingRows(item: ThinkingItem, width: number, open: boolean, spinner: string): ChatRow[] {
  const spinKey = item.streaming ? spinner : '';
  const cached = thinkingCache.get(item);
  if (cached?.width === width && cached.open === open && cached.palette === color && cached.spinner === spinKey) {
    return cached.rows;
  }
  const lines = item.text.split('\n');
  const rows: ChatRow[] = [{
    text: '思考 · ' + lines.length + ' 行',
    tone: item.streaming ? color.secondary : color.muted,
    italic: false,
    marker: item.streaming ? spinner : (open ? '▾' : '▸'),
    markerTone: color.muted,
    spinMarker: Boolean(item.streaming),
    status: item.streaming
      ? {text: '思考中', tone: color.secondary}
      : {text: open ? '收起' : '展开', tone: color.faint},
    tool: item.id,
    continued: false,
  }];
  if (open) {
    const limit = lines.slice(0, MAX_TOOL_OUTPUT_LINES);
    for (const rawLine of limit) {
      for (const wrapped of wrapRows(rawLine, Math.max(8, width - 4))) {
        rows.push({
          ...wrapped,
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
        continued: false,
      });
    }
  }
  thinkingCache.set(item, {width, open, palette: color, spinner: spinKey, rows});
  return rows;
}

const TOOL_LABELS: Record<string, string> = {
  bash: '命令',
  read: '读取',
  edit: '编辑',
  write: '写入',
  grep: '搜索',
  find: '查找',
  ls: '目录',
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

function pushDiffSection(rows: ChatRow[], diffText: string, width: number, overflowLabel: string) {
  const allLines = diffText.split('\n');
  const shown = allLines.slice(0, MAX_TOOL_OUTPUT_LINES);
  for (const rawLine of shown) {
    const rendered = renderDiffLines(rawLine, width);
    rendered.forEach((line, idx) => rows.push({...line, continued: idx > 0}));
  }
  if (allLines.length > MAX_TOOL_OUTPUT_LINES) {
    rows.push({
      text: `… 已省略其余 ${allLines.length - MAX_TOOL_OUTPUT_LINES} ${overflowLabel}`,
      tone: color.muted,
      surface: color.tool,
      marker: '│',
      markerTone: color.border,
      continued: false,
    });
  }
}

function toolRows(item: ToolItem, width: number, open: boolean, spinner: string): ChatRow[] {
  const spinKey = item.status === 'running' ? spinner : '';
  const cached = toolCache.get(item);
  if (cached?.width === width && cached.open === open && cached.palette === color && cached.spinner === spinKey) {
    return cached.rows;
  }
  const {summary, detail, diff} = toolArguments(item.args);
  const label = TOOL_LABELS[item.name] ?? (oneLine(item.name) || '工具');
  const title = summary
    ? `${label}  ${ansi.fgText}${summary}${ansi.fgReset}`
    : label;
  const status = toolStatus(item, spinner);
  const rows: ChatRow[] = [{
    text: title,
    tone: color.muted,
    marker: open ? '▾' : '▸',
    markerTone: color.muted,
    status,
    running: item.status === 'running' || item.status === 'waiting',
    spinStatus: item.status === 'running',
    tool: item.id,
    continued: false,
  }];
  if (open) {
    if (diff) {
      rows.push({text: '变更预览', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border, continued: false});
      pushDiffSection(rows, diff, width, '行变更');
    }
    const outputText = (item.status === 'failed' ? redactError(item.output) : item.output).trimEnd();
    const hasUnifiedDiff = !diff && /(?:^|\n)[+-](?!\+\+|--)/.test(outputText) && outputText.includes('@@');
    if (outputText) {
      rows.push({text: '输出', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border, continued: false});
      if (hasUnifiedDiff) {
        pushDiffSection(rows, outputText, width, '行输出');
      } else {
        const allLines = outputText.split('\n');
        const shown = allLines.slice(0, MAX_TOOL_OUTPUT_LINES);
        for (const rawLine of shown) {
          const wrapped = wrap(rawLine, Math.max(8, width - 4), true);
          wrapped.forEach((text, idx) => {
            rows.push({text, tone: color.secondary, surface: color.tool, marker: '│', markerTone: color.border, continued: idx > 0});
          });
        }
        if (allLines.length > MAX_TOOL_OUTPUT_LINES) {
          rows.push({
            text: `… 已省略其余 ${allLines.length - MAX_TOOL_OUTPUT_LINES} 行输出`,
            tone: color.muted,
            surface: color.tool,
            marker: '│',
            markerTone: color.border,
            continued: false,
          });
        }
      }
    } else if (!diff) {
      rows.push({text: '暂无输出', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border, continued: false});
    }
    const argumentsVisible = !detail.includes('\n') && oneLine(detail) === summary
      && widthOf(title) <= width - 7 - widthOf(status.text);
    if (detail && !diff && !argumentsVisible) {
      rows.push({text: '参数', tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border, continued: false});
      for (const rawLine of detail.split('\n')) {
        const wrapped = wrap(rawLine, Math.max(8, width - 4), true);
        wrapped.forEach((text, idx) => {
          rows.push({text, tone: color.muted, surface: color.tool, marker: '│', markerTone: color.border, continued: idx > 0});
        });
      }
    }
  }
  toolCache.set(item, {width, open, palette: color, spinner: spinKey, rows});
  return rows;
}

function errorRows(item: Item & {text: string}, width: number, open: boolean): ChatRow[] {
  const cached = errorCache.get(item);
  if (cached?.width === width && cached.open === open && cached.palette === color) return cached.rows;
  const parsed = parseError(item.text);
  const auth = /API[_ ]?KEY|401|unauthorized/i.test(parsed.title + parsed.message);
  const summary = auth ? '模型认证失败' : parsed.title;
  const detail = auth ? '请检查 API 密钥或切换模型。' : parsed.hint || clip(oneLine(parsed.message), width - 5);
  const style = {surface: color.errorBg, marker: '│', markerTone: color.error};
  const rows: ChatRow[] = [{...style, text: summary, tone: color.error, bold: true, continued: false}];
  for (const row of wrapRows(detail, Math.max(8, width - 4))) rows.push({...style, ...row, tone: color.secondary});
  rows.push({text: open ? '收起' : '详情', tool: item.id, errorAction: true, continued: false});
  if (open) {
    for (const row of wrapRows(parsed.title + '\n' + parsed.message, Math.max(8, width - 4))) {
      rows.push({...style, ...row, tone: color.secondary});
    }
  }
  errorCache.set(item, {width, open, palette: color, rows});
  return rows;
}

function noticeRows(item: Item & {text: string}, width: number): ChatRow[] {
  const cached = noticeCache.get(item);
  if (cached?.width === width && cached.palette === color) return cached.rows;
  const rows: ChatRow[] = wrapRows(item.text, Math.max(8, width - 4)).map(row => ({
    ...row,
    tone: color.secondary,
    surface: color.surface,
    marker: '│',
    markerTone: color.borderActive,
  }));
  noticeCache.set(item, {width, palette: color, rows});
  return rows;
}

type ActiveModel = NonNullable<Snapshot['state']>['model'];

function replyCaption(reply: ReplyDetails, width: number, model?: ActiveModel): string {
  const name = reply.model && reply.model !== 'unknown' ? oneLine(reply.model) : '';
  const display = model && model.id === reply.model && model.provider === reply.provider ? modelName(model) : name;
  const ms = reply.durationMs ?? 0;
  const duration = ms > 0 ? formatDuration(ms) : '';
  const rate = duration && reply.output != null && reply.output >= 0 ? reply.output * 1000 / ms : NaN;
  const speed = Number.isFinite(rate) ? rate.toFixed(1) + ' tok/s' : '';
  const available = width - (reply.turnIndex === undefined ? 4 : 8);
  const stats = [duration, speed].filter(Boolean);
  for (const separator of [' · ', ' ']) {
    const room = available - widthOf(stats.join(separator)) - (stats.length ? separator.length : 0);
    if (!display || room >= Math.min(5, widthOf(display))) {
      return [clip(display, room), ...stats].filter(Boolean).join(separator);
    }
  }
  return [clip(display, available - widthOf(duration) - 1), duration].filter(Boolean).join(' ');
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
  const running = Boolean(active || thinking);
  const label = active ? TOOL_LABELS[active.name] ?? oneLine(active.name) : '';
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
    tool: id, running, spinMarker: running, children: steps.map(s => s.id), continued: false,
  };
}

function modelChanges(items: Item[], width: number, model?: ActiveModel) {
  const changes = new Map<number, string>();
  let last = '', previousName = '', start = -1;
  for (const [index, item] of items.entries()) {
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

// Keep one laid-out prefix per chat. Final replies need a full pass because
// a model change can insert a separator before the preceding user prompt.
export function createChatLayout() {
  let cache: {
    items: Item[]; rows: ChatRow[]; width: number; expanded: ReadonlySet<string>;
    focused?: string; model?: ActiveModel; palette: typeof color;
  } | undefined;
  return (items: Item[], width: number, expanded: ReadonlySet<string>, focused?: string, model?: ActiveModel) => {
    const tail = items.at(-1);
    const liveAnswer = tail?.kind === 'assistant' && tail.id === 'stream' && !tail.reply;
    const liveThinking = tail?.kind === 'thinking' && tail.id === 'stream-thinking';
    const liveTool = tail?.kind === 'tool' && (tail.status === 'waiting' || tail.status === 'running');
    if (!liveAnswer && !liveThinking && !liveTool) {
      cache = undefined;
      return chatRows(items, width, expanded, focused, model);
    }
    let anchor = items.length - 1;
    // A snapshot may recreate the thinking item with every text delta.
    // Lay out its whole step group together so folding and counts stay intact.
    if (isStep(tail) || items[anchor - 1]?.id === 'stream-thinking') {
      while (anchor > 0 && isStep(items[anchor - 1])) anchor--;
    }
    if (!cache || cache.width !== width || cache.palette !== color || cache.model !== model
      || cache.expanded !== expanded || cache.focused !== focused || cache.items.length !== anchor
      || !cache.items.every((item, i) => item === items[i])) {
      const prefix = items.slice(0, anchor);
      cache = {items: prefix, rows: chatRows(prefix, width, expanded, focused, model),
        width, expanded, focused, model, palette: color};
    }
    const live = chatRows(items.slice(anchor), width, expanded, focused, model);
    for (const row of live) if (row.anchor !== undefined) row.anchor += anchor;
    return cache.rows.concat(live);
  };
}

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
    if (change) rows.push({text: change, tone: color.muted, skipSelection: true, continued: false}, {text: ''});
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
        const {lines, textWidth, time} = userRows(item, width);
        const bubble = {turn, textWidth, time};
        rows.push({text: '', bubble: {...bubble, edge: 'top'}, skipSelection: true});
        lines.forEach((row, index) => rows.push({...row, bubble: {...bubble, first: index === 0}}));
        rows.push({text: '', bubble: {...bubble, edge: 'bottom'}, skipSelection: true});
        break;
      }
      case 'thinking':
        for (const line of thinkingRows(item, width, expanded.has(item.id), spinner)) rows.push({...line});
        break;
      case 'assistant':
        for (const line of assistantRows(item, width, expanded)) rows.push({...line});
        if (item.reply) {
          if (rows.at(-1)?.text || rows.at(-1)?.codeEnd) rows.push({text: ''});
          rows.push({text: replyCaption(item.reply, width, model), copy: item.text, reply: item.reply, forkTurn: item.reply.turnIndex, continued: false});
        }
        break;
      case 'tool':
        for (const line of toolRows(item, width, expanded.has(item.id), spinner)) rows.push({...line});
        break;
      case 'error':
        for (const line of errorRows(item, width, expanded.has(item.id))) rows.push({...line});
        break;
      case 'notice':
        for (const line of noticeRows(item, width)) rows.push({...line});
        break;
    }
    for (let n = start; n < rows.length; n++) {
      const line = rows[n]!;
      line.anchor = i;
      if (line.tool && focused === line.tool) line.surface = color.selected;
    }
    if (i + 1 < endOfGroup) continue;
    const last = rows.at(-1);
    if (last?.text || last?.bubble || last?.copy || last?.surface || last?.codeEnd) rows.push({text: ''});
  }
  return rows;
}

export const TranscriptRow = memo(function TranscriptRow({row, width, highlight, onPress, onCopy, onFork, onInfo, onModel, done}: {
  highlight?: ReturnType<typeof lineSelection>;
  row: ChatRow; width: number;
  onPress?: (point: {x: number; y: number}) => void;
  onCopy?: () => void; onFork?: () => void; onInfo?: () => void; onModel?: () => void;
  done?: IconName;
  theme?: typeof color;
}) {
  const highlighted = highlight && <Text color={row.tone ?? color.text} bold={row.bold} italic={row.italic}>
    {highlight.before}<Text color={color.canvas} backgroundColor={color.brand}>{highlight.selected}</Text>{highlight.after}
  </Text>;
  if (row.bubble) {
    if (row.bubble.edge) return <HitBox width={width} height={1} backgroundColor={color.bubble}
      onPress={onInfo} aria-role="button" aria-label="消息操作"/>;
    const {textWidth, first, time} = row.bubble;
    return <HitBox width={width} height={1} backgroundColor={color.bubble}
      onPress={onInfo} aria-role="button" aria-label="消息操作">
      <Text color={color.brand}>{first ? '  ❯ ' : '    '}</Text>
      <Box flexGrow={1}>{highlighted ?? <Cut text={row.text} width={textWidth} bold={row.bold}/>}</Box>
      {first && time && <Text color={color.muted}>{time}  </Text>}
    </HitBox>;
  }
  if (row.code) {
    const border = color.border;
    const showView = width >= 15;
    const rightWidth = showView ? 12 : 6;
    const maxLang = Math.max(0, width - rightWidth - 5);
    const lang = row.code.language && maxLang >= 2 ? clip(row.code.language, maxLang) : '';
    const leftWidth = lang ? widthOf(lang) + 4 : 1;
    const fill = Math.max(0, width - leftWidth - rightWidth);
    return <Row width={width}>
      <Text color={border}>{lang ? '╭─ ' : '╭'}</Text>
      {lang && <Text color={color.muted}>{lang}</Text>}
      <Text color={border}>{(lang ? ' ' : '') + '─'.repeat(fill) + ' '}</Text>
      {showView && <Action label="view" padding={0} tone={color.muted} onPress={onInfo} ariaLabel="查看完整代码"/>}
      <HitBox width={showView ? 5 : 3} height={1} paddingLeft={showView ? 2 : 0} paddingRight={1}
        onPress={onCopy} aria-role="button" aria-label="复制代码">
        <Icon name="copy" done={done === 'copy'}/>
      </HitBox>
      <Text color={border}>─╮</Text>
    </Row>;
  }
  if (row.codeLine !== undefined) {
    const inner = Math.max(1, width - 2);
    return <Row width={width}>
      <Text color={color.border}>│</Text>
      <Box width={inner} flexShrink={0} overflow="hidden">
        {highlighted ?? <Cut text={row.text} width={inner} tone={row.tone} bold={row.bold} italic={row.italic}/>}
      </Box>
      <Text color={color.border}>│</Text>
    </Row>;
  }
  if (row.codeEnd) {
    const border = row.surface ? color.borderActive : color.border;
    if (!row.tool) {
      return <Row width={width}>
        <Text color={border}>{'╰' + '─'.repeat(Math.max(0, width - 2)) + '╯'}</Text>
      </Row>;
    }
    const raw = (row.marker ? row.marker + ' ' : '') + row.text;
    const label = clip(raw, Math.max(1, width - 6));
    const fill = Math.max(0, width - widthOf(label) - 5);
    return <HitBox width={width} height={1} flexShrink={0} overflow="hidden" onPress={onPress}
      aria-role="button" aria-label={row.text}>
      <Text color={border}>╰─ </Text>
      <Text color={row.surface ? color.text : color.secondary} backgroundColor={row.surface}>{label}</Text>
      <Text color={border}>{' ' + '─'.repeat(fill) + '╯'}</Text>
    </HitBox>;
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
      <Text color={color.muted} wrap="truncate-end">{row.text}</Text>
    </Row>;
  }
  // Plain text and spacers need neither a pointer target nor a status column.
  if (!onPress && !row.marker && !row.status && !row.surface) {
    if (!row.text) return null;
    return highlighted ?? <Cut text={row.text} width={width} tone={row.tone} bold={row.bold} italic={row.italic}/>;
  }
  const prefix = row.marker ? 3 : 0;
  const suffix = row.status ? widthOf(row.status.text) + 4 : 0;
  return <HitBox width={width} height={1} flexShrink={0} overflow="hidden" backgroundColor={row.surface}
    onPress={onPress} aria-role={onPress ? 'button' : undefined}>
    {row.marker && (row.spinMarker
      ? <Spinner tone={row.markerTone ?? row.status?.tone ?? color.border} prefix=" " suffix=" "/>
      : <Text color={row.markerTone ?? row.status?.tone ?? color.border}> {row.marker} </Text>)}
    <Between left={highlighted ?? <Cut text={row.text} width={Math.max(1, width - prefix - suffix)} tone={row.tone} bold={row.bold} italic={row.italic}/>}
      right={row.status && (row.spinStatus
        ? <Spinner tone={row.status.tone} prefix="  " suffix=" 运行中  "/>
        : <Text color={row.status.tone}>  {row.status.text}  </Text>)}/>
  </HitBox>;
});

export type ContextGauge = {icon: string; label: string; tone: string; tokens?: string};

export function contextGauge(state: Snapshot): ContextGauge | undefined {
  const percent = state.stats?.contextUsage?.percent;
  if (percent == null || !Number.isFinite(percent)) return undefined;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const tone = clamped >= 85 ? color.error : clamped >= 70 ? color.warning : color.muted;
  const icon = ['○', '◔', '◑', '◕', '●'][Math.round(clamped / 25)]!;
  const usage = state.stats?.contextUsage;
  const tokens = usage?.tokens != null && usage.contextWindow > 0
    ? [usage.tokens, usage.contextWindow].map(n => shortTokens(n).replace(/\.0([kM])$/, '$1')).join(' / ') : undefined;
  return {icon, label: `${clamped}%`, tone, tokens};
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
