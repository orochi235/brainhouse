import { describe, expect, it } from 'vitest';
import type { Event, EventKind, Tag } from './parser.js';
import { HYDRATE_WINDOW_SECONDS, SessionStore, SNAPSHOT_EVENTS_CAP } from './session.js';
import { Store } from './store.js';

class FakeClock {
  constructor(public t = 1000) {}
  now = () => this.t;
  advance(dt: number) {
    this.t += dt;
  }
}

function ev(
  kind: EventKind,
  opts: {
    session_id?: string;
    agent_id?: string | null;
    uuid?: string;
    payload?: unknown;
    cwd?: string | null;
    tags?: Tag[];
  } = {},
): Event {
  // Auto-tag based on kind so tests don't have to spell out tags for the
  // common cases (matches the parser's classifier for non-artifact /
  // non-meta user_texts).
  const tags: Tag[] =
    opts.tags ??
    (kind === 'user_text' || kind === 'assistant_text'
      ? ['dialogue']
      : kind === 'tool_use' || kind === 'tool_result'
        ? ['tool']
        : kind === 'thinking'
          ? ['thinking']
          : kind === 'system'
            ? ['system']
            : kind === 'resource_usage'
              ? ['usage']
              : ['meta']);
  return {
    session_id: opts.session_id ?? 'S',
    agent_id: opts.agent_id ?? null,
    uuid: opts.uuid ?? 'u',
    parent_uuid: null,
    ts: 't',
    cwd: opts.cwd ?? null,
    kind,
    tags,
    payload: opts.payload ?? {},
  } as Event;
}

