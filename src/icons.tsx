import {Box, measureElement, Text, type DOMElement} from 'ink';
import {createContext, memo, useCallback, useContext} from 'react';

import {ImageLayer} from './image-layer.js';
import {color} from './theme.js';

const shapes = {copy, fork, fullscreen, sessions};
export type IconName = keyof typeof shapes;
const fallback = {copy: '⧉', fork: '⤨', fullscreen: '⛶', sessions: '◷'};

function sessions(x: number, y: number) {
  // Center the 14px clock within the two-cell placement.
  const dx = x - 12;
  const dy = y - 12;
  const ring = Math.abs(Math.hypot(dx, dy) - 6.25) < 0.75;
  const hands =
    (Math.abs(dx) < 0.75 && dy >= -4.5 && dy <= 0.75) || (Math.abs(dy) < 0.75 && dx >= 0 && dx <= 4);
  return ring || hands;
}

function fullscreen(x: number, y: number) {
  const dx = Math.abs(x - 12),
    dy = Math.abs(y - 12);
  return Math.min(dx, dy) >= 3 && Math.abs(Math.max(dx, dy) - 8) < 0.9;
}

// Outlines on a 24 × 24 grid. The front sheet hides the rear sheet.
function copy(x: number, y: number) {
  function square(cx: number, cy: number) {
    const u = Math.abs(x - cx) - 4,
      v = Math.abs(y - cy) - 4;
    return Math.hypot(Math.max(0, u), Math.max(0, v)) + Math.min(0, Math.max(u, v)) - 2;
  }
  const front = square(9.5, 14.5);
  return Math.abs(front) < 0.85 || (front > 0 && Math.abs(square(14.5, 9.5)) < 0.85);
}

function fork(x: number, y: number) {
  const dy = Math.abs(y - 12);
  const along = Math.max(0, Math.min(9, (x - 11 + dy) / 2));
  return (
    Math.hypot(x - Math.max(3, Math.min(x, 11)), dy) < 0.9 ||
    Math.hypot(x - 11 - along, dy - along) < 0.9 ||
    Math.hypot(x - Math.max(14, Math.min(x, 20)), dy - 9) < 0.9 ||
    Math.hypot(x - 20, dy - Math.max(3, Math.min(dy, 9))) < 0.9
  );
}

const rasterCache = new Map<string, string>();

// One quiet Kitty graphics transfer per shape and theme, below the 4096-byte chunk limit.
function raster(name: IconName, tint: string) {
  const key = name + ':' + tint;
  const cached = rasterCache.get(key);
  if (cached !== undefined) return cached;
  const inside = shapes[name];
  const rgb = parseInt(tint.slice(1), 16);
  const pixels = Buffer.alloc(24 * 24 * 4);
  for (let y = 0; y < 24; y++)
    for (let x = 0; x < 24; x++) {
      let coverage = 0;
      for (let i = 0; i < 16; i++) {
        if (inside(x + ((i % 4) + 0.5) / 4, y + (Math.floor(i / 4) + 0.5) / 4)) coverage++;
      }
      pixels.writeUInt32BE(rgb * 256 + Math.round((255 * coverage) / 16), (24 * y + x) * 4);
    }
  const encoded = pixels.toString('base64');
  if (rasterCache.size >= 16) rasterCache.clear();
  rasterCache.set(key, encoded);
  return encoded;
}

const graphics = (args: string, data = '') => '\x1b_Gq=2,' + args + ';' + data + '\x1b\\';

type Rect = {x: number; y: number; width: number; height: number};
export const IconOverlay = createContext<Rect | undefined>(undefined);

export class IconLayer {
  private nodes = new Map<DOMElement, {name: IconName; overlay?: Rect}>();
  private ids = {
    copy: process.pid * 4 + 1,
    fork: process.pid * 4 + 2,
    fullscreen: process.pid * 4 + 3,
    sessions: process.pid * 4 + 4,
  };
  private tint?: string;
  private frame = '';
  private closed = false;
  private size = '';
  private dirty = false;
  private generation = 0;

