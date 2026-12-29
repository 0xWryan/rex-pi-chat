import {functionKey} from './shortcuts.js';
import {tr} from './locale.js';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
import type {ReadStream} from 'node:tty';
import type {Scheme} from './theme.js';

export type TerminalEvent =
  | {kind: 'scheme'; scheme: Scheme}
  | {kind: 'focus'; focused: boolean}
  | {kind: 'click'; x: number; y: number}
  | {kind: 'context'; x: number; y: number}
  | {kind: 'drag' | 'release'; x: number; y: number}
  | {kind: 'wheel'; x: number; y: number; delta: number}
  | {kind: 'functionKey'; number: number}
  | {kind: 'help'}
  | {kind: 'settings'};

const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
const MAX_PASTE_CHARS = 4 * 1024 * 1024;
export const frameRate = 60;
const frameMs = Math.ceil(1000 / frameRate);
const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const focusReport = /^\x1b\[([IO])/;
const schemeReport = /^\x1b\[\?997;([12])n/;
const partialScheme = /^\x1b\[\?(?:9(?:9(?:7(?:;[12]?)?)?)?)?$/;
const help = /^(?:\x1bOP|\x1b\[P|\x1b\[11~|\x1b\[57364(?:;1(?::[12])?)?u)/;
const helpRelease = /^\x1b\[57364;1:3u/;
const settingsKey = /^(?:\x1bOQ|\x1b\[Q|\x1b\[12~|\x1b\[57365(?:;1(?::[12])?)?u)/;
const settingsRelease = /^\x1b\[57365;1:3u/;
const functionShortcut =
  /^\x1b(?:O[RS]|\[[RS]|\[(?:1[345789]|2[01])~|\[573(?:6[6789]|7[0-3])(?:;1(?::[123])?)?u)/;
const partialFunction = /^\x1b\[(?:1[345789]|2[01]|573(?:[67](?:\d(?:;(?:1(?::[123]?)?)?)?)?)?)$/;
const partial =
  /^\x1b(?:O|\[(?:<[\d;]*|1[12]?|2(?:0[0]?)?|5(?:7(?:3(?:6(?:[45](?:;(?:1(?::[123]?)?)?)?)?)?)?)?)?)?$/;

// Ink owns the keyboard, IME and paste handling. Route SGR mouse reports and
// F1–F10 before those reports reach its keyboard decoder.
export class TerminalInput extends PassThrough {
  readonly isTTY = true;
  private decoder = new StringDecoder('utf8');
  private waiting = '';
  private inPaste = false;
  private pasteScanOffset = 0;
  private timer?: NodeJS.Timeout;
  private wheelTimer?: NodeJS.Timeout;
  private lastWheelAt = -Infinity;
  private wheel?: Extract<TerminalEvent, {kind: 'wheel'}>;
  private raw = false;
  private listener?: (event: TerminalEvent) => void;
  private wheelRegion?: (x: number, y: number) => string;

  constructor(private readonly terminal: ReadStream) {
    super();
  }

  listen(
    listener: (event: TerminalEvent) => void,
    wheelRegion?: (x: number, y: number) => string,
  ): () => void {
    this.listener = listener;
    this.wheelRegion = wheelRegion;
    return () => {
      if (this.listener === listener) {
        this.listener = undefined;
        this.wheelRegion = undefined;
        this.cancelWheel();
      }
    };
  }

  ref(): this {
    this.terminal.ref();
    return this;
  }

  unref(): this {
    this.terminal.unref();
    return this;
  }

  setRawMode(enabled: boolean): this {
    if (enabled === this.raw) return this;
    this.raw = enabled;
    if (enabled) {
      try {
        this.terminal.setRawMode(true);
      } catch (error) {
        this.raw = false;
        throw error;
      }
      this.terminal.on('data', this.receive);
    } else {
      try {
        this.terminal.setRawMode(false);
      } finally {
        this.terminal.off('data', this.receive);
        try {
          this.terminal.pause();
        } catch {
          /* Stream may already be closed. */
        }
        this.waiting = '';
        this.inPaste = false;
        this.pasteScanOffset = 0;
        this.decoder = new StringDecoder('utf8');
        clearTimeout(this.timer);
        this.timer = undefined;
        this.cancelWheel();
        while (this.read() !== null) {
          /* discard input from the old terminal mode */
        }
      }
    }
    return this;
  }

  private cancelWheel() {
    clearTimeout(this.wheelTimer);
    this.wheelTimer = undefined;
    this.wheel = undefined;
  }

  private flushWheel = () => {
    const event = this.wheel;
    if (!event) return;
    this.cancelWheel();
    this.lastWheelAt = performance.now();
    this.listener?.(event);
  };

  // Batch a burst without resetting the deadline. Flush on reversal or a
  // different target so bounds and clicks are applied in input order.
  private queueWheel(x: number, y: number, delta: number) {
    if (this.wheel) {
      const sameTarget = this.wheelRegion
        ? this.wheelRegion(this.wheel.x, this.wheel.y) === this.wheelRegion(x, y)
        : this.wheel.x === x && this.wheel.y === y;
      if (sameTarget && this.wheel.delta * delta > 0) {
        this.wheel.delta += delta;
        return;
      }
      this.flushWheel();
    }
    this.wheel = {kind: 'wheel', x, y, delta};
    const elapsed = performance.now() - this.lastWheelAt;
    this.wheelTimer = setTimeout(this.flushWheel, Math.max(0, frameMs - elapsed));
    this.wheelTimer.unref();
  }

  private receive = (chunk: Buffer): void => {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.waiting += this.decoder.write(chunk);
    const keyboard: string[] = [];
    const flushKeyboard = () => {
      if (!keyboard.length) return;
      const keys = keyboard.join('');
      keyboard.length = 0;
      if (keys) {
        this.flushWheel();
        this.write(keys);
      }
    };

    while (this.waiting) {
      if (this.inPaste || this.waiting.startsWith(pasteStart)) {
        if (!this.inPaste) {
          this.inPaste = true;
          this.pasteScanOffset = pasteStart.length;
        }
        const scanFrom = Math.max(pasteStart.length, this.pasteScanOffset);
        const end = this.waiting.indexOf(pasteEnd, scanFrom);
        if (end < 0) {
          if (this.waiting.length > MAX_PASTE_CHARS) {
            keyboard.push(this.waiting.slice(0, MAX_PASTE_CHARS) + pasteEnd);
            this.waiting = '';
            this.inPaste = false;
            this.pasteScanOffset = 0;
          } else {
            this.pasteScanOffset = Math.max(pasteStart.length, this.waiting.length - pasteEnd.length + 1);
          }
          break;
        }
        keyboard.push(this.waiting.slice(0, end + pasteEnd.length));
        this.waiting = this.waiting.slice(end + pasteEnd.length);
        this.inPaste = false;
        this.pasteScanOffset = 0;
        continue;
      }
      const escapeIndex = this.waiting.indexOf('\x1b');
      if (escapeIndex < 0) {
        keyboard.push(this.waiting);
        this.waiting = '';
        break;
      }
      if (escapeIndex > 0) {
        keyboard.push(this.waiting.slice(0, escapeIndex));
        this.waiting = this.waiting.slice(escapeIndex);
      }
      if (this.waiting.startsWith(pasteStart)) continue;
      const focus = focusReport.exec(this.waiting);
      if (focus) {
        flushKeyboard();
        this.flushWheel();
        this.waiting = this.waiting.slice(focus[0].length);
        this.listener?.({kind: 'focus', focused: focus[1] === 'I'});
        continue;
      }
      const report = schemeReport.exec(this.waiting);
      if (report) {
        flushKeyboard();
        this.waiting = this.waiting.slice(report[0].length);
        this.listener?.({kind: 'scheme', scheme: report[1] === '2' ? 'light' : 'dark'});
        continue;
      }
      const match = mouse.exec(this.waiting);
      if (match) {
        flushKeyboard();
        this.waiting = this.waiting.slice(match[0].length);
        const button = Number(match[1]),
          x = Number(match[2]) - 1,
          y = Number(match[3]) - 1;
        if (button & 64) {
          // SGR 66/67 are horizontal wheel reports, common during diagonal swipes.
          const axis = button & ~(4 | 8 | 16);
          if (match[4] === 'M' && (axis === 64 || axis === 65)) this.queueWheel(x, y, axis === 64 ? -1 : 1);
        } else if (button === 2 && match[4] === 'M') {
          this.flushWheel();
          this.listener?.({kind: 'context', x, y});
        } else if ((button & (3 | 128)) === 0) {
          this.flushWheel();
          const kind = match[4] === 'm' ? 'release' : button & 32 ? 'drag' : 'click';
          this.listener?.({kind, x, y});
        }
        continue;
      }
      const release = helpRelease.exec(this.waiting) ?? settingsRelease.exec(this.waiting);
      if (release) {
        this.waiting = this.waiting.slice(release[0].length);
        continue;
      }
      const shortcut = help.exec(this.waiting);
      if (shortcut) {
        flushKeyboard();
        this.flushWheel();
        this.waiting = this.waiting.slice(shortcut[0].length);
        this.listener?.({kind: 'help'});
        continue;
      }
      const settingsMatch = settingsKey.exec(this.waiting);
      if (settingsMatch) {
        flushKeyboard();
        this.flushWheel();
        this.waiting = this.waiting.slice(settingsMatch[0].length);
        this.listener?.({kind: 'settings'});
        continue;
      }
      const fn = functionShortcut.exec(this.waiting);
      if (fn) {
        flushKeyboard();
        this.flushWheel();
        this.waiting = this.waiting.slice(fn[0].length);
        if (!fn[0].endsWith(':3u'))
          this.listener?.({kind: 'functionKey', number: functionKey(fn[0].slice(1))});
        continue;
      }
      if (
        partialFunction.test(this.waiting) ||
        partial.test(this.waiting) ||
        partialScheme.test(this.waiting)
      ) {
        const delay = this.waiting === '\x1b' ? 25 : 150;
        const snapshot = this.waiting;
        this.timer = setTimeout(() => {
          this.timer = undefined;
          if (this.waiting === snapshot) {
            this.waiting = '';
            this.flushWheel();
            this.write(snapshot);
          }
        }, delay);
        this.timer.unref();
        break;
      }
      keyboard.push('\x1b');
      this.waiting = this.waiting.slice(1);
    }
    flushKeyboard();
  };
}

export const mouseOn = '\x1b[?1002h\x1b[?1006h';
export const mouseOff = '\x1b[?1006l\x1b[?1002l';

export const focusOn = '\x1b[?1004h';
export const focusOff = '\x1b[?1004l';

// Subscribe before querying so a change during startup cannot go unnoticed.
export const schemeOn = '\x1b[?2031h\x1b[?996n';
export const schemeOff = '\x1b[?2031l';

export const MAX_OSC52_BYTES = 100_000;

export function osc52Sequence(text: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > MAX_OSC52_BYTES) return undefined;
  const payload = bytes.toString('base64');
  if (env.TMUX) return '\x1bPtmux;\x1b\x1b]52;c;' + payload + '\x07\x1b\\';
  return '\x1b]52;c;' + payload + '\x1b\\';
}

type ClipboardCommand = readonly [command: string, args: readonly string[]];

function osClipboardCommands(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ClipboardCommand[] {
  if (env.SSH_TTY || env.SSH_CONNECTION) return [];
  if (platform === 'darwin') return [['/usr/bin/pbcopy', []]];
  if (platform === 'win32') return [['clip', []]];
  if (platform === 'linux') {
    const commands: ClipboardCommand[] = [];
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) commands.push(['clip.exe', []]);
    if (env.WAYLAND_DISPLAY) commands.push(['wl-copy', []]);
    if (env.DISPLAY) {
      commands.push(['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]);
    }
    return commands;
  }
  return [];
}

function runClipboardCommands(
  commands: ClipboardCommand[],
  text: string,
  done: (error?: Error | null) => void,
): void {
  const tryNext = (index: number, lastError?: Error) => {
    if (index >= commands.length) {
      done(lastError ?? new Error(tr('未找到可用的系统剪贴板命令', 'No system clipboard command')));
      return;
    }
    const [cmd, args] = commands[index]!;
    let settled = false;
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      if (error) tryNext(index + 1, error);
      else done(null);
    };
    try {
      const child = spawn(cmd, args, {stdio: ['pipe', 'ignore', 'ignore']});
      child.once('error', (error) => finish(error));
      child.once('exit', (code) => finish(code === 0 ? null : new Error(`${cmd} exited with ${code}`)));
      child.stdin.on('error', () => {
        /* handled via exit/error */
      });
      child.stdin.end(text, 'utf8');
      child.unref();
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  };
  tryNext(0);
}

export function copyToClipboard(text: string, onWrite?: (error?: Error | null) => void): void {
  const osc = osc52Sequence(text);
  const commands = osClipboardCommands();
  let called = false;
  const finish = (error?: Error | null) => {
    if (called) return;
    called = true;
    onWrite?.(error);
  };

  if (osc !== undefined) {
    if (commands.length)
      runClipboardCommands(commands, text, () => {
        /* best-effort alongside OSC 52 */
      });
    process.stdout.write(osc, (error) => finish(error ?? null));
    return;
  }

  if (commands.length) {
    runClipboardCommands(commands, text, finish);
    return;
  }

  finish(new Error(tr('剪贴板内容超出 OSC 52 上限', 'OSC 52 limit exceeded')));
}

function sanitizeOscText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f;]+/g, ' ').trim();
}

export function notificationSequence(
  title: string,
  body: string,
  termProgram = process.env.TERM_PROGRAM,
): string {
  const safeTitle = sanitizeOscText(title) || 'Pi Chat';
  const safeBody = sanitizeOscText(body);
  // Emit a single protocol per terminal to prevent duplicate notifications.
  if (termProgram === 'iTerm.app') {
    return `\x1b]9;${safeTitle}: ${safeBody}\x07`;
  }
  return `\x1b]777;notify;${safeTitle};${safeBody}\x07`;
}

export function notifyTerminal(title: string, body: string): void {
  if (!process.stdout.isTTY) return;
  try {
    process.stdout.write(notificationSequence(title, body));
  } catch {
    // Best-effort notification.
  }
}

export function parseCommandLine(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        current += command[++i]!;
      } else current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[++i]!;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export function editInExternalEditor(
  initialText: string,
  terminal: TerminalInput,
  options?: {restoreMouse?: boolean; onAfterSpawn?: () => void},
): {text?: string; error?: string} {
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    return {error: tr('仅交互终端支持外置编辑器', 'External editor requires a TTY')};
  }
  const editorCmd = (process.env.VISUAL || process.env.EDITOR || 'vi').trim();
  const [bin, ...args] = parseCommandLine(editorCmd);
  if (!bin) return {error: tr('未配置 $VISUAL / $EDITOR', 'Set $VISUAL or $EDITOR')};
  let dir = '';
  try {
    dir = mkdtempSync(join(tmpdir(), 'pi-chat-edit-'));
    const file = join(dir, 'prompt.md');
    writeFileSync(file, initialText, {mode: 0o600});
    terminal.setRawMode(false);
    // Leave Ink's alternate screen and disable mouse/focus reporting before handing the TTY to $EDITOR.
    process.stdout.write(mouseOff + focusOff + '\x1b[?1049l');
    const res = spawnSync(bin, [...args, file], {stdio: 'inherit'});
    if (res.error) return {error: res.error.message};
    if (res.status !== 0 && res.status !== null)
      return {error: tr(`${bin} 退出码 ${res.status}`, `${bin} exited with ${res.status}`)};
    return {text: readFileSync(file, 'utf8').replace(/\r\n?/g, '\n')};
  } catch (error) {
    return {error: error instanceof Error ? error.message : String(error)};
  } finally {
    // Re-enter Ink's alternate screen, clear any residue, and restore mouse mode only when not in nativeSelect.
    const restoreSeq =
      '\x1b[?1049h\x1b[H\x1b[2J\x1b[6 q' + focusOn + (options?.restoreMouse === false ? '' : mouseOn);
    try {
      process.stdout.write(restoreSeq);
    } catch {
      /* ignore */
    }
    try {
      terminal.setRawMode(true);
    } catch {
      /* ignore */
    }
    try {
      options?.onAfterSpawn?.();
    } catch {
      /* ignore */
    }
    if (dir) {
      try {
        rmSync(dir, {recursive: true, force: true});
      } catch {
        /* ignore */
      }
    }
  }
}