describe('SessionStore', () => {
  it('first event creates a parent panel', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    const deltas = store.apply(ev('user_text', { payload: { text: 'hi' } }));
    // Two upserts: one for create, one for the title-from-first-user-message update.
    expect(deltas.map((d) => d.op)).toEqual(['panel_upsert', 'panel_upsert', 'event_append']);
    if (deltas[0]?.op === 'panel_upsert') {
      expect(deltas[0].panel.id).toBe('S');
      expect(deltas[0].panel.kind).toBe('parent');
      expect(deltas[0].panel.status).toBe('live');
    }
    if (deltas[1]?.op === 'panel_upsert') {
      expect(deltas[1].panel.title).toBe('hi');
    }
  });

  it('parent title is derived from the first user message', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'design a haiku\nplease' } }));
    expect(store.snapshot()[0]?.title).toBe('design a haiku');
  });

  it('parent title is not clobbered by later user messages', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'first' } }));
    store.apply(ev('user_text', { uuid: 'u2', payload: { text: 'second' } }));
    expect(store.snapshot()[0]?.title).toBe('first');
  });

  it('long parent title is truncated with ellipsis', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    const long = 'a'.repeat(200);
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: long } }));
    const title = store.snapshot()[0]?.title ?? '';
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.endsWith('…')).toBe(true);
  });

  it('custom-title meta record (from /rename) wins over user-message title', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'auto-derived title' } }));
    store.apply(
      ev('meta', {
        uuid: 'u2',
        payload: { record_type: 'custom-title', raw: { customTitle: 'brainhouse jam' } },
      }),
    );
    expect(store.snapshot()[0]?.title).toBe('brainhouse jam');
  });

  it('flips manually_renamed on /rename and the auto-derive path leaves it false', () => {
    const clock = new FakeClock();
    const auto = new SessionStore({ clock: clock.now });
    auto.apply(ev('user_text', { uuid: 'u1', payload: { text: 'just a prompt' } }));
    expect(auto.snapshot()[0]?.manually_renamed).toBe(false);

    const renamed = new SessionStore({ clock: clock.now });
    renamed.apply(ev('user_text', { uuid: 'u1', payload: { text: 'first prompt' } }));
    renamed.apply(
      ev('meta', {
        uuid: 'u2',
        payload: { record_type: 'custom-title', raw: { customTitle: 'manual name' } },
      }),
    );
    expect(renamed.snapshot()[0]?.manually_renamed).toBe(true);
  });

  describe('/clear inherited-title suppression', () => {
    it('drops the first custom-title after armClearTitleSuppression', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.armClearTitleSuppression('S');
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'fresh prompt' } }));
      store.apply(
        ev('meta', {
          uuid: 'u2',
          payload: { record_type: 'custom-title', raw: { customTitle: 'old name' } },
        }),
      );
      // suppression armed BEFORE the user_text → first custom-title drops.
      // But: user_text clears suppression on first non-empty prompt — so
      // arm again, then send custom-title BEFORE the user_text to mirror
      // the real flow where Claude Code re-emits title before the user
      // types anything.
      expect(store.snapshot()[0]?.title).toBe('old name');
    });

    it('Claude-Code-style: custom-title arrives before first user_text → suppressed', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      // First JSONL records on a new /clear'd session: meta records
      // (including the carried-over custom-title) before any user_text.
      store.armClearTitleSuppression('S');
      store.apply(
        ev('meta', {
          uuid: 'm1',
          payload: { record_type: 'custom-title', raw: { customTitle: 'inherited' } },
        }),
      );
      // Re-emission of the same title — also dropped.
      store.apply(
        ev('meta', {
          uuid: 'm2',
          payload: { record_type: 'custom-title', raw: { customTitle: 'inherited' } },
        }),
      );
      // The user finally types their first real prompt.
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'fresh start' } }));
      // Title falls through to the user_text-derived default.
      expect(store.snapshot()[0]?.title).toBe('fresh start');
    });

    it('a *different* custom-title after suppression is honored (explicit /rename)', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.armClearTitleSuppression('S');
      // First custom-title: inherited, dropped.
      store.apply(
        ev('meta', {
          uuid: 'm1',
          payload: { record_type: 'custom-title', raw: { customTitle: 'old work' } },
        }),
      );
      // Different customTitle while suppression is active → explicit
      // /rename. Honor it and clear suppression.
      store.apply(
        ev('meta', {
          uuid: 'm2',
          payload: { record_type: 'custom-title', raw: { customTitle: 'new work' } },
        }),
      );
      expect(store.snapshot()[0]?.title).toBe('new work');
      // Subsequent identical re-emissions are accepted (no longer suppressed).
      store.apply(
        ev('meta', {
          uuid: 'm3',
          payload: { record_type: 'custom-title', raw: { customTitle: 'new work' } },
        }),
      );
      expect(store.snapshot()[0]?.title).toBe('new work');
    });

    it('first real user_text ends suppression — later custom-title is accepted', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.armClearTitleSuppression('S');
      store.apply(
        ev('meta', {
          uuid: 'm1',
          payload: { record_type: 'custom-title', raw: { customTitle: 'inherited' } },
        }),
      );
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'real prompt' } }));
      // Same title arrives later (e.g. via re-emission) — now allowed.
      store.apply(
        ev('meta', {
          uuid: 'm2',
          payload: { record_type: 'custom-title', raw: { customTitle: 'inherited' } },
        }),
      );
      expect(store.snapshot()[0]?.title).toBe('inherited');
    });

    it('slash-command artifact user_texts do not clear suppression', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.armClearTitleSuppression('S');
      // Claude Code's /clear emits these synthetic local-command records
      // before any real prompt.
      store.apply(
        ev('user_text', {
          uuid: 'u1',
          payload: { text: '<command-name>/clear</command-name>' },
        }),
      );
      store.apply(
        ev('meta', {
          uuid: 'm1',
          payload: { record_type: 'custom-title', raw: { customTitle: 'inherited' } },
        }),
      );
      // Still suppressed — title not set.
      expect(store.snapshot()[0]?.title).not.toBe('inherited');
    });

    it('arming before the panel exists is honored when it materializes', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.armClearTitleSuppression('LATER');
      store.apply(
        ev('meta', {
          session_id: 'LATER',
          uuid: 'm1',
          payload: { record_type: 'custom-title', raw: { customTitle: 'inherited' } },
        }),
      );
      const panel = store.snapshot().find((p) => p.id === 'LATER');
      expect(panel?.title).not.toBe('inherited');
    });
  });

  it('custom-title also renames subagents', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { agent_id: 'agent-x', uuid: 'u1', payload: { text: 'hi' } }));
    store.apply(
      ev('meta', {
        agent_id: 'agent-x',
        uuid: 'u2',
        payload: { record_type: 'custom-title', raw: { customTitle: 'my agent' } },
      }),
    );
    const sub = store.snapshot().find((p) => p.kind === 'subagent');
    expect(sub?.title).toBe('my agent');
  });

  it('second event appends without re-creating the panel', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'a' } }));
    clock.advance(5);
    const deltas = store.apply(ev('assistant_text', { uuid: 'u2', payload: { text: 'b' } }));
    expect(deltas.map((d) => d.op)).toEqual(['event_append']);
    expect(store.snapshot()).toHaveLength(1);
  });

  it('late-arriving cwd stamps repo_root (not just cwd)', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('meta', { uuid: 'u1', payload: { record_type: 'session-start' } }));
    const before = store.snapshot()[0];
    expect(before?.cwd).toBeNull();
    expect(before?.repo_root).toBeNull();
    store.apply(ev('user_text', { uuid: 'u2', cwd: process.cwd(), payload: { text: 'hi' } }));
    const after = store.snapshot()[0];
    expect(after?.cwd).toBe(process.cwd());
    expect(after?.repo_root).toBeTruthy();
  });

  it('subagent creates a child panel linked to parent', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'parent' } }));
    const deltas = store.apply(
      ev('user_text', { agent_id: 'agent-abc', uuid: 'u2', payload: { text: 'child' } }),
    );
    const upsert = deltas.find((d) => d.op === 'panel_upsert');
    if (upsert?.op === 'panel_upsert') {
      expect(upsert.panel.id).toBe('agent-abc');
      expect(upsert.panel.kind).toBe('subagent');
      expect(upsert.panel.parent_panel_id).toBe('S');
    } else throw new Error('expected panel_upsert');
  });

  it('subagent-meta updates the title', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { agent_id: 'agent-abc', uuid: 'u1', payload: { text: 'hi' } }));
    const deltas = store.apply(
      ev('meta', {
        agent_id: 'agent-abc',
        uuid: 'agent-abc:meta',
        payload: {
          record_type: 'subagent-meta',
          raw: { agentType: 'Explore', description: 'Explore cultivar editor code' },
        },
      }),
    );
    const upserts = deltas.filter((d) => d.op === 'panel_upsert');
    expect(upserts.length).toBeGreaterThan(0);
    const last = upserts[upserts.length - 1];
    if (last?.op === 'panel_upsert') {
      expect(last.panel.title).toMatch(/Explore/);
      expect(last.panel.title).toMatch(/cultivar/);
    }
  });

  it('idle panel transitions to done', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ idleSeconds: 60, miniSeconds: 600, clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    clock.advance(30);
    expect(store.tick()).toEqual([]);
    clock.advance(31);
    expect(store.tick()).toMatchObject([{ op: 'panel_status', panel_id: 'S', status: 'done' }]);
    expect(store.panel('S')?.status).toBe('done');
  });

  it('status and event deltas carry the server timestamps, not delivery time', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ idleSeconds: 60, miniSeconds: 600, clock: clock.now });
    const [append] = store
      .apply(ev('user_text', { payload: { text: 'hi' } }))
      .filter((d) => d.op === 'event_append');
    const panel = store.panel('S');
    expect(append).toMatchObject({ last_event_at: panel?.last_event_at });
    clock.advance(500);
    const [done] = store.tick();
    expect(done).toEqual({
      op: 'panel_status',
      panel_id: 'S',
      status: 'done',
      status_changed_at: (panel?.last_event_at ?? 0) + 60,
      last_event_at: panel?.last_event_at,
    });
  });

  it('process-aware: a live session stays live past idleSeconds while its process is alive', () => {
    const clock = new FakeClock();
    const liveSids = new Set<string>(['S']);
    const store = new SessionStore({
      idleSeconds: 60,
      miniSeconds: 600,
      clock: clock.now,
      isSessionLive: (sid) => liveSids.has(sid),
    });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    clock.advance(120); // well past the idle threshold
    // Process still alive → no live→done transition despite the idle gap
    // (long agentic turns flush the transcript in bursts).
    expect(store.tick()).toEqual([]);
    expect(store.panel('S')?.status).toBe('live');
    // Process exits → the next tick flips it to done promptly.
    liveSids.delete('S');
    expect(store.tick()).toMatchObject([{ op: 'panel_status', panel_id: 'S', status: 'done' }]);
    expect(store.panel('S')?.status).toBe('done');
  });

  it('process-aware: a subagent settles on its own recency, not the parent process', () => {
    const clock = new FakeClock();
    const liveSids = new Set<string>(['S']); // parent session S process alive
    const store = new SessionStore({
      idleSeconds: 60,
      miniSeconds: 600,
      clock: clock.now,
      isSessionLive: (sid) => liveSids.has(sid),
    });
    store.apply(ev('user_text', { session_id: 'S', payload: { text: 'hi' } }));
    store.apply(
      ev('assistant_text', {
        session_id: 'S',
        agent_id: 'A',
        uuid: 'a1',
        payload: { text: 'sub' },
      }),
    );
    clock.advance(120);
    // The parent session stays live — its claude process is alive, and long
    // agentic turns flush the transcript in bursts. But a subagent is a finite
    // Task with no process of its own, so it must NOT ride the parent's
    // liveness: once its own events go quiet past idleSeconds it settles to
    // done. (Borrowing the parent's liveness left every completed subagent
    // pulsing `live` and un-reapable for the whole life of a long session.)
    expect(store.tick()).toMatchObject([{ op: 'panel_status', panel_id: 'A', status: 'done' }]);
    expect(store.panel('S')?.status).toBe('live');
    expect(store.panel('A')?.status).toBe('done');
  });

  it('does not surface a stale subagent of a live parent once it ages out of the window', () => {
    const clock = new FakeClock();
    const liveSids = new Set<string>(['S']); // parent session S process alive
    const store = new SessionStore({
      idleSeconds: 60,
      miniSeconds: 600,
      uiWindowSeconds: 1000,
      clock: clock.now,
      isSessionLive: (sid) => liveSids.has(sid),
    });
    store.apply(ev('user_text', { session_id: 'S', payload: { text: 'hi' } }));
    store.apply(
      ev('assistant_text', {
        session_id: 'S',
        agent_id: 'A',
        uuid: 'a1',
        payload: { text: 'sub' },
      }),
    );
    clock.advance(2000); // subagent A's last event is now well outside the window
    const ids = store.snapshot().map((p) => p.id);
    // The live parent still surfaces (its process is alive), but its long-dead
    // subagent must not — a subagent doesn't inherit the parent's surfacing.
    expect(ids).toContain('S');
    expect(ids).not.toContain('A');
  });

  it('done panel transitions to mini', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ idleSeconds: 10, miniSeconds: 100, clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    clock.advance(11);
    store.tick();
    clock.advance(101);
    expect(store.tick()).toMatchObject([{ op: 'panel_status', panel_id: 'S', status: 'mini' }]);
  });

  it('bin() soft-deletes: keeps the panel but emits panel_remove and hides from snapshot', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    const deltas = store.bin('S');
    expect(deltas).toEqual([{ op: 'panel_remove', panel_id: 'S' }]);
    expect(store.snapshot()).toHaveLength(0);
    expect(store.binnedDtos()).toHaveLength(1);
    expect(store.panel('S')?.binned_at).not.toBeNull();
  });

  it('bin() then unbin() round-trips and emits panel_upsert', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    store.bin('S');
    const deltas = store.unbin('S');
    expect(deltas.map((d) => d.op)).toEqual(['panel_upsert']);
    expect(store.snapshot()).toHaveLength(1);
    expect(store.binnedDtos()).toHaveLength(0);
  });

  it('unbin() carries events on the upsert so the restored panel re-hydrates', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    store.apply(ev('assistant_text', { uuid: 'u2', payload: { text: 'hello' } }));
    store.bin('S');
    const [upsert] = store.unbin('S');
    if (upsert?.op !== 'panel_upsert') throw new Error('expected panel_upsert');
    expect(upsert.events?.length).toBe(2);
    expect(upsert.events?.[0]?.kind).toBe('user_text');
    expect(upsert.events?.[1]?.kind).toBe('assistant_text');
  });

  it('binned panels are frozen — tick() does not progress their status', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ idleSeconds: 10, miniSeconds: 100, clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    store.bin('S');
    clock.advance(1000);
    expect(store.tick()).toEqual([]);
    expect(store.panel('S')?.status).toBe('live');
  });

  it('setTimings() hot-swaps lifecycle constants', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ idleSeconds: 1000, miniSeconds: 1000, clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    clock.advance(11);
    expect(store.tick()).toEqual([]); // would NOT idle out at 1000s
    store.setTimings({ idleSeconds: 10 });
    expect(store.tick()).toMatchObject([{ op: 'panel_status', panel_id: 'S', status: 'done' }]);
  });

  it('mini panel is removed after removeAfterSeconds once ended', () => {
    const clock = new FakeClock();
    const store = new SessionStore({
      idleSeconds: 10,
      miniSeconds: 100,
      removeAfterSeconds: 1000,
      clock: clock.now,
    });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    store.markEnded('S', 'hook_stop');
    clock.advance(11);
    store.tick();
    clock.advance(101);
    store.tick();
    clock.advance(1001);
    expect(store.tick()).toEqual([{ op: 'panel_remove', panel_id: 'S' }]);
    expect(store.panel('S')).toBeUndefined();
  });

  it('mini panel lingers past removeAfterSeconds while still alive', () => {
    // A session that simply went quiet (no Stop hook, no /clear) must not
    // be reaped — keeps recent sessions visible across the day regardless
    // of how long ago they last did anything.
    const clock = new FakeClock();
    const store = new SessionStore({
      idleSeconds: 10,
      miniSeconds: 100,
      removeAfterSeconds: 1000,
      clock: clock.now,
    });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    clock.advance(11);
    store.tick(); // live → done
    clock.advance(101);
    store.tick(); // done → mini
    clock.advance(10_000);
    expect(store.tick().filter((d) => d.op === 'panel_remove')).toEqual([]);
    expect(store.panel('S')).toBeDefined();
    // Once the session ends, it reaps on the next tick past the threshold.
    store.markEnded('S', 'hook_stop');
    clock.advance(1);
    expect(store.tick()).toEqual([{ op: 'panel_remove', panel_id: 'S' }]);
  });

  it('parent reap waits for non-ended subagents', () => {
    // A parent with a non-ended subagent must NOT age out, even after its
    // own mini→remove threshold passes — the subagent could still be doing
    // work (e.g. a detached/broken-out subagent). Once the subagent is
    // gone, the parent reaps on the next tick.
    const clock = new FakeClock();
    const store = new SessionStore({
      idleSeconds: 10,
      miniSeconds: 100,
      removeAfterSeconds: 1000,
      clock: clock.now,
    });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'parent' } }));
    store.apply(ev('user_text', { agent_id: 'sub-a', uuid: 'u2', payload: { text: 'child' } }));
    // The parent has ended (Stop hook fired). The subagent has NOT — its
    // work outlasts the parent's own activity. Under the lifecycle rules,
    // only ended panels are reap-eligible at all, and the parent is
    // additionally blocked while any non-ended subagent exists.
    store.markEnded('S', 'hook_stop');
    clock.advance(5000);
    // Step parent through live → done → mini. The non-ended subagent
    // stays live; it isn't reap-eligible.
    store.tick(); // parent + sub-a live → done (sub-a not yet ended so it goes done but won't progress to reap)
    store.tick(); // parent done → mini
    store.tick(); // parent mini, threshold met, but hasLiveSubagents() blocks
    expect(store.panel('S')).toBeDefined();
    // Now end the subagent. On the next tick the gate opens and the parent reaps.
    store.markEnded('sub-a', 'hook_subagent_stop');
    const finalDeltas = store.tick();
    expect(finalDeltas.some((d) => d.op === 'panel_remove' && d.panel_id === 'S')).toBe(true);
    expect(store.panel('S')).toBeUndefined();
  });

  it('new event revives a done panel', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ idleSeconds: 10, miniSeconds: 100, clock: clock.now });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'a' } }));
    clock.advance(11);
    store.tick();
    expect(store.panel('S')?.status).toBe('done');
    clock.advance(1);
    const deltas = store.apply(ev('user_text', { uuid: 'u2', payload: { text: 'b' } }));
    const statusChanges = deltas.filter((d) => d.op === 'panel_status');
    expect(statusChanges).toMatchObject([{ op: 'panel_status', panel_id: 'S', status: 'live' }]);
  });

  it('meta record does NOT revive a done panel', () => {
    // Terminal close flushes trailing meta records (last-prompt, ai-title,
    // permission-mode) long after the session went idle. Those are sidecar
    // metadata, not activity — they must not bump the panel back to live.
    const clock = new FakeClock();
    const store = new SessionStore({ idleSeconds: 10, miniSeconds: 100, clock: clock.now });
    store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'a' } }));
    clock.advance(11);
    store.tick();
    expect(store.panel('S')?.status).toBe('done');
    clock.advance(1);
    const deltas = store.apply(
      ev('meta', { uuid: 'm1', payload: { record_type: 'last-prompt', raw: {} } }),
    );
    const statusChanges = deltas.filter((d) => d.op === 'panel_status');
    expect(statusChanges).toEqual([]);
    expect(store.panel('S')?.status).toBe('done');
  });

  it('forceStatus emits delta and changes state', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    expect(store.forceStatus('S', 'done')).toMatchObject([
      { op: 'panel_status', panel_id: 'S', status: 'done' },
    ]);
    expect(store.panel('S')?.status).toBe('done');
  });

  it('forceStatus is a no-op when unchanged', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    expect(store.forceStatus('S', 'live')).toEqual([]);
  });

  describe('snapshot payload caps', () => {
    function storeWithEvents(n: number) {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      for (let i = 0; i < n; i++) {
        store.apply(ev('assistant_text', { uuid: `u${i}`, payload: { text: `m${i}` } }));
      }
      return { clock, store };
    }

    it('ships only the recent event window for non-mini panels', () => {
      const { store } = storeWithEvents(SNAPSHOT_EVENTS_CAP + 50);
      const [panel] = store.snapshot();
      expect(panel?.events).toHaveLength(SNAPSHOT_EVENTS_CAP);
      // The window is the TAIL: newest event present, oldest dropped.
      expect(panel?.events.at(-1)?.uuid).toBe(`u${SNAPSHOT_EVENTS_CAP + 49}`);
      expect(panel?.events[0]?.uuid).toBe('u50');
    });

    it('ships no events for mini panels', () => {
      const { store } = storeWithEvents(10);
      store.forceStatus('S', 'mini');
      const [panel] = store.snapshot();
      expect(panel?.status).toBe('mini');
      expect(panel?.events).toEqual([]);
    });

    it('forceStatus out of mini reseeds events via panel_upsert', () => {
      const { store } = storeWithEvents(10);
      store.forceStatus('S', 'mini');
      const deltas = store.forceStatus('S', 'done');
      expect(deltas).toHaveLength(1);
      const d = deltas[0];
      if (d?.op !== 'panel_upsert') throw new Error(`expected panel_upsert, got ${d?.op}`);
      expect(d.panel.status).toBe('done');
      expect(d.events?.map((e) => e.uuid)).toEqual(Array.from({ length: 10 }, (_, i) => `u${i}`));
    });

    it('forceStatus between non-mini statuses stays a light panel_status', () => {
      const { store } = storeWithEvents(3);
      expect(store.forceStatus('S', 'done')).toMatchObject([
        { op: 'panel_status', panel_id: 'S', status: 'done' },
      ]);
    });

    it('forceStatus out of mini omits the events field when memory holds none', () => {
      const { store } = storeWithEvents(3);
      store.forceStatus('S', 'mini');
      // Hydrated-after-restart shape: panel exists but its events never
      // replayed. A reseed carrying `events: []` would wipe a client's copy.
      store.panel('S')?.events.splice(0);
      const deltas = store.forceStatus('S', 'done');
      expect(deltas).toHaveLength(1);
      const d = deltas[0];
      if (d?.op !== 'panel_upsert') throw new Error(`expected panel_upsert, got ${d?.op}`);
      expect(d.events).toBeUndefined();
    });
  });

  it('setAwaiting toggles the flag and emits panel_upsert', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));

    const on = store.setAwaiting('S', true);
    expect(on).toHaveLength(1);
    expect(on[0]).toMatchObject({ op: 'panel_upsert' });
    expect(store.panel('S')?.awaiting_input).toBe(true);

    // Idempotent.
    expect(store.setAwaiting('S', true)).toEqual([]);

    // Cleared automatically on next ingest.
    const after = store.apply(ev('assistant_text', { uuid: 'u2', payload: { text: 'ok' } }));
    expect(after.some((d) => d.op === 'panel_upsert')).toBe(true);
    expect(store.panel('S')?.awaiting_input).toBe(false);
  });

  it('liveSubagentsOf filters by parent + live status', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'parent' } }));
    store.apply(
      ev('assistant_text', {
        uuid: 'sub1-u',
        agent_id: 'sub1',
        payload: { text: 'hi from sub' },
      }),
    );
    store.apply(
      ev('assistant_text', {
        uuid: 'sub2-u',
        agent_id: 'sub2',
        payload: { text: 'hi from sub2' },
      }),
    );
    store.forceStatus('sub2', 'done');

    const live = store.liveSubagentsOf('S');
    expect(live.map((p) => p.id)).toEqual(['sub1']);
  });

  it('remove returns panel_remove delta and deletes', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    expect(store.remove('S')).toEqual([{ op: 'panel_remove', panel_id: 'S' }]);
    expect(store.panel('S')).toBeUndefined();
    expect(store.remove('S')).toEqual([]);
  });

  describe('event-timestamp-driven lifecycle (bootstrap replay)', () => {
    const toIso = (epoch: number) => new Date(epoch * 1000).toISOString();

    it('uses the event ts for last_event_at (capped at clock)', () => {
      const clock = new FakeClock(10_000); // "now"
      const store = new SessionStore({ clock: clock.now }); // idle 60, mini 300
      // Replay an old event written 2 hours ago.
      const old = { ...ev('user_text', { payload: { text: 'hi' } }), ts: toIso(10_000 - 7_200) };
      store.apply(old as Event);
      const p = store.panel('S');
      expect(p?.last_event_at).toBe(10_000 - 7_200);
      // A 2h-old replay settles straight to mini (no live flash); its
      // status_changed_at is back-dated to when it would have entered mini
      // (event ts + idle + mini), still event-relative rather than "now".
      expect(p?.status).toBe('mini');
      expect(p?.status_changed_at).toBe(10_000 - 7_200 + 60 + 300);
    });

    it('never projects last_event_at past the clock', () => {
      const clock = new FakeClock(10_000);
      const store = new SessionStore({ clock: clock.now });
      const future = { ...ev('user_text', { payload: { text: 'hi' } }), ts: toIso(99_999) };
      store.apply(future as Event);
      const p = store.panel('S');
      expect(p?.last_event_at).toBe(10_000);
    });

    it('falls back to clock for missing/invalid ts', () => {
      const clock = new FakeClock(10_000);
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      expect(store.panel('S')?.last_event_at).toBe(10_000);
    });

    it('settles a replayed event to its threshold-crossing status_changed_at, not the apply/tick time', () => {
      const clock = new FakeClock(10_000);
      const store = new SessionStore({ clock: clock.now, idleSeconds: 60, miniSeconds: 300 });
      // Bootstrap replay aged into the done window (past idle, before mini).
      const old = { ...ev('user_text', { payload: { text: 'hi' } }), ts: toIso(10_000 - 120) };
      store.apply(old as Event);
      const p = store.panel('S');
      // Settles to done on apply — full-size but no live flash.
      expect(p?.status).toBe('done');
      // status_changed_at is when it would have entered done, not "now".
      expect(p?.status_changed_at).toBe(10_000 - 120 + 60);
      // A tick doesn't disturb it (still inside the done→mini window).
      store.tick();
      expect(store.panel('S')?.status).toBe('done');
    });

    it('done → mini status_changed_at also lands at the threshold crossing', () => {
      const clock = new FakeClock(10_000);
      const store = new SessionStore({
        clock: clock.now,
        idleSeconds: 60,
        miniSeconds: 300,
      });
      const old = { ...ev('user_text', { payload: { text: 'hi' } }), ts: toIso(10_000 - 7_200) };
      store.apply(old as Event);
      store.tick();
      // Now run a second tick that should chain into mini.
      store.tick();
      const p = store.panel('S');
      expect(p?.status).toBe('mini');
      // done@(t0+60), mini@(t0+60+300)
      expect(p?.status_changed_at).toBe(10_000 - 7_200 + 60 + 300);
    });
  });

  describe('resource_usage accumulation', () => {
    it('apply(resource_usage) adds to panel.tokens without pushing to events', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      // Seed a panel first via a regular event.
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      const before = store.panel('S');
      expect(before?.tokens.input).toBe(0);
      expect(before?.events.length).toBe(1);

      store.apply(
        ev('resource_usage', {
          uuid: 'u-usage',
          payload: {
            model: 'claude-opus-4-7',
            input_tokens: 1000,
            output_tokens: 200,
            cache_creation_input_tokens: 50,
            cache_creation_1h_input_tokens: 0,
            cache_read_input_tokens: 4400,
          },
        }),
      );

      const p = store.panel('S');
      expect(p?.tokens.input).toBe(1000);
      expect(p?.tokens.output).toBe(200);
      expect(p?.tokens.cache_create).toBe(50);
      expect(p?.tokens.cache_read).toBe(4400);
      expect(p?.tokens.model).toBe('claude-opus-4-7');
      // resource_usage events are sidechanneled — not in panel.events.
      expect(p?.events.length).toBe(1);
    });

    it('multiple resource_usage events accumulate counters; last-seen model wins', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      store.apply(
        ev('resource_usage', {
          uuid: 'u-usage-1',
          payload: {
            model: 'claude-sonnet-4-6',
            input_tokens: 100,
            output_tokens: 20,
            cache_creation_input_tokens: 0,
            cache_creation_1h_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        }),
      );
      store.apply(
        ev('resource_usage', {
          uuid: 'u-usage-2',
          payload: {
            model: 'claude-opus-4-7',
            input_tokens: 200,
            output_tokens: 50,
            cache_creation_input_tokens: 0,
            cache_creation_1h_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        }),
      );
      const p = store.panel('S');
      expect(p?.tokens.input).toBe(300);
      expect(p?.tokens.output).toBe(70);
      expect(p?.tokens.model).toBe('claude-opus-4-7');
    });

    it('keeps the totals of each model apart, and hour-long cache writes too', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      const usage = (uuid: string, model: string | null, create: number, create1h: number) =>
        ev('resource_usage', {
          uuid,
          payload: {
            model,
            input_tokens: 1,
            output_tokens: 2,
            cache_creation_input_tokens: create,
            cache_creation_1h_input_tokens: create1h,
            cache_read_input_tokens: 3,
          },
        });
      store.apply(usage('a', 'model-a', 10, 10));
      store.apply(usage('b', 'model-b', 20, 5));
      store.apply(usage('c', 'model-a', 30, 0));
      store.apply(usage('d', null, 0, 0));
      expect(store.panel('S')?.tokens).toEqual({
        input: 4,
        output: 8,
        cache_create: 60,
        cache_create_1h: 15,
        cache_read: 12,
        model: 'model-a',
        by_model: {
          'model-a': {
            input: 2,
            output: 4,
            cache_create: 40,
            cache_create_1h: 10,
            cache_read: 6,
          },
          'model-b': {
            input: 1,
            output: 2,
            cache_create: 20,
            cache_create_1h: 5,
            cache_read: 3,
          },
          '': { input: 1, output: 2, cache_create: 0, cache_create_1h: 0, cache_read: 3 },
        },
      });
    });

    it('context_size tracks the latest assistant turn, not the cumulative sum', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      // Turn 1: 100 input + 10 cache_create + 0 cache_read = 110.
      store.apply(
        ev('resource_usage', {
          uuid: 'u-1',
          payload: {
            model: 'claude-opus-4-7',
            input_tokens: 100,
            output_tokens: 50,
            cache_creation_input_tokens: 10,
            cache_creation_1h_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        }),
      );
      expect(store.panel('S')?.context_size).toBe(110);
      // Turn 2: 5 input + 0 cache_create + 500 cache_read = 505.
      // Cumulative tokens would be 100+50+10+0+5+30+0+500 = 695; context_size
      // must be 505 (just turn 2), not 110+505 or 695.
      store.apply(
        ev('resource_usage', {
          uuid: 'u-2',
          payload: {
            model: 'claude-opus-4-7',
            input_tokens: 5,
            output_tokens: 30,
            cache_creation_input_tokens: 0,
            cache_creation_1h_input_tokens: 0,
            cache_read_input_tokens: 500,
          },
        }),
      );
      const p = store.panel('S');
      expect(p?.context_size).toBe(505);
      // Sanity: cumulative tokens still accumulate.
      expect(p?.tokens.input).toBe(105);
      expect(p?.tokens.cache_read).toBe(500);
    });

    it('context_size surfaces on the panel_upsert DTO', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      const deltas = store.apply(
        ev('resource_usage', {
          uuid: 'u-1',
          payload: {
            model: 'claude-opus-4-7',
            input_tokens: 7,
            output_tokens: 1,
            cache_creation_input_tokens: 2,
            cache_creation_1h_input_tokens: 0,
            cache_read_input_tokens: 3,
          },
        }),
      );
      const upsert = deltas.find((d) => d.op === 'panel_upsert');
      if (upsert?.op === 'panel_upsert') {
        expect(upsert.panel.context_size).toBe(12);
      } else throw new Error('expected panel_upsert');
    });

    it('panel_upsert delta carries the new totals to clients', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      const deltas = store.apply(
        ev('resource_usage', {
          uuid: 'u-usage',
          payload: {
            model: 'claude-opus-4-7',
            input_tokens: 1,
            output_tokens: 2,
            cache_creation_input_tokens: 3,
            cache_creation_1h_input_tokens: 0,
            cache_read_input_tokens: 4,
          },
        }),
      );
      const upsert = deltas.find((d) => d.op === 'panel_upsert');
      expect(upsert).toBeDefined();
      if (upsert?.op === 'panel_upsert') {
        expect(upsert.panel.tokens.input).toBe(1);
        expect(upsert.panel.tokens.output).toBe(2);
      }
    });
  });

  describe('markEnded', () => {
    it('flips the ended flag and emits a panel_upsert', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      const deltas = store.markEnded('S');
      expect(store.panel('S')?.ended).toBe(true);
      expect(deltas.map((d) => d.op)).toEqual(['panel_upsert']);
    });

    it('is idempotent — second call emits nothing', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      store.markEnded('S');
      expect(store.markEnded('S')).toEqual([]);
    });

    it('ended is sticky — late writes do not revive the panel', () => {
      // A terminal close-out flush, a late tool_result echo, or any other
      // post-end JSONL write would previously flip `ended` back to false
      // and bounce the panel to `live`. Now the panel stays dim; the
      // event is still appended for audit but the lifecycle holds.
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      store.markEnded('S');
      store.forceStatus('S', 'done');
      expect(store.panel('S')?.ended).toBe(true);
      expect(store.panel('S')?.status).toBe('done');

      const deltas = store.apply(ev('assistant_text', { uuid: 'u2', payload: { text: 'late' } }));

      expect(store.panel('S')?.ended).toBe(true);
      expect(store.panel('S')?.status).toBe('done');
      // Event is appended (audit) but no status flip emitted.
      expect(deltas.some((d) => d.op === 'event_append')).toBe(true);
      expect(deltas.some((d) => d.op === 'panel_status' && d.status === 'live')).toBe(false);
    });

    it('does nothing for an unknown panel', () => {
      const store = new SessionStore({ clock: () => 0 });
      expect(store.markEnded('nope')).toEqual([]);
    });
  });

  describe('progress_complete subagent finality', () => {
    const fullList = '```brainhouse-checklist\n- [x] a\n- [x] b\n- [X] c\n```';
    const partialList = '```brainhouse-checklist\n- [x] a\n- [ ] b\n```';

    it('fires markEnded with progress_complete when a subagent checklist hits 100%', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      // Seed the subagent panel.
      store.apply(ev('user_text', { agent_id: 'agent-x', uuid: 'u1', payload: { text: 'go' } }));
      // Ingest an assistant_text with a fully-checked checklist.
      store.apply(
        ev('assistant_text', {
          agent_id: 'agent-x',
          uuid: 'u2',
          payload: { text: `done!\n${fullList}` },
        }),
      );
      const panel = store.panel('agent-x');
      expect(panel?.ended).toBe(true);
      expect(panel?.ended_provenance).toBe('progress_complete');
    });

    it('does NOT fire on partial completion', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { agent_id: 'agent-x', uuid: 'u1', payload: { text: 'go' } }));
      store.apply(
        ev('assistant_text', {
          agent_id: 'agent-x',
          uuid: 'u2',
          payload: { text: partialList },
        }),
      );
      expect(store.panel('agent-x')?.ended).toBe(false);
    });

    it('does NOT fire on parent panels', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(
        ev('assistant_text', {
          uuid: 'u1',
          payload: { text: fullList },
        }),
      );
      expect(store.panel('S')?.ended).toBe(false);
    });

    it('persists progress_complete provenance through the Store', () => {
      const store = Store.open(':memory:');
      const sess = new SessionStore({ clock: () => 1000, store });
      sess.apply(ev('user_text', { agent_id: 'agent-x', uuid: 'u1', payload: { text: 'go' } }));
      sess.apply(
        ev('assistant_text', {
          agent_id: 'agent-x',
          uuid: 'u2',
          payload: { text: fullList },
        }),
      );
      const summary = store.getSession('agent-x');
      expect(summary?.ended_provenance).toBe('progress_complete');
      store.close();
    });
  });

  describe('Store integration', () => {
    it('apply() writes the panel + event through to the Store', () => {
      const store = Store.open(':memory:');
      const sess = new SessionStore({ clock: () => 1000, store });
      sess.apply(ev('user_text', { payload: { text: 'hi' } }));
      const row = store.getPanel('S');
      expect(row).not.toBeNull();
      expect(row?.title).toBe('hi');
      expect(store.eventsForPanel('S').length).toBe(1);
      store.close();
    });

    it('hydrate() rebuilds the in-memory panel map from the Store', () => {
      const store = Store.open(':memory:');
      const seed = new SessionStore({ clock: () => 1000, store });
      seed.apply(ev('user_text', { payload: { text: 'hi' } }));
      // Fresh SessionStore on the same DB should see the panel after hydrate.
      const restored = new SessionStore({ clock: () => 9999, store });
      restored.hydrate();
      expect(restored.panel('S')).toBeDefined();
      expect(restored.panel('S')?.title).toBe('hi');
      store.close();
    });

    it('relocatePanel re-stamps cwd + repo_root and emits a panel_upsert', () => {
      const store = Store.open(':memory:');
      const sess = new SessionStore({ clock: () => 1000, store });
      sess.apply(ev('user_text', { payload: { text: 'hi' }, cwd: '/Users/mike/src/old-name' }));
      expect(sess.panel('S')?.cwd).toBe('/Users/mike/src/old-name');

      const deltas = sess.relocatePanel('S', '/Users/mike/src/new-name');

      expect(sess.panel('S')?.cwd).toBe('/Users/mike/src/new-name');
      expect(deltas.some((d) => d.op === 'panel_upsert')).toBe(true);
      // Persisted: a fresh store sees the new cwd after hydrate.
      const restored = new SessionStore({ clock: () => 1000, store });
      restored.hydrate();
      expect(restored.panel('S')?.cwd).toBe('/Users/mike/src/new-name');
      store.close();
    });

    it('relocatePanel is a no-op for an unknown panel or an unchanged cwd', () => {
      const store = Store.open(':memory:');
      const sess = new SessionStore({ clock: () => 1000, store });
      sess.apply(ev('user_text', { payload: { text: 'hi' }, cwd: '/x' }));
      expect(sess.relocatePanel('nonexistent', '/y')).toEqual([]);
      expect(sess.relocatePanel('S', '/x')).toEqual([]);
      store.close();
    });

    it('hydrate() skips panels whose last activity is outside the retention window', () => {
      const store = Store.open(':memory:');
      const seed = new SessionStore({ clock: () => 1000, store });
      seed.apply(ev('user_text', { payload: { text: 'hi' } }));
      // Restore far enough ahead that the panel's last_event_at (1000) falls
      // before the hydrate cutoff.
      const restored = new SessionStore({
        clock: () => 1000 + HYDRATE_WINDOW_SECONDS + 100,
        store,
      });
      restored.hydrate();
      expect(restored.panel('S')).toBeUndefined();
      store.close();
    });

    it('hydrate() still loads an out-of-window panel that is pinned or user-kept', () => {
      const store = Store.open(':memory:');
      const seed = new SessionStore({ clock: () => 1000, store });
      seed.apply(ev('user_text', { payload: { text: 'hi' } }));
      store.upsertIntentions({
        panel_id: 'S',
        pinned: false,
        wide: false,
        manual_order: null,
        user_mini: false,
        hidden_at: null,
        auto_mini_at: null,
        broken_out: false,
        user_kept: true,
        updated_at: 0,
      });
      const restored = new SessionStore({
        clock: () => 1000 + HYDRATE_WINDOW_SECONDS + 100,
        store,
      });
      restored.hydrate();
      expect(restored.panel('S')).toBeDefined();
      store.close();
    });

    it('tick live→done materializes a session_summary with idle_timeout provenance', () => {
      const store = Store.open(':memory:');
      const sess = new SessionStore({ clock: () => 1000, idleSeconds: 60, store });
      sess.apply(ev('user_text', { payload: { text: 'hi' } }));
      sess.tick(1100); // crosses idleSeconds threshold
      const summary = store.getSession('S');
      expect(summary).not.toBeNull();
      expect(summary?.ended_provenance).toBe('idle_timeout');
      store.close();
    });

    it("a restarted server doesn't replace a session's summary with an empty one", () => {
      const store = Store.open(':memory:');
      const clock = new FakeClock(10_000);
      const before = new SessionStore({ store, clock: clock.now });
      before.apply(ev('assistant_text', { payload: { text: 'done' } }));
      before.recordSessionEnd('S', 'hook_stop');
      const summary = store.getSession('S');
      expect(summary?.event_count).toBe(1);

      // The hydrated panel has no events until its transcript is read again,
      // and the hooks are replayed first.
      const after = new SessionStore({ store, clock: clock.now });
      after.hydrate();
      after.recordSessionEnd('S', 'hook_stop');
      after.markEnded('S', 'hook_session_end');
      expect(store.getSession('S')).toEqual(summary);

      after.apply(ev('assistant_text', { uuid: 'u1', payload: { text: 'a' } }));
      after.apply(ev('assistant_text', { uuid: 'u2', payload: { text: 'b' } }));
      after.recordSessionEnd('S', 'hook_stop');
      expect(store.getSession('S')?.event_count).toBe(2);
    });

    it('markEnded materializes a session_summary with the supplied provenance', () => {
      const store = Store.open(':memory:');
      const sess = new SessionStore({ clock: () => 1000, store });
      sess.apply(ev('user_text', { payload: { text: 'hi' } }));
      sess.markEnded('S', 'hook_subagent_stop');
      const summary = store.getSession('S');
      expect(summary?.ended_provenance).toBe('hook_subagent_stop');
      store.close();
    });

    it('tick mini→removed deletes the panel from the Store but keeps the summary', () => {
      const store = Store.open(':memory:');
      const sess = new SessionStore({
        clock: () => 1000,
        idleSeconds: 60,
        miniSeconds: 60,
        removeAfterSeconds: 60,
        store,
      });
      sess.apply(ev('user_text', { payload: { text: 'hi' } }));
      sess.markEnded('S', 'hook_stop');
      // Two ticks to progress live → done → mini, then one more for removal.
      sess.tick(1100); // → done
      sess.tick(1200); // → mini
      sess.tick(1300); // → removed
      expect(store.getPanel('S')).toBeNull();
      expect(store.getSession('S')).not.toBeNull();
      store.close();
    });
  });

  describe('applyAutoTitle', () => {
    it('renames the panel, appends a synthetic meta event, and emits an auto_titled delta', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'first prompt' } }));
      const before = store.snapshot()[0];
      expect(before?.title).toBe('first prompt');

      const deltas = store.applyAutoTitle('S', 'A much better title');
      expect(deltas.map((d) => d.op)).toEqual(['panel_upsert', 'event_append', 'auto_titled']);
      const upsert = deltas.find((d) => d.op === 'panel_upsert');
      if (upsert?.op === 'panel_upsert') {
        expect(upsert.panel.title).toBe('A much better title');
      }
      const append = deltas.find((d) => d.op === 'event_append');
      if (append?.op === 'event_append') {
        expect(append.event.kind).toBe('meta');
        if (append.event.kind === 'meta') {
          expect(append.event.payload.record_type).toBe('auto-title');
          expect(append.event.payload.raw).toEqual({
            previous: 'first prompt',
            current: 'A much better title',
          });
        }
      }
      const cue = deltas.find((d) => d.op === 'auto_titled');
      if (cue?.op === 'auto_titled') {
        expect(cue).toEqual({
          op: 'auto_titled',
          panel_id: 'S',
          prev_title: 'first prompt',
          new_title: 'A much better title',
        });
      }
      // Synthetic event is in the panel's event list, so a reload would still
      // show the breadcrumb.
      const after = store.snapshot()[0];
      expect(
        after?.events.some(
          (e) =>
            e.kind === 'meta' &&
            (e.payload as { record_type?: string }).record_type === 'auto-title',
        ),
      ).toBe(true);
    });

    it('is a no-op when the proposed title matches the current title', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      expect(store.applyAutoTitle('S', 'hi')).toEqual([]);
      expect(store.applyAutoTitle('S', '  hi  ')).toEqual([]); // trims before compare
    });

    it('is a no-op for unknown panel ids', () => {
      const store = new SessionStore({ clock: () => 0 });
      expect(store.applyAutoTitle('nonexistent', 'whatever')).toEqual([]);
    });

    it('is a no-op when the proposed title is empty / whitespace', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { payload: { text: 'hi' } }));
      expect(store.applyAutoTitle('S', '')).toEqual([]);
      expect(store.applyAutoTitle('S', '   ')).toEqual([]);
    });
  });

  describe('in-band auto-title proposals', () => {
    it('agent-emitted session-title meta retitles via the auto-title path', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'first prompt' } }));
      const deltas = store.apply(
        ev('meta', {
          uuid: 'u2',
          payload: { record_type: 'session-title', raw: { title: 'now: rewriting the parser' } },
        }),
      );
      expect(deltas.some((d) => d.op === 'auto_titled')).toBe(true);
      expect(store.snapshot()[0]?.title).toBe('now: rewriting the parser');
    });

    it("adopts Claude Code's built-in ai-title meta via the auto-title path", () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'first prompt' } }));
      const deltas = store.apply(
        ev('meta', {
          uuid: 'u2',
          payload: { record_type: 'ai-title', raw: { aiTitle: 'Wire the adopt path' } },
        }),
      );
      expect(deltas.some((d) => d.op === 'auto_titled')).toBe(true);
      expect(store.snapshot()[0]?.title).toBe('Wire the adopt path');
    });

    it('ignores a repeated ai-title so a later retitle sticks', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      const aiTitle = (uuid: string) =>
        ev('meta', {
          uuid,
          payload: { record_type: 'ai-title', raw: { aiTitle: 'First CC title' } },
        });
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'first prompt' } }));
      store.apply(aiTitle('u2'));
      store.applyAutoTitle('S', 'Rechecked title');
      const deltas = store.apply(aiTitle('u3'));
      expect(deltas.some((d) => d.op === 'auto_titled')).toBe(false);
      expect(store.snapshot()[0]?.title).toBe('Rechecked title');
    });

    it('ai-title never overrides a manual rename', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'first prompt' } }));
      store.apply(
        ev('meta', {
          uuid: 'u2',
          payload: { record_type: 'custom-title', raw: { customTitle: 'my name' } },
        }),
      );
      const deltas = store.apply(
        ev('meta', {
          uuid: 'u3',
          payload: { record_type: 'ai-title', raw: { aiTitle: 'CC name' } },
        }),
      );
      expect(deltas.some((d) => d.op === 'auto_titled')).toBe(false);
      expect(store.snapshot()[0]?.title).toBe('my name');
    });

    it('ai-title is dropped while clear-title suppression is armed, adopted after the first real prompt', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.armClearTitleSuppression('S');
      store.apply(
        ev('meta', {
          uuid: 'u1',
          payload: { record_type: 'ai-title', raw: { aiTitle: 'stale pre-clear title' } },
        }),
      );
      expect(store.snapshot()[0]?.title).not.toBe('stale pre-clear title');
      store.apply(ev('user_text', { uuid: 'u2', payload: { text: 'fresh prompt' } }));
      const deltas = store.apply(
        ev('meta', {
          uuid: 'u3',
          payload: { record_type: 'ai-title', raw: { aiTitle: 'fresh CC title' } },
        }),
      );
      expect(deltas.some((d) => d.op === 'auto_titled')).toBe(true);
      expect(store.snapshot()[0]?.title).toBe('fresh CC title');
    });

    it('later user_text events do NOT retitle on their own', () => {
      const clock = new FakeClock();
      const store = new SessionStore({ clock: clock.now });
      store.apply(ev('user_text', { uuid: 'u1', payload: { text: 'design a haiku' } }));
      store.apply(
        ev('user_text', {
          uuid: 'u2',
          payload: { text: 'oh and that should also take a param like the other two' },
        }),
      );
      expect(store.snapshot()[0]?.title).toBe('design a haiku');
    });
  });

  it('snapshot serializes panels with events', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { payload: { text: 'hi' } }));
    store.apply(ev('user_text', { agent_id: 'agent-x', uuid: 'u2', payload: { text: 'sub' } }));
    const snap = store.snapshot();
    expect(snap).toHaveLength(2);
    expect(new Set(snap.map((p) => p.id))).toEqual(new Set(['S', 'agent-x']));
    for (const p of snap) {
      expect(p.events.length).toBeGreaterThan(0);
      expect(p.event_count).toBe(p.events.length);
    }
  });

  it('eventByUuid returns the in-memory event by uuid, or null when absent', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { session_id: 'S', uuid: 'known-uuid', payload: { text: 'hi' } }));
    // Found: correct panel + uuid
    expect(store.eventByUuid('S', 'known-uuid')?.uuid).toBe('known-uuid');
    // Not found: correct panel, wrong uuid
    expect(store.eventByUuid('S', 'no-such-uuid')).toBeNull();
    // Not found: unknown panel
    expect(store.eventByUuid('no-such-panel', 'known-uuid')).toBeNull();
  });

  describe('subagent title from parent Task join', () => {
    const taskEvent = (toolUseId: string, description: string, subagentType: string) =>
      ev('tool_use', {
        session_id: 'S',
        uuid: `task-${toolUseId}`,
        payload: {
          tool_use_id: toolUseId,
          name: 'Task',
          input: { description, subagent_type: subagentType },
        },
      });

    it('titles a subagent from the parent Task tool_use (parent-first order)', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.apply(taskEvent('tu1', 'Audit the auth flow', 'general-purpose'));
      store.apply(
        ev('user_text', {
          session_id: 'S',
          agent_id: 'agent-1',
          uuid: 'su1',
          payload: { text: 'go', source_tool_use_id: 'tu1' },
        }),
      );
      const sub = store.panel('agent-1');
      expect(sub?.kind).toBe('subagent');
      expect(sub?.title).toBe('Audit the auth flow');
      expect(sub?.agent_type).toBe('general-purpose');
    });

    it('resolves when the parent Task arrives after the child (child-first order)', () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.apply(
        ev('user_text', {
          session_id: 'S',
          agent_id: 'agent-2',
          uuid: 'su1',
          payload: { text: 'go', source_tool_use_id: 'tu2' },
        }),
      );
      expect(store.panel('agent-2')?.title).toContain('subagent ·');
      store.apply(taskEvent('tu2', 'Map the cache layer', 'Explore'));
      expect(store.panel('agent-2')?.title).toBe('Map the cache layer');
      expect(store.panel('agent-2')?.agent_type).toBe('Explore');
    });

    it("does not override a subagent's own meta title", () => {
      const store = new SessionStore({ clock: new FakeClock().now });
      store.apply(
        ev('meta', {
          session_id: 'S',
          agent_id: 'agent-3',
          uuid: 'm1',
          payload: {
            record_type: 'subagent-meta',
            raw: { agentType: 'Plan', description: 'Own description' },
          },
        }),
      );
      expect(store.panel('agent-3')?.title).toBe('Own description');
      store.apply(taskEvent('tu3', 'Different description', 'Explore'));
      store.apply(
        ev('user_text', {
          session_id: 'S',
          agent_id: 'agent-3',
          uuid: 'su1',
          payload: { text: 'go', source_tool_use_id: 'tu3' },
        }),
      );
      expect(store.panel('agent-3')?.title).toBe('Own description');
      expect(store.panel('agent-3')?.agent_type).toBe('Plan');
    });
  });
});

