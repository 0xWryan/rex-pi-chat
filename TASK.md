# Pi Chat 开源准备与审查任务

**状态**　本轮工作区改动待审查，尚未发布。当前版本号仍为 0.2.0。

**基线**　本地附注标签 `v0.2.0`，提交 `111375a413d3fa9e8609b0ad80370183d2121a91`。检出本次阶段性提交后，可直接与基线比较。

**范围**　让新用户看懂产品、独立诊断启动问题、了解多窗口执行行为，并为稳定分发做准备。用户明确排除了 Demo 模式。没有新增模拟运行入口，也没有修改既有标签。

## 1. 审查入口

```sh
git rev-parse 'v0.2.0^{commit}'
git status --short --untracked-files=all
git diff --stat v0.2.0
git diff v0.2.0 -- src scripts package.json tests .github README.md
```

若审查环境中没有本地标签，可使用基线提交号代替 `v0.2.0`。已检出本次提交的工作区无需额外应用审查补丁。

## 当前审查增量 · P0 与 P1 工作台体验

基于 `28981a7f`。在干净副本应用 `pi-chat-workbench-28981a7f.patch`，或直接在当前工作区审查。请包含新增的 [工作台列表](src/workbench.ts)、[快捷键](src/shortcuts.ts) 和 [专项测试](tests/workbench.test.mjs)。版本仍为 0.2.0。以下复核项供独立审查使用。

- [ ] 会话中心。F3、Ctrl+R、/dashboard、/archive 的初始页正确，Tab 切换保留查询，置顶和归档不丢草稿，归档默认取消。
- [ ] F4 协作中心。任务和窗口可查看详情，列表关闭后停止刷新。未主动选取伙伴操作时不读取回复、不发任务。验证审批窗口优先于 F 键。
- [ ] F5 工具记录。检查四个分类、失败输出脱敏、运行时间和详情返回。F6 只插入输入历史，核对多行、折叠粘贴和附件容量提示。
- [ ] F7 工作区变更。按 Tab 切换分类，进入文件后连续审阅，Esc 恢复筛选和位置。验证空结果和宽窄布局。
- [ ] F2 搜索并更改 F3–F10，验证重启、恢复默认、关闭键位和 Ctrl 组合。检查首次启动、已有偏好和有草稿时的更新摘要。更新记录始终可从 /changelog 打开。
- [ ] 执行 `npm run check` 和 `npm run benchmark`。真实终端用例 workbench 使用隔离 HOME 和临时 Git 仓库，不需要登录。另请在真实授权环境检查 Claude Code、Codex、Rex 和不同终端键位传递。

## 历史审查 · 上手体验和工程拆分

当时基线为 `3b40b28`。先运行 `git status --short --untracked-files=all`，`git diff 3b40b28` 不包含未跟踪文件。可在干净副本应用 `pi-chat-ux-3b40b28.patch` 后检查。版本、发布配置中的发布开关和 Peer 授权策略均未更改。

- [ ] 用 [语言和命令测试](tests/onboarding.test.mjs) 核对启动参数、环境变量、F2 保存值、系统语言的优先级。检查中英文互发交接时标题和目标只出现一次，保留用户原文。
- [ ] 对照[命令注册](src/commands.ts)、[面板](src/command-palette.ts)、[分发](src/command-executor.ts)、[快捷键](src/keyboard.ts)和[协作菜单](src/peer-menu.ts)，复核别名、动态扩展、忙碌限制、草稿保留和输入框 Ctrl+A。
- [ ] 运行 `npm ci --ignore-scripts`、`npm run check`。检查 5 个真实 PTY 场景，特别是 F2 语言保存和 8 行 28 列缩放恢复。Biome lint 检查错误级别，格式检查仅限 7 个文件，app.tsx 的 Hook 依赖列表仍需人工审核。
- [ ] 检查中英文手册与截图，验证 npm 包含 6 份手册且未打包 docs/assets。检查安装后从源码目录之外运行 doctor。

## 上轮复审 · Peer 偏好与首次启动

上轮用 `git diff 23ae28a 3b40b28` 查看变更。重点查看 [监听生命周期](src/peer-listener.ts)、[设置菜单](src/settings-menu.ts)、[策略测试](tests/peer-listener.test.mjs)、[终端交互](tests/terminal-e2e.test.mjs) 和[使用说明](docs/collaboration.md)。

- [ ] 首次无偏好时，提示前及等待选择时均不注册 Socket 或发现记录。选择开启或保持关闭后不再提示，Esc 本次保持关闭且不写偏好。指定策略的启动命令免提示。
- [ ] 切换策略会关闭旧 Socket、清理发现记录，重新开启后保留当前窗口名与会话状态。选择自动接收需二次确认，默认取消。
- [ ] 当前窗口与之后新开的窗口使用新偏好，其他运行中的窗口不受影响。显式 CLI 参数优先，配置无效时默认关闭监听。
- [ ] 检查独立的 `pi-chat/peer.json` 权限及写入失败提示。“仅本窗口”不写入文件，设为默认才适用于同一配置目录下的所有项目。配置无效时不能标记任何策略为默认。
- [ ] 自动接收时核查底栏 `Peer:auto` 和窄屏 `P:auto`，确认可点击打开设置。跨窗口修改后应同时展示当前策略和默认策略，手动同步前再次校验磁盘值。
- [ ] 长路径下检查临时目录属主、权限、符号链接和路径长度，验证发现和清理逻辑使用相同的安全目录。

