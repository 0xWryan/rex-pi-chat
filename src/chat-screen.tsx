import {type PeerListener} from './peer-listener.js';
import {tr} from './locale.js';
import {Box, Text} from 'ink';
import {useMemo, useRef} from 'react';
import {tools as attachmentTools, type Picture} from './attachments.js';
import {editorView, type Draft} from './editor.js';
import {PictureStrip, PictureViewer} from './pictures.js';
import {IconOverlay, type IconName} from './icons.js';
import {
  Composer,
  DialogPanel,
  ExtensionWidgets,
  type measurePanel,
  TodoDock,
  slashBounds,
  SlashPopup,
  type ChoicePanel,
} from './panels.js';
import {Pointer, PointerContext, type Point} from './pointer.js';
import {type Session} from './sessions.js';
import {type UiSettings} from './settings.js';
import {SubagentPanel} from './subagent-panel.js';
import {type useSubagentPanel} from './use-subagent-panel.js';
import {agentStatusLabels} from './subagent-presentation.js';
import {isOrchestratedPanelRun, runCounts, type SubagentAgent} from './subagents.js';
import {hasSelectedModel, modelName, thinkingName} from './text.js';
import {type ChatRow, color, contextGauge, type Feedback, Row} from './views.js';
import {
  ChatViewport,
  FooterBar,
  PromptNavigation,
  StatusBar,
  footerWidth,
  type RowAction,
} from './chat-viewport.js';
import {type ActionContext} from './action-context.js';
import {type useTerminalInput} from './use-terminal-input.js';

const GUIDE_TOOLS = [
  tr('↑↓ 选择 · Enter 查看 · Esc 返回', '↑↓ Select · Enter View · Esc Back'),
  tr('Enter 查看 · Esc 返回', 'Enter View · Esc Back'),
] as const;
const GUIDE_LATEST = [tr('Ctrl+End 回到最新', 'Ctrl+End Latest'), 'Ctrl+End'] as const;

type ScreenActions = {
  onRowAction: (row: ChatRow, action: RowAction, x?: number) => void;
  onJumpRow: (rowIndex: number) => void;
  onOutline: () => void;
  insertQuote: (text: string) => void;
  onEdit: (pt: Point) => void;
  onStash: () => void;
  onBranch: () => void;
  onModel: () => void;
  onThinking: () => void;
  onManage: () => void;
  onSelectPicture: (picture: Picture) => void;
  onContext: () => void;
  onStop: () => void;
  onSubagents: () => void;
  onFocusSubagents: () => void;
  onCloseSubagents: () => void;
  onSelectSubagentPhase: (index: number) => void;
  onSelectSubagentAgent: (index: number) => void;
  onInspectSubagent: (agent: SubagentAgent) => void;
  onPrevSubagentRun: () => void;
  onNextSubagentRun: () => void;
  onToggleTodos: () => void;
  onResumePlan?: () => void;
  onCloseFind: () => void;
  onStepFind: (delta: number) => void;
  onQueue: () => void;
  reviewRunning?: boolean;
  reviewProgress?: string;
  onReview?: () => void;
  sideRunning?: boolean;
  onSide?: () => void;
  onLatest: () => void;
  onSearchSessions: () => void;
  onProject: () => void;
  onPeerSettings: () => void;
  onActions: () => void;
  onNew: () => void;
  onMore: (s: Session) => void;
  onChooseSlash: (index: number) => void;
  onChooseMention: (index: number) => void;
  onCloseMenu: () => void;
  onChooseMenu: (index: number) => void;
  onNavigateMenu: (index: number) => void;
  onSessionTab: (index: number) => void;
  onSearchClick: (pt: Point) => void;
  onFieldClick: (pt: Point) => void;
};

type ScreenProps = {
  context: Pick<
    ActionContext,
    | 'chat'
    | 'state'
    | 'items'
    | 'sessionEditor'
    | 'dialog'
    | 'queue'
    | 'viewport'
    | 'completions'
    | 'workspace'
  >;
  agentPanel: ReturnType<typeof useSubagentPanel>;
  runCount: number;
  pendingSupervisorRunIds: ReadonlySet<string>;
  terminalInput: ReturnType<typeof useTerminalInput>;
  uiSettings: UiSettings;
  palette: typeof color;
  pointer: Pointer;
  listenStatus: ReturnType<PeerListener['snapshot']>['status'];
  peerInvalid?: boolean;
  focus: 'draft' | 'tools' | 'subagents';
  toolFocus?: string;
  feedback?: Feedback;
  preview?: Picture;
  previewError?: string;
  expandedReply?: ChatRow['reply'];
  check?: {id: string; action: IconName};
  planMode: boolean;
  todoExpanded: boolean;
  nativeSelect: boolean;
  find?: Draft;
  matchIndex: number;
  project: string;
  ctxGauge: ReturnType<typeof contextGauge>;
  modal?: ReturnType<typeof measurePanel>;
  panel?: ChoicePanel;
  safeSelection: number;
  panelFieldView?: ReturnType<typeof editorView>;
  panelSearchView?: ReturnType<typeof editorView>;
  callbacks: ScreenActions;
};