function textEvent(sessionId: string, ts: string, text = 'hi'): Event {
  return {
    session_id: sessionId,
    agent_id: null,
    uuid: `${sessionId}:${ts}`,
    parent_uuid: null,
    ts,
    cwd: '/tmp/proj',
    kind: 'user_text' as const,
    tags: [],
    payload: { text },
  };
}

describe('snapshot surfacing gate', () => {
  it('omits an old, titleless panel but keeps a recent one', () => {
    const now = 1_000_000;
    const store = new SessionStore({
      clock: () => now,
      isSessionLive: () => false,
      uiWindowSeconds: 100,
    });
    store.apply(textEvent('recent', new Date((now - 10) * 1000).toISOString()));
    store.apply(textEvent('old', new Date((now - 10_000) * 1000).toISOString()));
    const ids = store.snapshot().map((p) => p.id);
    expect(ids).toContain('recent');
    expect(ids).not.toContain('old');
  });

  it('always surfaces a live session even if old', () => {
    const now = 1_000_000;
    const store = new SessionStore({
      clock: () => now,
      isSessionLive: (id) => id === 'old',
      uiWindowSeconds: 100,
    });
    store.apply(textEvent('old', new Date((now - 10_000) * 1000).toISOString()));
    expect(store.snapshot().map((p) => p.id)).toContain('old');
  });
});

