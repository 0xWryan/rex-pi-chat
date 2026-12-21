# Pi Chat

[简体中文](README.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)

Pi Chat is a terminal workspace for coding with [Pi](https://docs.pi.dev/latest/rpc). Search and fork conversations, inspect Git changes, and hand a task to another terminal window. You can also run Claude Code or Codex directly.

Run `pi-chat --lang en` or set `PI_CHAT_LANG=en` for English. The default is Simplified Chinese. Any interactive terminal on macOS or Linux can run the core client. Rex adds workspace switching, split panes and graphical icons. On Linux desktops, install Zenity or KDialog for file selection, wl-clipboard or xclip for PNG pasting and xdg-utils for previews. Without a desktop, Ctrl+G still inserts project paths.

![Pi Chat startup, command palette and peer command completion](docs/assets/terminal-en.gif)

[Static screenshot of the command palette](docs/assets/commands-en.png)

## Install and sign in

Use Node.js 22.19 or newer (24 recommended), npm, Git, curl and realpath. Your global npm prefix must be writable and its bin directory on your PATH. The [installer](scripts/install.sh) builds GitHub's main branch and installs the client globally with a matching Pi runtime.

```sh
curl -fsSL https://raw.githubusercontent.com/0xWryan/rex-pi-chat/main/scripts/install.sh | sh
```

Run `pi-chat login PROVIDER --lang en` with your Pi provider ID to sign in and launch the client. For API keys, add `--api-key` and enter the key at the prompt. Alternatively, run `pi-chat pi`, enter `/login`, then exit Pi. Existing Pi users can reuse their credentials, extensions and sessions. Start in a directory you trust Pi to read and modify.

```sh
pi-chat --lang en
```

Ask “Where do the tests live in this project?” Press Esc to stop generation, F1 for help or Ctrl+Q to quit.

| Goal | Action |
| --- | --- |
| Reference a project file | Type `@` and select a path |
| Find a session | Press Ctrl+R |
| Fork a conversation | Click the fork arrow below a reply. This leaves files unchanged |
| Check Git changes | Enter `/status` or `/diff` |
| Ask an external CLI to review changes | Enter `/codex --sandbox read-only Review the current diff` or `/claude Review the current diff`. Install and authenticate the relevant CLI separately |
| Inspect agent progress | Enter `/agents` |

## Hand off a task

On first launch, no listener or discovery record is created until you opt in. Choose **Enable and ask each time** or **Stay off** to save your preference. Esc leaves this window off and asks again next time. Windows in different projects can see each other and discover working directories. By default, each task, handoff, steering request or request to read a reply needs approval within 25 seconds. Only use `--peer-policy auto` if you trust all local peers.

Open **F2 → Peer collaboration** to change the policy for this window and future launches. Existing windows keep their own policy. Compare the current and saved policies and use **Apply saved default** to adopt changes from another window. Enable auto-accept for this window only or save it for all projects. Both require an extra confirmation. Click **Peer:auto** (**P:auto** in narrow windows) in the footer to review the policy. Launch with `pi-chat --no-listen` to prevent discovery from startup, or `pi-chat --peer-policy confirm` to temporarily require approval. CLI overrides last for the current window only and take priority over saved preferences. You can still send tasks to other windows and use external tools.

Start a second window with `pi-chat --name reviewer`. In the first window, check `/peers`, then enter `/peer-to-peer @reviewer` and approve the request in the second window to prefill the other window's empty composer. Review the summary there before sending it. Adding a goal after the name starts the task upon approval. Summaries can include paths, recent prompts and reply excerpts. See the [collaboration guide in Chinese](docs/collaboration.md).

## Update or remove

Run `pi-chat doctor` to check executable availability and terminal context, or `pi-chat doctor --json` for an issue report. Add `--pi PATH` to check a custom Pi executable. Missing Pi or Git returns exit code 1. Optional tools and redirected output do not affect the exit code. This check does not start agents or verify credentials.

Exit Pi Chat before running `pi-chat update`. Script installs follow GitHub's main branch. Stable release packages follow npm's latest tag. To remove the global client, run `npm uninstall -g rex-pi-chat`. Pi credentials, sessions and drafts remain on disk. Unsent text drafts are stored in plain text under `pi-chat/local` in the Pi configuration directory.

For a source checkout, see [development instructions](CONTRIBUTING.md).

[Changelog](CHANGELOG.md) · [Report a security concern privately](SECURITY.md)
