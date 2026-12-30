import {textTargets} from './references.js';
import {tr} from './locale.js';
import {Box, Text} from 'ink';
import {memo, type ReactNode} from 'react';

import type {Snapshot} from './chat.js';
import type {ForkOrigin} from './sessions.js';
import {
  highlightCodeLine,
  renderDiffLines,
  renderHistoryMarkdown,
  renderMarkdown,
  type RenderedRow,
} from './markdown.js';
import type {Picture} from './attachments.js';
import {inlineImages} from './image-layer.js';
import {Icon, type IconName} from './icons.js';
import {HitBox} from './pointer.js';
import type {lineSelection} from './selection.js';
import {Spinner} from './spinner.js';
import {workflowPreview, workflowResult} from './subagent-presentation.js';
import {
  clip,
  cleanText,
  formatDuration,
  modelName,
  oneLine,
  parseError,
  redactError,
  shortTokens,
  thinkingName,
  tokenizePromptLine,
  unstyledRuns,
  widthOf,
  wrap,
  wrapRows,
} from './text.js';
import {ansi, color, SPINNER_FRAMES} from './theme.js';
import {
  formatAgentUsage,
  formatRunSummary,
  indexSubagents,
  isMultiAgentRun,
  runCounts,
  type AsyncStatusSnapshot,
  type SubagentAgent,
  type SubagentRun,
} from './subagents.js';
import {
  toolArguments,
  type Item,
  type ModelState,
  type ReplyDetails,
  type SupervisorRequestItem,
  type ThinkingItem,
  type ToolItem,
} from './transcript.js';

import {
  changeStats,
  createDiffClassifier,
  recordedPatch,
  turnFileChanges,
  type TurnFileChange,
} from './turn-changes.js';
export {turnFileChanges, type TurnFileChange} from './turn-changes.js';
export {color};

export type Layout = {
  columns: number;
  rows: number;
  lane: number;
  laneLeft: number;
  footerY: number;
  inputRows: number;
  inputY: number;
  formY: number;
  formHeight: number;
  statusY: number;
  chatY: number;
  chatRows: number;
  dockY: number;
  dockHeight: number;
};

export const laneWidth = (columns: number) =>
  Math.max(8, Math.min(columns - 4, Math.floor(columns * 0.91), 152));

export function layoutFor(
  columns: number,
  rows: number,
  lines = 1,
  attachments = false,
  requestedDock = 0,
): Layout {
  const lane = laneWidth(columns);
  const inputRows = Math.min(Math.max(1, lines), rows >= 24 ? 5 : rows >= 15 ? 2 : 1);
  const formHeight = inputRows + 2 + Number(attachments);
  const footerY = rows - (rows >= 15 ? 2 : 1);
  const formY = footerY - formHeight;
  const chatY = rows >= 18 ? 1 : 0;
  const statusY = formY - 1;
  // Keep a blank row above the status line even when it has no activity.
  const available = Math.max(0, statusY - 1 - chatY);
  const dockHeight = requestedDock > 0 && available >= requestedDock + 4 ? requestedDock : 0;
  const chatRows = Math.max(0, available - dockHeight);
  const dockY = chatY + chatRows;
  return {
    columns,
    rows,
    lane,
    laneLeft: Math.floor((columns - lane) / 2),
    footerY,
    inputRows,
    inputY: formY + 1,
    formY,
    formHeight,
    statusY,
    chatY,
    chatRows,
    dockY,
    dockHeight,
  };
}

export function Row({
  width,
  children,
  background,
  padding = 0,
}: {
  width: number;
  children?: ReactNode;
  background?: string;
  padding?: number;
}) {
  return (
    <Box
      width={width}
      height={1}
      flexShrink={0}
      overflow="hidden"
      paddingX={padding}
      backgroundColor={background}
    >
      {children}
    </Box>
  );
}

function linkText(text: string) {
  const plain = cleanText(text);
  let start = 0;
  const parts: ReactNode[] = [];
  const runs = unstyledRuns(text);
  let run = runs.next().value;
  for (const target of textTargets(plain)) {
    while (run && run.end <= target.start) run = runs.next().value;
    if (!run) break;
    if (target.start < run.visible || target.start + target.label.length > run.end) continue;
    const pos = run.raw + target.start - run.visible;
    if (!text.startsWith(target.label, pos)) continue;
    parts.push(
      text.slice(start, pos),
      <Text key={pos} color={color.codeType} underline>
        {target.label}
      </Text>,
    );
    start = pos + target.label.length;
  }
  return start ? (
    <>
      {parts}
      {text.slice(start)}
    </>
  ) : (
    text
  );
}

export function Cut({
  text,
  width,
  tone = color.text,
  bold = false,
  italic = false,
  links = false,
}: {
  links?: boolean;
  text: string;
  width: number;
  tone?: string;
  bold?: boolean;
  italic?: boolean;
}) {
  return (
    <Text color={tone} bold={bold} italic={italic} wrap="truncate-end">
      {links ? linkText(clip(text, width)) : clip(text, width)}
    </Text>
  );
}

export function PromptText({
  text,
  width,
  isFirstLine = false,
  bold = false,
  highlight,
  chips,
}: {
  chips?: {start: number; end: number}[];
  highlight?: {start: number; end: number};
  text: string;
  width: number;
  isFirstLine?: boolean;
  bold?: boolean;
}) {
  const shown = clip(text, width);
  if (highlight) {
    const {start, end} = highlight;
    const selected = shown.slice(start, end) + (end > text.length ? '↵' : '');
    return (
      <Text color={color.text}>
        {shown.slice(0, start)}
        <Text inverse>{selected}</Text>
        {shown.slice(end)}
      </Text>
    );
  }
  if (!shown) return null;
  const tokens = tokenizePromptLine(shown, isFirstLine, chips);
  if (tokens.length === 1 && tokens[0]!.kind === 'plain') {
    return (
      <Text color={color.text} bold={bold} wrap="truncate-end">
        {shown}
      </Text>
    );
  }
  return (
    <Text wrap="truncate-end">
      {tokens.map((tok, idx) => {
        if (tok.kind === 'chip')
          return (
            <Text key={idx} bold backgroundColor={color.selected} color={color.codeType}>
              {tok.text}
            </Text>
          );
        if (tok.kind === 'command')
          return (
            <Text key={idx} color={color.inlineCode} bold>
              {tok.text}
            </Text>
          );
        if (tok.kind === 'mention')
          return (
            <Text key={idx} color={color.codeKeyword} bold={bold}>
              {tok.text}
            </Text>
          );
        if (tok.kind === 'shell')
          return (
            <Text key={idx} color={color.warning} bold>
              {tok.text}
            </Text>
          );
        return (
          <Text key={idx} color={color.text} bold={bold}>
            {tok.text}
          </Text>
        );
      })}
    </Text>
  );
}

export function Between({left, right}: {left?: ReactNode; right?: ReactNode}) {
  return (
    <>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        {left}
      </Box>
      <Box flexShrink={0}>{right}</Box>
    </>
  );
}

export function Action({
  label,
  ariaLabel = label,
  onPress,
  scope = 'main',
  layer = 0,
  tone = color.secondary,
  bold,
  disabled,
  background,
  padding = 1,
}: {
  label: string;
  onPress?: () => void;
  scope?: 'main' | 'dialog';
  layer?: number;
  tone?: string;
  bold?: boolean;
  disabled?: boolean;
  background?: string;
  padding?: number;
  ariaLabel?: string;
}) {
  return (
    <HitBox
      scope={scope}
      layer={layer}
      onPress={disabled ? undefined : onPress}
      height={1}
      flexShrink={0}
      paddingX={padding}
      backgroundColor={background}
      aria-role="button"
      aria-label={ariaLabel}
      aria-state={{disabled}}
    >
      <Text color={disabled ? color.muted : tone} bold={bold}>
        {label}
      </Text>
    </HitBox>
  );
}

export type Feedback = {text: string; kind: 'info' | 'success' | 'warning' | 'input'; quote?: string};

export const Toast = memo(function Toast({
  feedback,
  width,
  onQuote,
}: {
  feedback: Feedback;
  width: number;
  onQuote: (text: string) => void;
  theme?: typeof color;
}) {
  const {text, kind, quote} = feedback;
  const icon = kind === 'success' ? '✓' : kind === 'warning' ? '!' : '·';
  const tone = kind === 'success' ? color.success : kind === 'warning' ? color.warning : color.muted;
  return (
    <Box height={1} paddingX={1} backgroundColor={color.surfaceAlt} flexShrink={0}>
      <Text color={tone}>{icon} </Text>
      <Cut text={oneLine(text)} width={Math.max(1, width - 4 - (quote ? 6 : 0))} tone={color.text} />
      {quote && <Action label={tr('引用', 'Quote')} onPress={() => onQuote(quote)} />}
    </Box>
  );
});

