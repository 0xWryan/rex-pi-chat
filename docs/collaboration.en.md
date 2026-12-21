# Local windows and external agents

[Home](../README.en.md) · [简体中文](collaboration.md) · [User guide](usage.en.md)

Use a handoff to pass context to another Pi Chat window. Use a direct command for a self-contained Claude Code or Codex task.

## Choose who can send work

On the first ordinary launch Pi Chat waits for your choice before creating a listening socket or discovery record. **Enable and ask each time** saves confirmation mode. **Stay off** saves a disabled listener. Esc leaves this window off and asks again next time.

Open **F2 → Peer collaboration** or use `/settings`. The saved policy applies across projects sharing the Pi configuration directory. Changes apply to this window unless a launch flag overrides them. Other open windows keep their current policy. Reopen settings there and use **Apply saved default** to adopt a change.

| Policy | Discoverable | Incoming requests |
| --- | --- | --- |
| Ask every time | Yes | Approve each request separately |
| Disable listener | No | Reject incoming work. You can still find and contact other windows |
| Auto-accept for this window | Yes | Accept tasks, steering, handoffs and reply reads automatically for this run |
| Auto-accept by default | Yes | Also applies to future launches across projects |

Enabling or adopting auto-accept in settings requires a second confirmation with Cancel selected. Click **Peer:auto** or **P:auto** in the footer to review it. Use this mode only if you trust other local processes. Disabling the listener leaves Pi's file, command and external tool permissions unchanged.

Launch with `--no-listen`, `--peer-policy confirm` or `--peer-policy auto` to skip the prompt and override the saved policy for one window. Disabling wins if both options are supplied. Settings then affect future launches only. The default file is `~/.pi/agent/pi-chat/peer.json`. A malformed or unreadable file disables listening unless overridden.

For long paths Pi Chat uses a private `pi-chat-<UID>` directory under the system temporary directory. It must belong to you, have mode `0700` and be a real directory. Unsafe directories or socket paths that remain too long prevent listening.

## Review a request

Listening windows can expose metadata such as names and working directories across projects. In confirmation mode, each task, steering request, handoff (including prefills) and request to read the last reply requires approval. Rejection is selected initially. Requests expire after 25 seconds or when the sender disconnects. The sender supplies its name and previews may be shortened. Decline if the source or task is unclear.

1. Start `pi-chat --name author` and `pi-chat --name reviewer` in separate terminals. Enable confirmation on the receiving side. Use `/peer reviewer` to rename a listening window.
2. Ask the author window to identify the test commands. Check the reviewer's directory in `/peers`.
3. Leave the reviewer idle with an empty composer. Enter `/peer-to-peer @reviewer` in the author window.
4. Approve in the reviewer window. Inspect the draft and add instructions before pressing Enter, or clear it to discard the handoff.

The summary can include the source directory, branch, model, edited paths, tasks, three recent prompts and an excerpt of the last reply. Check whether these are appropriate to share. The receiver uses its own session and directory. Files do not sync. Chinese and English windows preserve the original handoff text.

| Request | After approval or automatic acceptance |
| --- | --- |
| `/peer-to-peer @reviewer` | Prefill a draft |
| `/peer-to-peer @reviewer Check test coverage` | Start the requested task |
| Handoff menu action requesting execution | Start the requested task |
| Model tool `handoff_to_peer` | Start by default. Set `autoSend: false` to prefill |

Check completion in the receiving window. An acknowledgment only confirms receipt. If a window is missing, check the OS user, Pi directory and `PI_CHAT_PEERS_DIR`. Use an ID from `/peers` for duplicate names. Wait for a busy receiver and handle any drafts or attachments before prefilling.

## Run an external CLI

Install and authenticate each CLI separately in the same shell environment. Pi Chat bundles Pi. Try one command at a time.

```text
/claude Identify the test commands and explain how to run them without editing files
/codex --sandbox read-only Review the current diff for missing regression tests
```

Each CLI uses its own account, permissions and billing. A written request to avoid edits does not enforce read-only permissions. Set `PI_CHAT_CLAUDE_BIN` or `PI_CHAT_CODEX_BIN` before launch to specify an executable. Watch progress with `/agents` and inspect changes with `/status` and `/diff`. Use separate working directories for concurrent writers. Stopping or forking leaves existing edits on disk.
