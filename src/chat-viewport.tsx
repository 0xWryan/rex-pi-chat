import {tr} from './locale.js';
import {Box, Text} from 'ink';
import {basename} from 'node:path';
import {memo, useCallback, useEffect, useState, type ReactNode} from 'react';
import {gitLineStats} from './git.js';
import type {Snapshot} from './chat.js';
import {PictureTile} from './pictures.js';
import type {IconName} from './icons.js';
import {Welcome, WorkspaceLabel, type Choice} from './panels.js';
import {HitBox, type Point} from './pointer.js';
import {hasTarget} from './references.js';
import {searchSelection, lineSelection, type Range} from './selection.js';
import type {UiSettings} from './settings.js';
import {ActivityLine} from './spinner.js';
import {cellWindow, cleanText, oneLine, widthOf} from './text.js';
import type {Item} from './transcript.js';
import {createDiffClassifier} from './turn-changes.js';
import {
  Action,
  Between,
  type ChatRow,
  color,
  contextGauge,
  Cut,
  type Feedback,
  type Layout,
  Row,
  Toast,
  TranscriptRow,
} from './views.js';

export type RowAction = 'copy' | 'fork' | 'stats' | 'info' | 'press';

export function PromptNavigation({
  layout,
  prompts,
  current,
  onJump,
  onOutline,
}: {
  layout: Layout;
  prompts: readonly number[];
  current: number;
  onJump: (index: number) => void;
  onOutline: () => void;
}) {
  const {columns, laneLeft, lane, chatY, chatRows} = layout;
  const margin = columns - laneLeft - lane;
  if (columns < 64 || margin < 3 || chatRows < 6 || prompts.length < 2) return null;
  const count = Math.min(prompts.length, chatRows - 3);
  const first = Math.max(0, Math.min(current - Math.floor(count / 2), prompts.length - count));
  const gap = count <= 12 && 2 * count + 1 <= chatRows ? 1 : 0;
  const height = count + (count - 1) * gap + 2;
  return (
    <Box
      position="absolute"
      left={laneLeft + lane + Math.min(2, Math.floor((margin - 3) / 2))}
      top={chatY + Math.floor((chatRows - height) / 2)}
      width={3}
      height={height}
      flexDirection="column"
    >
      {prompts.slice(first, first + count).map((row, i) => {
        const index = first + i;
        const active = index === current;
        return (
          <HitBox
            key={row}
            width={3}
            height={1}
            marginTop={i ? gap : 0}
            aria-role="button"
            aria-label={tr('跳到提问 ', 'Jump to question ') + (index + 1)}
            onPress={() => onJump(index)}
          >
            <Text color={active ? color.sessionInfo : color.faint}>{active ? ' ━ ' : ' ─ '}</Text>
          </HitBox>
        );
      })}
      <HitBox
        width={3}
        height={1}
        marginTop={1}
        aria-role="button"
        aria-label={tr('对话大纲', 'Outline')}
        onPress={onOutline}
      >
        <Text color={color.muted}> ≡ </Text>
      </HitBox>
    </Box>
  );
}
type HighlightSlice = ReturnType<typeof lineSelection>;
type OverlayRect = {x: number; y: number; width: number; height: number};

export type ListenStatus = 'online' | 'auto' | 'disabled' | 'failed';

function sameHighlight(a: HighlightSlice, b: HighlightSlice): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.parts || b.parts) {
    const right = b.parts;
    return Boolean(
      a.parts &&
        right &&
        a.parts.length === right.length &&
        a.parts.every((part, i) => part.text === right[i]!.text && part.tone === right[i]!.tone),
    );
  }
  return a.before === b.before && a.selected === b.selected && a.after === b.after;
}

const rowLinkCache = new WeakMap<ChatRow, boolean>();