  readonly images: ImageLayer;
  constructor(private readonly output = process.stdout) {
    this.images = new ImageLayer(output);
  }

  add(node: DOMElement, name: IconName, overlay?: Rect) {
    this.nodes.set(node, {name, overlay});
    this.dirty = true;
    return () => {
      this.nodes.delete(node);
      this.dirty = true;
    };
  }

  invalidate(reupload = false) {
    this.frame = '';
    this.dirty = true;
    this.scheduled = false;
    this.generation++;
    if (reupload) {
      this.tint = undefined;
      this.images.invalidate();
    }
  }

  private clear(free: boolean) {
    return Object.values(this.ids)
      .map((id) => graphics('a=d,d=' + (free ? 'I' : 'i') + ',i=' + id))
      .join('');
  }

  // Ink commits refs before the microtask runs. Measure the same cells as hit testing.
  private scheduled = false;
  onRender = () => {
    if (this.closed || this.scheduled) return;
    this.scheduled = true;
    const gen = this.generation;
    queueMicrotask(() => {
      if (gen !== this.generation) return;
      this.paint();
      this.images.paint();
    });
  };

  private paint = () => {
    this.scheduled = false;
    if (this.closed || (!this.nodes.size && !this.frame)) {
      this.dirty = false;
      return;
    }
    let frame = '';
    let placement = 0;
    for (const [node, {name, overlay}] of this.nodes) {
      if (!node.yogaNode || node.isHidden) continue;
      const {x, y, width, height} = measureElement(node);
      if (width < 2 || !height) continue;
      if (
        overlay &&
        x < overlay.x + overlay.width &&
        x + width > overlay.x &&
        y < overlay.y + overlay.height &&
        y + height > overlay.y
      )
        continue;
      frame +=
        '\x1b[' +
        (y + 1) +
        ';' +
        (x + 1) +
        'H' +
        graphics('a=p,C=1,c=2,r=1,i=' + this.ids[name] + ',p=' + ++placement);
    }
    // Resizing a pane may clear the terminal's image store even if the cells did not move.
    const size = this.output.columns + 'x' + this.output.rows;
    const recolor = Boolean(frame) && (this.tint !== color.muted || this.size !== size);
    if (!this.dirty && frame === this.frame && !recolor) return;
    const output = this.frame ? this.clear(false) : '';
    let payload = output;
    if (recolor) {
      this.size = size;
      this.tint = color.muted;
      for (const name of Object.keys(shapes) as IconName[]) {
        payload += graphics('a=t,f=32,s=24,v=24,i=' + this.ids[name], raster(name, this.tint));
      }
    }
    this.frame = frame;
    this.dirty = false;
    if (!payload && !frame) return;
    // Keep removal and placement together so scrolling can't expose a blank icon row.
    this.output.write('\x1b[?2026h' + payload + (frame ? '\x1b7' + frame + '\x1b8' : '') + '\x1b[?2026l');
  };

  close() {
    this.closed = true;
    this.images.close();
    this.frame = '';
    if (this.tint) this.output.write(this.clear(true));
  }
}

export const IconContext = createContext<IconLayer | undefined>(undefined);

export const Icon = memo(function Icon({name, done}: {name: IconName; done?: boolean}) {
  const layer = useContext(IconContext);
  const overlay = useContext(IconOverlay);
  const ref = useCallback(
    (node: DOMElement | null) => {
      if (node && layer && !done) return layer.add(node, name, overlay);
    },
    [layer, name, done, overlay],
  );
  return (
    <Box ref={ref} width={2} height={1} flexShrink={0}>
      {done ? (
        <Text color={color.success}>✓</Text>
      ) : (
        !layer && <Text color={color.muted}>{fallback[name]}</Text>
      )}
    </Box>
  );
});
