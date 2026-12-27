import {measureElement, type DOMElement} from 'ink';
import {Worker} from 'node:worker_threads';
import type {Picture} from './attachments.js';

// Use only terminals known to support direct Kitty graphics. Multiplexers
// may strip APC packets, so require an explicit opt-in there.
export function inlineImages(env = process.env) {
  if (env.PI_CHAT_IMAGES !== undefined) return env.PI_CHAT_IMAGES === '1';
  return (
    !env.TMUX &&
    !env.STY &&
    Boolean(env.REX_BLOCK || env.REX_SESSION || env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty')
  );
}

type Raster = {width: number; height: number; png: string};
type Entry = {id: number; raster?: Raster | null; uploaded?: boolean};
type Tile = {
  picture: Picture;
  large: boolean;
  offset: number;
  rows: number;
  onFailure: () => void;
};
const esc = (args: string, data = '') => '\x1b_G' + args + ';' + data + '\x1b\\';
const remove = (id: number, free: boolean) => esc('q=2,a=d,d=' + (free ? 'I' : 'i') + ',i=' + id);

export function transfer(id: number, png: string) {
  let output = '';
  for (let start = 0; start < png.length; start += 4096) {
    const prefix = start ? '' : 'q=2,a=t,f=100,i=' + id + ',';
    output += esc(prefix + 'm=' + Number(start + 4096 < png.length), png.slice(start, start + 4096));
  }
  return output;
}

// The viewport can show only a vertical slice of a picture. Crop in source
// pixels so that scrolling never stretches it or paints over the composer.
export function placement(
  entry: Raster,
  box: {x: number; y: number; width: number; height: number},
  rows: number,
  offset: number,
) {
  const ratio = (entry.width / entry.height) * 2;
  const cols = Math.max(1, Math.min(box.width, Math.round(rows * ratio)));
  const height = Math.max(1, Math.min(rows, Math.round(cols / ratio)));
  const top = Math.floor((rows - height) / 2);
  const start = Math.max(0, offset - top);
  const end = Math.min(height, offset + box.height - top);
  if (end <= start) return;
  const y = Math.min(entry.height - 1, Math.floor((start * entry.height) / height));
  const h = Math.ceil((end * entry.height) / height) - y;
  return {
    x: box.x + Math.floor((box.width - cols) / 2),
    y: box.y + Math.max(0, top - offset),
    args: 'c=' + cols + ',r=' + (end - start) + ',x=0,y=' + y + ',w=' + entry.width + ',h=' + h,
  };
}

export class ImageLayer {
  private nodes = new Map<DOMElement, Tile>();
  private keys = new WeakMap<Picture, number>();
  private cache = new Map<number, Entry>();
  private placed = new Set<number>();
  private serial = process.pid * 256;
  private frame = '';
  private worker?: Worker;
  private active?: Entry;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private scheduled = false;

  constructor(private readonly output = process.stdout) {}

  add(node: DOMElement, tile: Tile) {
    this.nodes.set(node, tile);
    this.schedule();
    return () => {
      this.nodes.delete(node);
      this.schedule();
    };
  }

  // Scrolling between blank reserved rows can move a picture without
  // changing any text, in which case Ink can skip its output callback.
  private schedule() {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.paint();
    });
  }

  invalidate() {
    this.frame = '';
    for (const entry of this.cache.values()) entry.uploaded = false;
  }

  private stopWorker() {
    clearTimeout(this.timer);
    void this.worker?.terminate();
    this.worker = undefined;
  }

  // A single lazy worker, with no queue of offscreen images after a fast scroll.
  private load(entry: Entry, tile: Tile) {
    clearTimeout(this.timer);
    this.active = entry;
    const finish = (raster: Raster | null) => {
      if (this.closed || this.active !== entry) return;
      this.active = undefined;
      entry.raster = raster;
      clearTimeout(this.timer);
      if (!raster) this.stopWorker();
      else this.timer = setTimeout(() => this.stopWorker(), 15_000).unref();
      this.paint();
    };
    try {
      if (!this.worker) {
        this.worker = new Worker(new URL('./image-worker.js', import.meta.url), {stdout: true, stderr: true});
        this.worker.stdout.resume();
        this.worker.stderr.resume();
        this.worker.unref();
      }
      const worker = this.worker;
      const failed = () => finish(null);
      worker.once('error', failed);
      worker.once('message', (raster: Raster | null) => {
        worker.off('error', failed);
        finish(raster);
      });
      this.timer = setTimeout(failed, 10_000).unref();
      worker.postMessage({image: tile.picture.image, large: tile.large});
    } catch {
      queueMicrotask(() => finish(null));
    }
  }

  paint() {
    if (this.closed || (!this.nodes.size && !this.placed.size)) return;
    let frame = '',
      payload = '',
      count = 0;
    const visible = new Set<number>();
    const placed = new Set<number>();
    for (const [node, tile] of this.nodes) {
      if (!node.yogaNode || node.isHidden) continue;
      const box = measureElement(node);
      if (
        !box.width ||
        !box.height ||
        box.x < 0 ||
        box.y < 0 ||
        box.y + box.height > this.output.rows ||
        box.x + box.width > this.output.columns
      )
        continue;
      let key = this.keys.get(tile.picture);
      if (!key) {
        key = ++this.serial;
        this.keys.set(tile.picture, key);
      }
      const id = 0x40000000 + key * 2 + Number(tile.large);
      const entry: Entry = this.cache.get(id) ?? {id};
      visible.add(id);
      this.cache.delete(id);
      this.cache.set(id, entry);
      if (entry.raster === null) {
        tile.onFailure();
        continue;
      }
      if (!entry.raster) {
        if (!this.active) this.load(entry, tile);
        continue;
      }
      const pos = placement(entry.raster, box, tile.rows, tile.offset);
      if (!pos) continue;
      if (!entry.uploaded) {
        payload += transfer(id, entry.raster.png);
        entry.uploaded = true;
      }
      placed.add(id);
      frame +=
        '\x1b[' +
        (pos.y + 1) +
        ';' +
        (pos.x + 1) +
        'H' +
        esc('q=2,a=p,C=1,' + pos.args + ',i=' + id + ',p=' + ++count);
    }
    let bytes = 0;
    for (const {raster} of this.cache.values())
      if (raster) bytes += raster.png.length + raster.width * raster.height * 4;
    for (const [id, entry] of this.cache) {
      if (this.cache.size <= 32 && bytes <= 24 * 1024 * 1024) break;
      if (visible.has(id) || entry === this.active) continue;
      if (entry.raster) bytes -= entry.raster.png.length + entry.raster.width * entry.raster.height * 4;
      if (entry.raster) payload += remove(id, true);
      this.cache.delete(id);
    }
    if (!payload && this.frame === frame && (frame || !this.placed.size)) return;
    for (const id of this.placed) payload += remove(id, false);
    this.placed = placed;
    this.frame = frame;
    if (!this.output.destroyed && this.output.writable !== false) {
      this.output.write('\x1b[?2026h' + payload + '\x1b7' + frame + '\x1b8\x1b[?2026l');
    }
  }

  close() {
    this.closed = true;
    this.stopWorker();
    let output = '';
    for (const entry of this.cache.values()) output += remove(entry.id, true);
    this.cache.clear();
    this.nodes.clear();
    if (output) this.output.write(output);
  }
}
