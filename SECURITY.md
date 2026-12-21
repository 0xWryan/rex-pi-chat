# 安全问题反馈 · Reporting security concerns

请勿在公开 Issue、PR 或日志中发布漏洞细节、凭证、会话内容或私人路径。

1. 查看仓库的 [Security 页面](https://github.com/0xWryan/rex-pi-chat/security)。若显示 **Report a vulnerability**，请通过该入口私下报告。
2. 若该入口不可用，请在 [Issues](https://github.com/0xWryan/rex-pi-chat/issues) 仅请求维护者提供私密联系方式，等待获取私密渠道后再发送细节。
3. 私下提供受影响的版本或提交、运行环境、影响范围和使用模拟数据的最小复现步骤。请移除密钥、个人信息和真实项目内容。

Do not post vulnerability details, credentials, session contents or private paths publicly. Use **Report a vulnerability** on the [Security page](https://github.com/0xWryan/rex-pi-chat/security) if available. Otherwise, open an [issue](https://github.com/0xWryan/rex-pi-chat/issues) asking only for a private contact channel. Wait for a private channel before sharing details.

Include the affected version or commit, environment, impact and minimal steps with synthetic data in your private report.

## 使用范围 · Local execution

Pi Chat 会在所选目录中调用 Pi 及其工具。默认逐次确认本机窗口发来的任务和读取回复的请求。首次普通启动会等待授权，再注册窗口并共享目录等信息。自动接收允许本机进程直接发起任务并读取最近回复。需要临时使用时请选择「仅本窗口」。通过设置保存的接收策略对同一 Pi 配置下的所有项目生效。`--peer-policy auto` 会自动接收，`--no-listen` 可关闭入站监听。外部 CLI 使用各自的权限。请先阅读[协作说明](docs/collaboration.md)。未发送的文字草稿以明文保存，详见[操作手册](docs/usage.md)。

Pi Chat runs Pi and its tools in your selected directory. Incoming tasks and requests to read replies require approval by default. On first launch without a policy override, discovery stays off until you opt in. Local peers can then see working directories. Auto-accept lets local processes start tasks and read replies. Prefer the window-only option for temporary use. Saved policies apply across projects sharing a Pi configuration. Use `--no-listen` to disable the listener. `--peer-policy auto` allows immediate execution. External CLIs use their own permissions. Unsent text drafts are stored in plain text. See the [English guide](README.en.md).
