import { emptyPanelTokens } from '@server/tokens.ts';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PanelState } from '../useDeltaStream.ts';
import { usePanelDismissal } from './hiddenPanels.ts';

function panel(id: string, overrides: Partial<PanelState> = {}): PanelState {
  return {
    id,
    kind: 'parent',
    parent_panel_id: null,
    title: id,
    agent_type: null,
    task_description: null,
    account_label: null,
    iterm_session_id: null,
    status: 'live',
    started_at: 0,
    last_event_at: Date.now() / 1000,
    status_changed_at: 0,
    event_count: 0,
    cwd: null,
    theme: null,
    binned_at: null,
    awaiting_input: false,
    ended: false,
    tokens: emptyPanelTokens(),
    events: [],
    ...overrides,
  } as PanelState;
}

function makePanels(...ps: PanelState[]): Map<string, PanelState> {
  return new Map(ps.map((p) => [p.id, p]));
}

describe('usePanelDismissal', () => {
  it('dismissing a live panel routes it to clientMini, not hiddenAt', () => {
    const live = panel('a');
    const { result } = renderHook(() => usePanelDismissal(makePanels(live)));
    act(() => result.current.dismiss(live));
    expect(result.current.isClientMini(live)).toBe(true);
    expect(result.current.isHidden(live)).toBe(false);
  });

  it('dismissing a server-mini panel fully hides it', () => {
    const mini = panel('a', { status: 'mini' });
    const { result } = renderHook(() => usePanelDismissal(makePanels(mini)));
    act(() => result.current.dismiss(mini));
    expect(result.current.isHidden(mini)).toBe(true);
    expect(result.current.isClientMini(mini)).toBe(false);
  });

  it('isHidden flips back to false once last_event_at advances past hideAt', () => {
    const mini = panel('a', { status: 'mini', last_event_at: Date.now() / 1000 - 5 });
    const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
      initialProps: { p: makePanels(mini) },
    });
    act(() => result.current.dismiss(mini));
    expect(result.current.isHidden(mini)).toBe(true);
    const bumped = panel('a', { status: 'mini', last_event_at: Date.now() / 1000 + 60 });
    rerender({ p: makePanels(bumped) });
    expect(result.current.isHidden(bumped)).toBe(false);
  });

  it('restore clears both clientMini and hiddenAt for the id', () => {
    const live = panel('a');
    const { result } = renderHook(() => usePanelDismissal(makePanels(live)));
    act(() => result.current.dismiss(live));
    expect(result.current.isClientMini(live)).toBe(true);
    act(() => result.current.restore('a'));
    expect(result.current.isClientMini(live)).toBe(false);
    expect(result.current.isHidden(live)).toBe(false);
  });

  it('dismissAll sweeps every visible panel into hiddenAt at >= last_event_at', () => {
    const a = panel('a', { last_event_at: 100 });
    const b = panel('b', { last_event_at: 200 });
    const { result } = renderHook(() => usePanelDismissal(makePanels(a, b)));
    act(() => result.current.dismissAll());
    expect(result.current.isHidden(a)).toBe(true);
    expect(result.current.isHidden(b)).toBe(true);
    expect(result.current.isClientMini(a)).toBe(false);
    expect(result.current.isClientMini(b)).toBe(false);
  });

  it('stale first-sight panels (>30s since last event) auto-route to the dock', () => {
    const stale = panel('a', { last_event_at: Date.now() / 1000 - 600 });
    const { result } = renderHook(() => usePanelDismissal(makePanels(stale)));
    // Effect runs after first render; assert in next tick by reading result.
    expect(result.current.isClientMini(stale)).toBe(true);
  });

  it('fresh first-sight panels stay in the grid', () => {
    const fresh = panel('a', { last_event_at: Date.now() / 1000 });
    const { result } = renderHook(() => usePanelDismissal(makePanels(fresh)));
    expect(result.current.isClientMini(fresh)).toBe(false);
    expect(result.current.isHidden(fresh)).toBe(false);
  });

  it('auto-mini panel pops back when activity bumps last_event_at past the routing timestamp', () => {
    const stale = panel('a', { last_event_at: Date.now() / 1000 - 600 });
    const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
      initialProps: { p: makePanels(stale) },
    });
    // Initial: stale on first sight → routed to dock.
    expect(result.current.isClientMini(stale)).toBe(true);
    // Activity resumes — `last_event_at` advances past the routing time.
    const resumed = panel('a', { last_event_at: Date.now() / 1000 + 120 });
    rerender({ p: makePanels(resumed) });
    expect(result.current.isClientMini(resumed)).toBe(false);
  });

  it('explicitly user-dismissed panels stay in the dock even after activity', () => {
    const live = panel('a', { last_event_at: Date.now() / 1000 });
    const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
      initialProps: { p: makePanels(live) },
    });
    act(() => result.current.dismiss(live));
    expect(result.current.isClientMini(live)).toBe(true);
    // Activity arrives — still in the dock because user intent was explicit.
    const resumed = panel('a', { last_event_at: Date.now() / 1000 + 120 });
    rerender({ p: makePanels(resumed) });
    expect(result.current.isClientMini(resumed)).toBe(true);
  });

  it('dismissing an auto-mini panel upgrades it to user-mini (sticky)', () => {
    const stale = panel('a', { last_event_at: Date.now() / 1000 - 600 });
    const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
      initialProps: { p: makePanels(stale) },
    });
    act(() => result.current.dismiss(stale));
    // Even with fresh activity it stays in the dock — user dismissal wins.
    const resumed = panel('a', { last_event_at: Date.now() / 1000 + 120 });
    rerender({ p: makePanels(resumed) });
    expect(result.current.isClientMini(resumed)).toBe(true);
  });

  describe('server mini transition → auto sidebar route', () => {
    it('live → mini transition stamps autoMiniAt and flips isClientMini', () => {
      const live = panel('a', { status: 'live', last_event_at: Date.now() / 1000 - 5 });
      const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
        initialProps: { p: makePanels(live) },
      });
      expect(result.current.isClientMini(live)).toBe(false);
      const demoted = panel('a', { status: 'mini', last_event_at: Date.now() / 1000 - 5 });
      rerender({ p: makePanels(demoted) });
      expect(result.current.isClientMini(demoted)).toBe(true);
    });

    it('done → mini transition also stamps', () => {
      const idle = panel('a', { status: 'done', last_event_at: Date.now() / 1000 - 5 });
      const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
        initialProps: { p: makePanels(idle) },
      });
      const demoted = panel('a', { status: 'mini', last_event_at: Date.now() / 1000 - 5 });
      rerender({ p: makePanels(demoted) });
      expect(result.current.isClientMini(demoted)).toBe(true);
    });

    it('fresh activity past the stamp pops the panel back to grid', () => {
      const live = panel('a', { status: 'live', last_event_at: Date.now() / 1000 - 5 });
      const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
        initialProps: { p: makePanels(live) },
      });
      const demoted = panel('a', { status: 'mini', last_event_at: Date.now() / 1000 - 5 });
      rerender({ p: makePanels(demoted) });
      expect(result.current.isClientMini(demoted)).toBe(true);
      const revived = panel('a', { status: 'live', last_event_at: Date.now() / 1000 + 120 });
      rerender({ p: makePanels(revived) });
      expect(result.current.isClientMini(revived)).toBe(false);
    });

    it('panel that arrives already mini (no prior status) is not stamped here', () => {
      // Bootstrap stale-on-first-sight uses a 30s cutoff; with a fresh
      // last_event_at the bootstrap path also doesn't stamp, so the panel
      // is plainly not clientMini.
      const freshMini = panel('a', { status: 'mini', last_event_at: Date.now() / 1000 });
      const { result } = renderHook(() => usePanelDismissal(makePanels(freshMini)));
      expect(result.current.isClientMini(freshMini)).toBe(false);
    });

    it('live → done (no mini) does not stamp', () => {
      const live = panel('a', { status: 'live', last_event_at: Date.now() / 1000 - 5 });
      const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
        initialProps: { p: makePanels(live) },
      });
      const idle = panel('a', { status: 'done', last_event_at: Date.now() / 1000 - 5 });
      rerender({ p: makePanels(idle) });
      expect(result.current.isClientMini(idle)).toBe(false);
    });
  });

  it('prunes hiddenAt + clientMini entries when the server forgets a panel', () => {
    const a = panel('a');
    const { result, rerender } = renderHook(({ p }) => usePanelDismissal(p), {
      initialProps: { p: makePanels(a) },
    });
    act(() => result.current.dismiss(a));
    expect(result.current.isClientMini(a)).toBe(true);
    rerender({ p: makePanels() });
    // Panel gone from server → isClientMini for the ghost id is false.
    expect(result.current.isClientMini(a)).toBe(false);
  });
});
