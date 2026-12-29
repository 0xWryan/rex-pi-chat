# Pi Chat 弹窗与交互瘦身方案

**待评审提案，基于 `18fa4f2`，尚未修改代码。** 旨在给后续瘦身迭代建立清晰边界与实施顺序。

## 1. 产品气质与设计准绳

Pi Chat 的定位不是“纯键盘苦行僧 CLI”，而是**终端里兼顾鼠标直觉与键盘效率的轻量工作台**。它的核心气质应保持五个词：**克制、简洁、精准、明确、聚焦**。

瘦身的目标**不是追求把弹窗数量压到最低**，也不是盲目照搬其他 CLI 把便利操作硬塞回命令行；而是把“省心的便利弹窗”留下来打磨顺手，把“制造犹豫、打断心流、层层套娃”的冗余结构清理干净。

后续所有 UI 增删均遵循三条判准：

1. **一件事只留一个入口（精准、明确）**：同一心智不再分裂成多个同名/近义弹窗和重复入口。
2. **便利弹窗一跳直达，重流程最多两层（简洁、聚焦）**：点开即选、不污染对话流；消灭“列表 → 动作菜单 → 二次跳转”的俄罗斯套娃。
3. **主界面安静留白，能力按需浮现（克制）**：减少常驻挂件与功能键压迫感，首屏不弹权限/策略拦截框，把视觉焦点还给对话与输入框。

## 2. 现状盘点（基于 `18fa4f2`）

| 维度 | 当前事实 | 源码位置 |
| --- | --- | --- |
| `MenuKind` 数量 | **48 种**，统一路由到居中暗底的 `DialogPanel` | [src/app-helpers.ts](../../src/app-helpers.ts)、[src/panels.tsx](../../src/panels.tsx) |
| 独立浮层与停靠区 | 4 种（`SlashPopup`、`SubagentPanel`、`TodoDock`、`PictureViewer`）+ Pi RPC 扩展对话框 | [src/chat-screen.tsx](../../src/chat-screen.tsx) |
| 内置斜杠命令 | **51 个**（含 5 个隐藏兼容项 + 2 个动态别名 `/btw`、`/review`） | [src/commands.ts](../../src/commands.ts)、[src/command-palette.ts](../../src/command-palette.ts) |
| 全局入口与常驻挂件 | `F1–F10` 全占满 + 14 个 `Ctrl` 键 + 右下角 `☰`（17–20 项）+ 状态栏常驻「会话详情」+ 首启自动弹 `peerPolicy` | [src/shortcuts.ts](../../src/shortcuts.ts)、[src/use-workbench-menus.ts](../../src/use-workbench-menus.ts)、[src/app.tsx](../../src/app.tsx) |

造成“臃肿感”的四个核心病灶：

- **概念重影**：`sessions` / `dashboard` / `archive` 渲染同一个单列会话中心；`fork` 与 `rewind` 执行完全同一段代码；`collab`、`SubagentPanel`、`peers` 三套协作入口交叉；`☰`、`Ctrl+K`、`/` 三个“总入口”高度重合。
- **多层套娃**：`/inspect` 3 层、`/tasks` 3 层、`/window` 3–4 层、`/queue` 2 层（操作一次还自动关闭）、`/plan` 2 层、`/btw` 4 层、`/code-review` 8+ 子页。
- **入口过载**：`F3–F10` 全部绑成弹窗启动器并衍生出 2 层 `keys` 改键弹窗；`☰` 塞进近 20 项；首次启动即弹窗拦截用户。
- **低频杂项弹窗化**：18 行静态更新日志（`changelog`）、3 选项语言（`language`）、4 选项主题（`/theme`）各自独占弹窗。

## 3. 分类处置清单

### 3.1 坚定保留的便利弹窗与底线

这些弹窗符合“一跳直达、不污染对话、鼠标键盘皆顺手”原则，或属于 [P0 核心防线](../p0.md) 与底层协议必需，**保留不删**：