function rowHasLink(row: ChatRow): boolean {
  if (row.codeLine !== undefined || row.skipSelection || row.copy || row.bubble || !row.text) return false;
  const cached = rowLinkCache.get(row);
  if (cached !== undefined) return cached;
  const linked = hasTarget(row.text);
  rowLinkCache.set(row, linked);
  return linked;
}

const ChatLine = memo(
  function ChatLine({
    row,
    width,
    theme,
    done,
    statsOpen,
    focused,
    highlight,
    onAction,
    onModel,
  }: {
    row: ChatRow;
    width: number;
    theme: typeof color;
    done?: IconName;
    statsOpen: boolean;
    focused?: boolean;
    highlight: HighlightSlice;
    onAction: (row: ChatRow, action: RowAction, x?: number) => void;
    onModel?: () => void;
  }) {
    const pressable = Boolean(
      row.tool || (row.supervisor && !row.supervisor.resolved) || row.turnFiles || rowHasLink(row),
    );
    const handlePress = useCallback(({x}: Point) => onAction(row, 'press', x), [onAction, row]);
    const handleCopy = useCallback(() => onAction(row, 'copy'), [onAction, row]);
    const handleFork = useCallback(() => onAction(row, 'fork'), [onAction, row]);
    const handleStats = useCallback(() => onAction(row, 'stats'), [onAction, row]);
    const handleInfo = useCallback(() => onAction(row, 'info'), [onAction, row]);
    // TranscriptRow already bounds its text and interactive controls. Avoid
    // applying a second clipping region for every visible terminal line.
    return (
      <Box width={width} height={1} flexShrink={0} paddingX={2}>
        <TranscriptRow
          width={width - 4}
          row={row}
          theme={theme}
          done={done}
          focused={focused}
          highlight={highlight}
          onPress={pressable ? handlePress : undefined}
          onCopy={handleCopy}
          onFork={handleFork}
          statsOpen={statsOpen}
          onStats={handleStats}
          onInfo={handleInfo}
          onModel={onModel}
        />
      </Box>
    );
  },
  (prev, next) =>
    prev.row === next.row &&
    prev.width === next.width &&
    prev.theme === next.theme &&
    prev.statsOpen === next.statsOpen &&
    prev.done === next.done &&
    prev.focused === next.focused &&
    prev.onAction === next.onAction &&
    prev.onModel === next.onModel &&
    sameHighlight(prev.highlight, next.highlight),
);

export type StickyPrompt = {text: string; rowIndex: number; anchor: number};

// Sticky turn header: when scrolled deep into an assistant reply or tool trace,
// keep the owning user prompt pinned at row 0 of the viewport until the next turn reaches the top.
export function stickyPromptFor(
  content: readonly ChatRow[],
  items: readonly Item[],
  top: number,
  visibleRows: number,
): StickyPrompt | undefined {
  if (visibleRows < 5 || top <= 0 || top >= content.length) return undefined;
  const topRow = content[top];
  if (!topRow || topRow.bubble) return undefined;
  let anchor = topRow.anchor;
  if (anchor === undefined) {
    for (let i = top + 1; i < Math.min(content.length, top + 4); i++) {
      if (content[i]?.anchor !== undefined) {
        anchor = content[i]!.anchor;
        break;
      }
    }
  }
  if (anchor === undefined) return undefined;
  let userAnchor = -1;
  for (let i = Math.min(anchor, items.length - 1); i >= 0; i--) {
    if (items[i]?.kind === 'user') {
      userAnchor = i;
      break;
    }
  }
  if (userAnchor < 0) return undefined;
  const userItem = items[userAnchor];
  if (!userItem || userItem.kind !== 'user') return undefined;
  // Most frames are near the tail. Only walk back through the current turn.
  let userStart = top - 1;
  while (userStart >= 0) {
    const row = content[userStart]!;
    if (row.anchor === userAnchor && row.bubble) break;
    userStart--;
  }
  if (userStart < 0) return undefined;
  while (userStart > 0 && content[userStart - 1]?.anchor === userAnchor && content[userStart - 1]?.bubble) {
    userStart--;
  }
  const text = oneLine(userItem.text);
  return text ? {text, rowIndex: userStart, anchor: userAnchor} : undefined;
}

