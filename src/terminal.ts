import {PassThrough} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
import type {ReadStream} from 'node:tty';
import type {Scheme} from './theme.js';

export type TerminalEvent =
  | {kind: 'scheme'; scheme: Scheme}
  | {kind: 'click'; x: number; y: number}
  | {kind: 'drag' | 'release'; x: number; y: number}
  | {kind: 'wheel'; x: number; y: number; delta: number}
  | {kind: 'help'};

const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
export const frameRate = 60;
const frameMs = Math.ceil(1000 / frameRate);
const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const schemeReport = /^\x1b\[\?997;([12])n/;
const partialScheme = /^\x1b\[\?(?:9(?:9(?:7(?:;[12]?)?)?)?)?$/;
const help = /^(?:\x1bOP|\x1b\[P|\x1b\[11~|\x1b\[57364(?:;[\d:]+)?u)/;
const partial = /^\x1b(?:O|\[(?:<[\d;]*|1[1]?|2(?:0[0]?)?|57364(?:;[\d:]*)?)?)?$/;

// Ink owns the keyboard, IME and paste handling. Route SGR mouse reports and
// F1 before those reports reach its keyboard decoder.
export class TerminalInput extends PassThrough {
  readonly isTTY = true;
  private decoder = new StringDecoder('utf8');
  private waiting = '';
  private timer?: NodeJS.Timeout;
  private wheelTimer?: NodeJS.Timeout;
  private lastWheelAt = -Infinity;
  private wheel?: Extract<TerminalEvent, {kind: 'wheel'}>;
  private raw = false;
  private listener?: (event: TerminalEvent) => void;

  constructor(private readonly terminal: ReadStream) {
    super();
  }

  listen(listener: (event: TerminalEvent) => void): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) {
        this.listener = undefined;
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
    this.terminal.setRawMode(enabled);
    if (enabled) {
      this.terminal.on('data', this.receive);
    } else {
      this.terminal.off('data', this.receive);
      this.terminal.pause();
      this.waiting = '';
      this.decoder = new StringDecoder('utf8');
      clearTimeout(this.timer);
      this.cancelWheel();
      while (this.read() !== null) { /* discard input from the old terminal mode */ }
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
      if (this.wheel.x === x && this.wheel.y === y && this.wheel.delta * delta > 0) {
        this.wheel.delta += delta;
        return;
      }
      this.flushWheel();
    }
    this.wheel = {kind: 'wheel', x, y, delta};
    const elapsed = performance.now() - this.lastWheelAt;
    this.wheelTimer = setTimeout(this.flushWheel, Math.max(0, frameMs - elapsed));
  }

  private receive = (chunk: Buffer): void => {
    clearTimeout(this.timer);
    this.waiting += this.decoder.write(chunk);
    const keyboard: string[] = [];
    while (this.waiting) {
      const escape = this.waiting.indexOf('\x1b');
      if (escape < 0) {
        keyboard.push(this.waiting);
        this.waiting = '';
        break;
      }
      keyboard.push(this.waiting.slice(0, escape));
      this.waiting = this.waiting.slice(escape);
      if (this.waiting.startsWith(pasteStart)) {
        const end = this.waiting.indexOf(pasteEnd, pasteStart.length);
        if (end < 0) break;
        keyboard.push(this.waiting.slice(0, end + pasteEnd.length));
        this.waiting = this.waiting.slice(end + pasteEnd.length);
        continue;
      }
      const report = schemeReport.exec(this.waiting);
      if (report) {
        this.waiting = this.waiting.slice(report[0].length);
        this.listener?.({kind: 'scheme', scheme: report[1] === '2' ? 'light' : 'dark'});
        continue;
      }
      const match = mouse.exec(this.waiting);
      if (match) {
        this.waiting = this.waiting.slice(match[0].length);
        const button = Number(match[1]), x = Number(match[2]) - 1, y = Number(match[3]) - 1;
        if (button & 64) {
          // SGR 66/67 are horizontal wheel reports, common during diagonal swipes.
          const axis = button & ~(4 | 8 | 16);
          if (match[4] === 'M' && (axis === 64 || axis === 65)) this.queueWheel(x, y, axis === 64 ? -1 : 1);
        } else if ((button & 3) === 0) {
          this.flushWheel();
          const kind = match[4] === 'm' ? 'release' : button & 32 ? 'drag' : 'click';
          this.listener?.({kind, x, y});
        }
        continue;
      }
      const shortcut = help.exec(this.waiting);
      if (shortcut) {
        this.flushWheel();
        this.waiting = this.waiting.slice(shortcut[0].length);
        this.listener?.({kind: 'help'});
        continue;
      }
      if (partial.test(this.waiting) || partialScheme.test(this.waiting)) {
        this.timer = setTimeout(() => {
          this.write(this.waiting);
          this.waiting = '';
        }, 25);
        break;
      }
      keyboard.push('\x1b');
      this.waiting = this.waiting.slice(1);
    }
    const keys = keyboard.join('');
    if (keys) {
      this.flushWheel();
      this.write(keys);
    }
  };
}

export const mouseOn = '\x1b[?1002h\x1b[?1006h';
export const mouseOff = '\x1b[?1006l\x1b[?1002l';

// Subscribe before querying so a change during startup cannot go unnoticed.
export const schemeOn = '\x1b[?2031h\x1b[?996n';
export const schemeOff = '\x1b[?2031l';

export function copyToClipboard(text: string, onWrite?: (error?: Error | null) => void): void {
  process.stdout.write('\x1b]52;c;' + Buffer.from(text, 'utf8').toString('base64') + '\x1b\\', onWrite);
}