| 弹窗 / 组件 | 保留理由 | 源码位置 |
| --- | --- | --- |
| `sessions`（会话中心） | 高频刚需，单列 + Tab 筛选 + 正文搜索摘要体验清晰 | [src/app.tsx](../../src/app.tsx)、[src/workbench.ts](../../src/workbench.ts) |
| `models`、`levels` | 模型选择与极轻的推理级别 compact 选单，键盘可直切、鼠标一点可见全量选项 | [src/menu-actions.ts](../../src/menu-actions.ts) |
| `context` | 点击底栏用量查看占比并可一键压缩，`Esc` 关闭不污染对话流 | [src/menu-actions.ts](../../src/menu-actions.ts) |
| `diff`（含本轮变更） | 双栏审阅工作区或本轮修改，核心编码工作流 | [src/use-command-actions.ts](../../src/use-command-actions.ts)、[src/row-actions.ts](../../src/row-actions.ts) |
| `outline` | 配合右侧留白提问导航（`─`/`━`）实时联动定位长对话，标志性体验 | [src/menu-actions.ts](../../src/menu-actions.ts)、[src/chat-viewport.tsx](../../src/chat-viewport.tsx) |
| `attachments`、`files` | `Ctrl+G` 管附件大小/预览/删除；`/files` 补足不知道文件名时的目录浏览场景 | [src/attachment-actions.ts](../../src/attachment-actions.ts) |
| `rename` 等就地单行输入 | 从列表内改名不打断、不覆盖主输入框草稿，体验优于退回主框敲命令 | [src/use-dialog.ts](../../src/use-dialog.ts) |
| `code` 查看器、`PictureViewer` | 代码块/回复全屏查看（含查找/横滚/复制）与图片放大预览 | [src/row-actions.ts](../../src/row-actions.ts)、[src/pictures.tsx](../../src/pictures.tsx) |
| `retry`（失败气泡重试确认） | **P0-01 / P0-09 永久防线**：必须保留原会话显式确认，不可省略 | [src/row-actions.ts](../../src/row-actions.ts)、[docs/p0.md](../p0.md) |
| `supervisor`、Pi `extension` 对话框 | 子代理人工决策与 Pi RPC 扩展交互，协议必需 | [src/app.tsx](../../src/app.tsx)、[src/app-helpers.ts](../../src/app-helpers.ts) |
| `commands`（`Ctrl+K`）、`help`（`F1`） | 全量命令检索入口与精简快捷键速查（移除冗余用量与 F3–F10 项） | [src/command-palette.ts](../../src/command-palette.ts)、[src/menu-actions.ts](../../src/menu-actions.ts) |
| `message`（气泡/右键上下文操作） | 鼠标点击/右键直达复制、引用、编辑、重试，保留但不再让归档确认借壳其标题 | [src/row-actions.ts](../../src/row-actions.ts)、[src/session-actions.ts](../../src/session-actions.ts) |

### 3.2 直接去重与清理