export const ChatViewport = memo(
  function ChatViewport({
    width,
    chatY,
    chatRows: visibleRows,
    laneLeft,
    content,
    top,
    items,
    check,
    expandedReply,
    selectionSpan,
    matches,
    currentMatch,
    focusedTool,
    ready,
    theme,
    showWelcome,
    setupHint,
    listenStatus,
    hasModal,
    overlayRect,
    onAction,
    onJumpRow,
    onModel,
    onResume,
    commandHint,
    project,
  }: {
    width: number;
    chatY: number;
    chatRows: number;
    laneLeft: number;
    content: ChatRow[];
    top: number;
    items: Item[];
    expandedReply?: ChatRow['reply'];
    check?: {id: string; action: IconName};
    selectionSpan?: Range;
    matches?: Range[];
    currentMatch?: Range;
    focusedTool?: string;
    ready: boolean;
    theme: typeof color;
    showWelcome: boolean;
    setupHint: boolean;
    listenStatus?: ListenStatus;
    hasModal: boolean;
    overlayRect?: OverlayRect;
    onAction: (row: ChatRow, action: RowAction, x?: number) => void;
    onJumpRow?: (rowIndex: number) => void;
    onModel: () => void;
    project: string;
    onResume: () => void;
    commandHint?: boolean;
  }) {
    if (showWelcome) {
      return (
        <Welcome
          project={project}
          width={width}
          height={visibleRows}
          setupHint={setupHint}
          listenStatus={listenStatus}
          theme={theme}
          onResume={onResume}
          commandHint={commandHint}
        />
      );
    }
    const sticky =
      !hasModal && !selectionSpan && !currentMatch
        ? stickyPromptFor(content, items, top, visibleRows)
        : undefined;
    const rows: ReactNode[] = [];
    for (let slot = 0; slot < visibleRows; slot++) {
      const y = chatY + slot;
      const index = top + slot;
      const row = content[index];
      const masked = overlayRect && y >= overlayRect.y - 1 && y <= overlayRect.y + overlayRect.height;
      if (slot === 0 && sticky && !masked) {
        const inner = Math.max(4, width - 4);
        rows.push(
          <Box key="slot:0" width={width} height={1} flexShrink={0} paddingX={2}>
            <HitBox
              width={inner}
              height={1}
              backgroundColor={color.surface}
              onPress={onJumpRow ? () => onJumpRow(sticky.rowIndex) : undefined}
              aria-role="button"
              aria-label={tr('回到本轮提问', 'Jump to prompt')}
            >
              <Text color={color.brand}>{' ❯ '}</Text>
              <Box flexGrow={1} overflow="hidden">
                <Cut text={sticky.text} width={Math.max(1, inner - 6)} tone={color.secondary} />
              </Box>
              <Text color={color.faint}>{' ↑ '}</Text>
            </HitBox>
          </Box>,
        );
        continue;
      }
      if (hasModal || masked) {
        const text =
          row && !row.copy && !row.skipSelection
            ? (row.bubble ? '    ' : row.codeLine !== undefined ? ' ' : row.marker ? '   ' : '') +
              cleanText(row.text)
            : '';
        const leftWidth = masked ? Math.max(0, overlayRect.x - laneLeft - 4) : width - 4;
        const rightStart = masked ? overlayRect.x - laneLeft + overlayRect.width : width - 4;
        rows.push(
          <Row key={'slot:' + slot} width={width} padding={2}>
            <Box width={leftWidth}>
              <Text color={color.backdrop}>{cellWindow(text, 0, leftWidth)}</Text>
            </Box>
            {rightStart < width - 4 && (
              <Box marginLeft={rightStart - leftWidth}>
                <Text color={color.backdrop}>{cellWindow(text, rightStart, width - 4 - rightStart)}</Text>
              </Box>
            )}
          </Row>,
        );
        continue;
      }
      if (row?.picture && row.pictureRows && row.pictureOffset !== undefined) {
        let height = 1;
        while (height < row.pictureRows - row.pictureOffset && slot + height < visibleRows) {
          if (
            overlayRect &&
            y + height >= overlayRect.y - 1 &&
            y + height <= overlayRect.y + overlayRect.height
          )
            break;
          height++;
        }
        rows.push(
          <Box key={'slot:' + slot} height={height} width={width} paddingLeft={4} flexShrink={0}>
            <PictureTile
              picture={row.picture}
              offset={row.pictureOffset}
              rows={row.pictureRows}
              width={Math.min(width - 8, 48)}
              height={height}
              onPress={() => onAction(row, 'press')}
            />
          </Box>,
        );
        slot += height - 1;
        continue;
      }
      rows.push(
        row ? (
          <ChatLine
            key={'slot:' + slot}
            width={width}
            row={row}
            theme={theme}
            statsOpen={Boolean(row.reply && row.reply === expandedReply)}
            done={
              check && check.id === (row.code?.id ?? items[row.anchor ?? -1]?.id) ? check.action : undefined
            }
            focused={Boolean(focusedTool && row.tool === focusedTool)}
            highlight={
              lineSelection(row, index, width - 4, selectionSpan, content) ??
              (matches?.length ? searchSelection(row, index, width - 4, matches, currentMatch) : undefined)
            }
            onAction={onAction}
            onModel={row.errorAction && ready ? onModel : undefined}
          />
        ) : (
          <Row key={'slot:' + slot} width={width} padding={2} />
        ),
      );
    }
    return <>{rows}</>;
  },
  (prev, next) => {
    if (
      prev.width !== next.width ||
      prev.chatY !== next.chatY ||
      prev.chatRows !== next.chatRows ||
      prev.laneLeft !== next.laneLeft ||
      prev.top !== next.top ||
      prev.expandedReply !== next.expandedReply ||
      prev.check !== next.check ||
      prev.selectionSpan !== next.selectionSpan ||
      prev.matches !== next.matches ||
      prev.currentMatch !== next.currentMatch ||
      prev.focusedTool !== next.focusedTool ||
      prev.ready !== next.ready ||
      prev.theme !== next.theme ||
      prev.commandHint !== next.commandHint ||
      prev.showWelcome !== next.showWelcome ||
      prev.hasModal !== next.hasModal ||
      prev.overlayRect !== next.overlayRect ||
      prev.onAction !== next.onAction ||
      prev.onJumpRow !== next.onJumpRow ||
      prev.onModel !== next.onModel
    )
      return false;
    if (next.showWelcome) {
      return (
        prev.project === next.project &&
        prev.setupHint === next.setupHint &&
        prev.listenStatus === next.listenStatus &&
        prev.onResume === next.onResume
      );
    }
    if (prev.content === next.content && (!next.check || prev.items === next.items)) return true;
    for (let slot = 0; slot < next.chatRows; slot++) {
      const idx = next.top + slot;
      const row = next.content[idx];
      if (prev.content[idx] !== row) return false;
      if (
        next.check &&
        row &&
        row.anchor !== undefined &&
        prev.items[row.anchor]?.id !== next.items[row.anchor]?.id
      ) {
        return false;
      }
    }
    return true;
  },
);

