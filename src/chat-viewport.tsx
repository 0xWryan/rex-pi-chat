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
import {lineSelection, type Range} from './selection.js';
import type {Session} from './sessions.js';
import type {UiSettings} from './settings.js';
import {ActivityLine} from './spinner.js';
import {cellWindow, cleanText, oneLine, widthOf} from './text.js';
import type {Item} from './transcript.js';
import {createDiffClassifier} from './turn-changes.js';
import {Action, Between, type ChatRow, color, contextGauge, Cut, type Feedback, Row, Toast, TranscriptRow} from './views.js';

export type RowAction = 'copy' | 'fork' | 'info' | 'press';
type HighlightSlice = ReturnType<typeof lineSelection>;
type OverlayRect = {x: number; y: number; width: number; height: number};

export type ListenStatus = 'online' | 'auto' | 'disabled' | 'failed';

function sameHighlight(a: HighlightSlice, b: HighlightSlice): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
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

const ChatLine = memo(function ChatLine({row, width, theme, done, focused, highlight, onAction, onModel}: {
  row: ChatRow; width: number; theme: typeof color; done?: IconName; focused?: boolean;
  highlight: HighlightSlice;
  onAction: (row: ChatRow, action: RowAction, x?: number) => void;
  onModel?: () => void;
}) {
  const pressable = Boolean(row.tool || (row.supervisor && !row.supervisor.resolved) || row.turnFiles || rowHasLink(row));
  const handlePress = useCallback(({x}: Point) => onAction(row, 'press', x), [onAction, row]);
  const handleCopy = useCallback(() => onAction(row, 'copy'), [onAction, row]);
  const handleFork = useCallback(() => onAction(row, 'fork'), [onAction, row]);
  const handleInfo = useCallback(() => onAction(row, 'info'), [onAction, row]);
  // TranscriptRow already bounds its text and interactive controls. Avoid
  // applying a second clipping region for every visible terminal line.
  return <Box width={width} height={1} flexShrink={0} paddingX={2}>
    <TranscriptRow width={width - 4} row={row} theme={theme} done={done} focused={focused} highlight={highlight}
      onPress={pressable ? handlePress : undefined}
      onCopy={handleCopy} onFork={handleFork} onInfo={handleInfo} onModel={onModel}/>
  </Box>;
}, (prev, next) =>
  prev.row === next.row
  && prev.width === next.width
  && prev.theme === next.theme
  && prev.done === next.done
  && prev.focused === next.focused
  && prev.onAction === next.onAction
  && prev.onModel === next.onModel
  && sameHighlight(prev.highlight, next.highlight));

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
      if (content[i]?.anchor !== undefined) { anchor = content[i]!.anchor; break; }
    }
  }
  if (anchor === undefined) return undefined;
  let userAnchor = -1;
  for (let i = Math.min(anchor, items.length - 1); i >= 0; i--) {
    if (items[i]?.kind === 'user') { userAnchor = i; break; }
  }
  if (userAnchor < 0) return undefined;
  const userItem = items[userAnchor];
  if (!userItem || userItem.kind !== 'user') return undefined;
  const userStart = content.findIndex(r => r.anchor === userAnchor && r.bubble);
  if (userStart < 0) return undefined;
  let userEnd = userStart;
  while (userEnd + 1 < content.length && content[userEnd + 1]?.anchor === userAnchor && content[userEnd + 1]?.bubble) {
    userEnd++;
  }
  if (userEnd >= top) return undefined;
  const text = oneLine(userItem.text);
  return text ? {text, rowIndex: userStart, anchor: userAnchor} : undefined;
}