export type ChatRow = RenderedRow & {
  picture?: Picture;
  pictureOffset?: number;
  pictureRows?: number;
  bubble?: {textWidth: number; turn: number; edge?: 'top' | 'bottom'; first?: boolean; time?: string};
  status?: {text: string; tone: string; delta?: boolean};
  copy?: string;
  reply?: ReplyDetails;
  errorAction?: boolean;
  children?: string[];
  anchor?: number;
  running?: boolean;
  spinMarker?: boolean;
  spinStatus?: boolean;
  forkTurn?: number;
  forkBanner?: boolean;
  divider?: boolean;
  subagentRunId?: string;
  subagentAgentId?: string;
  workflowResult?: boolean;
  supervisor?: {requestId: string; runId?: string; agent: string; resolved?: boolean};
  turnFiles?: TurnFileChange[];
};

const MAX_TOOL_OUTPUT_LINES = 80;

const BLANK_ROW: ChatRow = {text: ''};
const FORK_BANNER_ROW: ChatRow = {
  text: tr('从对话分叉', 'Forked from'),
  forkBanner: true,
  skipSelection: true,
  continued: false,
};

const markdownCache = new WeakMap<
  Item,
  {width: number; anchor: number; expandKey: string; palette: typeof color; rows: ChatRow[]}
>();
const replyCache = new WeakMap<
  Item,
  {width: number; anchor: number; model?: ActiveModel; modelNames?: ModelNames; row: ChatRow}
>();
const userCache = new WeakMap<Item, {width: number; anchor: number; turn: number; rows: ChatRow[]}>();
const thinkingCache = new WeakMap<
  Item,
  {width: number; anchor: number; open: boolean; palette: typeof color; rows: ChatRow[]}
>();
const toolCache = new WeakMap<
  Item,
  {width: number; anchor: number; open: boolean; palette: typeof color; spinner: string; rows: ChatRow[]}
>();
const errorCache = new WeakMap<
  Item,
  {width: number; anchor: number; open: boolean; palette: typeof color; rows: ChatRow[]}
>();
const noticeCache = new WeakMap<
  Item,
  {width: number; anchor: number; palette: typeof color; rows: ChatRow[]}
>();
const supervisorCache = new WeakMap<
  Item,
  {width: number; anchor: number; palette: typeof color; rows: ChatRow[]}
>();
const subagentRunCache = new WeakMap<
  SubagentRun,
  {width: number; anchor: number; open: boolean; spinner: string; palette: typeof color; rows: ChatRow[]}
>();
const explorationCache = new WeakMap<
  ToolItem,
  {width: number; anchor: number; open: boolean; palette: typeof color; tools: ToolItem[]; row: ChatRow}
>();
const turnChangesCache = new WeakMap<
  Item,
  {width: number; anchor: number; palette: typeof color; files: TurnFileChange[]; row: ChatRow}
>();
const modelDividerCache = new WeakMap<
  Item,
  {width: number; anchor: number; model?: ActiveModel; modelNames?: ModelNames; row: ChatRow}
>();
const transitionDividerCache = new WeakMap<Item, {text: string; row: ChatRow}>();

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

function isLiveAnswer(item?: Item): boolean {
  return item?.kind === 'assistant' && item.streamIndex !== undefined && !item.reply;
}

function assistantRows(
  item: Item & {text: string},
  width: number,
  expanded: ReadonlySet<string>,
  anchor: number,
): ChatRow[] {
  const expandKey = codeExpandKey(item.id, expanded);
  const cached = markdownCache.get(item);
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.expandKey === expandKey &&
    cached.palette === color
  ) {
    return cached.rows;
  }
  const rendered = isLiveAnswer(item)
    ? renderMarkdown(item.text, width, item.id, expanded)
    : renderHistoryMarkdown(item, width, expanded);
  const rows = rendered.map((line) =>
    line.continued === undefined ? {...line, continued: false, anchor} : {...line, anchor},
  );
  markdownCache.set(item, {width, anchor, expandKey, palette: color, rows});
  return rows;
}

function replyRow(
  item: Item & {text: string; reply: ReplyDetails},
  width: number,
  anchor: number,
  model?: ActiveModel,
  modelNames?: ModelNames,
): ChatRow {
  const cached = replyCache.get(item);
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.model === model &&
    cached.modelNames === modelNames
  )
    return cached.row;
  const row: ChatRow = {
    text: replyCaption(item.reply, width, model, modelNames),
    copy: item.text,
    reply: item.reply,
    forkTurn: item.reply.turnIndex,
    continued: false,
    anchor,
  };
  replyCache.set(item, {width, anchor, model, modelNames, row});
  return row;
}

function userRows(item: Item & {text: string}, width: number, anchor: number, turn: number): ChatRow[] {
  const cached = userCache.get(item);
  if (cached?.width === width && cached.anchor === anchor && cached.turn === turn) return cached.rows;
  const date = width >= 48 && item.kind === 'user' && item.timestamp ? new Date(item.timestamp) : undefined;
  const time = date && Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 5) : undefined;
  const textWidth = Math.max(4, width - 6 - (time ? 7 : 0));
  const bubble = {turn, textWidth, time};
  const lines = wrapRows(item.text, textWidth);
  const rows: ChatRow[] = [
    {text: '', bubble: {...bubble, edge: 'top'}, skipSelection: true, anchor},
    ...lines.map((row, index) => ({...row, bubble: {...bubble, first: index === 0}, anchor})),
    {text: '', bubble: {...bubble, edge: 'bottom'}, skipSelection: true, anchor},
  ];
  userCache.set(item, {width, anchor, turn, rows});
  return rows;
}

function thinkingRows(item: ThinkingItem, width: number, open: boolean, anchor: number): ChatRow[] {
  const cached = thinkingCache.get(item);
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.open === open &&
    cached.palette === color
  ) {
    return cached.rows;
  }
  const lines = open ? item.text.split('\n') : [];
  const rows: ChatRow[] = [
    {
      text: item.streaming
        ? tr('思考过程', 'Reasoning')
        : tr('已思考', 'Thought') + (item.durationMs ? ' ' + formatDuration(item.durationMs) : ''),
      tone: color.muted,
      italic: false,
      marker: open ? '▾' : '▸',
      markerTone: color.muted,
      status: open ? {text: lines.length + tr(' 行', ' lines'), tone: color.faint} : undefined,
      tool: item.id,
      continued: false,
      anchor,
    },
  ];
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
          anchor,
        });
      }
    }
    if (lines.length > MAX_TOOL_OUTPUT_LINES) {
      rows.push({
        text: tr(
          `… 已省略其余 ${lines.length - MAX_TOOL_OUTPUT_LINES} 行`,
          `… ${lines.length - MAX_TOOL_OUTPUT_LINES} lines omitted`,
        ),
        tone: color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
    }
  }
  thinkingCache.set(item, {width, anchor, open, palette: color, rows});
  return rows;
}

const TOOL_LABELS: Record<string, string> = {
  bash: tr('命令', 'Shell'),
  read: tr('读取', 'Read'),
  edit: tr('编辑', 'Edit'),
  write: tr('写入', 'Write'),
  grep: tr('搜索', 'Search'),
  find: tr('查找', 'Find'),
  ls: tr('目录', 'Directory'),
  subagent: tr('子代理', 'Agents'),
};

function toolStatus(tool: ToolItem, spinner: string): NonNullable<ChatRow['status']> {
  switch (tool.status) {
    case 'failed':
      return {text: tr('✗ 失败', '✗ Failed'), tone: color.error};
    case 'running':
      return {text: spinner + tr(' 运行中', ' Running'), tone: color.secondary};
    case 'done':
      return {
        text:
          tool.duration && tool.duration >= 100
            ? '✓ ' + formatDuration(tool.duration)
            : tr('✓ 完成', '✓ Done'),
        tone: color.success,
      };
    case 'stopped':
      return {text: tr('已停止', 'Stopped'), tone: color.muted};
    case 'incomplete':
      return {text: tr('未完成', 'Incomplete'), tone: color.muted};
    default:
      return {text: tr('准备中', 'Starting'), tone: color.muted};
  }
}

function pushDiffSection(
  rows: ChatRow[],
  diffText: string,
  width: number,
  overflowLabel: string,
  anchor: number,
) {
  const allLines = diffText.split('\n');
  const shown = allLines.slice(0, MAX_TOOL_OUTPUT_LINES);
  const classify = createDiffClassifier();
  for (const rawLine of shown) {
    const rendered = renderDiffLines(rawLine, width, undefined, classify);
    rendered.forEach((line, idx) => {
      rows.push({...line, continued: idx > 0, anchor});
    });
  }
  if (allLines.length > MAX_TOOL_OUTPUT_LINES) {
    rows.push({
      text: tr(
        `… 已省略其余 ${allLines.length - MAX_TOOL_OUTPUT_LINES} ${overflowLabel}`,
        `… ${allLines.length - MAX_TOOL_OUTPUT_LINES} ${overflowLabel} omitted`,
      ),
      tone: color.muted,
      surface: color.tool,
      marker: '│',
      markerTone: color.border,
      continued: false,
      anchor,
    });
  }
}

