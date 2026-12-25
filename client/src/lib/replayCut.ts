/**
 * Where a replay is cut: the first `n` events of a transcript, 0 to all.
 */

import { type Event, hasTag } from '@server/parser.ts';
import type { PanelState } from '../useDeltaStream.ts';

/** The cuts that end right after each prompt the user typed. */
export function promptCuts(events: Event[]): number[] {
  return events.flatMap((e, i) => (e.kind === 'user_text' && hasTag(e, 'dialogue') ? [i + 1] : []));
}

/** The cut a key press moves to, or null for a key that isn't ours. Arrows step
 * one event, with Shift one prompt; Home and End go to the ends. */
export function cutForKey(
  { key, shiftKey }: { key: string; shiftKey: boolean },
  n: number,
  max: number,
  prompts: number[],
): number | null {
  switch (key) {
    case 'ArrowLeft':
      return shiftKey ? (prompts.filter((c) => c < n).at(-1) ?? 0) : Math.max(0, n - 1);
    case 'ArrowRight':
      return shiftKey ? (prompts.find((c) => c > n) ?? max) : Math.min(max, n + 1);
    case 'Home':
      return 0;
    case 'End':
      return max;
    default:
      return null;
  }
}

/** The cut named by a `?at=` value; the whole transcript when it names none. */
export function parseCut(at: string | null, max: number): number {
  return at !== null && /^\d+$/.test(at) ? Math.min(Number(at), max) : max;
}

/** The panel as it stood after its first `n` events, and the time it then was.
 * Short of the end the session was still running. */
export function panelAtCut(full: PanelState, n: number): { panel: PanelState; now: number } {
  const events = n >= full.events.length ? full.events : full.events.slice(0, n);
  const now = lastTime(events, () => true) ?? full.started_at;
  if (events === full.events) return { panel: full, now };
  return {
    panel: {
      ...full,
      events,
      event_count: n,
      status: 'live',
      ended: false,
      last_event_at: lastTime(events, (e) => e.kind !== 'meta') ?? full.started_at,
    },
    now,
  };
}

/** Epoch seconds of the last matching event that has a time. */
function lastTime(events: Event[], matches: (e: Event) => boolean): number | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (!e || !matches(e)) continue;
    const ms = Date.parse(e.ts);
    if (Number.isFinite(ms)) return ms / 1000;
  }
  return null;
}
