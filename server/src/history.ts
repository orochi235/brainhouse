/**
 * Pure slice helper for lazy scroll-back. Given a panel's full
 * chronological event list (as parsed from its JSONL) and the uuids of
 * the oldest events the client currently holds, oldest first, return the
 * `limit` events immediately preceding the first one the file has. More
 * than one, because the server adds events of its own (an auto-title
 * marker, a subagent's meta sidecar) that the JSONL never held.
 */
import type { Event } from './parser.js';

export interface HistorySlice {
  events: Event[];
  /** True iff there are still older events before the returned slice. */
  hasMore: boolean;
}

export function sliceHistory(
  all: Event[],
  beforeUuids: readonly string[],
  limit: number,
): HistorySlice {
  const cursor = beforeUuids.find((uuid) => all.some((e) => e.uuid === uuid));
  const idx = all.findIndex((e) => e.uuid === cursor);
  if (idx <= 0) return { events: [], hasMore: false };
  const start = Math.max(0, idx - limit);
  return { events: all.slice(start, idx), hasMore: start > 0 };
}
