import type { Event, EventKind, Tag } from '@server/parser.ts';
import { describe, expect, it } from 'vitest';
import type { PanelState } from '../useDeltaStream.ts';
import { cutForKey, panelAtCut, parseCut, promptCuts } from './replayCut.ts';

const ev = (kind: EventKind, seconds: number | null, tags: Tag[] = []): Event =>
  ({
    uuid: `${kind}-${seconds}`,
    kind,
    tags,
    ts: seconds === null ? '' : new Date(seconds * 1000).toISOString(),
    payload: {},
  }) as unknown as Event;

const EVENTS = [
  ev('meta', 100, ['meta']),
  ev('user_text', 101, ['artifact']),
  ev('user_text', 110, ['dialogue']),
  ev('assistant_text', 120, ['dialogue']),
  ev('user_text', 130, ['dialogue']),
  ev('assistant_text', 140, ['dialogue']),
  ev('meta', 150, ['meta']),
  ev('meta', null, ['meta']),
];
const PROMPTS = [3, 5];
const MAX = EVENTS.length;

describe('promptCuts', () => {
  it('ends a cut after each typed prompt, not after a slash-command artifact', () => {
    expect(promptCuts(EVENTS)).toEqual(PROMPTS);
  });
});

describe('cutForKey', () => {
  const press = (key: string, n: number, shiftKey = false) =>
    cutForKey({ key, shiftKey }, n, MAX, PROMPTS);

  it('steps one event and stops at the ends', () => {
    expect(press('ArrowLeft', 4)).toBe(3);
    expect(press('ArrowRight', 4)).toBe(5);
    expect(press('ArrowLeft', 0)).toBe(0);
    expect(press('ArrowRight', MAX)).toBe(MAX);
  });

  it('steps one prompt with Shift, then on to the ends', () => {
    expect([MAX, 5, 3, 0].map((n) => press('ArrowLeft', n, true))).toEqual([5, 3, 0, 0]);
    expect([0, 3, 5, MAX].map((n) => press('ArrowRight', n, true))).toEqual([3, 5, MAX, MAX]);
  });

  it('jumps with Home and End, and leaves other keys alone', () => {
    expect(press('Home', 4)).toBe(0);
    expect(press('End', 4)).toBe(MAX);
    expect(press('a', 4)).toBeNull();
  });
});

describe('parseCut', () => {
  it.each([
    ['3', 3],
    ['0', 0],
    ['99', MAX],
    [null, MAX],
    ['', MAX],
    ['-1', MAX],
    ['x', MAX],
  ])('reads %j as %i', (at, cut) => {
    expect(parseCut(at, MAX)).toBe(cut);
  });
});

describe('panelAtCut', () => {
  const full = {
    id: 'replay:x',
    status: 'done',
    ended: true,
    started_at: 100,
    last_event_at: 150,
    event_count: MAX,
    events: EVENTS,
  } as unknown as PanelState;

  it('leaves the whole transcript as it is', () => {
    expect(panelAtCut(full, MAX)).toEqual({ panel: full, now: 150 });
    expect(panelAtCut(full, MAX).panel.events).toBe(EVENTS);
  });

  it('is still running at any earlier point, as of the event it stops at', () => {
    const { panel, now } = panelAtCut(full, 4);
    expect(panel).toMatchObject({ status: 'live', ended: false, event_count: 4 });
    expect(panel.events).toEqual(EVENTS.slice(0, 4));
    expect([now, panel.last_event_at]).toEqual([120, 120]);
  });

  it('counts idle time from the last event that was not a sidecar record', () => {
    const { panel, now } = panelAtCut(full, 7);
    expect([now, panel.last_event_at]).toEqual([150, 140]);
  });

  it('starts at the start', () => {
    const { panel, now } = panelAtCut(full, 0);
    expect(panel.events).toEqual([]);
    expect([now, panel.last_event_at]).toEqual([100, 100]);
  });
});