const EXT_TO_LANG: Record<string, string> = {
  ts: 'ts',
  tsx: 'tsx',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'jsx',
  mjs: 'js',
  cjs: 'js',
  py: 'py',
  rb: 'rb',
  go: 'go',
  rs: 'rs',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  cs: 'cs',
  swift: 'swift',
  sh: 'sh',
  bash: 'bash',
  zsh: 'sh',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  css: 'css',
  scss: 'css',
  sql: 'sql',
  md: 'md',
};

function inferLangFromPath(path?: string): string {
  if (!path) return '';
  const dot = path.lastIndexOf('.');
  if (dot < 0 || dot === path.length - 1) return '';
  return EXT_TO_LANG[path.slice(dot + 1).toLowerCase()] ?? '';
}

function bashTailLines(output: string, limit = 2): string[] {
  if (!output) return [];
  const lines = output
    .split('\n')
    .map((line) => oneLine(line))
    .filter(Boolean);
  return lines.slice(-limit);
}

function extractWritePreview(item: ToolItem): {content: string; lang: string} | undefined {
  if (item.name !== 'write' || !item.args || typeof item.args !== 'object') return undefined;
  const args = item.args as {content?: unknown; path?: unknown; file_path?: unknown};
  if (typeof args.content !== 'string' || !args.content.length) return undefined;
  const filePath =
    typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : '';
  return {content: args.content, lang: inferLangFromPath(filePath)};
}