describe('summarizeOffline', () => {
  it('produces a summary row from events without creating a surfaced panel', () => {
    const store = new SessionStore({ clock: () => 2_000_000, isSessionLive: () => false });
    const ev = (ts: string): Event => ({
      session_id: 'sx',
      agent_id: null,
      uuid: `sx:${ts}`,
      parent_uuid: null,
      ts,
      cwd: '/tmp/p',
      kind: 'user_text',
      tags: [],
      payload: { text: 'hi' },
    });
    const row = store.summarizeOffline([ev('2020-01-01T00:00:00.000Z')]);
    expect(row).not.toBeNull();
    expect(row?.session_id).toBe('sx');
    expect(row?.cwd).toBe('/tmp/p');
  });
});

describe('cold-start replay status (no live flash for stale events)', () => {
  // A realistic wall-clock so old ISO timestamps sit *before* it (the small
  // default FakeClock t=1000 would cap every real date down to "now").
  const NOW = Date.parse('2026-06-20T12:00:00.000Z') / 1000;
  function at(uuid: string, iso: string): Event {
    return { ...ev('user_text', { uuid }), ts: iso };
  }

  it('settles an old replayed session to mini instead of flashing live', () => {
    // Default lifecycle: idle 60s, mini 300s → past idle+mini (360s) ⇒ mini.
    const store = new SessionStore({ clock: new FakeClock(NOW).now });
    store.apply(at('u1', '2026-06-20T11:00:00.000Z')); // 1h ago
    expect(store.panel('S')?.status).toBe('mini');
  });

  it('settles a recently-active replayed session to done (full-size), not live', () => {
    const store = new SessionStore({ clock: new FakeClock(NOW).now });
    store.apply(at('u1', '2026-06-20T11:58:00.000Z')); // 2m ago: past idle, within mini
    expect(store.panel('S')?.status).toBe('done');
  });

  it('still surfaces a genuinely fresh event as live', () => {
    const store = new SessionStore({ clock: new FakeClock(NOW).now });
    store.apply(at('u1', '2026-06-20T11:59:59.000Z')); // 1s ago
    expect(store.panel('S')?.status).toBe('live');
  });

  it('keeps a recently-quiet session live when its process is still alive', () => {
    const store = new SessionStore({ clock: new FakeClock(NOW).now, isSessionLive: () => true });
    store.apply(at('u1', '2026-06-20T11:50:00.000Z')); // 10m ago, within grace
    expect(store.panel('S')?.status).toBe('live');
  });

  it('settles a long-idle session by log age even when its process is alive', () => {
    // An open-but-untouched window: the process-liveness grace (30m) has
    // lapsed, so the panel dates from its last log activity instead of
    // holding a grid slot as if fresh.
    const store = new SessionStore({ clock: new FakeClock(NOW).now, isSessionLive: () => true });
    store.apply(at('u1', '2026-06-20T09:00:00.000Z')); // 3h ago but process alive
    expect(store.panel('S')?.status).toBe('mini');
  });
});

