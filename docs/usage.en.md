# Pi Chat user guide

[Home](../README.en.md) · [简体中文](usage.md) · [Collaboration and privacy](collaboration.en.md)

## Delegation and windows

- Try `@pi independently review src/app.tsx`. The main agent delegates to a fresh Pi process in this project using the current model. It receives your current message and context summarized by the main agent without copying the full chat. Only active read, grep, find and ls tools are eligible. Extensions, MCP and skills are disabled. This limits tools but does not sandbox filesystem access.
- Open `/window`. Select this window to rename it or another window to send a task, hand off context or read the latest reply. Handoffs default to prefilling a draft. The older `/peer`, `/peers` and `/peer-to-peer` commands still work.
- For windows named pi, claude or codex, select the window in completion to insert its ID.

## Language and commands

Press **F2 → Interface language** and choose System default, 简体中文 or English. Restart to apply. Pi Chat checks `--lang`, then `PI_CHAT_LANG`, then your saved preference. The first two accept `en` and `zh-CN`. System default clears `pi-chat/language` in your Pi configuration directory. The first nonempty value of `LC_ALL`, `LC_MESSAGES` and `LANG` selects Simplified Chinese for Chinese locales and English otherwise.

Open **Ctrl+K** or **☰ → All commands** to browse groups. Search built-ins by Chinese or English description, command or shortcut. Searching for `/clear` or `/exit` takes you to `/new` or `/quit`. You can still type either alias. If tmux, Zellij or your terminal captures keys, use the footer session button (`◷`) or commands such as `/resume`, `/new`, `/model` and `/settings`. Open **F2 → Function keys** to assign or disable F3–F10 and Ctrl+K/R/G/B/L. Assignments persist in `pi-chat/settings.json` in the Pi configuration directory. **F1** shows essential shortcuts first, and **Tab** switches to all active bindings. Press Ctrl+P inside Commands to toggle a favorite.

## Default function keys

| Key | Alternative | Action |
| --- | --- | --- |
| F3 | Ctrl+R, `/resume`, `/dashboard` | Tab or Shift+Tab switches recent, pinned, forked and archived sessions without losing the query. Ctrl+P toggles pinning. Ctrl+D requests confirmation before archiving. Enter restores on the archive tab. `/archive` opens it directly |
| F4 | `/collab` | One row per run, active work first. Search by task or agent. Enter opens the participants, then Enter shows the selected worker’s trace, output and delegated prompt. Esc goes back. Tab opens window management from the list |
| F5 | `/tools` | Filter all, active, failed or completed calls with Tab. Search names and argument summaries. Enter shows captured output and timing when available. Esc returns to the list |
| F6 | `/history` | Search deduplicated prompts and commands from this process. Enter inserts at the cursor without sending or replacing the draft |
| F7 | `/diff` | Tab filters unstaged, staged and untracked changes. Open a file with Enter. Tab and Shift+Tab review the next or previous filtered entry. Esc returns to the same query and position |
| F8 | Ctrl+K | Browse commands. Exact slash completions rank first |
| F9 | Ctrl+L | Choose a model |
| F10 | Ctrl+G | Manage attachments or reference paths. Check file sizes and remove multiple attachments together after confirmation |

The multiline composer shows the current visual line and total. Alt+Home and Alt+End jump to the start and end when supported. Wide menus show side previews. Narrow layouts prioritize the list.

Use `/changelog` to read release notes at any time.

## Write and send

| Action | Keys or command |
| --- | --- |
| Send or insert a line | Enter sends. Shift+Enter or Alt+Enter adds a line while idle |
| Change a running task | Enter steers it. Alt+Enter queues a follow-up. Use `/queue` or Up on an empty draft to edit, continuously reorder, pause, delete or explicitly send local messages with attachments inline (Enter runs Edit by default, never Send now). Pi-side queue items can be quoted individually or cleared/restored in bulk (text only) |
| Stop or quit | Esc or Ctrl+C stops generation. Ctrl+C while idle or Ctrl+Q quits. F1 opens help |
| Run a shell command | `!command` adds output to context. `!!command` runs locally only |
| Complete a command | Type `/` at the start, after whitespace or directly after Chinese text. Tab completes, Enter selects and Esc dismisses |
| Switch model or thinking | Ctrl+L or `/model` opens model selection. Ctrl+P switches quickly. Shift+Tab cycles thinking levels. Ctrl+T or `/thinking` opens the list |
| Edit a draft | Up and Down recall prompts. Ctrl+X opens your external editor |
| Cut selected draft text | Right-click and choose Cut, or press Cmd+X if your terminal forwards Command keys. Ctrl+Z undoes the cut |