export function ChatScreen(props: ScreenProps) {
  const {
    context,
    agentPanel,
    runCount,
    pendingSupervisorRunIds,
    terminalInput,
    uiSettings,
    palette,
    pointer,
    listenStatus,
    peerInvalid,
    focus,
    toolFocus,
    feedback,
    preview,
    previewError,
    expandedReply,
    check,
    planMode,
    todoExpanded,
    nativeSelect,
    find,
    matchIndex,
    project,
    ctxGauge,
    modal,
    panel,
    safeSelection,
    panelFieldView,
    panelSearchView,
    callbacks,
  } = props;
  const {chat, state, items, sessionEditor, dialog, queue, viewport, completions, workspace} = context;
  const {highlight, modalHighlight} = terminalInput;
  const {actionFocus} = dialog;
  const {value, files, startupSend} = sessionEditor;
  const {localQueue, paused} = queue;
  const {
    columns,
    height,
    layout,
    editor,
    filenames,
    pictures,
    aboveWidgets,
    turnTodos,
    liveStreamChars,
    hasRunningTool,
    previewRows,
    showWidgetDock,
    showTodoDock,
    subagentDockHeight,
    small,
    content,
    findView,
    matches,
    currentMatch,
    bottom,
    top,
  } = viewport;
  const {subagentCol, subagentPhaseIdx, subagentAgentIdx, activeSubagentRunIndex, activeSubagentRun} =
    agentPanel;
  const {slashOpen, slashMatches, safeSlashSelection, mentionOpen, mentionItems, safeMentionSelection} =
    completions;
  const ready = state.phase === 'ready';
  const busy = state.phase === 'working' || state.phase === 'stopping';
  const animating = busy || state.phase === 'connecting' || state.phase === 'switching';
  const activeModel = state.state?.model;
  const model = modelName(activeModel);
  const thinking = thinkingName(state.state?.thinkingLevel);
  // Keep handler identities stable across streaming updates.
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const ui = useMemo(
    () => ({
      onRowAction: (row: ChatRow, action: RowAction, x?: number) =>
        callbacksRef.current.onRowAction(row, action, x),
      onJumpRow: (rowIndex: number) => callbacksRef.current.onJumpRow(rowIndex),
      insertQuote: (text: string) => callbacksRef.current.insertQuote(text),
      onEdit: (pt: Point) => callbacksRef.current.onEdit(pt),
      onStash: () => callbacksRef.current.onStash(),
      onBranch: () => callbacksRef.current.onBranch(),
      onModel: () => callbacksRef.current.onModel(),
      onThinking: () => callbacksRef.current.onThinking(),
      onManage: () => callbacksRef.current.onManage(),
      onSelectPicture: (picture: Picture) => callbacksRef.current.onSelectPicture(picture),
      onContext: () => callbacksRef.current.onContext(),
      onStop: () => callbacksRef.current.onStop(),
      onSubagents: () => callbacksRef.current.onSubagents(),
      onFocusSubagents: () => callbacksRef.current.onFocusSubagents(),
      onCloseSubagents: () => callbacksRef.current.onCloseSubagents(),
      onSelectSubagentPhase: (index: number) => callbacksRef.current.onSelectSubagentPhase(index),
      onSelectSubagentAgent: (index: number) => callbacksRef.current.onSelectSubagentAgent(index),
      onInspectSubagent: (agent: SubagentAgent) => callbacksRef.current.onInspectSubagent(agent),
      onPrevSubagentRun: () => callbacksRef.current.onPrevSubagentRun(),
      onNextSubagentRun: () => callbacksRef.current.onNextSubagentRun(),
      onToggleTodos: () => callbacksRef.current.onToggleTodos(),
      onResumePlan: () => callbacksRef.current.onResumePlan?.(),
      onStepFind: (delta: number) => callbacksRef.current.onStepFind(delta),
      onCloseFind: () => callbacksRef.current.onCloseFind(),
      onQueue: () => callbacksRef.current.onQueue(),
      onReview: () => callbacksRef.current.onReview?.(),
      onSide: () => callbacksRef.current.onSide?.(),
      onLatest: () => callbacksRef.current.onLatest(),
      onSearchSessions: () => callbacksRef.current.onSearchSessions(),
      onProject: () => callbacksRef.current.onProject(),
      onPeerSettings: () => callbacksRef.current.onPeerSettings(),
      onActions: () => callbacksRef.current.onActions(),
      onNew: () => callbacksRef.current.onNew(),
      onMore: (s: Session) => callbacksRef.current.onMore(s),
      onChooseSlash: (index: number) => callbacksRef.current.onChooseSlash(index),
      onChooseMention: (index: number) => callbacksRef.current.onChooseMention(index),
      onCloseMenu: () => callbacksRef.current.onCloseMenu(),
      onChooseMenu: (index: number) => callbacksRef.current.onChooseMenu(index),
      onNavigateMenu: (index: number) => callbacksRef.current.onNavigateMenu(index),
      onSessionTab: (index: number) => callbacksRef.current.onSessionTab(index),
      onSearchClick: (pt: Point) => callbacksRef.current.onSearchClick(pt),
      onFieldClick: (pt: Point) => callbacksRef.current.onFieldClick(pt),
    }),
    [],
  );

  const rawOverlay =
    modal ??
    (slashOpen
      ? slashBounds(layout, slashMatches.length)
      : mentionOpen
        ? slashBounds(layout, mentionItems.length)
        : undefined);
  const {x: overlayX, y: overlayY, width: overlayWidth, height: overlayHeight} = rawOverlay ?? {};
  const overlayRect = useMemo(
    () =>
      overlayX === undefined ||
      overlayY === undefined ||
      overlayWidth === undefined ||
      overlayHeight === undefined
        ? undefined
        : {x: overlayX, y: overlayY, width: overlayWidth, height: overlayHeight},
    [overlayX, overlayY, overlayWidth, overlayHeight],
  );

  if (small)
    return (
      <Text color={color.secondary}>{tr('请放大窗格 · Ctrl+Q 退出', 'Enlarge pane · Ctrl+Q Quit')}</Text>
    );

  if (preview)
    return (
      <PictureViewer
        picture={preview}
        width={columns}
        height={height}
        canOpen={Boolean(attachmentTools.preview)}
        error={previewError}
      />
    );

  const w = layout.lane;
  const toast = feedback?.kind !== 'input' ? feedback : undefined;
  const switching = state.phase === 'switching';
  const offline = state.phase === 'offline';
  const inputWarning = feedback?.kind === 'input' ? feedback.text : '';
  const statusIsLiveActivity = Boolean(animating && !nativeSelect && !inputWarning && state.activity);
  const statusText = offline
    ? tr('Pi 已断开 · Ctrl+R 重试 · Ctrl+Q 退出', 'Pi disconnected · Ctrl+R Retry · Ctrl+Q Quit')
    : nativeSelect
      ? tr('原生选择模式 · Ctrl+Y 恢复鼠标操作', 'Native selection · Ctrl+Y to restore mouse')
      : inputWarning || (ready ? state.activity : '');
  const statusTone = offline ? color.error : inputWarning ? color.warning : color.muted;
  const queueCount = state.queuedCount + localQueue.length;
  const queueBadge = queueCount ? (paused ? 'Ⅱ ' : '') + tr('队列 ', 'Queue ') + queueCount : '';
  const subagentBadge = (() => {
    if (subagentDockHeight > 0 || !activeSubagentRun) return '';
    if (!isOrchestratedPanelRun(activeSubagentRun) && activeSubagentRun.status !== 'running') return '';
    const counts = runCounts(activeSubagentRun);
    if (!counts.total || counts.unreported || activeSubagentRun.status === 'paused') {
      return (
        tr('子代理 ', 'Agents ') +
        agentStatusLabels[activeSubagentRun.status] +
        (counts.unreported && activeSubagentRun.status !== 'unreported'
          ? ' · ' + counts.unreported + ' ' + agentStatusLabels.unreported
          : '')
      );
    }
    const finished = counts.done + counts.failed + counts.stopped;
    return (
      tr(`子代理 ${finished}/${counts.total}`, `Agents ${finished}/${counts.total}`) +
      (counts.delivered ? tr(` · ${counts.delivered} 已投递`, ` · ${counts.delivered} delivered`) : '')
    );
  })();
  const showStop = busy && state.phase !== 'stopping';
  const showLatest = top < bottom && (!showStop || !queueBadge || w >= 40);

  const idleHints =
    ready && !modal
      ? focus === 'tools'
        ? GUIDE_TOOLS
        : showLatest && !value.text
          ? GUIDE_LATEST
          : undefined
      : undefined;

  // Keep a clear gutter around dialogs. Never paint message styles or graphics under them.
  const dialogBottom = modal ? modal.y + modal.height : 0;
  const hideDock = Boolean(modal && dialogBottom > layout.dockY);
  const hideComposer = dialogBottom > layout.formY;
  const showWelcome =
    layout.chatRows >= 4 &&
    !items.length &&
    !state.forkOrigin &&
    !value.text &&
    !files.length &&
    !panel &&
    !slashOpen &&
    !mentionOpen &&
    !find &&
    !busy &&
    !switching;
  const scrollPercent = showLatest && bottom > 0 ? Math.round((top / bottom) * 100) : undefined;
  const bottomPad = height - 1 - layout.footerY;

  const focusedTool = focus === 'tools' ? toolFocus : undefined;

  return (
    <PointerContext.Provider value={pointer}>
      <Box width={columns} height={height}>
        <IconOverlay.Provider value={overlayRect}>
          <Box width={w} height={height} marginLeft={layout.laneLeft} flexDirection="column">
            {layout.chatY > 0 && <Row width={w} />}
            <ChatViewport
              width={w}
              chatY={layout.chatY}
              chatRows={layout.chatRows}
              laneLeft={layout.laneLeft}
              content={content}
              top={top}
              items={items}
              check={check}
              expandedReply={expandedReply}
              selectionSpan={highlight}
              matches={matches.length ? matches : undefined}
              currentMatch={currentMatch}
              focusedTool={focusedTool}
              ready={ready}
              theme={palette}
              showWelcome={showWelcome}
              hasModal={Boolean(modal)}
              overlayRect={overlayRect}
              setupHint={ready && !hasSelectedModel(activeModel)}
              listenStatus={listenStatus}
              peerInvalid={peerInvalid}
              onAction={ui.onRowAction}
              onJumpRow={ui.onJumpRow}
              onModel={ui.onModel}
              commandHint={!uiSettings.controls || uiSettings.controls[0] === 'commands'}
              onResume={ui.onSearchSessions}
              project={project}
            />
            {layout.dockHeight > 0 &&
              (hideDock ? (
                <Box width={w} height={layout.dockHeight} flexShrink={0} />
              ) : (
                <Box width={w} height={layout.dockHeight} flexDirection="column" flexShrink={0}>
                  {subagentDockHeight > 0 && activeSubagentRun && (
                    <SubagentPanel
                      run={activeSubagentRun}
                      runIndex={activeSubagentRunIndex}
                      runCount={runCount}
                      width={w}
                      maxHeight={subagentDockHeight}
                      focused={focus === 'subagents' && !panel}
                      column={subagentCol}
                      selectedPhase={subagentPhaseIdx}
                      selectedAgent={subagentAgentIdx}
                      busy={busy}
                      pendingSupervisorRunIds={pendingSupervisorRunIds}
                      theme={palette}
                      onFocus={ui.onFocusSubagents}
                      onClose={ui.onCloseSubagents}
                      onSelectPhase={ui.onSelectSubagentPhase}
                      onSelectAgent={ui.onSelectSubagentAgent}
                      onInspectAgent={ui.onInspectSubagent}
                      onPrevRun={ui.onPrevSubagentRun}
                      onNextRun={ui.onNextSubagentRun}
                    />
                  )}
                  {showTodoDock && turnTodos && (
                    <TodoDock
                      summary={turnTodos}
                      width={w}
                      expanded={todoExpanded}
                      theme={palette}
                      onToggle={ui.onToggleTodos}
                      onResumePlan={callbacks.onResumePlan ? ui.onResumePlan : undefined}
                    />
                  )}
                  {previewRows > 0 &&
                    (overlayRect ? (
                      <Box height={previewRows} />
                    ) : (
                      <PictureStrip pictures={pictures} width={w} onSelect={ui.onSelectPicture} />
                    ))}
                  {showWidgetDock && <ExtensionWidgets widgets={aboveWidgets} width={w} theme={palette} />}
                </Box>
              ))}
            <Row width={w} />
            <StatusBar
              width={w}
              hidden={Boolean(modal)}
              find={Boolean(find && findView)}
              findRow={findView?.rows[0]}
              matchCount={matches.length}
              matchIndex={matchIndex}
              toast={toast}
              statusIsLiveActivity={statusIsLiveActivity}
              activity={
                startupSend ? tr('连接后发送 · Esc 取消', 'Send when ready · Esc Cancel') : state.activity
              }
              startedAt={state.turnStartedAt}
              streamChars={liveStreamChars}
              showRate={!hasRunningTool}
              animating={animating}
              statusText={statusText}
              idleHints={idleHints}
              statusTone={statusTone}
              subagentBadge={subagentBadge}
              queueBadge={queueBadge}
              reviewBadge={
                callbacks.reviewRunning ? tr('审查中', 'Reviewing') + (callbacks.reviewProgress ?? '') : ''
              }
              onReview={ui.onReview}
              sideBadge={callbacks.sideRunning ? tr('追问中', 'Asking') : ''}
              onSide={ui.onSide}
              showLatest={showLatest}
              scrollPercent={scrollPercent}
              showStop={showStop}
              theme={palette}
              onCloseFind={ui.onCloseFind}
              onStepFind={ui.onStepFind}
              onInsertQuote={ui.insertQuote}
              onSubagents={ui.onSubagents}
              onQueue={ui.onQueue}
              onLatest={ui.onLatest}
              onStop={ui.onStop}
            />
            {hideComposer ? (
              <Box width={w} height={layout.formHeight} flexShrink={0} />
            ) : (
              <Composer
                layout={layout}
                value={value.text}
                view={editor}
                model={model}
                thinking={thinking}
                busy={busy}
                canGuide={state.canGuide}
                stopping={state.phase === 'stopping'}
                ready={ready}
                offline={offline}
                focused={focus === 'draft' && !panel}
                planMode={planMode}
                theme={palette}
                onEdit={ui.onEdit}
                onStash={sessionEditor.hasStash ? ui.onStash : undefined}
                onModel={ui.onModel}
                onThinking={ui.onThinking}
                filenames={filenames}
                onManage={ui.onManage}
              />
            )}
            <FooterBar
              onPeerSettings={listenStatus === 'auto' ? ui.onPeerSettings : undefined}
              mode={uiSettings.statusLine}
              cost={state.stats?.cost}
              width={footerWidth(w)}
              cwd={chat.options.cwd}
              branch={state.branch}
              git={state.git}
              ctxGauge={ctxGauge}
              hasWorkspace={Boolean(workspace)}
              theme={palette}
              onSessions={ui.onSearchSessions}
              onBranch={ui.onBranch}
              onProject={ui.onProject}
              onContext={ui.onContext}
              onActions={ui.onActions}
            />
            {bottomPad > 0 && <Row width={w} />}
          </Box>
        </IconOverlay.Provider>
        {!panel &&
          !modal &&
          !slashOpen &&
          !mentionOpen &&
          !find &&
          !nativeSelect &&
          !highlight &&
          !switching &&
          bottom > 0 && (
            <PromptNavigation
              layout={layout}
              prompts={viewport.prompts}
              current={viewport.currentPrompt}
              onJump={viewport.jumpToPrompt}
              onOutline={callbacks.onOutline}
            />
          )}
        {slashOpen && (
          <SlashPopup
            layout={layout}
            items={slashMatches}
            selected={safeSlashSelection}
            theme={palette}
            onChoose={ui.onChooseSlash}
          />
        )}
        {mentionOpen && (
          <SlashPopup
            layout={layout}
            items={mentionItems}
            selected={safeMentionSelection}
            theme={palette}
            onChoose={ui.onChooseMention}
          />
        )}
        {modal && panel && (
          <DialogPanel
            panel={panel}
            selected={safeSelection}
            focusedAction={actionFocus}
            metrics={modal}
            fieldView={panelFieldView}
            searchView={panelSearchView}
            modalSelection={modalHighlight}
            theme={palette}
            onSessionTab={ui.onSessionTab}
            onNew={ui.onNew}
            onMore={ui.onMore}
            onNavigate={ui.onNavigateMenu}
            onClose={ui.onCloseMenu}
            onChoose={ui.onChooseMenu}
            onSearch={ui.onSearchClick}
            onField={ui.onFieldClick}
          />
        )}
      </Box>
    </PointerContext.Provider>
  );
}
