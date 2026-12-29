# Pi Chat

[简体中文](README.md) · [User guide](docs/usage.en.md) · [Collaboration](docs/collaboration.en.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)

Pi Chat is a terminal workspace for coding with [Pi](https://docs.pi.dev/latest/rpc). Search and fork conversations, inspect Git changes, and hand a task to another terminal window. You can also run Claude Code or Codex directly.

**Use an interactive terminal on macOS or Linux.** Rex optionally adds workspace switching, split panes and graphical icons. Native Windows is unsupported and WSL is untested.

The interface follows your system locale and defaults to English outside Chinese locales. Use `pi-chat --lang en` for one launch or **F2 → Interface language** to save a preference for the next launch. Press **Ctrl+K** to search built-in commands in English or Chinese.

On Linux desktops, install Zenity or KDialog for file selection, wl-clipboard or xclip for PNG pasting and xdg-utils for previews. Without a desktop, Ctrl+G still inserts project paths.

![Pi Chat startup, command palette and peer command completion](https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/docs/assets/terminal-en.gif)

[Static screenshot of the command palette](https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/docs/assets/commands-en.png)

Press **Ctrl+R** (or click `◷` in the footer) for sessions, **Ctrl+K** for all commands, **F2** for settings and **F1** for shortcuts (`Tab` for all bindings). Use `/diff` for Git changes and `/window` for local window collaboration. Function keys F3–F10 remain customizable under **F2 → Function keys** alongside [equivalent commands](docs/usage.en.md).

## Install and sign in

Use Node.js 22.19 or newer (24 recommended), npm, Git, curl and realpath. The bundled Pi runtime and its undici dependency set the Node.js minimum. Your global npm prefix must be writable and its bin directory on your PATH. For a local build without a global installation, see [development instructions](CONTRIBUTING.md). Review the [installer](scripts/install.sh) before running it. It builds GitHub's main branch and installs the client globally with a matching Pi runtime.

```sh
curl -fsSL https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/scripts/install.sh | sh
```

Run `pi-chat login PROVIDER --lang en` with your Pi provider ID to sign in and launch the client. For API keys, add `--api-key` and enter the key at the prompt. Alternatively, run `pi-chat pi`, enter `/login`, then exit Pi. Existing Pi users can reuse their credentials, extensions and sessions. Start in a directory you trust Pi to read and modify.

```sh
pi-chat --lang en
```

While connecting, type, paste, or attach files. Press Enter to send one message when Pi is ready. Esc or editing cancels automatic sending and keeps the draft. Commands starting with `/` or `!` are never queued at startup. If startup fails, press Ctrl+R to retry, then Enter to send the draft.

Run `pi-chat doctor --startup` in a trusted directory to measure the first RPC response. It launches Pi and loads extensions without sending a model prompt. `pi-chat doctor --terminal` estimates keyboard and clipboard support from the environment.

Run `pi-chat --profile-startup` and quit with Ctrl+Q to see elapsed milliseconds since Node.js started. Subtract `rpc_start` from `get_state` for the first Pi response and `ui_ready` from `ready` for the remaining wait after UI initialization. A negative wait means Pi finished first. The launcher respects `NODE_COMPILE_CACHE` and otherwise uses `${XDG_CACHE_HOME:-$HOME/.cache}/rex-pi-chat/node`. Set `NODE_DISABLE_COMPILE_CACHE=1` to compare without caching.

Ask “Where do the tests live in this project?” Press Esc to stop generation, F1 for help or Ctrl+Q to quit.

| Goal | Action |
| --- | --- |
| Reference a project file | Type `@` and select a path |
| Find a session | Press Ctrl+R |
| Fork a conversation | Click the fork arrow below a reply. This leaves files unchanged |
| Check Git changes | Enter `/status` or `/diff` |
| Ask an external CLI to review changes | Enter `@codex Review the current diff` or `@claude Review the current diff`. Install and authenticate the relevant CLI separately |
| Inspect agent progress | Enter `/agents` |

## Hand off a task

On first launch, local listening stays off quietly without a blocking prompt so you can start chatting right away. Open `/window` or **F2 → Window collaboration** when you want to opt in (corrupted config files keep listening off and show a non-blocking warning). Once enabled, windows in different projects can see each other and discover working directories. By default, each task, handoff, steering request or request to read a reply needs approval within 25 seconds. Only use `--peer-policy auto` if you trust all local peers.

Open **F2 → Peer collaboration** to change the policy for this window and future launches. Existing windows keep their own policy. Compare the current and saved policies and use **Apply saved default** to adopt changes from another window. Enable auto-accept for this window only or save it for all projects. Both require an extra confirmation. Click **Peer:auto** (**P:auto** in narrow windows) in the footer to review the policy. Launch with `pi-chat --no-listen` to prevent discovery from startup, or `pi-chat --peer-policy confirm` to temporarily require approval. CLI overrides last for the current window only and take priority over saved preferences. You can still send tasks to other windows and use external tools.

Start a second window with `pi-chat --name reviewer`. In the first window, open `/window`, choose `@reviewer` → **Hand off context** → **Prefill draft only** and approve the request in the second window to prefill the other window's empty composer. Review the summary there before sending it. Choose **Hand off and request execution** to start the task upon approval. Summaries can include paths, recent prompts and reply excerpts. See the [collaboration guide](docs/collaboration.en.md).

## Update or remove

Run `pi-chat doctor` to check executable availability and terminal context, or `pi-chat doctor --json` for an issue report. Add `--pi PATH` to check a custom Pi executable. Missing Pi or Git returns exit code 1. Optional tools and redirected output do not affect the exit code. This check does not start agents or verify credentials.

Exit Pi Chat before running `pi-chat update`. Script installs follow GitHub's main branch. Stable release packages follow npm's latest tag. To remove the global client, run `npm uninstall -g rex-pi-chat`. Pi credentials, sessions and drafts remain on disk. Unsent text drafts are stored in plain text under `pi-chat/local` in the Pi configuration directory.

Maintainers can follow the [release and recovery guide](docs/releasing.en.md).

[Changelog](CHANGELOG.md) · [Report a security concern privately](SECURITY.md)
