# 更新记录 · Changelog

## 未发布 · Unreleased

- 新增本机窗口协作首次说明。`F2` →「Peer 窗口协作」可保存逐次确认、关闭监听或自动接收，并在当前窗口切换。启动参数可临时覆盖偏好。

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