本机额外验证了同一临时 HOME 的五次 PTY 启动，依次为首次选择关闭、普通重启、临时逐次确认、再次普通重启、同时指定关闭与自动接收。各次监听状态和偏好文件均符合预期。

## 首轮审查后的修改

| 审查项 | 修改及复验 |
| --- | --- |
| 1、5、8 · 窗口协作 | 预览置于路径前。实际 PTY 在 56 列、超长目录下检查拒绝与批准预填。历史重载取消审批，忙碌且未请求引导时直接返回忙碌。启动名称移除前导 @，协作中心区分启动失败和主动关闭，未监听时隐藏改名入口。 |
| 2 · 英文界面 | 进度与回到底部标签按显示宽度选择，补齐任务、引导、直连失败与停止提示。用英文渲染测试覆盖 100% 和窄屏边界，用本地 Socket 与失败的直连任务检查英文输出。 |
| 3 · 可执行文件 | 工具检测跳过空 PATH 段，保留显式相对路径，Linux 桌面工具调用同步过滤空段。回归覆盖当前目录同名文件。 |
| 4、8 · 文档和登录 | 修正「请求执行」及 Linux 桌面快捷键，登录接受语言选项，仅将认证参数传给 Pi。本轮已改为链接到仓库图片。 |
| 6、7 · 发布 | CI 与发布工作流固定外部 Action 提交。预演及正式构建均校验锁文件两处版本。由发布标签得出唯一文件名，精确比对整份 SHA256SUMS。提取工作流命令在临时目录验证版本错配、错误标签、校验记录重复、文件改动均被拦截，额外压缩包未传给发布命令。npm 与 gh 的正式发布调用使用替身。 |

## 2. 改动与验收标准

下列复选框留给审查者，本文末尾单独列出了实现时的验证结果。

### A. 诊断与 CLI

涉及 [main.tsx](src/main.tsx)、[doctor.ts](src/doctor.ts)、[诊断测试](tests/doctor.test.mjs)。

- [ ] 无 TTY 时 doctor 仍可运行。JSON 输出可直接解析，不含目录、凭证、会话 ID、原始环境变量值或外部程序输出。
- [ ] 找不到 Pi 或 Git 时返回 1，缺少 Claude、Codex、Rex 时仍可通过。显式提供的无效路径不能回退到 PATH 里同名的程序。
- [ ] 检查不会执行被探测的程序。可执行位只代表能定位文件，不保证版本兼容、已登录或模型可用。Node 和 realpath 本身不可用时，启动器可能先于 doctor 失败。

### B. 首次进入、终端交互及协作

涉及 [App](src/app.tsx)、[面板](src/panels.tsx)、[模型判断](src/text.ts)、[附件能力](src/attachments.ts)、[帮助](src/app-helpers.ts)、[UI 测试](tests/ui-app.test.mjs)。

- [ ] Pi 未返回模型或模型 ID 为 `unknown` 时，空会话显示 Ctrl+P 和登录指引。已有可用模型时隐藏该指引。检查短窗口、窄屏、最近会话和长项目名。
- [ ] 首次授权后按保存策略启动。使用 `--no-listen` 时不创建接收服务、Socket 或发现记录，仍可主动发送任务。检查 `--name` 在交接来源、协作菜单中的一致性。监听失败时应与主动停用区分。
- [ ] 该选项只控制入站协作，不禁用 Pi 工具、外部 CLI、出站交接或文件读写。首次选择开启使用逐次确认，显式选择 `auto` 才自动接收。重点检查 [接收服务](src/peer-bus.ts)、[对话状态](src/chat.ts) 和 [授权测试](tests/approval.test.mjs)。任务、引导、预填、交接和读取回复均需独立批准，默认拒绝，25 秒超时、断连、退出和会话变化不能触发过期操作。窗口发现仍包含元数据，显示名称不代表已验证身份。
- [ ] Linux 按图形会话和工具可用性分别启用文件单选、PNG 粘贴和预览。无桌面时隐藏对应入口。Ctrl+G 仍可引用路径或移除已恢复的附件。macOS 保留原有操作。

- [ ] 用 [平台测试](tests/platform.test.mjs) 和 [终端测试](tests/terminal-e2e.test.mjs) 检查 `--lang en`、`PI_CHAT_LANG`、登录参数和登录失败处理。登录委托 Pi，密钥不应作为命令行参数传入。
- [ ] 对照 [命令注册](src/commands.ts)、[设置](src/settings-menu.ts)、[聊天视图](src/chat-viewport.tsx) 和 [语言选择](src/locale.ts)，检查两种语言下的快捷键、忙碌限制、Rex 专用命令和窄屏行为。模型回复、第三方消息、已有会话协议及部分启动脚本提示保留原文。

### C. 打包、更新和发布（优先审查）