export const ChatViewport = memo(function ChatViewport({
  width, chatY, chatRows: visibleRows, laneLeft, content, top, items, check, selectionSpan,
  focusedTool, ready, theme, showWelcome, setupHint, listenStatus, hasModal, overlayRect,
  onAction, onJumpRow, onModel, onResume, onCollab, onTools, onChangelog, onQuit, project, recent, onSelect, onWorktree,
}: {
  width: number; chatY: number; chatRows: number; laneLeft: number;
  content: ChatRow[]; top: number; items: Item[];
  check?: {id: string; action: IconName};
  selectionSpan?: Range;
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
  recent: Session[];
  onSelect: (session: Session) => void;
  onWorktree?: () => void;
  onResume: () => void;
  onCollab: () => void;
  onTools: () => void;
  onChangelog: () => void;
  onQuit: () => void;
}) {
  if (showWelcome) {
    return <Welcome project={project} recent={recent} onSelect={onSelect} onWorktree={onWorktree} width={width} height={visibleRows}
      setupHint={setupHint} listenStatus={listenStatus} theme={theme} onResume={onResume} onCollab={onCollab} onTools={onTools} onChangelog={onChangelog} onQuit={onQuit}/>;
  }
  const sticky = !hasModal && !selectionSpan ? stickyPromptFor(content, items, top, visibleRows) : undefined;
  const rows: ReactNode[] = [];
  for (let slot = 0; slot < visibleRows; slot++) {
    const y = chatY + slot;
    const index = top + slot;
    const row = content[index];
    const masked = overlayRect && y >= overlayRect.y - 1 && y <= overlayRect.y + overlayRect.height;
    if (slot === 0 && sticky && !masked) {
      const inner = Math.max(4, width - 4);
      rows.push(<Box key="slot:0" width={width} height={1} flexShrink={0} paddingX={2}>
        <HitBox width={inner} height={1} backgroundColor={color.surface}
          onPress={onJumpRow ? () => onJumpRow(sticky.rowIndex) : undefined}
          aria-role="button" aria-label={tr('回到本轮提问', 'Jump to prompt')}>
          <Text color={color.brand}>{' ❯ '}</Text>
          <Box flexGrow={1} overflow="hidden">
            <Cut text={sticky.text} width={Math.max(1, inner - 6)} tone={color.secondary}/>
          </Box>
          <Text color={color.faint}>{' ↑ '}</Text>
        </HitBox>
      </Box>);
      continue;
    }
    if (hasModal || masked) {
      const text = row && !row.copy && !row.skipSelection
        ? (row.bubble ? '    ' : row.codeLine !== undefined ? ' ' : row.marker ? '   ' : '') + cleanText(row.text) : '';
      const leftWidth = masked ? Math.max(0, overlayRect.x - laneLeft - 4) : width - 4;
      const rightStart = masked ? overlayRect.x - laneLeft + overlayRect.width : width - 4;
      rows.push(<Row key={'slot:' + slot} width={width} padding={2}>
        <Box width={leftWidth}><Text color={color.backdrop}>{cellWindow(text, 0, leftWidth)}</Text></Box>
        {rightStart < width - 4 && <Box marginLeft={rightStart - leftWidth}>
          <Text color={color.backdrop}>{cellWindow(text, rightStart, width - 4 - rightStart)}</Text>
        </Box>}
      </Row>);
      continue;
    }
    if (row?.picture && row.pictureRows && row.pictureOffset !== undefined) {
      let height = 1;
      while (height < row.pictureRows - row.pictureOffset && slot + height < visibleRows) {
        if (overlayRect && y + height >= overlayRect.y - 1 && y + height <= overlayRect.y + overlayRect.height) break;
        height++;
      }
      rows.push(<Box key={'slot:' + slot} height={height} width={width} paddingLeft={4} flexShrink={0}>
        <PictureTile picture={row.picture} offset={row.pictureOffset} rows={row.pictureRows}
          width={Math.min(width - 8, 48)} height={height} onPress={() => onAction(row, 'press')}/>
      </Box>);
      slot += height - 1;
      continue;
    }
    rows.push(row
      ? <ChatLine key={'slot:' + slot} width={width} row={row} theme={theme}
        done={check && check.id === (row.code?.id ?? items[row.anchor ?? -1]?.id) ? check.action : undefined}
        focused={Boolean(focusedTool && row.tool === focusedTool)}
        highlight={lineSelection(row, index, width - 4, selectionSpan, content)}
        onAction={onAction} onModel={row.errorAction && ready ? onModel : undefined}/>
      : <Row key={'slot:' + slot} width={width} padding={2}/>);
  }
  return <>{rows}</>;
}, (prev, next) => {
  if (
    prev.width !== next.width
    || prev.chatY !== next.chatY
    || prev.chatRows !== next.chatRows
    || prev.laneLeft !== next.laneLeft
    || prev.top !== next.top
    || prev.check !== next.check
    || prev.selectionSpan !== next.selectionSpan
    || prev.focusedTool !== next.focusedTool
    || prev.ready !== next.ready
    || prev.theme !== next.theme
    || prev.showWelcome !== next.showWelcome
    || prev.hasModal !== next.hasModal
    || prev.overlayRect !== next.overlayRect
    || prev.onAction !== next.onAction
    || prev.onJumpRow !== next.onJumpRow
    || prev.onModel !== next.onModel
  ) return false;
  if (next.showWelcome) {
    return prev.project === next.project
      && prev.setupHint === next.setupHint
      && prev.listenStatus === next.listenStatus
      && prev.recent === next.recent
      && prev.onSelect === next.onSelect
      && prev.onWorktree === next.onWorktree
      && prev.onResume === next.onResume && prev.onTools === next.onTools && prev.onCollab === next.onCollab
      && prev.onChangelog === next.onChangelog
      && prev.onQuit === next.onQuit;
  }
  if (prev.content === next.content && (!next.check || prev.items === next.items)) return true;
  for (let slot = 0; slot < next.chatRows; slot++) {
    const idx = next.top + slot;
    const row = next.content[idx];
    if (prev.content[idx] !== row) return false;
    if (next.check && row && row.anchor !== undefined && prev.items[row.anchor]?.id !== next.items[row.anchor]?.id) {
      return false;
    }
  }
  return true;
});

