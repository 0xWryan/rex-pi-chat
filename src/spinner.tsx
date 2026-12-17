import {Text} from 'ink';
import {memo, useSyncExternalStore} from 'react';

import {clip, formatDuration, shortTokens, widthOf} from './text.js';
import {color, SPINNER_FRAMES} from './theme.js';

let frame = 0;
const listeners = new Set<() => void>();
let timer: NodeJS.Timeout | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    timer = setInterval(() => {
      frame = (frame + 1) % 10000;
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

export const ActivityLine = memo(function ActivityLine({
  text,
  width,
  tone = color.muted,
  startedAt,
  streamChars = 0,
  showRate = true,
  animating = false,
}: {
  text: string;
  width: number;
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
    throughput = ` · ≈↓${shortTokens(estTokens)} tok` + (rate > 0 ? ` · ${rate}/s` : '');
  }
  const suffix = [elapsed + throughput, elapsed, ''].find(part => widthOf(spinner + part) + Math.min(widthOf(text), 14) <= width) ?? '';
  return <Text color={tone} wrap="truncate-end">{clip(spinner + text, width - widthOf(suffix)) + suffix}</Text>;
});