涉及 [package.json](package.json)、[启动器](scripts/start.sh)、[更新测试](tests/update.test.mjs)、[CI](.github/workflows/ci.yml)、[发布工作流](.github/workflows/release.yml)、[发布说明](docs/releasing.md)。

- [ ] 普通推送和 PR 不会发布。手动运行默认仅预演。只有明确开启 publish 且选择匹配 package.json 的稳定版本标签时，才进入发布任务。
- [ ] 仓库保留 private 标记。仅发布工作流临时移除标记并写入 stable 渠道。检查 npm-shrinkwrap.json、压缩包内容、校验和、跨任务传递、权限范围与失败恢复。
- [ ] 发布任务仅消费本次构建的压缩包。审核 npm 身份配置、GitHub release 环境审批与标签保护。仓库文件不能证明远端已配置这些权限。
- [ ] 脚本安装沿用 main，稳定安装通过 npm latest 更新。源码目录、npm link、未知渠道不应被错误覆盖。测试使用临时 npm 替身，不会真正升级当前客户端。

### D. 文档和社区入口

- [ ] 检查 [中文首页](README.md)、[英文首页](README.en.md)、[操作手册](docs/usage.md)、[协作说明](docs/collaboration.md) 是否与实际命令一致，尤其是批准后预填和执行的区别。
- [ ] 检查 [终端 GIF](docs/assets/terminal.gif) 与 [静态截图](docs/assets/commands.png) 及[英文录屏](docs/assets/terminal-en.gif)、[英文截图](docs/assets/commands-en.png)的可读性和隐私。素材来自临时 HOME 下真实客户端的 PTY 输出，按终端单元格重绘，没有真实账号、对话或模拟模型响应。
- [ ] 检查 [贡献指南](CONTRIBUTING.md)、[安全报告](SECURITY.md)、[更新记录](CHANGELOG.md)、[问题反馈](.github/ISSUE_TEMPLATE/bug_report.yml)、[功能建议](.github/ISSUE_TEMPLATE/feature_request.yml) 和 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)。

## 3. 本地验证

需要 Node.js 22.19+、npm、Git、realpath 及带 pty 模块的 Python 3。有现成依赖的工作区直接执行以下命令。在干净副本中先运行 `npm ci --ignore-scripts`。

```sh
npm run typecheck
npm run check
npm run test:e2e
npm run benchmark
sh -n scripts/start.sh
sh -n scripts/install.sh
sh scripts/start.sh --help
sh scripts/start.sh doctor --json
sh scripts/start.sh doctor --pi /nonexistent/pi --json
# 上一条预期退出码为 1
git diff --check v0.2.0
```

在交互终端用独立目录检查首次启动。以下命令使用临时 HOME 和干净环境，避免加载个人 Pi 配置。使用 Ctrl+Q 退出。

```sh
(
  review_home=$(mktemp -d)
  mkdir "$review_home/project"
  env -i HOME="$review_home" PATH="$PATH" TERM="$TERM" LANG="${LANG:-en_US.UTF-8}" PI_OFFLINE=1 \
    sh scripts/start.sh --cwd "$review_home/project" --no-listen --name reviewer
)
```

发布逻辑可在隔离副本按 [预演说明](docs/releasing.md) 检查。审查无需推送、实际发布或更改用户的全局安装。

## 4. 已执行和待验证

| 项目 | 实现时的结果 |
| --- | --- |
| macOS arm64、Node.js 24.24.0、随附 Pi 1.10.0 | 216 项通过，0 跳过，包含 5 个 PTY 场景 |
| Linux arm64、Node.js 22.19.0 | 编译和 Biome 检查通过，216 项通过，0 跳过 |
| Linux 图形桌面 | Ubuntu 24.04 虚拟桌面使用 Zenity 选择带空格文件名，X11 xclip 及 Wayland wl-paste 读回 PNG 与原图逐字节一致。KDialog 与预览命令仅验证调用逻辑 |
| 长会话 | macOS 单次基准，1 万条消息共 40002 行，首次布局 72 ms、搜索 19 ms、30 次流式更新布局 P95 为 0.12 ms。仅测 JS 布局和搜索，不含终端绘制 |
| 真实伪终端（PTY） | 隔离 HOME 下验证未选模型、命令面板、命令补全、窗口缩放、默认拒绝及批准预填、关闭监听、临时自动接收、底栏标记与退出清理。另在 macOS 通过鼠标事件打开协作设置 |
| 本地发布预演 | 临时副本安装依赖、构建、打包、npm publish --dry-run、临时前缀全局安装、离开源码目录验证版本和 doctor、卸载通过 |
| 格式 | Shell 语法、actionlint 检查两个工作流及 git diff --check 通过 |
| 尚未验证 | 真实 Rex 窗口交互、GitHub 托管 CI、真实 npm 发布权限、GitHub Release、真实账号登录及外部模型任务。登录分支使用替身测试，未提交凭证 |

## 5. 审查反馈格式

请按严重程度列出问题，每项附文件和行号、触发条件、实际影响、最小复现步骤及修复建议。请区分已经复现的缺陷和有待验证的风险。如没有阻塞项，请注明未覆盖的场景。