Selecting a built-in such as `/model` inside a prompt preserves your text. A Pi skill or template moves to the beginning of the draft for review. Pastes over 12 lines or 1,200 characters fold until expanded. Backspace immediately after a folded block removes it. Sending preserves the full text.

## Sessions and navigation

- Open **☰ → Environment & extensions** or enter `/inspect`. Search inside a category, press Enter for details and Esc to go back. Pi supplies skills and extension commands. MCP counts distinct names in user and project `mcp.json` files, including disabled entries. Project settings depend on trust. Use `/mcp` for connection status when available. Agent and rule previews read regular files up to 128 KiB on selection.

- **Ctrl+B**, **Ctrl+R**, **F3** and **◷** open the session hub. Search titles, questions and replies. Use **+ New** (**[+]** on narrow screens) or **Ctrl+N** to start a session. **[×]** or **Esc** closes the hub.
- **●** marks the active session, **▸** the selection and **★** a pin. The hub uses one column at every width. Matches in chat messages appear below the title as a one-line excerpt with the search term highlighted.
- Press **Ctrl+O** or click **···** on the selected row to rename, pin or archive a session. Forking or cloning a past session opens it first. On the Archived tab, **Enter** or **Ctrl+D** restores a session. Archiving hides a session from ordinary searches and keeps its draft and pin. Use `/archive` to restore it. Pi Chat keeps local markers under `pi-chat/archive` and `pi-chat/pins`.
- Forks use `fork-Title`, `fork(2)-Title` and so on. Copies use a separate `copy-Title` sequence. Further branches reuse the base title until you rename the session. Archiving keeps its number. Pi Chat reserves numbers per project under `pi-chat/branch-names` in the Pi configuration directory.
- Click the arrow below a reply to fork from there. Use `/fork` to edit an earlier question. On a failed question, choose **Retry → Resend in current session** to append the original text and attachments as a new turn, or **Fork and resend** to branch from that question. Retry uses the current model and may repeat tool calls. Forking leaves files on disk unchanged.
- **Ctrl+F** searches the current chat. Use Up, Down or Enter to jump and Esc to return. Ctrl+Up and Ctrl+Down navigate questions. Page Up, Page Down and the wheel scroll. Ctrl+End follows the latest message.
- In a multi-turn chat longer than one screen, click a right-margin `─` to jump to a question. The current turn uses `━`. Long sessions show nearby turns. Click `≡` or run `/outline` to search all turns, then press Enter to jump or Esc to return. Markers hide below 64 columns or six chat rows.
- Drag to copy, then click the quote action to insert the selection. Ctrl+Y switches terminal selection. Use the copy icon below a reply or `/copy` for the latest reply. Code blocks over 14 lines fold. Open the viewer to scroll or copy a complete block.
- **Ctrl+O** toggles reasoning and tool details. Tab focuses controls, then arrows and Enter navigate. Click `···` below a reply to see its model, duration and average output rate (tok/s) when available. Click the text or elsewhere to collapse it. Only one reply expands at a time. Output token counts marked with ≈ and derived rates are estimates.
- `/context` shows context, tokens, cache reads and cost. `/compact` compacts history. `/export` writes HTML. Choose a default, detailed or minimal footer in `/settings`. Detailed mode shows cost and tracked Git changes when space allows.

## Files and privacy

Type `@` at the start or after whitespace to browse project paths. Type a second `@` in the empty picker for a literal character. Search for `app:120-180` to insert a path and line range. Pi reads referenced files on demand. Search skips hidden entries, symlinks and node_modules, and prioritizes recent and modified files. Use `/files` with `app.ts#symbol` to preview the first text match within 256 KiB.

Use **Ctrl+G** to manage attachments or choose a path. On macOS, select multiple files from disk, paste text with Cmd+V and images with Ctrl+V. Linux uses Zenity or KDialog for one file at a time, wl-paste or xclip for PNGs and xdg-open to open originals. Over SSH, these tools use the desktop of the machine running Pi Chat. Path selection works without a GUI.

Rex and Kitty display attachment thumbnails and inline pictures from messages and tool results. Click a picture or a project image path in a reply to enlarge it. Esc or another click returns to chat. O opens the original in a desktop viewer when available. Use Ctrl+G if the pane is too small for thumbnails. Remote images are never fetched automatically.