describe('process-liveness grace bound', () => {
  it('tick demotes a live process-alive panel once idle beyond the grace', () => {
    const clock = new FakeClock(1_000_000);
    const store = new SessionStore({
      idleSeconds: 60,
      miniSeconds: 600,
      liveProcessGraceSeconds: 1800,
      clock: clock.now,
      isSessionLive: () => true,
    });
    store.apply({
      ...ev('user_text', { payload: { text: 'hi' } }),
      ts: new Date(1_000_000 * 1000).toISOString(),
    } as Event);
    expect(store.panel('S')?.status).toBe('live');
    // Past idleSeconds but within grace: the alive process holds it live.
    clock.advance(1200);
    expect(store.tick()).toEqual([]);
    expect(store.panel('S')?.status).toBe('live');
    // Past the grace: demotes, back-dated to when it actually went idle.
    clock.advance(700);
    const deltas = store.tick();
    expect(deltas).toMatchObject([{ op: 'panel_status', panel_id: 'S', status: 'done' }]);
    expect(store.panel('S')?.status_changed_at).toBe(1_000_000 + 60);
  });

  it('a fresh event promotes a grace-expired panel straight back to live', () => {
    const clock = new FakeClock(1_000_000);
    const store = new SessionStore({
      idleSeconds: 60,
      miniSeconds: 600,
      liveProcessGraceSeconds: 1800,
      clock: clock.now,
      isSessionLive: () => true,
    });
    store.apply({
      ...ev('user_text', { payload: { text: 'hi' } }),
      ts: new Date(1_000_000 * 1000).toISOString(),
    } as Event);
    clock.advance(2000);
    store.tick();
    expect(store.panel('S')?.status).toBe('done');
    store.apply({
      ...ev('user_text', { uuid: 'u2', payload: { text: 'back' } }),
      ts: new Date(clock.t * 1000).toISOString(),
    } as Event);
    expect(store.panel('S')?.status).toBe('live');
  });
});

