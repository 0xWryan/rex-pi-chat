# 更新记录 · Changelog

## 未发布 · Unreleased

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