export function diffChoices(lines: string[]): Choice[] {
  const classify = createDiffClassifier();
  return lines.map(line => {
    const kind = classify(line);
    return {
      label: cleanText(line),
      tone: kind === 'add' ? 'success' : kind === 'remove' ? 'error' : /^(?:@@|diff --|index )/.test(line) ? 'muted' : 'text',
      bg: kind === 'add' ? 'diffAddBg' : kind === 'remove' ? 'diffDelBg' : undefined,
    };
  });
}

export function footerMetrics(width: number, ctxGauge: ReturnType<typeof contextGauge>, mode: UiSettings['statusLine'], git?: Snapshot['git'], cost?: number, stats?: string, auto = false) {
  const badge = auto ? width < 48 ? 'P:auto' : 'Peer:auto' : '';
  if (badge) width -= widthOf(badge) + 1;
  const usage = ctxGauge && (mode !== 'minimal' && width >= 54 && ctxGauge.tokens ? ctxGauge.tokens : ctxGauge.icon + ' ' + ctxGauge.label);
  const room = width - 8 - (usage ? widthOf(usage) + 3 : 0);
  const details = mode === 'detailed' ? [
    stats ?? (git?.dirty ? [git.staged && tr('已暂存 ', 'Staged ') + git.staged, git.modified && tr('修改 ', 'Modified ') + git.modified, git.untracked && tr('新增 ', 'New ') + git.untracked].filter(Boolean).join(' ') : ''),
    cost != null && Number.isFinite(cost) ? '$' + cost.toFixed(2) : '',
  ].filter(Boolean) : [];
  while (details.length && widthOf(details.join(' · ')) + 20 > room) details.shift();
  const extra = details.join(' · ');
  return {usage, extra, badge, workspaceWidth: room - (extra ? widthOf(extra) + 2 : 0)};
}

