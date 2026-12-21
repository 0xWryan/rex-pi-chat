# Contributing to Pi Chat · 参与贡献

Bug reports, documentation fixes and focused code changes are welcome in English or Chinese. 欢迎用中文或英文提交问题、文档修正和代码改动。

## Local development · 本地开发

Use macOS or Linux, Node.js 22.19+ (24 recommended), npm, Git and realpath. Terminal tests also need Python 3 with the standard `pty` module. Run these commands from the repository root. 在仓库根目录执行以下命令。

```sh
npm ci
npm run check
npm start
```

`npm test` compiles TypeScript and runs the test suite. `npm start` launches an interactive session and uses your local Pi configuration. To work in another directory, use `npm start -- --cwd /path/to/project`.

`npm run check` checks Biome lint errors, formatting, types and shell syntax, then runs the test suite. Use `npm run dev` for watch builds, `npm run typecheck` for types only, `npm run test:e2e` for isolated terminal tests and `npm run benchmark` for layout and search timings.

终端测试需要 Python 3 标准库的 `pty` 模块。测试前会自动编译。交互启动会使用本机 Pi 配置。单独运行测试文件前请先重新构建，例如以下命令只运行协作测试。

```sh
npm run build
PI_CHAT_LANG=zh-CN node --test tests/orchestrator.test.mjs
```

Biome checks lint errors throughout `src` and `tests`. Formatting is incremental. Run `npm run format` on the files listed in `biome.json` and add new modules to that list. The existing `app.tsx` has a temporary exception for exhaustive hook dependencies. Review dependencies manually there. Other hook rules remain enabled.

`npm run check` 包括静态检查、格式、类型、Shell 语法和测试。格式检查只覆盖 `biome.json` 列出的文件。新增模块时请更新列表。请人工检查 `app.tsx` 中 Hook 的依赖项，该文件暂时豁免依赖完整性规则。

## Code map · 代码入口

| Area | Start here | Related tests |
| --- | --- | --- |
| CLI and terminal / 启动与终端 | [main](src/main.tsx), [terminal](src/terminal.ts) | [layout](tests/terminal-layout.test.mjs), [PTY](tests/terminal-e2e.test.mjs), [platform](tests/platform.test.mjs) |
| Commands and shortcuts / 命令与快捷键 | [registry](src/commands.ts), [palette](src/command-palette.ts), [dispatch](src/command-executor.ts), [keyboard](src/keyboard.ts) | [onboarding](tests/onboarding.test.mjs), [PTY](tests/terminal-e2e.test.mjs) |
| Input and menus / 输入与菜单 | [app](src/app.tsx), [settings](src/settings-menu.ts), [viewport](src/chat-viewport.tsx), [locale](src/locale.ts) | [UI](tests/ui-app.test.mjs), [input](tests/text-input.test.mjs) |
| Sessions and Pi RPC / 会话与通信 | [chat](src/chat.ts), [rpc](src/rpc.ts) | [chat](tests/chat.test.mjs), [RPC](tests/core-rpc.test.mjs) |
| Agent collaboration / 多窗口协作 | [orchestrator](src/orchestrator.ts), [peers](src/peer-bus.ts), [menu](src/peer-menu.ts) | [orchestration](tests/orchestrator.test.mjs), [agents](tests/subagents.test.mjs) |

## Issues and pull requests · 问题与改动

For security concerns, follow [SECURITY.md](SECURITY.md). 安全问题请通过私密渠道反馈。

For startup issues, review the output of `pi-chat doctor --json` before sharing. 源码环境可运行 `npm run --silent start -- doctor --json`，请检查输出后再分享。

- Include steps to reproduce, expected and actual behavior, OS, terminal, install method and the output of `node -v`, `pi-chat --version` and `pi-chat pi --version`. 提交问题时请附复现步骤、预期与实际结果、系统、终端、安装方式和版本信息。
- Remove credentials, private paths and conversation content from logs and screenshots. 请先从日志和截图中移除凭证、私人路径和会话内容。
- Explain the user-visible change and how you tested it. Add a regression test for bug fixes where practical. Describe terminal size and key sequences for UI changes. 请说明用户可见的变化和验证方法，修复问题时尽量补充回归测试。界面变更请注明终端尺寸和按键步骤。
