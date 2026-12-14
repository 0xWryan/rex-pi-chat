# Pi Chat for Rex

在终端里和 Pi 对话。Pi Chat 提供流式回复、Markdown 代码块、文件和图片、会话搜索与分叉。在 Rex 中还能切换工作区、分屏，并跟随终端的深浅主题。

Pi Chat 通过 [Pi RPC](https://docs.pi.dev/latest/rpc) 调用模型与工具，复用本机 Pi 的登录信息、扩展和会话。安装时会一起安装匹配版本的 Pi，无需单独全局安装 `pi`。

## 快速开始

适用于 macOS、Linux，推荐使用 Rex。需要 **Node.js 22.19+**（推荐 Node.js 24）、npm、Git、curl 和 realpath。npm 全局安装目录需要可写，且对应的 `bin` 目录需要在 `PATH` 中。

### 安装

```sh
curl -fsSL https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/scripts/install.sh | sh
```

[安装脚本](scripts/install.sh) 从 GitHub 拉取 `main`，在临时目录按锁文件安装依赖、构建并打包，然后通过 npm 全局安装 `rex-pi-chat`。无需 npm 账号。也可以先阅读脚本，或按下方说明从源码运行。

### 启动

在希望 Pi 读写的项目目录中运行

```sh
pi-chat
```

第一次使用 Pi 时，可先运行 `pi-chat pi` 打开随附的 Pi，输入 `/login` 完成登录，退出后再运行 `pi-chat`。已经配置过 Pi 的用户可以直接启动。其他认证方式见 [Pi 快速入门](https://docs.pi.dev/latest/quickstart)。

| 命令 | 用途 |
| --- | --- |
| `pi-chat --cwd ~/workspace/demo` | 指定工作目录 |
| `pi-chat --session FILE_OR_ID` | 恢复已有会话 |
| `pi-chat --pi /path/to/pi` | 使用指定的 Pi 可执行文件 |
| `pi-chat --version` | 查看客户端版本（通过安装脚本安装时附带 Git 提交号） |
| `pi-chat pi --version` | 查看随附的 Pi 版本 |
| `pi-chat --help` | 查看启动参数 |

### 更新与卸载

空会话启动页显示 Pi Chat 版本。点击 Resume session 恢复会话，点击 Changelog 查看本版变化，点击 Quit 退出。直接输入即可开始聊天。在对话中也可以输入 `/changelog` 查看更新记录。

退出正在使用的客户端后运行

```sh
pi-chat update
```

更新跟随 GitHub 的 `main` 分支，按提交号检查变化。已经是最新版时会跳过构建。更新后重新启动 `pi-chat` 即可。日常启动不会检查更新。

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

使用 `npm start -- --cwd /path/to/project` 指定其他工作目录。源码版更新时，在仓库根目录运行 `git pull --ff-only && npm ci && npm run build`。开发时可执行 `npm test` 进行构建和回归测试；如需生成带依赖锁定的本地安装包，先执行 `cp package-lock.json npm-shrinkwrap.json && npm pack`。

## 操作

| 动作 | 操作方式 |
| --- | --- |
| 发送、换行 | `Enter` 发送，`Shift+Enter` 或 `Alt+Enter` 换行 |
| 运行中实时引导 / 排队跟进 | 生成时按 `Enter` 引导，`Alt+Enter` 排队跟进。点击队列可全部取消或撤回文字与文本附件，图片需重新添加 |
| 直接执行 Shell | `!命令`（写入上下文）或 `!!命令`（仅本地执行） |
| 停止生成 | `Esc`、`Ctrl+C` 或点击输入框上方的 `Esc Stop`（空闲时 `Ctrl+C` 退出） |
| 斜杠命令补全 | 行首、空格后或紧跟中文输入 `/`，如 `帮我看看/model`。`Tab` 补全，`Enter` 或点击选择，`Esc` 关闭提示 |
| 会话栏 | 每次启动时收起，`Ctrl+B` 展开或折叠。切换会话时保持当前状态。小于 90 列时自动收起 |
| 新建、切换、分叉会话 | `Ctrl+N` 新建，`Ctrl+R` 搜索标题、提问和回复。点击回复下方的分叉箭头从该回复继续，`/fork` 选择历史提问重新编辑 |
| 置顶、关联会话 | 点击右下角或当前会话的 `···` 置顶。有分叉记录时，可切换到原会话或它的直接分叉 |
| 会话内查找 | `Ctrl+F` 查找，`↑` / `↓` 或 `Enter` 跳转，`Esc` 返回原位置。在聊天区用 `Ctrl+↑` / `Ctrl+↓` 跳转提问 |
| 编辑、重试 | 点击自己的消息选 `edit`。失败的提问下方和气泡菜单中会出现 `Retry`，确认后用当前模型重发。两者都会分叉，保留原会话 |
| 重命名、归档 | 点击右下角或当前会话的 `···`，通过「已归档」或 `/archive` 恢复会话 |
| 命令和项目引用 | `Ctrl+K` 搜索命令，在行首或空白后输入 `@` 引用项目路径 |
| 添加文件（macOS） | 点击右下角的 `···` 选择「添加文件」，`Ctrl+V` 粘贴剪贴板图片，`Ctrl+G` 添加或移除附件 |
| 用量、压缩、导出 | 点击右下角的用量或输入 `/context` 查看 Context window、输入输出、缓存读取和费用。`/compact` 执行压缩，`/export` 导出 HTML |
| Rex 工作区与分屏 | 在右下角 `···` 中选择「切换 Rex 工作区」，也可按 `⌘K`。输入 `/split` 打开右侧分屏终端 |
| 查看、切换分支 | 点击左下角当前分支或输入 `/branch`。`/status` 查看概览，`/diff` 只读查看未暂存和已暂存的差异、未跟踪文件名，方向键滚动 |
| 模型、推理级别 | 点击输入框底边的模型名或推理级别。`Ctrl+P`、`Ctrl+L` 或 `/model` 选择模型，`Shift+Tab` 循环推理级别，`Ctrl+T` 或 `/thinking` 打开菜单 |
| 局部复制、引用 | 拖选文字，松开自动复制。点击输入框上方提示中的「引用」插入选段。`Ctrl+Y` 切换终端原生选择 |
| 长文本粘贴 | 超过 12 行或 1200 字符会折叠。点击展开，光标紧跟折叠块时按退格可删除整块，发送时保留原文 |
| 复制整条回复、历史输入 | 点击回复下方的双页图标，或输入 `/copy` 复制最后一条回复。输入框按 `↑` / `↓` 翻阅历史提问 |
| 代码 | 点击 `view` 旁的双页图标获取整块代码。超过 14 行默认折叠，点击 `view` 后用方向键横移或滚动 |
| 展开思考过程与工具 | 点击 `▸` 查看步骤，再点击单项查看内容。`Ctrl+O` 展开或收起全部，`Tab` 聚焦后用方向键和 `Enter` 操作 |
| 滚动聊天 | 滚轮、`PgUp` 或 `PgDn`，`Ctrl+End` 跟随最新消息 |
| 查看快捷键、退出 | `F1` / `/help`、`Ctrl+Q`（或空闲时 `Ctrl+C`） |

点击输入框下方的 `»` 展开会话栏，点击 `«` 收起。窄屏下点击 `»` 会打开会话搜索。Rex 工作区通过 Rex 自带的工作区切换器管理。 [Rex 操作文档](https://www.superlogical.com/rex/docs/reference/mac-actions)

回复下方的复制和分叉图标旁会显示模型、耗时和平均输出速率（tok/s）。数据缺失时只显示可用项。Rex 使用终端图形协议显示图标，其他终端使用字符。向终端发出复制请求或打开分叉会话后，对应图标显示绿色 `✓`，1.5 秒后恢复。重试可能再次执行命令或工具，分叉不会回滚工作区文件。

在正文中选择 `/model`、`/thinking` 等内置命令时，原文保留在输入框中。选择 Pi 技能或模板时，命令会放到草稿开头，确认后再发送。

输入 `@` 后可逐层浏览或模糊搜索文件（在空选择器中再按一次 `@` 可输入字面 `@` 字符），在搜索框中输入 `app:120-180` 可附加行号范围并插入 `@路径:120-180`。选择器把相对路径及行号插入草稿，Pi 按需读取文件。搜索跳过隐藏项、符号链接和 node_modules，最多遍历 3000 个目录、15000 个文件。点击回答中的项目内文件路径可在编辑器中打开。

按 `Ctrl+G` 选择「从磁盘选择文件」可多选项目外的文件，支持 PNG、JPEG、GIF、WebP 和 UTF-8 文本。单个文本文件最多 128 KiB，每条消息的附件合计最多 16 MiB。文件先进入当前会话的草稿，发送时才将内容交给 Pi 和模型，Pi 会在会话历史中保存消息。图片可以单独发送，当前模型不支持图片时可按 `Ctrl+P` 切换模型后发送。macOS 上用 `⌘V` 粘贴文字，用 `Ctrl+V` 粘贴截图。

在 macOS 上，点击已发送的图片消息或打开附件管理可预览图片。附件与滚动位置仅在本次运行中保留。未发送的文字草稿按项目和会话以明文保存在 Pi 配置目录的 `pi-chat/local`，文件权限为 `0600`。同一项目共用一份空白会话草稿。清空输入框会移除对应的草稿文件。

归档与置顶仅修改 Pi Chat 的本地索引，标记分别存放在 `pi-chat/archive` 和 `pi-chat/pins`。归档后会话立即从侧栏和普通搜索中隐藏，当前对话与草稿保持打开。通过「已归档」或 `/archive` 恢复后，原来的置顶状态也会保留。

分支菜单针对 `--cwd` 指定的项目，只列出本地分支。Git 会在切换将覆盖工作区修改时保留原分支和修改，并让 Pi Chat 显示原因。 [Git 分支切换文档](https://git-scm.com/docs/git-switch)

支持由 Pi RPC 转发的选择、确认、文本输入和多行编辑对话框。依赖 Pi 原生终端组件的扩展交互受 RPC 模式限制。 [Pi 扩展交互参考](https://docs.pi.dev/latest/rpc-extension-ui)

## 许可

[MIT](LICENSE) © 2026 0xWryan
