import {Text} from 'ink';
import {memo, useMemo, useSyncExternalStore} from 'react';

import {clip, formatDuration, shortTokens, widthOf} from './text.js';
import {color, SPINNER_FRAMES} from './theme.js';

let frame = 0;
const listeners = new Set<() => void>();
let timer: NodeJS.Timeout | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    timer = setInterval(() => {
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
  return <Text color={tone}>{prefix}{SPINNER_FRAMES[tick % SPINNER_FRAMES.length]}{suffix}</Text>;
});

// Cache one sweep per label length and theme, keeping the shared 120ms clock.
const SWEEP_FRAMES = 17;
function sweepColors(length: number, base: string, peak: string) {
  const hexColor = /^#[0-9a-f]{6}$/i;
  if (!length || !hexColor.test(base) || !hexColor.test(peak)) return [];
  const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const from = rgb(base), to = rgb(peak);
  return Array.from({length: SWEEP_FRAMES}, (_, frame) => {
    const center = (length + 5) * frame / (SWEEP_FRAMES - 1) - 3;
    return Array.from({length}, (_, index) => {
      const distance = Math.abs(index - center);
      if (distance >= 3) return base;
      const weight = (1 + Math.cos(Math.PI * distance / 3)) / 2;
      return '#' + from.map((channel, i) =>
        Math.round(channel + (to[i]! - channel) * weight).toString(16).padStart(2, '0')).join('');
    });
  });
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
  const suffix = [elapsed + throughput, elapsed, ''].find(part => widthOf(spinner + part) + Math.min(widthOf(text), 14) <= width) ?? '';
  const label = clip(text, width - widthOf(spinner + suffix));
  const verb = animating ? label.match(/^[A-Za-z]+…?/)?.[0] ?? '' : '';
  const peak = theme.text;
  const sweep = useMemo(() => sweepColors(verb.length, tone, peak), [verb.length, tone, peak]);
  const shades = sweep[tick % SWEEP_FRAMES];
  return <Text color={tone} wrap="truncate-end">
    {spinner}
    {verb && <Text italic>{Array.from(verb, (letter, index) =>
      <Text key={index} color={shades?.[index] ?? tone}>{letter}</Text>)}</Text>}
    {label.slice(verb.length)}{suffix}
  </Text>;
});