function toolRows(
  item: ToolItem,
  width: number,
  open: boolean,
  spinner: string,
  anchor: number,
  childTools?: readonly ToolItem[],
): ChatRow[] {
  const spinKey = item.status === 'running' ? spinner : '';
  const hasChildren = Boolean(childTools?.length);
  const cached = !hasChildren ? toolCache.get(item) : undefined;
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.open === open &&
    cached.palette === color &&
    cached.spinner === spinKey
  ) {
    return cached.rows;
  }
  const {summary, detail, diff: fallback} = toolArguments(item.args);
  const patch = recordedPatch(item);
  const diff =
    open && patch && !patch.writes && !patch.unknown
      ? patch.lines.slice(patch.lines[0] === tr('@@ 编辑片段 @@', '@@ Edits @@') ? 1 : 0).join('\n')
      : fallback;
  const writePreview = !diff ? extractWritePreview(item) : undefined;
  const label = TOOL_LABELS[item.name] ?? (oneLine(item.name) || tr('工具', 'Tools'));
  const running = item.status === 'running' || item.status === 'waiting';
  const failed = item.status === 'failed';
  const verb = running ? tr('正在', 'Running ') + (item.name === 'bash' ? tr('运行', 'Run') : label) : label;
  const title = verb + (summary ? (running ? ' ' : '  ') + redactError(oneLine(summary)) : '');
  const local = /^(local-bash-|shell-)/.test(item.id);
  const status = patch
    ? {text: clip(changeStats([patch]), Math.max(7, width - 20)), tone: color.muted, delta: true}
    : running && !local
      ? undefined
      : toolStatus(item, spinner);
  const rows: ChatRow[] = [
    {
      text: title,
      tone: failed ? color.error : running ? color.secondary : color.muted,
      marker: running && !local ? spinner : open ? '▾' : '▸',
      markerTone: failed ? color.error : running ? color.accent : color.muted,
      status,
      running,
      spinMarker: running && !local,
      spinStatus: local && item.status === 'running',
      tool: item.id,
      continued: false,
      anchor,
    },
  ];
  if (!open && failed && item.output.trim()) {
    rows.push({
      text: redactError(oneLine(item.output)),
      marker: '│',
      tone: color.error,
      anchor,
      continued: false,
    });
  }
  if (!open && item.name === 'bash' && item.status === 'running') {
    for (const tailLine of bashTailLines(item.output, 2)) {
      rows.push({
        text: tailLine,
        tone: color.faint,
        marker: '│',
        markerTone: color.border,
        skipSelection: true,
        continued: false,
        anchor,
      });
    }
  }
  if (open) {
    if (item.duration !== undefined || failed) {
      const timing = item.duration === undefined ? '' : formatDuration(item.duration);
      const state = toolStatus(item, spinner).text;
      const summary = [state, state.includes(timing) ? '' : timing, tr('/tools 查看记录', '/tools for log')];
      rows.push({
        text: summary.filter(Boolean).join(' · '),
        tone: failed ? color.error : color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
    }
    if (childTools?.length) {
      rows.push({
        text: tr(`子步骤 (${childTools.length})`, `Steps (${childTools.length})`),
        tone: color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
      for (const child of childTools.slice(-MAX_TOOL_OUTPUT_LINES)) {
        const childLabel = TOOL_LABELS[child.name] ?? (oneLine(child.name) || tr('工具', 'Tools'));
        const childSummary = toolArguments(child.args).summary;
        const icon =
          child.status === 'failed'
            ? '✗'
            : child.status === 'running'
              ? spinner
              : child.status === 'done'
                ? '✓'
                : '→';
        const line = `${icon} ${childLabel}${childSummary ? ' ' + childSummary : ''}`;
        rows.push({
          text: line,
          tone: child.status === 'failed' ? color.error : color.secondary,
          surface: color.tool,
          marker: '│',
          markerTone: color.border,
          continued: false,
          anchor,
        });
      }
    }
    if (diff) {
      rows.push({
        text: tr('变更预览', 'Changes'),
        tone: color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
      pushDiffSection(rows, diff, width, tr('行变更', 'changed lines'), anchor);
    } else if (writePreview) {
      const allLines = writePreview.content.split('\n');
      const shown = allLines.slice(0, MAX_TOOL_OUTPUT_LINES);
      const numWidth = String(shown.length).length;
      rows.push({
        text: tr(`写入预览 (${allLines.length} 行)`, `Write preview (${allLines.length} lines)`),
        tone: color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
      for (const [idx, rawLine] of shown.entries()) {
        const num = String(idx + 1).padStart(numWidth, ' ');
        const highlighted = highlightCodeLine(rawLine, writePreview.lang);
        const prefix = `${ansi.fgMuted}${num} ${ansi.fgReset}`;
        rows.push({
          text: prefix + highlighted,
          tone: color.text,
          surface: color.tool,
          marker: '│',
          markerTone: color.border,
          continued: false,
          anchor,
        });
      }
      if (allLines.length > MAX_TOOL_OUTPUT_LINES) {
        rows.push({
          text: tr(
            `… 已省略其余 ${allLines.length - MAX_TOOL_OUTPUT_LINES} 行内容`,
            `… ${allLines.length - MAX_TOOL_OUTPUT_LINES} lines omitted`,
          ),
          tone: color.muted,
          surface: color.tool,
          marker: '│',
          markerTone: color.border,
          continued: false,
          anchor,
        });
      }
    }
    const outputText = (item.status === 'failed' ? redactError(item.output) : item.output).trimEnd();
    const hasUnifiedDiff = !diff && /(?:^|\n)[+-](?!\+\+|--)/.test(outputText) && outputText.includes('@@');
    if (outputText) {
      rows.push({
        text: failed ? tr('错误详情', 'Error details') : tr('输出', 'Output'),
        tone: failed ? color.error : color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
      if (hasUnifiedDiff) {
        pushDiffSection(rows, outputText, width, tr('行输出', 'output lines'), anchor);
      } else {
        const allLines = outputText.split('\n');
        const shown = allLines.slice(0, MAX_TOOL_OUTPUT_LINES);
        for (const rawLine of shown) {
          const wrapped = wrap(rawLine, Math.max(8, width - 4), true);
          wrapped.forEach((text, idx) => {
            rows.push({
              text,
              tone: color.secondary,
              surface: color.tool,
              marker: '│',
              markerTone: color.border,
              continued: idx > 0,
              anchor,
            });
          });
        }
        if (allLines.length > MAX_TOOL_OUTPUT_LINES) {
          rows.push({
            text: tr(
              `… 已省略其余 ${allLines.length - MAX_TOOL_OUTPUT_LINES} 行输出`,
              `… ${allLines.length - MAX_TOOL_OUTPUT_LINES} output lines omitted`,
            ),
            tone: color.muted,
            surface: color.tool,
            marker: '│',
            markerTone: color.border,
            continued: false,
            anchor,
          });
        }
      }
    } else if (!diff && !writePreview && !hasChildren) {
      rows.push({
        text: tr('暂无输出', 'No output'),
        tone: color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
    }
    const argumentsVisible =
      !detail.includes('\n') &&
      oneLine(detail) === summary &&
      widthOf(title) <= width - 7 - widthOf(status?.text ?? '');
    if (detail && !writePreview && (patch?.unknown || (!diff && !argumentsVisible))) {
      rows.push({
        text: tr('参数', 'Arguments'),
        tone: color.muted,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        continued: false,
        anchor,
      });
      for (const rawLine of detail.split('\n')) {
        const wrapped = wrap(rawLine, Math.max(8, width - 4), true);
        wrapped.forEach((text, idx) => {
          rows.push({
            text,
            tone: color.muted,
            surface: color.tool,
            marker: '│',
            markerTone: color.border,
            continued: idx > 0,
            anchor,
          });
        });
      }
    }
  }
  if (!hasChildren) toolCache.set(item, {width, anchor, open, palette: color, spinner: spinKey, rows});
  return rows;
}

function subagentStatusBadge(
  status: SubagentAgent['status'],
  durationMs: number | undefined,
  spinner: string,
): NonNullable<ChatRow['status']> {
  switch (status) {
    case 'failed':
      return {text: tr('✗ 失败', '✗ Failed'), tone: color.error};
    case 'running':
      return {text: spinner + tr(' 运行中', ' Running'), tone: color.codeKeyword};
    case 'pending':
      return {text: tr('○ 等待', '○ Waiting'), tone: color.faint};
    case 'paused':
      return {text: tr('Ⅱ 已暂停', 'Ⅱ Paused'), tone: color.warning};
    case 'unreported':
      return {text: tr('○ 未报告', '○ Unreported'), tone: color.faint};
    case 'stopped':
      return {text: tr('已停止', 'Stopped'), tone: color.warning};
    case 'delivered':
      return {text: tr('↗ 已投递', '↗ Delivered'), tone: color.secondary};
    case 'done':
      return {
        text: durationMs && durationMs >= 100 ? '✓ ' + formatDuration(durationMs) : tr('✓ 完成', '✓ Done'),
        tone: color.success,
      };
  }
}

export function subagentRunRows(
  run: SubagentRun,
  width: number,
  open: boolean,
  spinner: string,
  anchor: number,
): ChatRow[] {
  const running = run.status === 'running' || run.status === 'pending';
  const spinKey = running ? spinner : '';
  const cached = subagentRunCache.get(run);
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.open === open &&
    cached.palette === color &&
    cached.spinner === spinKey
  ) {
    return cached.rows;
  }
  const counts = runCounts(run);
  const failed = run.status === 'failed' || counts.failed > 0;
  const headerTone = failed ? color.error : running ? color.secondary : color.muted;
  const status =
    run.status === 'failed' && counts.failed > 0
      ? {text: tr(`✗ ${counts.failed} 失败`, `✗ ${counts.failed} failed`), tone: color.error}
      : subagentStatusBadge(run.status, run.durationMs, spinner);

  const rows: ChatRow[] = [
    {
      text: redactError(formatRunSummary(run)),
      tone: headerTone,
      marker: running ? spinner : open ? '▾' : '▸',
      markerTone: running ? color.codeKeyword : headerTone,
      status,
      running,
      spinMarker: running,
      spinStatus: run.status === 'running',
      tool: run.id,
      subagentRunId: run.id,
      children: run.agents.map((a) => a.id),
      continued: false,
      anchor,
    },
  ];

  const result = workflowResult(run);
  if (result) {
    rows.push({
      text: clip(result.name + ' · ' + workflowPreview(run), Math.max(8, width - 4)),
      tone: run.status === 'failed' ? color.error : color.secondary,
      surface: color.tool,
      marker: '│',
      markerTone: color.border,
      tool: 'workflow-result:' + run.id,
      subagentRunId: run.id,
      workflowResult: true,
      continued: false,
      anchor,
    });
  }
  if (open) {
    const showPhases = run.phases.length > 1;
    for (const phase of run.phases) {
      if (showPhases) {
        rows.push({
          text: tr(`阶段 ${phase.index} · ${phase.title}`, `Phase ${phase.index} · ${phase.title}`),
          tone: color.muted,
          surface: color.tool,
          marker: '│',
          markerTone: color.border,
          continued: false,
          anchor,
        });
      }
      for (const agent of phase.agents) {
        const lastAct = agent.activities.at(-1)?.label;
        const detail = agent.error
          ? oneLine(agent.error)
          : agent.status === 'running' && lastAct
            ? '→ ' + lastAct
            : oneLine(agent.task) || formatAgentUsage(agent);
        const title = detail
          ? `${ansi.fgText}${agent.name}${ansi.fgReset}  ${redactError(detail)}`
          : `${ansi.fgText}${agent.name}${ansi.fgReset}`;
        rows.push({
          text: title,
          tone: agent.status === 'failed' ? color.error : color.muted,
          surface: color.tool,
          marker: '│',
          markerTone:
            agent.status === 'failed'
              ? color.error
              : agent.status === 'running'
                ? color.codeKeyword
                : color.border,
          status: subagentStatusBadge(agent.status, agent.durationMs, spinner),
          running: agent.status === 'running',
          spinStatus: agent.status === 'running',
          tool: 'subagent-item:' + agent.id,
          subagentRunId: run.id,
          subagentAgentId: agent.id,
          continued: false,
          anchor,
        });
      }
    }
    if (width >= 36) {
      rows.push({
        text: tr('点击子代理查看完整输出 · Ctrl+A 打开子代理面板', 'Select for details · Ctrl+A Agents'),
        tone: color.faint,
        surface: color.tool,
        marker: '│',
        markerTone: color.border,
        skipSelection: true,
        continued: false,
        anchor,
      });
    }
  }
  subagentRunCache.set(run, {width, anchor, open, spinner: spinKey, palette: color, rows});
  return rows;
}

function errorRows(item: Item & {text: string}, width: number, open: boolean, anchor: number): ChatRow[] {
  const cached = errorCache.get(item);
  if (cached?.width === width && cached.anchor === anchor && cached.open === open && cached.palette === color)
    return cached.rows;
  const parsed = parseError(item.text);
  const auth = /API[_ ]?KEY|401|unauthorized/i.test(parsed.title + parsed.message);
  const summary = auth ? tr('模型认证失败', 'Model authentication failed') : parsed.title;
  const detail = auth
    ? tr('请检查 API 密钥或切换模型。', 'Check your API key or switch models.')
    : parsed.hint || clip(oneLine(parsed.message), width - 5);
  const style = {surface: color.errorBg, marker: '│', markerTone: color.error, anchor};
  const rows: ChatRow[] = [{...style, text: summary, tone: color.error, bold: true, continued: false}];
  for (const row of wrapRows(detail, Math.max(8, width - 4)))
    rows.push({...style, ...row, tone: color.secondary});
  rows.push({
    text: open ? tr('收起', 'Hide') : tr('详情', 'Details'),
    tool: item.id,
    errorAction: true,
    continued: false,
    anchor,
  });
  if (open) {
    for (const row of wrapRows(parsed.title + '\n' + parsed.message, Math.max(8, width - 4))) {
      rows.push({...style, ...row, tone: color.secondary});
    }
  }
  errorCache.set(item, {width, anchor, open, palette: color, rows});
  return rows;
}

function noticeRows(item: Item & {text: string}, width: number, anchor: number): ChatRow[] {
  const cached = noticeCache.get(item);
  if (cached?.width === width && cached.anchor === anchor && cached.palette === color) return cached.rows;
  const rows: ChatRow[] = wrapRows(item.text, Math.max(8, width - 4)).map((row) => ({
    ...row,
    tone: color.secondary,
    surface: color.surface,
    marker: '│',
    markerTone: color.borderActive,
    anchor,
  }));
  noticeCache.set(item, {width, anchor, palette: color, rows});
  return rows;
}

function supervisorRows(item: SupervisorRequestItem, width: number, anchor: number): ChatRow[] {
  const cached = supervisorCache.get(item);
  if (cached?.width === width && cached.anchor === anchor && cached.palette === color) return cached.rows;
  const resolved = Boolean(item.resolved);
  const accent = resolved ? color.success : color.warning;
  const meta = {requestId: item.requestId, runId: item.runId, agent: item.agent, resolved};
  const headerText = resolved
    ? tr(`已回复子代理 · ${item.agent}`, `Agent answered · ${item.agent}`)
    : tr(`子代理请求决策 · ${item.agent}`, `Agent decision · ${item.agent}`);
  const rows: ChatRow[] = [
    {
      text: headerText,
      tone: resolved ? color.muted : color.warning,
      bold: !resolved,
      surface: color.tool,
      marker: resolved ? '✓' : '!',
      markerTone: accent,
      status: resolved
        ? {text: tr('已处理', 'Resolved'), tone: color.success}
        : {text: tr('点击回复', 'Reply'), tone: color.warning},
      tool: resolved ? undefined : item.id,
      supervisor: meta,
      continued: false,
      anchor,
    },
  ];
  const maxBody = Math.max(8, width - 4);
  const bodyLines = resolved ? [oneLine(item.message)] : wrap(item.message, maxBody, true).slice(0, 6);
  for (const line of bodyLines) {
    rows.push({
      text: line,
      tone: resolved ? color.muted : color.text,
      surface: color.tool,
      marker: '│',
      markerTone: accent,
      supervisor: meta,
      continued: false,
      anchor,
    });
  }
  if (resolved && item.replyText) {
    rows.push({
      text: tr('回复  ', 'Reply  ') + oneLine(item.replyText),
      tone: color.secondary,
      surface: color.tool,
      marker: '│',
      markerTone: color.border,
      continued: false,
      anchor,
    });
  } else if (!resolved) {
    rows.push({
      text: tr('点击选择：批准执行 / 继续待命 / 改派任务', 'Approve / wait / reassign'),
      tone: color.faint,
      surface: color.tool,
      marker: '│',
      markerTone: accent,
      supervisor: meta,
      tool: item.id,
      skipSelection: true,
      continued: false,
      anchor,
    });
  }
  supervisorCache.set(item, {width, anchor, palette: color, rows});
  return rows;
}

function sameTurnChanges(a: readonly TurnFileChange[], b: readonly TurnFileChange[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (
      x.path !== y.path ||
      x.added !== y.added ||
      x.removed !== y.removed ||
      x.writes !== y.writes ||
      x.unknown !== y.unknown
    ) {
      return false;
    }
  }
  return true;
}

function turnChangesRow(
  item: Item,
  changes: TurnFileChange[],
  anchor: number,
  id: string,
  width: number,
): ChatRow {
  const cached = turnChangesCache.get(item);
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.palette === color &&
    sameTurnChanges(cached.files, changes)
  ) {
    return cached.row;
  }
  const stats = changeStats(changes);
  const text =
    (width < 32 ? tr('本轮 ', 'Turn ') : tr('本轮变更 ', 'Changes ')) +
    changes.length +
    tr(' 个文件', ' files');
  const room = width - widthOf(text) - 7;
  const detail = [stats + tr('  查看变更', '  Review changes'), stats, tr('查看', 'View')].find(
    (label) => widthOf(label) <= room,
  );
  const row: ChatRow = {
    text,
    tone: color.secondary,
    marker: '▸',
    markerTone: color.muted,
    status: detail ? {text: detail, tone: color.muted, delta: true} : undefined,
    turnFiles: changes,
    tool: 'changes:' + id,
    skipSelection: true,
    continued: false,
    anchor,
  };
  turnChangesCache.set(item, {width, anchor, palette: color, files: changes, row});
  return row;
}

function explorationGroupRow(tools: ToolItem[], width: number, anchor: number, open: boolean): ChatRow {
  const first = tools[0]!;
  const cached = explorationCache.get(first);
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.open === open &&
    cached.palette === color &&
    cached.tools.length === tools.length &&
    cached.tools.every((t, idx) => t === tools[idx])
  ) {
    return cached.row;
  }
  const done = tools.reduce((n, tool) => n + Number(tool.status === 'done'), 0);
  const running = done < tools.length;
  const progress = running ? done + '/' + tools.length : '';
  const row: ChatRow = {
    text: explorationSummary(tools, running ? width - progress.length - 4 : width),
    running,
    status: running ? {text: progress, tone: color.accent} : undefined,
    marker: open ? '▾' : '▸',
    tone: color.muted,
    markerTone: color.muted,
    tool: 'steps:' + first.id,
    children: tools.map((tool) => tool.id),
    anchor,
    continued: false,
  };
  explorationCache.set(first, {width, anchor, open, palette: color, tools, row});
  return row;
}

function modelDividerRow(
  item: Extract<Item, {kind: 'model'}>,
  width: number,
  anchor: number,
  model?: ActiveModel,
  modelNames?: ModelNames,
): ChatRow {
  const cached = modelDividerCache.get(item);
  if (
    cached?.width === width &&
    cached.anchor === anchor &&
    cached.model === model &&
    cached.modelNames === modelNames
  ) {
    return cached.row;
  }
  const row: ChatRow = {
    text: formatModelTransition(item.from, item.to, width, model, modelNames),
    divider: true,
    skipSelection: true,
    continued: false,
    anchor,
  };
  modelDividerCache.set(item, {width, anchor, model, modelNames, row});
  return row;
}

function transitionDividerRow(item: Item, text: string): ChatRow {
  const cached = transitionDividerCache.get(item);
  if (cached?.text === text) return cached.row;
  const row: ChatRow = {text, divider: true, skipSelection: true, continued: false};
  transitionDividerCache.set(item, {text, row});
  return row;
}

type ActiveModel = NonNullable<Snapshot['state']>['model'];
type ModelNames = ReadonlyMap<string, string>;

function resolveModelLabel(
  provider: string | undefined,
  id: string,
  explicitName?: string,
  activeModel?: ActiveModel,
  modelNames?: ModelNames,
): string {
  if (explicitName) return explicitName;
  if (activeModel && activeModel.id === id && (!provider || activeModel.provider === provider)) {
    return modelName(activeModel);
  }
  if (modelNames) {
    const found = (provider ? modelNames.get(provider + '/' + id) : undefined) ?? modelNames.get(id);
    if (found) return found;
  }
  return oneLine(id);
}

function clipTransition(left: string, right: string, maxWidth: number): string {
  const arrow = ' → ';
  const full = left + arrow + right;
  if (widthOf(full) <= maxWidth) return full;
  if (maxWidth <= 6) return clip(full, maxWidth);
  const budget = maxWidth - 3;
  const rightW = widthOf(right);
  const leftW = widthOf(left);
  const minRight = Math.min(rightW, Math.ceil(budget / 2));
  const leftBudget = Math.max(3, Math.min(leftW, budget - minRight));
  const rightBudget = Math.max(3, budget - leftBudget);
  return clip(left, leftBudget) + arrow + clip(right, rightBudget);
}

function formatModelTransition(
  from: ModelState,
  to: ModelState,
  width: number,
  activeModel?: ActiveModel,
  modelNames?: ModelNames,
): string {
  const fromName = resolveModelLabel(from.provider, from.id, from.name, activeModel, modelNames);
  const toName = resolveModelLabel(to.provider, to.id, to.name, activeModel, modelNames);
  const sameId = (from.provider ?? '') === (to.provider ?? '') && from.id === to.id;
  const levelPart = (level?: string) => {
    if (!level || level === 'off') return sameId ? thinkingName('off') : '';
    return thinkingName(level);
  };
  const fromLevel = levelPart(from.level);
  const toLevel = levelPart(to.level);
  const left = fromLevel ? `${fromName} ${fromLevel}` : fromName;
  const right = toLevel ? `${toName} ${toLevel}` : toName;
  return clipTransition(left, right, Math.max(6, width - 6));
}

const fullscreenButtonWidth = 3;

function replyCaption(
  reply: ReplyDetails,
  width: number,
  model?: ActiveModel,
  modelNames?: ModelNames,
): string {
  const display =
    reply.model && reply.model !== 'unknown'
      ? resolveModelLabel(reply.provider, reply.model, undefined, model, modelNames)
      : '';
  const ms = reply.durationMs ?? 0;
  const duration = ms > 0 ? formatDuration(ms) : '';
  const rate = duration && reply.output != null && reply.output >= 0 ? (reply.output * 1000) / ms : NaN;
  const speed = Number.isFinite(rate) ? rate.toFixed(1) + ' tok/s' : '';
  const available = width - (reply.turnIndex === undefined ? 4 : 8) - fullscreenButtonWidth;
  const stats = [duration, speed].filter(Boolean);
  const parts = [display, ...stats].filter(Boolean);
  const full = parts.join(' · ');
  if (widthOf(full) <= available) return full;
  const room = available - widthOf(stats.join(' ')) - (display && stats.length ? 1 : 0);
  if (room >= Math.min(4, widthOf(display))) {
    return [clip(display, room), ...stats].filter(Boolean).join(' ');
  }
  if (widthOf(duration) > available) return '';
  return [clip(display, available - widthOf(duration) - (duration ? 1 : 0)), duration]
    .filter(Boolean)
    .join(' ');
}

type Step = Extract<Item, {kind: 'thinking' | 'tool'}>;

function isStep(item?: Item): item is Step {
  return item?.kind === 'thinking' || (item?.kind === 'tool' && !/^(local-bash-|shell-)/.test(item.id));
}

function isExploration(item?: Item): item is ToolItem {
  return (
    item?.kind === 'tool' &&
    !item.parentId &&
    !item.pictures?.length &&
    (item.status === 'done' || item.status === 'waiting' || item.status === 'running') &&
    ['read', 'ls', 'find', 'grep'].includes(item.name)
  );
}

function explorationSummary(tools: ToolItem[], width: number): string {
  const read = new Set<string>();
  let searches = 0;
  for (const tool of tools) {
    if (tool.name !== 'read') {
      searches++;
      continue;
    }
    const args = tool.args as {path?: string; file_path?: string} | undefined;
    read.add(args?.path || args?.file_path || tool.id);
  }
  const full = [
    read.size && tr('读取 ', 'Read ') + read.size + tr(' 个文件', ' files'),
    searches && tr('检索 ', 'Search ') + searches + tr(' 次', ' times'),
  ]
    .filter(Boolean)
    .join(tr('，', ', '));
  if (widthOf(full) <= width - 3) return full;
  const compact = [
    read.size && tr('读取 ', 'Read ') + read.size,
    searches && tr('检索 ', 'Search ') + searches,
  ]
    .filter(Boolean)
    .join(' · ');
  if (!read.size || !searches || widthOf(compact) <= width - 3) return compact;
  const tight = tr(`读取${read.size}·检索${searches}`, `Read ${read.size}·Find ${searches}`);
  if (widthOf(tight) <= width - 3) return tight;
  return tr(`读${read.size}·检${searches}`, `R${read.size}·F${searches}`);
}

function commandKey(item: ToolItem): string | undefined {
  if (item.name !== 'bash' || item.parentId || !isStep(item)) return;
  const args = item.args as {command?: unknown; cwd?: unknown} | undefined;
  if (typeof args?.command !== 'string' || !args.command.trim()) return;
  return JSON.stringify([args.cwd, args.command.trim()]);
}

function modelChanges(items: Item[], width: number, model?: ActiveModel, modelNames?: ModelNames) {
  const changes = new Map<number, string>();
  let last = '',
    previousName = '',
    start = -1;
  for (const [index, item] of items.entries()) {
    if (item.kind === 'model') {
      last = (item.to.provider ?? '') + '/' + item.to.id;
      previousName = resolveModelLabel(item.to.provider, item.to.id, item.to.name, model, modelNames);
      start = -1;
      continue;
    }
    if (item.kind === 'user') start = index;
    if (item.kind !== 'assistant' || !item.reply?.model || item.reply.model === 'unknown') continue;
    const {provider, model: current} = item.reply;
    const key = (provider ?? '') + '/' + current;
    const name = resolveModelLabel(provider, current, undefined, model, modelNames);
    if (last && key !== last) {
      changes.set(start < 0 ? index : start, clipTransition(previousName, name, Math.max(6, width - 6)));
    }
    last = key;
    previousName = name;
    start = -1;
  }
  return changes;
}

function forkInsertIndex(items: Item[], forkOrigin?: ForkOrigin): number | undefined {
  if (!forkOrigin) return undefined;
  if (!items.length) return 0;
  if (forkOrigin.at !== undefined) {
    const firstNew = items.findIndex(
      (item) =>
        (item.kind === 'user' &&
          (item.id === 'pending-prompt' ||
            (item.timestamp !== undefined && item.timestamp >= forkOrigin.at!))) ||
        (item.kind === 'model' && item.timestamp !== undefined && item.timestamp >= forkOrigin.at!),
    );
    if (firstNew >= 0) return firstNew;
  }
  return items.length;
}

function prefixMatchesAsync(
  items: readonly Item[],
  anchor: number,
  asyncSubagents?: AsyncStatusSnapshot,
): boolean {
  if (!asyncSubagents?.runs.length || anchor <= 0) return false;
  const ids = new Set<string>();
  const collect = (nodes: AsyncStatusSnapshot['runs']) => {
    for (const node of nodes) {
      if (node.id) ids.add(node.id);
      if (node.children?.length) collect(node.children);
    }
  };
  collect(asyncSubagents.runs);
  if (!ids.size) return false;
  for (let i = 0; i < anchor; i++) {
    const item = items[i];
    if (item?.kind !== 'tool' || !item.details || typeof item.details !== 'object') continue;
    const d = item.details as {asyncId?: unknown; runId?: unknown};
    if (
      (typeof d.asyncId === 'string' && ids.has(d.asyncId)) ||
      (typeof d.runId === 'string' && ids.has(d.runId))
    ) {
      return true;
    }
  }
  return false;
}

// Index bubbles during layout so streaming never needs to rescan the entire transcript.
const promptRowsByLayout = new WeakMap<ChatRow[], number[]>();
export function promptRowIndices(rows: ChatRow[]): readonly number[] {
  return promptRowsByLayout.get(rows) ?? [];
}

// Keep one laid-out prefix per chat. Final replies need a full pass because
// a model change can insert a separator before the preceding user prompt.
export function createChatLayout() {
  let cache:
    | {
        items: Item[];
        rows: ChatRow[];
        width: number;
        expanded: ReadonlySet<string>;
        focused?: string;
        model?: ActiveModel;
        forkOrigin?: ForkOrigin;
        modelNames?: ModelNames;
        asyncSubagents?: AsyncStatusSnapshot;
        palette: typeof color;
      }
    | undefined;
  return (
    items: Item[],
    width: number,
    expanded: ReadonlySet<string>,
    focused?: string,
    model?: ActiveModel,
    forkOrigin?: ForkOrigin,
    modelNames?: ModelNames,
    asyncSubagents?: AsyncStatusSnapshot,
    palette = color,
  ) => {
    const tail = items.at(-1);
    const liveAnswer = isLiveAnswer(tail);
    const liveThinking = tail?.kind === 'thinking' && tail.streaming !== undefined;
    let liveStepBlock = false;
    let anchor = items.length - 1;
    // A stream can alternate between text, thinking and tools. Keep its full
    // mutable suffix out of the identity-based history cache.
    if (liveAnswer || isStep(tail)) {
      for (let j = anchor; j >= 0; j--) {
        const entry = items[j]!;
        if (!isStep(entry) && !isLiveAnswer(entry)) break;
        if (entry.kind === 'tool' && (entry.status === 'waiting' || entry.status === 'running'))
          liveStepBlock = true;
        anchor = j;
        if (entry.kind === 'assistant' && entry.streamIndex === 0) {
          const previous = items[j - 1];
          if (previous?.kind !== 'thinking' || previous.streaming === undefined) break;
        }
      }
    }
    if (!liveAnswer && !liveThinking && !liveStepBlock) {
      cache = undefined;
      return chatRows(items, width, expanded, focused, model, 0, forkOrigin, modelNames, asyncSubagents);
    }
    // A successful command in the live step group can change a failed row before an
    // intervening assistant message. Keep both in the same layout pass.
    const completed = new Set<string>();
    for (let j = anchor; j < items.length; j++) {
      const item = items[j]!;
      const key = item.kind === 'tool' && item.status === 'done' && commandKey(item);
      if (key) completed.add(key);
    }
    if (completed.size) {
      for (let j = anchor - 1; j >= 0; j--) {
        const item = items[j]!;
        if (item.kind === 'user') break;
        const key = item.kind === 'tool' && item.status === 'failed' && commandKey(item);
        if (key && completed.has(key)) anchor = j;
      }
      while (anchor > 0 && isStep(items[anchor - 1])) anchor--;
    }
    const forkIndex = forkInsertIndex(items, forkOrigin);
    const prefixFork = forkIndex !== undefined && forkIndex <= anchor ? forkOrigin : undefined;
    const liveFork = forkIndex !== undefined && forkIndex > anchor ? forkOrigin : undefined;
    const prefixAsync = prefixMatchesAsync(items, anchor, asyncSubagents) ? asyncSubagents : undefined;
    if (
      !cache ||
      cache.width !== width ||
      cache.palette !== palette ||
      cache.model !== model ||
      cache.forkOrigin !== prefixFork ||
      cache.modelNames !== modelNames ||
      cache.asyncSubagents !== prefixAsync ||
      cache.expanded !== expanded ||
      cache.focused !== focused ||
      cache.items.length !== anchor ||
      !cache.items.every((item, i) => item === items[i])
    ) {
      const prefix = items.slice(0, anchor);
      cache = {
        items: prefix,
        rows: chatRowsAt(prefix, width, expanded, focused, model, 0, 0, prefixFork, modelNames, prefixAsync),
        width,
        expanded,
        focused,
        model,
        forkOrigin: prefixFork,
        modelNames,
        asyncSubagents: prefixAsync,
        palette,
      };
    }
    const live = chatRowsAt(
      items.slice(anchor),
      width,
      expanded,
      focused,
      model,
      0,
      anchor,
      liveFork,
      modelNames,
      asyncSubagents,
    );
    const rows = cache.rows.concat(live);
    const prefix = promptRowsByLayout.get(cache.rows)!;
    const tailPrompts = promptRowIndices(live);
    const start = cache.rows.length;
    promptRowsByLayout.set(
      rows,
      tailPrompts.length ? prefix.concat(tailPrompts.map((i) => start + i)) : prefix,
    );
    return rows;
  };
}

export function chatRows(
  items: Item[],
  width: number,
  expanded: ReadonlySet<string>,
  focused?: string,
  model?: ActiveModel,
  spinnerIndex = 0,
  forkOrigin?: ForkOrigin,
  modelNames?: ModelNames,
  asyncSubagents?: AsyncStatusSnapshot,
): ChatRow[] {
  return chatRowsAt(
    items,
    width,
    expanded,
    focused,
    model,
    spinnerIndex,
    0,
    forkOrigin,
    modelNames,
    asyncSubagents,
  );
}

function chatRowsAt(
  items: Item[],
  width: number,
  expanded: ReadonlySet<string>,
  focused: string | undefined,
  model: ActiveModel | undefined,
  spinnerIndex: number,
  anchorOffset: number,
  forkOrigin?: ForkOrigin,
  modelNames?: ModelNames,
  asyncSubagents?: AsyncStatusSnapshot,
): ChatRow[] {
  const rows: ChatRow[] = [];
  const prompts: number[] = [];
  promptRowsByLayout.set(rows, prompts);
  const spinner = SPINNER_FRAMES[spinnerIndex % SPINNER_FRAMES.length]!;
  let turn = -1;
  const failedCommands = new Map<string, number[]>();
  const changes = modelChanges(items, width, model, modelNames);
  const forkIndex = forkInsertIndex(items, forkOrigin);
  const subagents = indexSubagents(items, asyncSubagents);
  const multiToolIds = new Set<string>();
  for (const run of subagents.runs) {
    if (isMultiAgentRun(run) || run.output) {
      for (const id of run.toolIds) multiToolIds.add(id);
    }
  }
  const isMultiSubagentTool = (item?: Item) => item?.kind === 'tool' && multiToolIds.has(item.id);
  const isPlainStep = (item?: Item): item is Step =>
    isStep(item) &&
    (item.kind === 'thinking' || (!subagents.nestedToolIds.has(item.id) && !isMultiSubagentTool(item)));
  const picturesEnabled = inlineImages();
  function pushPictures(pictures: Picture[] | undefined, anchor: number) {
    if (!picturesEnabled || !pictures) return;
    const pictureRows = Math.min(10, Math.max(5, Math.floor(width / 5)));
    for (const picture of pictures) {
      for (let pictureOffset = 0; pictureOffset < pictureRows; pictureOffset++) {
        rows.push({text: '', skipSelection: true, anchor, picture, pictureOffset, pictureRows});
      }
    }
  }
  const pushForkBanner = () => {
    rows.push(FORK_BANNER_ROW, BLANK_ROW);
  };
  const pushCached = (lines: ChatRow[]) => {
    if (!focused) {
      for (const line of lines) rows.push(line);
      return;
    }
    for (const line of lines) {
      rows.push(line.tool === focused ? {...line, surface: color.selected} : line);
    }
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const anchor = i + anchorOffset;
    if (forkIndex === i) pushForkBanner();
    const change = changes.get(i);
    if (change) rows.push(transitionDividerRow(item, change), BLANK_ROW);
    if (item.kind === 'tool' && subagents.nestedToolIds.has(item.id)) {
      continue;
    }
    if (item.kind === 'tool' && isMultiSubagentTool(item)) {
      const run = subagents.byFirstToolId.get(item.id);
      if (run) {
        pushCached(subagentRunRows(run, width, expanded.has(run.id), spinner, anchor));
        rows.push(BLANK_ROW);
      }
      continue;
    }
    let end = i;
    if (isExploration(item)) {
      const open = expanded.has('steps:' + item.id);
      // Preserve independently expanded tools and groups until the user closes them.
      while ((end === i || end !== forkIndex) && isExploration(items[end])) {
        if (end > i && expanded.has('steps:' + items[end]!.id)) break;
        if (!open && expanded.has(items[end]!.id)) break;
        end++;
      }
    }
    if (end > i + 1) {
      const tools = items.slice(i, end) as ToolItem[];
      const id = 'steps:' + item.id;
      const open = expanded.has(id);
      pushCached([explorationGroupRow(tools, width, anchor, open)]);
      if (open) {
        tools.forEach((tool, index) => {
          const [header, ...body] = toolRows(tool, width, expanded.has(tool.id), spinner, anchor + index);
          if (header)
            pushCached([
              {...header, text: (index === tools.length - 1 ? '└─ ' : '├─ ') + header.text},
              ...body,
            ]);
        });
      }
      i = end - 1;
      if (!isPlainStep(items[end])) rows.push(BLANK_ROW);
      continue;
    }
    switch (item.kind) {
      case 'user':
        failedCommands.clear();
        if (!item.localOnly) turn++;
        if (item.id !== 'pending-prompt') prompts.push(rows.length);
        pushCached(userRows(item, width, anchor, item.localOnly ? -1 : turn));
        pushPictures(item.pictures, anchor);
        break;
      case 'thinking':
        pushCached(thinkingRows(item, width, expanded.has(item.id), anchor));
        break;
      case 'assistant':
        pushCached(assistantRows(item, width, expanded, anchor));
        pushPictures(item.pictures, anchor);
        if (item.reply) {
          const changedFiles = turnFileChanges(items, i);
          if (rows.at(-1)?.text || rows.at(-1)?.codeEnd) rows.push(BLANK_ROW);
          if (changedFiles.length > 0) {
            pushCached([turnChangesRow(item, changedFiles, anchor, item.id, width)]);
          }
          rows.push(
            replyRow(item as Item & {text: string; reply: ReplyDetails}, width, anchor, model, modelNames),
          );
        }
        break;
      case 'tool': {
        const key = commandKey(item);
        if (key) {
          if (item.status === 'failed' && !expanded.has(item.id)) {
            failedCommands.set(key, [...(failedCommands.get(key) ?? []), rows.length]);
          } else if (item.status === 'done' && failedCommands.has(key)) {
            for (const index of failedCommands.get(key)!) {
              const failed = rows[index]!;
              rows[index] = {
                ...failed,
                tone: color.muted,
                markerTone: color.muted,
                status: {text: tr('重试成功', 'Retry succeeded'), tone: color.muted},
              };
              if (rows[index + 1]?.anchor === failed.anchor)
                rows[index + 1] = {...rows[index + 1]!, tone: color.faint};
            }
            failedCommands.delete(key);
          }
        }
        pushCached(
          toolRows(
            item,
            width,
            expanded.has(item.id),
            spinner,
            anchor,
            subagents.childrenByParent.get(item.id),
          ),
        );
        pushPictures(item.pictures, anchor);
        break;
      }
      case 'error':
        pushCached(errorRows(item, width, expanded.has(item.id), anchor));
        break;
      case 'notice':
        pushCached(noticeRows(item, width, anchor));
        break;
      case 'supervisor':
        pushCached(supervisorRows(item, width, anchor));
        break;
      case 'model':
        rows.push(modelDividerRow(item, width, anchor, model, modelNames));
        break;
    }
    if (isPlainStep(item) && isPlainStep(items[i + 1])) continue;
    const last = rows.at(-1);
    if (last?.picture || last?.text || last?.bubble || last?.copy || last?.surface || last?.codeEnd)
      rows.push(BLANK_ROW);
  }
  if (forkIndex === items.length) pushForkBanner();
  return rows;
}

export const TranscriptRow = memo(function TranscriptRow({
  row,
  width,
  highlight,
  onPress,
  onCopy,
  onFork,
  onStats,
  statsOpen,
  onInfo,
  onModel,
  done,
  focused,
}: {
  highlight?: ReturnType<typeof lineSelection>;
  row: ChatRow;
  width: number;
  onPress?: (point: {x: number; y: number}) => void;
  onStats?: () => void;
  statsOpen?: boolean;
  onCopy?: () => void;
  onFork?: () => void;
  onInfo?: () => void;
  onModel?: () => void;
  done?: IconName;
  focused?: boolean;
  theme?: typeof color;
}) {
  const surface = focused ? color.selected : row.surface;
  const highlighted = highlight && (
    <Text color={row.tone ?? color.text} bold={row.bold} italic={row.italic}>
      {highlight.parts ? (
        highlight.parts.map(({tone, text}, i) =>
          tone === 'plain' ? (
            text
          ) : (
            <Text
              key={i}
              color={tone === 'active' ? color.canvas : color.text}
              backgroundColor={tone === 'active' ? color.brand : color.selected}
              underline={tone === 'match'}
            >
              {text}
            </Text>
          ),
        )
      ) : (
        <>
          {highlight.before}
          <Text color={color.canvas} backgroundColor={color.brand}>
            {highlight.selected}
          </Text>
          {highlight.after}
        </>
      )}
    </Text>
  );
  if (row.divider) {
    const label = clip(row.text, Math.max(1, width - 6));
    const labelWidth = widthOf(label);
    if (width < labelWidth + 6) {
      return (
        <Row width={width}>
          <Text color={color.muted}>{clip(row.text, width)}</Text>
        </Row>
      );
    }
    const rem = width - labelWidth - 4;
    const left = Math.floor(rem / 2);
    const right = rem - left;
    return (
      <Row width={width}>
        <Text color={color.border}>{'─'.repeat(left) + '  '}</Text>
        <Text color={color.muted}>{label}</Text>
        <Text color={color.border}>{'  ' + '─'.repeat(right)}</Text>
      </Row>
    );
  }
  if (row.forkBanner) {
    const label = tr('从对话分叉', 'Forked from');
    const centerWidth = widthOf(label);
    if (width < centerWidth + 6) {
      return (
        <HitBox width={width} height={1} onPress={onInfo} aria-role="button" aria-label={label}>
          <Text color={color.muted}>{clip(label, width)}</Text>
        </HitBox>
      );
    }
    const rem = width - centerWidth - 4;
    const left = Math.floor(rem / 2);
    const right = rem - left;
    return (
      <Row width={width}>
        <Text color={color.border}>{'─'.repeat(left) + '  '}</Text>
        <HitBox
          width={centerWidth}
          height={1}
          flexShrink={0}
          onPress={onInfo}
          aria-role="button"
          aria-label={label}
        >
          <Text color={color.muted}>{label}</Text>
        </HitBox>
        <Text color={color.border}>{'  ' + '─'.repeat(right)}</Text>
      </Row>
    );
  }
  if (row.bubble) {
    if (row.bubble.edge)
      return (
        <HitBox
          width={width}
          height={1}
          backgroundColor={color.bubble}
          onPress={onInfo}
          aria-role="button"
          aria-label={tr('消息操作', 'Message actions')}
        />
      );
    const {textWidth, first, time} = row.bubble;
    return (
      <HitBox
        width={width}
        height={1}
        backgroundColor={color.bubble}
        onPress={onInfo}
        aria-role="button"
        aria-label={tr('消息操作', 'Message actions')}
      >
        <Text color={color.brand}>{first ? '  ❯ ' : '    '}</Text>
        <Box flexGrow={1}>
          {highlighted ?? (
            <PromptText text={row.text} width={textWidth} isFirstLine={Boolean(first)} bold={row.bold} />
          )}
        </Box>
        {first && time && <Text color={color.muted}>{time} </Text>}
      </HitBox>
    );
  }
  if (row.code) {
    const border = color.border;
    const showView = width >= 15;
    const rightWidth = showView ? 12 : 6;
    const maxLang = Math.max(0, width - rightWidth - 5);
    const lang = row.code.language && maxLang >= 2 ? clip(row.code.language, maxLang) : '';
    const leftWidth = lang ? widthOf(lang) + 4 : 1;
    const fill = Math.max(0, width - leftWidth - rightWidth);
    return (
      <Row width={width}>
        <Text color={border}>{lang ? '╭─ ' : '╭'}</Text>
        {lang && <Text color={color.muted}>{lang}</Text>}
        <Text color={border}>{(lang ? ' ' : '') + '─'.repeat(fill) + ' '}</Text>
        {showView && (
          <Action
            label={tr('查看', 'View')}
            padding={0}
            tone={color.muted}
            onPress={onInfo}
            ariaLabel={tr('查看完整代码', 'View code')}
          />
        )}
        <HitBox
          width={showView ? 5 : 3}
          height={1}
          flexShrink={0}
          paddingLeft={showView ? 2 : 0}
          paddingRight={1}
          onPress={onCopy}
          aria-role="button"
          aria-label={tr('复制代码', 'Copy code')}
        >
          <Icon name="copy" done={done === 'copy'} />
        </HitBox>
        <Text color={border}>─╮</Text>
      </Row>
    );
  }
  if (row.codeLine !== undefined) {
    const inner = Math.max(1, width - 2);
    return (
      <Row width={width}>
        <Text color={color.border}>│</Text>
        <Box width={inner} flexShrink={0} overflow="hidden">
          {highlighted ?? (
            <Cut text={row.text} width={inner} tone={row.tone} bold={row.bold} italic={row.italic} />
          )}
        </Box>
        <Text color={color.border}>│</Text>
      </Row>
    );
  }
  if (row.codeEnd) {
    const border = surface ? color.borderActive : color.border;
    if (!row.tool) {
      return (
        <Row width={width}>
          <Text color={border}>{'╰' + '─'.repeat(Math.max(0, width - 2)) + '╯'}</Text>
        </Row>
      );
    }
    const raw = (row.marker ? row.marker + ' ' : '') + row.text;
    const label = clip(raw, Math.max(1, width - 6));
    const fill = Math.max(0, width - widthOf(label) - 5);
    return (
      <HitBox
        width={width}
        height={1}
        flexShrink={0}
        overflow="hidden"
        onPress={onPress}
        aria-role="button"
        aria-label={row.text}
      >
        <Text color={border}>╰─ </Text>
        <Text color={surface ? color.text : color.secondary} backgroundColor={surface}>
          {label}
        </Text>
        <Text color={border}>{' ' + '─'.repeat(fill) + '╯'}</Text>
      </HitBox>
    );
  }
  if (row.errorAction) {
    return (
      <Row width={width} background={surface || color.errorBg} padding={1}>
        {onModel && <Action label={tr('切换模型', 'Switch model')} onPress={onModel} />}
        <Action label={row.text} padding={0} onPress={() => onPress?.({x: 0, y: 0})} />
      </Row>
    );
  }
  if (row.copy) {
    return (
      <Row width={width}>
        <HitBox
          width={4}
          height={1}
          flexShrink={0}
          aria-role="button"
          aria-label={tr('复制回复', 'Copy reply')}
          onPress={onCopy}
        >
          <Icon name="copy" done={done === 'copy'} />
        </HitBox>
        {row.forkTurn !== undefined && (
          <HitBox
            width={4}
            height={1}
            flexShrink={0}
            aria-role="button"
            aria-label={tr('从此回复分叉会话', 'Fork here')}
            onPress={onFork}
          >
            <Icon name="fork" done={done === 'fork'} />
          </HitBox>
        )}
        <Box flexGrow={1} flexShrink={1} minWidth={0} height={1} overflow="hidden">
          {row.text &&
            (statsOpen ? (
              <Text color={color.faint} wrap="truncate-end">
                {row.text}
              </Text>
            ) : (
              <HitBox
                width={5}
                height={1}
                aria-role="button"
                aria-label={tr('查看回复统计', 'Show reply stats')}
                onPress={onStats}
              >
                <Text color={color.muted}>···</Text>
              </HitBox>
            ))}
        </Box>
        <HitBox
          width={fullscreenButtonWidth}
          paddingLeft={1}
          height={1}
          flexShrink={0}
          aria-role="button"
          aria-label={tr('全屏查看回复', 'View reply fullscreen')}
          onPress={onInfo}
        >
          <Icon name="fullscreen" />
        </HitBox>
      </Row>
    );
  }
  // Plain text and spacers need neither a pointer target nor a status column.
  if (!onPress && !row.marker && !row.status && !surface) {
    if (!row.text) return null;
    return (
      highlighted ?? <Cut text={row.text} width={width} tone={row.tone} bold={row.bold} italic={row.italic} />
    );
  }
  const prefix = row.marker ? 3 : 0;
  const suffix = row.status ? widthOf(row.status.text) + 4 : 0;
  return (
    <HitBox
      width={width}
      height={1}
      flexShrink={0}
      overflow="hidden"
      backgroundColor={surface}
      onPress={onPress}
      aria-role={onPress ? 'button' : undefined}
    >
      {row.marker &&
        (row.spinMarker ? (
          <Spinner tone={row.markerTone ?? row.status?.tone ?? color.border} prefix=" " suffix=" " />
        ) : (
          <Text color={row.markerTone ?? row.status?.tone ?? color.border}> {row.marker} </Text>
        ))}
      <Between
        left={
          highlighted ?? (
            <Cut
              text={row.text}
              links={Boolean(onPress && !row.tool && !row.supervisor && !row.turnFiles)}
              width={Math.max(1, width - prefix - suffix)}
              tone={row.tone}
              bold={row.bold}
              italic={row.italic}
            />
          )
        }
        right={
          row.status &&
          (row.spinStatus ? (
            <Spinner tone={row.status.tone} prefix="  " suffix={tr(' 运行中  ', ' Running  ')} />
          ) : (
            <Text color={row.status.tone}>
              {' '}
              {row.status.delta
                ? row.status.text.split(/([+-]\d+)/).map((part, i) => (
                    <Text
                      key={i}
                      color={
                        part.startsWith('+')
                          ? color.success
                          : part.startsWith('-')
                            ? color.error
                            : row.status?.tone
                      }
                    >
                      {part}
                    </Text>
                  ))
                : row.status.text}{' '}
            </Text>
          ))
        }
      />
    </HitBox>
  );
});

export type ContextGauge = {icon: string; label: string; tone: string; tokens?: string};

export function contextGauge(state: Pick<Snapshot, 'stats'>, palette = color): ContextGauge | undefined {
  const percent = state.stats?.contextUsage?.percent;
  if (percent == null || !Number.isFinite(percent)) return undefined;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const tone = clamped >= 85 ? palette.error : clamped >= 70 ? palette.warning : palette.muted;
  const icon = ['○', '◔', '◑', '◕', '●'][Math.round(clamped / 25)]!;
  const usage = state.stats?.contextUsage;
  const tokens =
    usage?.tokens != null && usage.contextWindow > 0
      ? [usage.tokens, usage.contextWindow].map((n) => shortTokens(n).replace(/\.0([kM])$/, '$1')).join(' / ')
      : undefined;
  return {icon, label: `${clamped}%`, tone, tokens};
}

export function contextDetails(state: Snapshot): string {
  const usage = state.stats?.contextUsage;
  const gauge = contextGauge(state);
  if (!gauge || !usage) return 'Context usage unavailable';
  const tokens =
    usage.tokens != null && usage.contextWindow > 0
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
    text =
      [full, compact, tokens + ' tok · ' + cost, cost].find((value) => widthOf(value) <= width) ??
      clip(cost, width);
  }
  return text;
}
