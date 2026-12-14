import {Text} from 'ink';
import {memo, useSyncExternalStore} from 'react';

import {clip, formatDuration} from './text.js';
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
  animating = false,
}: {
  text: string;
  width: number;
  tone?: string;
  startedAt?: number;
  animating?: boolean;
}) {
  const tick = useSpinnerTick(animating);
  const spinner = animating ? SPINNER_FRAMES[tick % SPINNER_FRAMES.length] + ' ' : '';
  const elapsed = animating && startedAt ? ' · ' + formatDuration(Date.now() - startedAt) : '';
  return <Text color={tone} wrap="truncate-end">{clip(spinner + text + elapsed, width)}</Text>;
});
