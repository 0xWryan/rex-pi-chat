# 更新记录 · Changelog

## v0.4.0

### 独立代码审查与多模型交叉审查

- 新增 `/code-review`（无同名 Pi 命令时开放 `/review`）：在隔离的无工具 Pi 子进程中审查工作区净变化、仅已暂存或指定提交，自动过滤敏感文件、符号链接与疑似密钥，并在发送前展示完整差异与计费确认。
- 支持在同一份代码快照上自由选择 1–8 个 Pi 模型并发交叉审查（并发上限 2），汇总问题来源、标记疑似重复、对单来源独立重试，并在重试改变结论时要求重新确认。
- 支持采纳/忽略问题、定位查看源码与预览截断提示，并按 `F` 生成可撤销的修复草稿（不自动发送），追加前校验工作树与快照一致性（含已删除文件校验）。
- 隔离环境仅透传所选 Provider 认证与网络代理/CA 配置，严格按 `$VAR` / `${VAR}` 模板转发 `apiKey`、`headers` 及 `auth.json` 凭据，本地保留最近 10 份脱敏报告（也支持仅内存模式）。

### 独立临时追问（`/btw` / `/side-question`）

- 主任务运行期间可随时发起独立临时追问，使用当前主模型与独立上下文（仅取最近正式提问及公开回答，跳过本地命令、思考、工具与直连委派输出），不打断主会话。
- 支持多行临时编辑（`Shift+Enter` / `Alt+Enter` 换行、鼠标定位、大段粘贴自动折叠）、后台收起与状态栏「追问中」可点击徽标恢复、来源变化检测、`Q` 一键引用到主草稿，以及扩展授权弹窗选择隔离保护。

### 终端交互、检索与稳定性

- 聊天区支持跨屏拖选自动滚动与流式输出防漂移、双击选词/三击选行、右键快捷菜单、右侧按需滚动条、链接视觉提示及 `Ctrl+F` 同屏全部高亮与自由滚动。
- 弹窗支持模糊搜索与相关性排序、分栏预览独立滚动与位置反馈、全屏查看器 `Ctrl+F` 搜索/`c` 一键复制全文与横滚提示、宽屏会话中心双栏摘要，以及草稿折叠粘贴块 `Alt+E` 键盘展开与可点击暂存草稿徽标。
- 加固多项极端边界：扩展弹窗回复按 `dialog.id` 校验防止双击穿透批准、弹窗终结动作与 `menu.back` 分离且防连点重入、`/queue` 立即发送防重与断网去重、断网重载清理残留 Plan 保护、崩溃空草稿锁自动回收，以及超大粘贴折叠性能与撤销历史内存上限保护。

### English

- Added `/code-review` (and conflict-safe `/review`) to review working-tree changes, staged changes or specific commits in an isolated, tool-free Pi subprocess with secret/symlink filtering, strict template-only credential forwarding (`apiKey`, `headers`, proxy/CA), local history (last 10 sanitized runs) and memory-only mode.
- Added multi-model cross-review (1–8 selected Pi models on one verified snapshot, concurrency cap 2, per-source retry, decision reconfirmation after retries, and undoable fix-draft generation verified against the working copy including deleted files).
- Added `/side-question` (and conflict-safe `/btw`) to ask isolated side questions while the main task runs, with multiline editing, folded large pastes, background hide/restore via a clickable status badge, source-change notice, `Q` quoting to draft and isolated extension-dialog selection state.
- Improved TUI ergonomics: edge-scrolling chat drag selection (drift-free during streaming), double/triple-click selection, chat context menu, on-demand scrollbar, all-match `Ctrl+F` highlights, fuzzy dialog search, independent split-preview scrolling, fullscreen viewer search and full copy (`c`), wide two-pane session hub, `Alt+E` paste-fold expansion and clickable stashed-draft badge.
- Hardened reliability under rapid double-clicks, back navigation, disconnects during Plan mode, crashed scratch locks and huge pastes across composer, search fields and `/btw`.

## v0.3.0

### 协作与权限

