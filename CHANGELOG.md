# 更新记录 · Changelog

## 未发布 · Unreleased

- 会话中心整合最近、置顶、分叉、归档和全文搜索，保留旧命令。新增 `/collab`、`/tools` 和 `/history`。
- 支持 F3–F10 自定义、跨文件 Diff 审阅、多行光标位置、附件容量和批量移除。欢迎页增加常用入口，更新后可查看一次性摘要。
- The session hub, live collaboration, tool log, prompt history and Git review are available from F3–F7. Customize F3–F10 in settings.

- 界面默认跟随系统语言，可在 F2 保存偏好，重启生效。交接摘要和编排工具反馈支持英文。
- Ctrl+K 命令面板按组展示，支持中英文描述、快捷键和别名搜索。修复终端缩小后恢复时的 Hook 调用顺序问题。
- 补齐英文操作、协作和发布文档，安装包保留文字手册，图片通过仓库链接查看。

- 首次普通启动先询问，再注册本机窗口。`F2` →「Peer 窗口协作」可保存逐次确认、关闭监听或自动接收，并在当前窗口切换。启动参数可临时覆盖偏好。
- 自动接收支持仅本窗口生效，底栏常驻提示可打开协作设置。当前策略与默认值不同时可手动同步。长路径下 Socket 改用按用户隔离的私有临时目录。

- 未选择模型时在欢迎页显示切换模型与首次登录说明。可通过 `pi-chat login PROVIDER` 登录后启动。
- 本机协作默认逐次确认。使用 `--no-listen` 关闭监听，或用 `--peer-policy auto` 恢复自动接收。
- 新增英文界面 `--lang en`，拆分命令注册、设置菜单和聊天视图，增加真实终端测试与长会话基准。
- 新增手动发布工作流，稳定包通过 npm 更新，脚本安装继续跟随 GitHub main。
- 新增 `pi-chat doctor` 和 `pi-chat doctor --json`，无需启动会话即可检查本地环境。
- Linux 桌面按已安装工具启用文件选择、PNG 粘贴和预览，`Ctrl+G` 可引用项目路径或管理已有附件。
- 新增英文入门指南、协作教程、贡献指南及 GitHub 反馈模板。

## v0.2.0 · 代码基线

以下是提交 [111375a](https://github.com/0xWryan/rex-pi-chat/commit/111375a413d3fa9e8609b0ad80370183d2121a91) 已具备的主要功能。

- 在终端中使用 Pi RPC 流式对话、搜索历史记录、分叉会话和管理草稿。
- 查看 Git 差异、本轮工具修改及工作树，在 Rex 中切换工作区和分屏。
- 通过 Claude Code、Codex 和其他 Pi Chat 窗口分配任务，区分异步投递与任务完成。
