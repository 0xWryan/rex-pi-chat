# Pi Chat

[English](README.en.md) · [操作手册](docs/usage.md) · [多窗口与 Agent 协作](docs/collaboration.md) · [参与贡献](CONTRIBUTING.md)

Pi Chat 是基于 [Pi RPC](https://docs.pi.dev/latest/rpc) 的终端编程工作台。你可以在对话中查看代码变更、从历史消息分叉，也可以把任务交给 Claude Code、Codex 或另一个 Pi Chat 窗口。

**在 macOS 和 Linux 的普通交互式终端中运行。** Rex 可选，提供工作区切换、分屏和图形图标。暂不支持原生 Windows，WSL 未验证。

界面默认跟随系统语言，中文环境使用简体中文，其他环境使用英文。运行 `pi-chat --lang zh-CN` 可临时指定中文。按 `F2` →「界面语言」保存偏好，重启生效。按 `Ctrl+K` 可用中英文搜索内置命令。

![Pi Chat 的欢迎页、命令面板和跨窗口命令补全](https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/docs/assets/terminal.gif)

[查看静态截图](https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/docs/assets/commands.png) · [了解多窗口任务交接](docs/collaboration.md)

| 想做什么 | 从这里开始 |
| --- | --- |
| 读懂一个新项目 | 输入 `@` 选择项目文件，询问代码如何运行 |
| 比较两种实现思路 | 点击回复下方的分叉箭头，保留原会话。分叉不会回滚磁盘文件 |
| 检查实际修改 | 用 `/diff` 查看 Git 差异，用 `/status` 查看工作区状态 |
| 让当前模型独立审查 | 输入 `@pi 独立检查 src/app.tsx 的按键冲突`。子任务使用新上下文和只读工具，无需打开另一个窗口 |
| 请另一个 Agent 审查代码 | 用 `@claude` 或 `@codex` 委派任务，`/agents` 查看进度。需另行配置对应 CLI |
| 换个窗口继续任务 | 用 `/window` 找到目标窗口，按[交接教程](docs/collaboration.md)预填摘要 |

## 常用入口

按 **Ctrl+R** 或点击底栏 `◷` 搜索、切换和整理会话，按 **Ctrl+K** 检索全部内置命令，按 **F2** 调整设置，按 **F1** 查看常用快捷键（`Tab` 查看全部键位）。`/diff` 审阅 Git 变更，`/window` 管理多窗口协作。其他功能键可在 **F2 → 自定义快捷键** 中调整，或直接使用[对应命令](docs/usage.md)。

## 快速开始

支持 macOS 和 Linux。Linux 图形桌面可按需启用[文件选择、剪贴板图片和预览](docs/usage.md)。需要 **Node.js 22.19+**（推荐 Node.js 24）、npm、Git、curl 和 realpath。最低 Node.js 版本由随附的 Pi 及其依赖 undici 决定。npm 全局安装目录需要可写，且对应的 `bin` 目录需要在 `PATH` 中。

### 安装

```sh
curl -fsSL https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/scripts/install.sh | sh
```

[安装脚本](scripts/install.sh) 从 GitHub 拉取 `main`，在临时目录按锁文件安装依赖、构建并打包，然后通过 npm 全局安装 `rex-pi-chat`。无需 npm 账号。也可以先阅读脚本，或按下方说明从源码运行。

### 启动

安装包自带匹配版本的 Pi，复用本机 Pi 的登录、扩展和会话。请在允许 Pi 读写的项目目录中运行

```sh
pi-chat
```

首次使用可运行 `pi-chat login PROVIDER`，将 `PROVIDER` 换成 Pi 支持的服务商标识，按提示认证后自动启动。可追加 `--lang en` 进入英文界面。使用 API 密钥时加 `--api-key`，在提示中输入密钥。也可以运行 `pi-chat pi` 打开随附的 Pi，输入 `/login` 完成登录，退出后再运行 `pi-chat`。已经配置过 Pi 的用户可以直接启动。其他认证方式见 [Pi 快速入门](https://docs.pi.dev/latest/quickstart)。

| 命令 | 用途 |
| --- | --- |
| `pi-chat --cwd ~/workspace/demo` | 指定工作目录 |
| `pi-chat --name reviewer` | 给当前窗口命名，方便其他窗口找到它 |
| `pi-chat --no-listen` | 不接收其他窗口的任务，仍可主动发送任务 |
| `pi-chat --session FILE_OR_ID` | 恢复已有会话 |
| `pi-chat --pi /path/to/pi` | 使用指定的 Pi 可执行文件 |
| `pi-chat --version` | 查看客户端版本（通过安装脚本安装时附带 Git 提交号） |
| `pi-chat pi --version` | 查看随附的 Pi 版本 |
| `pi-chat --help` | 查看启动参数 |
| `pi-chat doctor` | 检查 Pi、Git、终端和可选 CLI，支持 `--pi PATH` |

遇到启动问题时，运行 `pi-chat doctor --json` 获取便于反馈的诊断信息。源码环境可用 `npm run --silent start -- doctor --json`。检查只判断可执行文件是否存在且有执行权限，不启动外部工具，也不验证登录或模型可用性。找不到 Pi 或 Git 时退出码为 1，缺少可选工具或重定向输出不影响结果。进入会话后可通过右下角 `☰` →「环境与扩展」或输入 `/inspect`，查看 MCP 配置、Skills、扩展命令、Agents 和项目规则。

运行 `pi-chat doctor --startup` 可测量首个 RPC 响应耗时。该命令会在当前目录启动 Pi 并加载扩展，不发送模型请求。`pi-chat doctor --terminal` 根据环境推断终端能力，实际按键转发取决于终端设置。

运行 `pi-chat --profile-startup`，按 Ctrl+Q 正常退出后可看到各阶段相对 Node.js 进程启动的累计毫秒数。用 `get_state - rpc_start` 估算 Pi 首次响应耗时，用 `ready - ui_ready` 估算界面启动后还要等多久（负数表示 Pi 已提前就绪）。计时不包含 Shell 启动和终端绘制。启动脚本默认把 Node.js 编译缓存放在 `${XDG_CACHE_HOME:-$HOME/.cache}/rex-pi-chat/node`，保留已有的 `NODE_COMPILE_CACHE` 设置。可用 `NODE_DISABLE_COMPILE_CACHE=1 pi-chat --profile-startup` 对照测试。

### 第一次对话

看到 Connecting 时就能输入、粘贴和添加附件。按 Enter 可让一条普通消息在连接成功后发送，按 Esc 或修改内容会取消自动发送并保留草稿。以 `/` 或 `!` 开头的命令不会自动排队。如果连接失败，按 Ctrl+R 重试，确认草稿后再按 Enter。

可以先问「请说明这个项目的启动入口和测试命令，暂时不要修改文件」。按 `Esc` 停止生成，`F1` 查看帮助，`Ctrl+Q` 退出。更多操作见[快捷键与数据保存说明](docs/usage.md)。

> 首次启动默认保持本机窗口监听关闭、不弹拦截框，可直接开始对话。需要本机多窗口协作时，打开 `/window` 或 `F2` →「窗口协作」按提示开启；配置损坏时会给出非阻塞提醒并保持关闭。开启后其他窗口可看到名称、目录等信息，接收任务和共享最近回复需逐次确认（25 秒未批准即拒绝），也可仅为当前窗口开启自动接收。点击底栏的 `Win:auto` 可查看设置；不希望被发现可使用 `pi-chat --no-listen`。详见[窗口协作与隐私](docs/collaboration.md)。

### 更新与卸载

空会话启动页显示 Pi Chat 版本、当前项目和「恢复会话」，空间充足时显示 Logo。直接输入即可开始聊天。按 Ctrl+R 打开会话列表，输入 `/changelog` 查看更新记录。

退出正在使用的客户端后运行

```sh
pi-chat update
```

通过上方脚本安装的版本跟随 GitHub 的 `main` 分支，提交号相同时跳过构建。通过[正式发布流程](docs/releasing.md)生成的稳定包更新到 npm 的 `latest`。更新后重新启动 `pi-chat` 即可。日常启动不会检查更新。

卸载只移除 npm 安装的客户端及其依赖，保留 Pi 的登录配置、会话与草稿。

```sh
npm uninstall -g rex-pi-chat
```

如果提示找不到命令，请用 `npm prefix -g` 查看全局目录，并将该目录下的 `bin` 加入 `PATH`。如果切换过 Node.js 版本，请用 `command -v pi-chat` 确认当前入口，必要时在新环境中重新执行安装命令。

## 从源码运行

```sh
git clone https://github.com/0xWryan/rex-pi-chat.git
cd rex-pi-chat
npm ci
npm start
```

使用 `npm start -- --cwd /path/to/project` 指定其他工作目录。源码版更新时，在仓库根目录运行 `git pull --ff-only && npm ci && npm run build`。开发时可执行 `npm run check` 进行构建和回归测试（需要 Python 3）；如需生成带依赖锁定的本地安装包，先执行 `cp package-lock.json npm-shrinkwrap.json && npm pack`。

## 参与贡献

[贡献指南](CONTRIBUTING.md)介绍了开发环境、代码入口、测试方法和问题反馈所需的信息。

[更新记录](CHANGELOG.md) · [私下报告安全问题](SECURITY.md)

## 许可

[MIT](LICENSE) © 2026 0xWryan