export function diffChoices(lines: string[]): Choice[] {
  const classify = createDiffClassifier();
  return lines.map((line) => {
    const kind = classify(line);
    return {
      label: cleanText(line),
      tone:
        kind === 'add'
          ? 'success'
          : kind === 'remove'
            ? 'error'
            : /^(?:@@|diff --|index )/.test(line)
              ? 'muted'
              : 'text',
      bg: kind === 'add' ? 'diffAddBg' : kind === 'remove' ? 'diffDelBg' : undefined,
    };
  });
}

// Ink counts ☰ as two cells. Start it on the right border and let the
// second cell occupy the gutter without moving the usage label.
const sessionButton = '◷   ';
const menuIcon = '☰';
const menuButton = '    ' + menuIcon;
const buttonWidth = widthOf(sessionButton) + widthOf(menuButton);
const menuOverhang = widthOf(menuIcon) - 1;
export const footerWidth = (lane: number) => lane + menuOverhang;

export function footerMetrics(
  width: number,
  ctxGauge: ReturnType<typeof contextGauge>,
  mode: UiSettings['statusLine'],
  git?: Snapshot['git'],
  cost?: number,
  stats?: string,
  auto = false,
) {
  const badge = auto ? (width < 48 ? 'W:auto' : 'Win:auto') : '';
  if (badge) width -= widthOf(badge) + 1;
  const usage =
    ctxGauge &&
    (mode !== 'minimal' && width >= 54 && ctxGauge.tokens
      ? ctxGauge.tokens
      : ctxGauge.icon + ' ' + ctxGauge.label);
  const room = width - buttonWidth - (usage ? widthOf(usage) + 2 : 0);
  const details =
    mode === 'detailed'
      ? [
          stats ??
            (git?.dirty
              ? [
                  git.staged && tr('已暂存 ', 'Staged ') + git.staged,
                  git.modified && tr('修改 ', 'Modified ') + git.modified,
                  git.untracked && tr('新增 ', 'New ') + git.untracked,
                ]
                  .filter(Boolean)
                  .join(' ')
              : ''),
          cost != null && Number.isFinite(cost) ? '$' + cost.toFixed(2) : '',
        ].filter(Boolean)
      : [];
  while (details.length && widthOf(details.join(' · ')) + 20 > room) details.shift();
  const extra = details.join(' · ');
  return {usage, extra, badge, workspaceWidth: room - (extra ? widthOf(extra) + 2 : 0)};
}

