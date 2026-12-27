import {Text} from 'ink';
import {memo, useCallback, useSyncExternalStore} from 'react';

import {clip, formatDuration, shortTokens, widthOf} from './text.js';
import {color, fgHex, SPINNER_FRAMES} from './theme.js';

let frame = 0;
let tickNow = Date.now();
const listeners = new Set<() => void>();
let timer: NodeJS.Timeout | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    tickNow = Date.now();
    timer = setInterval(() => {
      tickNow = Date.now();
      frame = (frame + 1) % 17000;
      for (const fn of listeners) fn();
    }, 120);
    timer.unref?.();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

const noopSubscribe = () => () => {};
const getFrame = () => frame;
const zero = () => 0;

export function useSpinnerTick(active = true): number {
  return useSyncExternalStore(active ? subscribe : noopSubscribe, active ? getFrame : zero);
}

// Re-render elapsed labels only when the formatted duration string actually changes.
export function useElapsedDuration(startedAt?: number, durationMs?: number, running = false): string {
  const active = running && startedAt !== undefined;
  const getSnapshot = useCallback(() => {
    const ms = active ? Math.max(0, tickNow - startedAt) : durationMs;
    return ms !== undefined && ms > 0 ? formatDuration(ms) : '';
  }, [active, startedAt, durationMs]);
  return useSyncExternalStore(active ? subscribe : noopSubscribe, getSnapshot);
}

export const Spinner = memo(function Spinner({
  tone = color.muted,
  prefix = '',
  suffix = '',
  active = true,
}: {
  tone?: string;
  prefix?: string;
  suffix?: string;
  active?: boolean;
}) {
  const tick = useSpinnerTick(active);
  return (
    <Text color={tone}>
      {prefix}
      {SPINNER_FRAMES[tick % SPINNER_FRAMES.length]}
      {suffix}
    </Text>
  );
});

// Pre-render and cache ANSI shimmer frames per (verb, base, peak) so ActivityLine emits a single <Text> node.
const SWEEP_FRAMES = 17;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const sweepFrameCache = new Map<string, string[]>();
const MAX_SWEEP_CACHE = 64;

function sweepFramesFor(verb: string, base: string, peak: string): string[] {
  const key = verb + '\0' + base + '\0' + peak;
  const cached = sweepFrameCache.get(key);
  if (cached) return cached;
  let frames: string[];
  if (!verb || !HEX_COLOR.test(base) || !HEX_COLOR.test(peak)) {
    const plain = verb ? `\x1b[3m${verb}\x1b[23m` : '';
    frames = Array.from({length: SWEEP_FRAMES}, () => plain);
  } else {
    const rgb = (hex: string) =>
      [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)] as const;
    const [fr, fg, fb] = rgb(base);
    const [tr, tg, tb] = rgb(peak);
    const baseAnsi = fgHex(base);
    const chars = Array.from(verb);
    const length = chars.length;
    frames = Array.from({length: SWEEP_FRAMES}, (_, frameIdx) => {
      const center = ((length + 5) * frameIdx) / (SWEEP_FRAMES - 1) - 3;
      let out = '\x1b[3m';
      let currentAnsi = baseAnsi;
      for (let i = 0; i < length; i++) {
        const distance = Math.abs(i - center);
        let nextAnsi: string;
        if (distance >= 3) {
          nextAnsi = baseAnsi;
        } else {
          const weight = (1 + Math.cos((Math.PI * distance) / 3)) / 2;
          const r = Math.round(fr + (tr - fr) * weight);
          const g = Math.round(fg + (tg - fg) * weight);
          const b = Math.round(fb + (tb - fb) * weight);
          nextAnsi = `\x1b[38;2;${r};${g};${b}m`;
        }
        if (nextAnsi !== currentAnsi) {
          out += nextAnsi;
          currentAnsi = nextAnsi;
        }
        out += chars[i]!;
      }
      if (currentAnsi !== baseAnsi) out += baseAnsi;
      out += '\x1b[23m';
      return out;
    });
  }
  if (sweepFrameCache.size >= MAX_SWEEP_CACHE) {
    const oldest = sweepFrameCache.keys().next().value;
    if (oldest !== undefined) sweepFrameCache.delete(oldest);
  }
  sweepFrameCache.set(key, frames);
  return frames;
}

export const ActivityLine = memo(function ActivityLine({
  text,
  width,
  theme = color,
  tone = theme.muted,
  startedAt,
  streamChars = 0,
  showRate = true,
  animating = false,
}: {
  text: string;
  width: number;
  theme?: typeof color;
  tone?: string;
  startedAt?: number;
  streamChars?: number;
  showRate?: boolean;
  animating?: boolean;
}) {
  const tick = useSpinnerTick(animating);
  const spinner = animating ? SPINNER_FRAMES[tick % SPINNER_FRAMES.length] + ' ' : '';
  const elapsedMs = animating && startedAt ? Math.max(0, Date.now() - startedAt) : 0;
  const elapsed = animating && startedAt ? ' · ' + formatDuration(elapsedMs) : '';
  let throughput = '';
  if (animating && streamChars > 0) {
    const estTokens = Math.max(1, Math.round(streamChars / 3.5));
    const rate = showRate && elapsedMs >= 900 ? Math.round(estTokens / (elapsedMs / 1000)) : 0;
    throughput = ` · ↓ ≈${shortTokens(estTokens)} tok` + (rate > 0 ? ` · ${rate}/s` : '');
  }
  const spinnerWidth = spinner ? 2 : 0;
  const minText = Math.min(widthOf(text), 14);
  const suffix =
    throughput && spinnerWidth + widthOf(elapsed + throughput) + minText <= width
      ? elapsed + throughput
      : elapsed && spinnerWidth + widthOf(elapsed) + minText <= width
        ? elapsed
        : '';
  const label = clip(text, width - spinnerWidth - (suffix ? widthOf(suffix) : 0));
  const verb = animating ? (label.match(/^[A-Za-z]+…?/)?.[0] ?? '') : '';
  const styledVerb = verb ? sweepFramesFor(verb, tone, theme.text)[tick % SWEEP_FRAMES]! : '';
  const body = verb ? spinner + styledVerb + label.slice(verb.length) + suffix : spinner + label + suffix;
  return (
    <Text color={tone} wrap="truncate-end">
      {body}
    </Text>
  );
});