export const StatusBar = memo(function StatusBar({
  width, hidden, find, findRow, matchCount, matchIndex,
  toast, statusIsLiveActivity, activity, startedAt, streamChars, showRate, animating,
  statusText, idleHints, statusTone, subagentBadge, queueBadge, showLatest, scrollPercent, showStop,
  onCloseFind, onInsertQuote, onSubagents, onQueue, onLatest, onStop, theme,
}: {
  width: number; hidden: boolean;
  find: boolean; findRow?: string; matchCount: number; matchIndex: number;
  toast?: Feedback;
  statusIsLiveActivity: boolean; activity: string; startedAt?: number; streamChars?: number; showRate?: boolean; animating: boolean;
  statusText: string; idleHints?: readonly string[]; statusTone: string;
  subagentBadge: string; queueBadge: string; showLatest: boolean; scrollPercent?: number; showStop: boolean;
  theme: typeof color;
  onCloseFind: () => void;
  onInsertQuote: (text: string) => void;
  onSubagents: () => void;
  onQueue: () => void;
  onLatest: () => void;
  onStop: () => void;
}) {
  if (hidden) return <Row width={width} padding={2}/>;
  if (find) {
    return <Row width={width} padding={2}>
      <Between left={<Text color={color.text}>⌕ {findRow || tr('查找会话内容', 'Search session')}</Text>}
        right={<Box><Text color={color.muted}>{matchCount ? (matchIndex % matchCount + 1) + '/' + matchCount : '0/0'}</Text>
          <Action label="×" ariaLabel={tr('关闭查找', 'Close search')} onPress={onCloseFind}/></Box>}/>
    </Row>;
  }
  const stop = width < 42 ? 'Esc' : tr('Esc 停止', 'Esc Stop');
  const reserve = (showStop ? widthOf(stop) + 1 : 0) + 16;
  if (widthOf(subagentBadge + queueBadge) + reserve + 2 > width) subagentBadge = '';
  const remaining = width - reserve - widthOf(subagentBadge + queueBadge) - 2;
  const latest = tr('↓ 最新', '↓ Latest');
  const progress = scrollPercent === undefined ? '' : `${scrollPercent}% ${latest}`;
  const latestLabel = !showLatest || remaining < 2 ? '' : remaining < widthOf(latest) + 1 ? '↓'
    : progress && remaining >= widthOf(progress) + 1 ? progress : latest;
  const rightStatusWidth = (subagentBadge ? widthOf(subagentBadge) + 1 : 0)
    + (queueBadge ? widthOf(queueBadge) + 1 : 0) + (latestLabel ? widthOf(latestLabel) + 1 : 0) + (showStop ? widthOf(stop) + 1 : 0);
  const statusWidth = Math.max(1, width - 4 - rightStatusWidth);
  const label = statusText || idleHints?.find(hint => widthOf(hint) <= statusWidth) || '';
  return <Row width={width} padding={2}>
    <Between
      left={toast && statusWidth >= 12 ? <Toast feedback={toast} width={statusWidth} onQuote={onInsertQuote} theme={theme}/>
        : statusIsLiveActivity
        ? <ActivityLine text={activity} width={statusWidth} theme={theme} tone={statusTone} startedAt={startedAt} streamChars={streamChars} showRate={showRate} animating={animating}/>
        : <Cut text={label} width={statusWidth} tone={statusTone}/>}
      right={<Box columnGap={1}>
        {subagentBadge && <Action label={subagentBadge} padding={0} tone={color.codeKeyword} onPress={onSubagents} ariaLabel={tr('打开子代理面板', 'Open agents')}/>}
        {queueBadge && <Action label={queueBadge} padding={0} tone={color.brand} onPress={onQueue}/>}
        {latestLabel && <Action label={latestLabel} padding={0} onPress={onLatest} tone={color.accent} ariaLabel={tr('滚动到底部', 'Jump to latest')}/>}
        {showStop && <Action label={stop} ariaLabel={tr('停止生成', 'Stop')} padding={0} onPress={onStop} tone={color.secondary}/>}
      </Box>}/>
  </Row>;
});

export const FooterBar = memo(function FooterBar({
  width, sidebarOpen, cwd, branch, git, ctxGauge, hasWorkspace, mode, cost,
  onToggleSidebar, onBranch, onProject, onContext, onActions, onPeerSettings,
}: {
  width: number; sidebarOpen: boolean; cwd: string; mode: UiSettings['statusLine']; cost?: number;
  branch?: Snapshot['branch']; git?: Snapshot['git'];
  ctxGauge?: ReturnType<typeof contextGauge>;
  hasWorkspace: boolean;
  theme: typeof color;
  onToggleSidebar: () => void;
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
    void gitLineStats(cwd).then(value => { if (current) setStats({cwd, value}); });
    return () => { current = false; };
  }, [cwd, git, mode]);
  const {usage, extra, badge, workspaceWidth} = footerMetrics(width, ctxGauge, mode, git, cost, git?.dirty && stats?.cwd === cwd ? stats.value : undefined, Boolean(onPeerSettings));
  const sidebarIcon = sidebarOpen ? '«' : '»';
  return <Row width={width}>
    <Between
      left={<Box>
        <Action label={sidebarIcon + '  '} padding={0} ariaLabel={sidebarOpen ? tr('收起会话', 'Hide sessions') : tr('打开会话', 'Sessions')}
          onPress={onToggleSidebar} tone={color.secondary}/>
        <WorkspaceLabel width={workspaceWidth} cwd={mode === 'default' ? cwd : basename(cwd) || '/'}
          branch={branch} git={git} onBranch={onBranch} onProject={hasWorkspace ? onProject : undefined}/>
      </Box>}
      right={<Box columnGap={1}>
        {onPeerSettings && <Action label={badge} ariaLabel={tr('自动接收已开启，打开协作设置', 'Auto-accept on. Open peer settings')} padding={0} tone={color.warning} onPress={onPeerSettings}/>}
        {extra && <Text color={color.muted}>{extra}</Text>}
        {usage && ctxGauge && <Action label={usage} ariaLabel={'Context window · ' + ctxGauge.label + ' used'} padding={0}
          tone={ctxGauge.tone} onPress={onContext}/>}
        <Action label="  ···" padding={0} ariaLabel={tr('会话操作与快捷键', 'Actions and shortcuts')} onPress={onActions} tone={color.muted}/>
      </Box>}/>
  </Row>;
});