export const StatusBar = memo(function StatusBar({
  width,
  hidden,
  find,
  findRow,
  matchCount,
  matchIndex,
  toast,
  statusIsLiveActivity,
  activity,
  startedAt,
  streamChars,
  showRate,
  animating,
  statusText,
  idleHints,
  statusTone,
  subagentBadge,
  queueBadge,
  reviewBadge = '',
  sideBadge = '',
  onSide,
  onReview,
  showLatest,
  scrollPercent,
  showStop,
  onInspect,
  onCloseFind,
  onStepFind,
  onInsertQuote,
  onSubagents,
  onQueue,
  onLatest,
  onStop,
  theme,
}: {
  width: number;
  hidden: boolean;
  find: boolean;
  findRow?: string;
  matchCount: number;
  matchIndex: number;
  toast?: Feedback;
  statusIsLiveActivity: boolean;
  activity: string;
  startedAt?: number;
  streamChars?: number;
  showRate?: boolean;
  animating: boolean;
  statusText: string;
  idleHints?: readonly string[];
  statusTone: string;
  subagentBadge: string;
  queueBadge: string;
  reviewBadge?: string;
  sideBadge?: string;
  onSide?: () => void;
  onReview?: () => void;
  showLatest: boolean;
  scrollPercent?: number;
  showStop: boolean;
  theme: typeof color;
  onInspect?: () => void;
  onCloseFind: () => void;
  onStepFind: (delta: number) => void;
  onInsertQuote: (text: string) => void;
  onSubagents: () => void;
  onQueue: () => void;
  onLatest: () => void;
  onStop: () => void;
}) {
  if (hidden) return <Row width={width} padding={2} />;
  if (find) {
    return (
      <Row width={width} padding={2}>
        <Between
          left={<Text color={color.text}>⌕ {findRow || tr('查找会话内容', 'Search session')}</Text>}
          right={
            <Box>
              <Text color={color.muted}>
                {matchCount ? (matchIndex % matchCount) + 1 + '/' + matchCount : '0/0'}
              </Text>
              {width >= 70 && <Text color={color.muted}> Enter / Shift+Enter </Text>}
              <Action
                disabled={matchCount <= 1}
                label="‹"
                ariaLabel={tr('上一项', 'Previous')}
                onPress={() => onStepFind(-1)}
              />
              <Action
                disabled={matchCount <= 1}
                label="›"
                ariaLabel={tr('下一项', 'Next')}
                onPress={() => onStepFind(1)}
              />
              <Action label="×" ariaLabel={tr('关闭查找', 'Close search')} onPress={onCloseFind} />
            </Box>
          }
        />
      </Row>
    );
  }
  const stop = width < 42 ? 'Esc' : tr('Esc 停止', 'Esc Stop');
  const reserve = (showStop ? widthOf(stop) + 1 : 0) + 16;
  if (widthOf(subagentBadge + queueBadge) + reserve + 2 > width) subagentBadge = '';
  if (widthOf(subagentBadge + queueBadge + sideBadge) + reserve + 4 > width) sideBadge = sideBadge ? '?' : '';
  if (widthOf(subagentBadge + queueBadge + sideBadge) + reserve + 4 > width) sideBadge = '';
  if (
    widthOf(subagentBadge + queueBadge + reviewBadge + sideBadge) + reserve + 4 + (sideBadge ? 1 : 0) >
    width
  )
    reviewBadge = '';
  const remaining =
    width - reserve - widthOf(subagentBadge + queueBadge + reviewBadge + sideBadge) - 2 - (sideBadge ? 1 : 0);
  const latest = tr('↓ 最新', '↓ Latest');
  const progress = scrollPercent === undefined ? '' : `${scrollPercent}% ${latest}`;
  const latestLabel =
    !showLatest || remaining < 2
      ? ''
      : remaining < widthOf(latest) + 1
        ? '↓'
        : progress && remaining >= widthOf(progress) + 1
          ? progress
          : latest;
  const rightStatusWidth =
    (subagentBadge ? widthOf(subagentBadge) + 1 : 0) +
    (queueBadge ? widthOf(queueBadge) + 1 : 0) +
    (reviewBadge ? widthOf(reviewBadge) + 1 : 0) +
    (sideBadge ? widthOf(sideBadge) + 1 : 0) +
    (latestLabel ? widthOf(latestLabel) + 1 : 0) +
    (showStop ? widthOf(stop) + 1 : 0);
  const statusWidth = Math.max(1, width - 4 - rightStatusWidth);
  const details = tr('会话详情', 'Session details');
  const showDetails =
    onInspect && !toast && !statusText && !idleHints && !showStop && statusWidth >= widthOf(details);
  const label = statusText || idleHints?.find((hint) => widthOf(hint) <= statusWidth) || '';
  return (
    <Row width={width} padding={2}>
      <Between
        left={
          toast && statusWidth >= 12 ? (
            <Toast feedback={toast} width={statusWidth} onQuote={onInsertQuote} theme={theme} />
          ) : statusIsLiveActivity ? (
            <ActivityLine
              text={activity}
              width={statusWidth}
              theme={theme}
              tone={statusTone}
              startedAt={startedAt}
              streamChars={streamChars}
              showRate={showRate}
              animating={animating}
            />
          ) : showDetails ? (
            <Action
              label={details}
              padding={0}
              ariaLabel={details}
              tone={color.sessionInfo}
              onPress={onInspect}
            />
          ) : (
            <Cut text={label} width={statusWidth} tone={statusTone} />
          )
        }
        right={
          <Box columnGap={1}>
            {subagentBadge && (
              <Action
                label={subagentBadge}
                padding={0}
                tone={color.codeKeyword}
                onPress={onSubagents}
                ariaLabel={tr('打开子代理面板', 'Open agents')}
              />
            )}
            {queueBadge && <Action label={queueBadge} padding={0} tone={color.brand} onPress={onQueue} />}
            {reviewBadge && onReview && (
              <Action label={reviewBadge} padding={0} tone={color.brand} onPress={onReview} />
            )}
            {sideBadge && onSide && (
              <Action
                label={sideBadge}
                ariaLabel={tr('追问中', 'Asking')}
                padding={0}
                tone={color.brand}
                onPress={onSide}
              />
            )}
            {latestLabel && (
              <Action
                label={latestLabel}
                padding={0}
                onPress={onLatest}
                tone={color.accent}
                ariaLabel={tr('滚动到底部', 'Jump to latest')}
              />
            )}
            {showStop && (
              <Action
                label={stop}
                ariaLabel={tr('停止生成', 'Stop')}
                padding={0}
                onPress={onStop}
                tone={color.secondary}
              />
            )}
          </Box>
        }
      />
    </Row>
  );
});