| 现状 | 处置方案 | 兼容策略 |
| --- | --- | --- |
| `dashboard`、`archive` | 与 `sessions` 合并为单一 `MenuKind: 'sessions'`，通过初始 `tab` 区分入口 | `/dashboard`、`/archive` 作为命令别名继续直达对应 Tab |
| `fork` 与 `rewind` | 合并为单一「回溯分叉」弹窗（内部共享同一实现） | 保留 `/fork` 与 `/rewind` 别名，`Esc Esc` 不变 |
| `related` | 移除独立弹窗；查看父/子分叉收拢到会话中心「分叉」Tab 或分支树；点击分叉横幅直接切换或跳分支树 | 无独立命令，不影响外部入口 |
| `changelog` | 移除弹窗，改为与 `/status` 一致的 `chat.addNotice(...)` 行内输出 | `/changelog` 仍可用 |
| `language`、`theme` 独立弹窗 | 语言（3 项）在 `settings` 内按 `Enter` 原地循环切换；`/theme` 无参直接打开 `settings` 并定位到主题行 | `/theme <preset>` 命令行直切保留 |
| `keys`（2 层改键弹窗）+ `F3–F10` 默认绑定 | 移除 `F3–F10` 弹窗启动器及两层 `keys` 弹窗；仅保留 `F1` 帮助、`F2` 设置与精简核心 `Ctrl` 键 | 保留配置读取容错，不因旧 `settings.json` 中的 `keys` 字段报错 |
| `tools`（`F5`）、`history`（`F6`） | 取消功能键与 `☰` 入口，退居按需命令；进一步评估 `/tools` 是否整体移除（聊天流已有工具分组、`Tab` 聚焦、`Ctrl+O` 展开与右键查看全量输出） | 至少第一阶段保留 `/history` 命令 |

### 3.3 拍平嵌套（消除“菜单套菜单”）

| 现有链路 | 当前层数 | 目标形态 |
| --- | --- | --- |
| `inspect` → `inspectList` → `inspectDetail` | 3 层 | **1 个带 Tab 的双栏面板**（`MCP \| Skills \| Extensions \| Agents \| Rules`），左列表可搜索、右实时预览，按需 `Enter` 全屏看长文 |
| `queue` → 二级 `queueActions` | 2 层（单次操作即关闭） | **单层实时队列面板** + 列表内单键连续操作：`e` 取回编辑、`K/J` 调序、`Enter` 立即发送、`d` 删除、`p` 暂停/恢复（见[运行中交互设计](2026-12-28-running-task-interactions.md)） |
| `tasks` → `actions` → `taskLog` | 3 层 | **单层后台任务面板**（保留右侧日志预览）+ 单键：`Enter` 进 `code` 全屏日志、`q` 引用末尾、`r` 重启、`x` 停止，移除中间 `actions` 与独立 `taskLog` |
| `plan` → 按 `v` 进 `code` | 2 层 | **单层可滚动 Plan 正文视口**，取消占去 1/3 宽度的左栏固定按钮，底部一行单键提示：`a` 批准、`s` 修改、`c` 复制、`Esc` 退出 |
| `branches` + `worktree` | 2 个独立 Git 弹窗 | 合并为 **1 个双 Tab Git 切换弹窗**（`分支 \| Worktree`），在 Worktree 页按 `+` 或 `/worktree <名称>` 新建 |
| `collab` + `peers` → `actions` → `handoff` | 3–4 层 + 与 `SubagentPanel` 重叠 | 运行中任务归 `SubagentPanel`；历史委派与本机窗口合并为 **1 个双 Tab 协作弹窗**（`任务 \| 窗口`）。「窗口」页内用单键拍平：`Enter` 发任务、`h` 交接（默认预填，加键请求执行）、`r` 看最近回复、`n` 改当前窗口名 |
| `btw`（临时追问） | 4 层列表菜单状态机 | 重构为**单层紧凑悬浮问答卡**：上方来源摘要与回答（可滚动），下方输入框，底部一行单键（`Enter` 预览/发送、`Q` 引用到草稿、`C` 复制、`P` 查看完整请求包、`Esc` 收起），保留独立上下文与计费前确认 |
| `code-review`（多模型代码审查） | 8+ 子页向导 | 压平为 **2 阶段界面**：① 发起确认页（Tab 切范围、就地展开勾选文件与模型、底部确认启动）；② 审阅页（双 Tab：`问题 \| 来源与日志`，单键采纳/忽略/重试/生成修复草稿），不削弱快照校验与计费确认 |

### 3.4 主界面与入口减噪