- 在对话里用 `@pi` 发起独立只读审查，或用 `@claude`、`@codex` 委派任务。每位被点名的执行者都会收到本轮消息原文及主模型整理的背景。需要隔离的内容请分开发送。
- `F4` 按委派显示任务，可查看参与者、完整指令和结果。聊天卡片、`Ctrl+A` 面板和 `F4` 均可查看工作流总结果。在面板中按 `R` 打开全文。缺少终态回执的执行者标为「未报告」。
- `/window` 可改名、发送任务和交接摘要，旧命令仍可用。首次启动先询问再注册窗口。默认逐次确认，回传回复会单独提示。可在 `F2` 调整监听策略，或用 `--no-listen` 关闭监听。自动接收时底栏常驻提示。
- 模型委派给外部 CLI 时先检查整批参数，再逐项确认需要审批的权限覆盖。拒绝或超时会取消整批任务。未指定权限模式时沿用 CLI 本地配置，可能允许写入。

### 会话与终端

- `F3` 集中管理最近、置顶、分叉和归档会话，支持全文搜索。`F5` 查看工具记录，`F6` 查找输入历史，`F7` 跨文件审阅 Git 差异。可自定义 `F3–F10`，用 `Ctrl+K` 搜索中英文命令和别名。
- 连接期间可先写草稿并预约发送。切换会话时分别保留撤销、重做和暂存内容。修复了窗口菜单加载、旧会话计划审批、附件恢复和拖选清理中的时序问题。
- 输入框支持鼠标选取、复制和剪切。Rex 和 Kitty 支持内联图片预览。Linux 桌面按可用工具启用文件选择、图片粘贴和预览。可用 `Ctrl+G` 管理附件。
- `/inspect` 可查看当前会话加载的工具与项目规则。回复统计改为按需查看。修复窄窗口恢复、光标定位及 Markdown 表格显示问题。

### 启动与维护

- 界面默认跟随系统语言，可在 `F2` 保存偏好或以 `--lang en` 启动。新增英文使用、协作与发布指南。
- 欢迎页提供模型选择和登录指引。可用 `pi-chat login PROVIDER` 登录，用 `pi-chat doctor` 或 `pi-chat doctor --json` 离线检查环境。
- 拆分终端输入、菜单、命令、布局和子代理处理模块。恢复全量 Hook 依赖检查，统一源码、测试及项目配置格式。增加真实终端回归测试和长会话基准。
- 发布工作流支持手动预演。稳定包通过 npm 更新，脚本安装跟随 GitHub main。安装包包含文字手册，图片可在仓库查看。

### English

- Delegate with `@pi` for an independent read-only review, or use `@claude` and `@codex`. Each named worker receives the current message and task context. Send separate messages when workers should see different information.
- Inspect delegations in `F4`. Open overall workflow results from chat, the focused agent panel with `R`, or task details. Workers without a final receipt remain **Unreported**.
- Manage windows and handoffs with `/window`. Discovery waits for consent. Reply sharing is identified in approval prompts. Model-initiated CLI batches validate parameters before asking for permission overrides. Omitted modes inherit local CLI settings.
- Use `F3` for sessions and full-text search, `F5` for tools, `F6` for prompt history and `F7` for Git review. Customize `F3–F10` or search bilingual commands with `Ctrl+K`.
- Draft during startup, keep undo and stash history per session, select text with the mouse and preview images in Rex or Kitty. Fixed stale plan approvals, menu loading, attachment recovery and drag cleanup.
- Choose a language in `F2`, sign in with `pi-chat login PROVIDER` and check the environment with `pi-chat doctor --json`. Added English guides, a manual release preview, terminal regression tests and long-session benchmarks.

## v0.2.0 · 代码基线

以下是提交 [111375a](https://github.com/0xWryan/rex-pi-chat/commit/111375a413d3fa9e8609b0ad80370183d2121a91) 已具备的主要功能。

- 在终端中使用 Pi RPC 流式对话、搜索历史记录、分叉会话和管理草稿。
- 查看 Git 差异、本轮工具修改及工作树，在 Rex 中切换工作区和分屏。
- 通过 Claude Code、Codex 和其他 Pi Chat 窗口分配任务，区分异步投递与任务完成。