export const FooterBar = memo(function FooterBar({
  width,
  cwd,
  branch,
  git,
  ctxGauge,
  hasWorkspace,
  mode,
  cost,
  onSessions,
  onBranch,
  onProject,
  onContext,
  onActions,
  onPeerSettings,
}: {
  width: number;
  cwd: string;
  mode: UiSettings['statusLine'];
  cost?: number;
  branch?: Snapshot['branch'];
  git?: Snapshot['git'];
  ctxGauge?: ReturnType<typeof contextGauge>;
  hasWorkspace: boolean;
  theme: typeof color;
  onSessions: () => void;
  onBranch: () => void;
  onProject: () => void;
  onContext: () => void;
  onActions: () => void;
  onPeerSettings?: () => void;
}) {
  const [stats, setStats] = useState<{cwd: string; value?: string}>();
  useEffect(() => {
    if (mode !== 'detailed' || !git?.dirty) {
      setStats(undefined);
      return;
    }
    let current = true;
    void gitLineStats(cwd).then((value) => {
      if (current) setStats({cwd, value});
    });
    return () => {
      current = false;
    };
  }, [cwd, git, mode]);
  const {usage, extra, badge, workspaceWidth} = footerMetrics(
    width,
    ctxGauge,
    mode,
    git,
    cost,
    git?.dirty && stats?.cwd === cwd ? stats.value : undefined,
    Boolean(onPeerSettings),
  );
  return (
    <Row width={width}>
      <Between
        left={
          <Box>
            <Action
              label={sessionButton}
              padding={0}
              ariaLabel={tr('会话中心', 'Session hub')}
              onPress={onSessions}
              tone={color.muted}
            />
            <WorkspaceLabel
              width={workspaceWidth}
              cwd={mode === 'default' ? cwd : basename(cwd) || '/'}
              branch={branch}
              git={git}
              onBranch={onBranch}
              onProject={hasWorkspace ? onProject : undefined}
            />
          </Box>
        }
        right={
          <Box columnGap={1}>
            {onPeerSettings && (
              <Action
                label={badge}
                ariaLabel={tr('自动接收已开启，打开协作设置', 'Auto-accept on. Open peer settings')}
                padding={0}
                tone={color.warning}
                onPress={onPeerSettings}
              />
            )}
            {extra && <Text color={color.muted}>{extra}</Text>}
            {usage && ctxGauge && (
              <Action
                label={usage}
                ariaLabel={'Context window · ' + ctxGauge.label + ' used'}
                padding={0}
                tone={ctxGauge.tone}
                onPress={onContext}
              />
            )}
            <Action
              label={menuButton}
              padding={0}
              ariaLabel={tr('会话操作与快捷键', 'Actions and shortcuts')}
              onPress={onActions}
              tone={color.muted}
            />
          </Box>
        }
      />
    </Row>
  );
});