| 位置 | 当前问题 | 瘦身调整 |
| --- | --- | --- |
| 首次启动 | 自动弹出 `peerPolicy` 打断用户首次使用 | 取消首启自动弹窗；本机监听默认关闭，等用户主动打开 `/window` 或在 `F2` 设置中开启时再引导确认 |
| 右下角 `☰` 菜单 | 堆砌 17–20 项，重复列出命令面板、快捷键、工具记录、输入历史等 | 收敛为 **6–7 项当前会话高频鼠标动作**：新建会话、重命名、分叉会话、置顶/归档、添加文件、设置、命令面板（`Ctrl+K`） |
| 状态栏空闲态 | 常驻可点击的「会话详情」文字按钮 | 移除常驻按钮，还状态栏留白；`/inspect` 与命令面板仍可随时打开 |
| `settings`（`F2`） | 混入 3 层 `peerPolicy`、2 层 `keys`、`language` 子弹窗 | 保持单一扁平分组列表，全部偏好原地切换（仅将窗口协作设为 `auto` 时保留一次风险确认） |
| `help`（`F1`） | 顶部混入用量摘要，下方塞满自定义 F3–F10 与几十条映射 | 聚焦真正常用的核心快捷键，一屏可读完 |

## 4. 瘦身预期对照

| 指标 | 当前（`18fa4f2`） | 瘦身目标 |
| --- | --- | --- |
| `MenuKind` 类型数 | 48 | **~16–18**（削减约 63%） |
| 高频弹窗最大嵌套层数 | 3–8 层 | 常规 **1 层**，复杂工作流 **≤ 2 层** |
| 默认功能键占用 | `F1–F10` 全部占用 | 仅 `F1`（帮助）、`F2`（设置） |
| 右下角 `☰` 菜单项数 | 17–20 项 | **6–7 项** |
| 首屏自动拦截弹窗 | 1 个（`peerPolicy`） | **0 个** |

## 5. 不可破坏的约束

每阶段落地必须同时满足 [项目约定](../../AGENTS.md) 与 [P0 核心功能验收清单](../p0.md)：

1. **P0-01 至 P0-10 全量不退化**：尤其保留失败气泡原地重试的显式确认（`retry`）、流式输出下草稿与弹窗不互扰（P0-05）、切换会话与异步取消隔离（P0-06/P0-07/P0-09）、退出清理不卡死（P0-10）。
2. **已定界面规范不变**：暖灰白默认深色主题（`#D1CFC8`）、`sessionInfo` / `muted` 配色分工、按钮不加多余方括号、会话中心全宽度单列、右侧提问导航仅占留白不挤压正文不画滚动条。
3. **安全与计费边界不放松**：`btw`、多模型 `code-review`、`peerPolicy` 开启自动接收、归档确认、失败重试均保留显式确认；绝不因减少层级导致误发请求或静默计费。
4. **窄屏与键鼠等价**：所有合并后的 Tab 面板与单键热键必须同步核对窄屏（如 50–64 列）与宽屏（100+ 列），所有单键操作均有明确可见提示且鼠标可达；搜索输入态不误触发字母单键。
5. **平滑兼容旧命令与配置**：旧命令（`/dashboard`、`/archive`、`/fork`、`/peers`、`/peer`、`/peer-to-peer`）保留别名路由但不占用补全噪音；旧 `settings.json` 中的遗留键位字段安全忽略。

## 6. 分阶段实施路线

按风险由低到高拆成 3 个独立可验收阶段，每阶段均执行 `npm run check`、`npm run test:p0`、真实 PTY 验证，并按 [Rex Review 工作流](../../skills/rex-review/WORKFLOW.md) 完成复审：

### Phase 1：去重、减噪、清理杂项（立竿见影，风险最低）