describe('menubarSummary', () => {
  it('counts live and awaiting-input parent panels', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { session_id: 'A', uuid: 'a1' }));
    store.apply(ev('user_text', { session_id: 'B', uuid: 'b1' }));
    // Subagents don't count — the parent already represents the session.
    store.apply(ev('user_text', { session_id: 'B', agent_id: 'sub1', uuid: 'b2' }));
    store.setAwaiting('A', true);
    expect(store.menubarSummary()).toEqual({ live: 2, awaiting_input: 1 });
  });

  it('excludes non-live and binned panels', () => {
    const clock = new FakeClock();
    const store = new SessionStore({ clock: clock.now });
    store.apply(ev('user_text', { session_id: 'A', uuid: 'a1' }));
    store.apply(ev('user_text', { session_id: 'B', uuid: 'b1' }));
    store.forceStatus('B', 'mini');
    expect(store.menubarSummary()).toEqual({ live: 1, awaiting_input: 0 });
  });
});

describe('menubarSummary surfacing gate', () => {
  it('ignores awaiting flags on panels too old to surface', () => {
    const now = 1_000_000;
    const store = new SessionStore({
      clock: () => now,
      isSessionLive: () => false,
      uiWindowSeconds: 100,
    });
    store.apply(textEvent('ancient', new Date((now - 10_000) * 1000).toISOString()));
    store.setAwaiting('ancient', true);
    expect(store.menubarSummary()).toEqual({ live: 0, awaiting_input: 0 });
  });
});