PNG, JPEG, GIF and WebP previews are static and limited to 24 megapixels per picture. History previews show up to 32 pictures totaling 16 MiB per message. Use `PI_CHAT_IMAGES=0 pi-chat` to disable inline pictures. Other terminals, tmux and screen default to text. Use `PI_CHAT_IMAGES=1 pi-chat` only if your terminal supports Kitty graphics.

Attach PNG, JPEG, GIF, WebP or UTF-8 text. Each text file can be up to 128 KiB and attachments together up to 16 MiB per message. Sending shares content with Pi and the model and stores it in session history. Use an image-capable model for images. Unsent attachments and scroll positions last for this run by default. `PI_CHAT_SAVE_ATTACHMENTS=1` stores draft attachments unencrypted with file mode `0600`. Text drafts persist in plain text under `pi-chat/local` with mode `0600`. Concurrent windows have separate blank draft slots. Clearing the composer removes the saved draft.

Press Ctrl+S to stash the current text draft. Press it again to restore the draft or swap it with the text in the composer. Sending a regular message restores the current session’s stash. Undo, redo and stashes are separate for each session. The window keeps editing state for up to 30 inactive sessions in memory. Restore and save any stashed text you need to keep before closing the window.

## Review changes

Run `/code-review` and choose **Review current changes**, **Review staged changes**, or **Review a commit**. Check the summary and choose **Start review** to send the selected changes to the current model. Additional reviewers require confirmation and may incur separate charges. **Review history** opens saved reports without sending code.

Untracked files, lockfiles and minified JS are opt-in. Under **Review scope**, click or press Space to toggle files, A to select all eligible files or clear them, Enter to apply, and Esc to discard changes. Excluded files stay blocked. Use **Preview request** to verify the content before sending. Split requests larger than 96 KiB into smaller selections.

Use `/branch` to switch local branches in the working directory, `/status` for an overview and `/diff` for staged and unstaged changes and on-demand previews of untracked files. Use brackets to jump between hunks, `<` and `>` to page, O to open the file and R to quote nearby lines. Git can refuse a switch that would overwrite edits. The changes below a reply cover successful edit and write tools. Open an entry with Enter, press O to open the file and Esc to return. Check shell changes separately with `/diff`.

In Rex, use Cmd+K for workspaces or `/split` for a terminal alongside the chat. Other terminals use text icons. Pi RPC supports selection, confirmation, input and multiline editing. Extensions that require native Pi terminal components have [RPC limitations](https://docs.pi.dev/latest/rpc-extension-ui).

## Planning and tasks

- `/plan TASK` restricts Pi tool calls to read, grep, find and ls until approval or leaving planning. Review scrolls the full plan directly: press `a` (or click **Approve and start**) to execute, `Esc` to close review while staying in Plan mode, or `q` / `/plan` to exit planning. If the guard is unavailable, sending is cancelled. This does not sandbox extensions or suspend existing jobs.
- **Step execution**. Planning prompts prefer 3–8 phases with independent acceptance criteria. Review annotates parsed top-level unchecked `- [ ]` steps in place inside the plan (checked items, indented sub-items and fenced examples are skipped; plans over 12 steps show a tightening hint while still supporting step execution). Pressing `a` approves the checklist and runs each step as a separate model turn in the same session. Plans without checkboxes run as one request. The progress bar above the editor stays collapsed to a compact summary (e.g. `▸ Plan 2/5`); click it or use `/todos` to expand or collapse step details.
- **Pausing and resuming**. Press `Esc` during execution to stop. Unrecovered tool errors (same-command or same-path retried tool calls that later succeed do not stall the step), missing receipts or unconfirmed idle state prevent advancement. A step exceeding 15 minutes disconnects the session. Reconnect if needed and inspect existing changes before clicking **Resume** on the progress bar or running `/plan resume`: press `a` to retry the step, `k` to confirm the step done and continue (or mark the final step complete), or `q` / `/plan cancel` to clear tracking without undoing changes. Receipts are model reports, not independent verification. Progress is per session and lasts only for this process.
- `/bg npm test` starts a local shell job. Use `/tasks` and press `Enter` to jump straight into the live log viewer (auto-follows new output, pauses follow on scroll/find, `G` resumes, `Enter` quotes the selected line, `q` quotes the tail, `u` copies a detected localhost URL, `x`/`r` stops or restarts). Up to eight jobs run concurrently. Only the last 65,536 characters of each log are retained. Quitting stops managed jobs and discards local follow-ups.
- Ctrl+R searches message text using a per-process cache refreshed when files change. Disable caching with `PI_CHAT_HISTORY_INDEX=0`. Both `/fork` and `/rewind` fork the conversation and leave disk files unchanged.