- **范围**：
  - 合并 `dashboard`/`archive` → `sessions`、`fork` → `rewind`，移除 `related` 独立弹窗。
  - `changelog` 改 `chat.addNotice` 行内输出；`language` 与 `/theme` 收回 `settings` 原地切换。
  - 取消首启自动弹 `peerPolicy`；移除状态栏常驻「会话详情」；精简 `☰` 菜单至 6–7 项；精简 `F1` 帮助。
  - 卸载 `F3–F10` 弹窗启动器与 2 层 `keys` 改键弹窗；取消 `tools`/`history` 的功能键与 `☰` 入口。
- **主要文件**：[src/app-helpers.ts](../../src/app-helpers.ts)、[src/commands.ts](../../src/commands.ts)、[src/shortcuts.ts](../../src/shortcuts.ts)、[src/app.tsx](../../src/app.tsx)、[src/chat-viewport.tsx](../../src/chat-viewport.tsx)、[src/use-workbench-menus.ts](../../src/use-workbench-menus.ts)、[src/menu-actions.ts](../../src/menu-actions.ts)、[src/settings-menu.ts](../../src/settings-menu.ts)、[docs/usage.md](../usage.md)。

### Phase 2：拍平高频套娃弹窗（交互爽感跃升）

- **范围**：
  - `inspect` 3 层合为单层 Tab 双栏（移除 `inspectList`、`inspectDetail`）。
  - `queue` 改为单层实时列表 + 单键调序/编辑/立即发送/删除/暂停。
  - `tasks` 移除中间 `actions` 与独立 `taskLog`，列表内单键操作 + `code` 全屏日志。
  - `plan` 改为单层可滚动全文视口 + 底栏单键（`a`/`s`/`c`/`Esc`）。
  - `branches` + `worktree` 合并为双 Tab Git 切换弹窗。
  - `collab` + `peers` 合并为双 Tab「协作」弹窗，拍平 `peers` → `actions` → `handoff`。
- **主要文件**：[src/use-dialog.ts](../../src/use-dialog.ts)、[src/use-dialog-layout.ts](../../src/use-dialog-layout.ts)、[src/use-pending-queue.ts](../../src/use-pending-queue.ts)、[src/use-workbench-menus.ts](../../src/use-workbench-menus.ts)、[src/plan-review.ts](../../src/plan-review.ts)、[src/peer-menu.ts](../../src/peer-menu.ts)、[src/panels.tsx](../../src/panels.tsx)。

### Phase 3：特色工作流交互重构（深度聚焦）

- **范围**：
  - `/btw`（[src/use-side-question.ts](../../src/use-side-question.ts)）脱离通用列表菜单，重做为单层紧凑悬浮问答卡。
  - `/code-review`（[src/use-review.ts](../../src/use-review.ts)）从 8+ 子页压缩为「发起确认页 + 问题/来源双 Tab 审阅页」2 阶段界面。
- **重点核查**：异步取消、切换会话隔离、主任务并发、计费前配置摘要绑定、搜索输入不吞单键。

## 7. 动工前待拍板事项

在开始 **Phase 1** 之前，建议确认以下 5 个边界取舍（均有推荐默认值）：

1. **`/tools` 与 `/history` 去留**：推荐 Phase 1 先保留命令入口、只撤出 `F5`/`F6` 与 `☰`；还是干脆直接删掉 `/tools`？
2. **`/tree`（分支树）归属**：推荐与 `rewind` 合为同一弹窗的两个视图（时间线 / 分支树），还是保留 `/tree` 作为低频独立命令？
3. **`F3–F10` 与 `keys` 清理力度**：推荐彻底移除 `F3–F10` 绑定与 `keys` 弹窗（仅留 `F1`/`F2`）；若你平时习惯按其中某 1–2 个 F 键，请指出保留哪几个。
4. **状态栏「会话详情」按钮**：推荐彻底移除（需要时走 `/inspect` 或 `Ctrl+K`），保持状态栏在空闲时完全干净。
5. **首次启动取消 `peerPolicy` 自动弹窗后**：推荐静默默认关闭本机监听，仅在用户首次打开 `/window` 时引导确认（欢迎页不再增加额外提示行）。
