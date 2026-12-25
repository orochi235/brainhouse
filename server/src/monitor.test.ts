import { mkdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranscriptMonitor } from './monitor.js';
import type { Event } from './parser.js';
import { ProcessTracker } from './processes/index.js';
import { encodeCwdToProjectDir } from './session.js';

function userTextEvent(opts: {
  session_id?: string;
  agent_id?: string | null;
  uuid?: string;
  text?: string;
  cwd?: string | null;
  ts?: string;
}): Event {
  return {
    session_id: opts.session_id ?? 'S',
    agent_id: opts.agent_id ?? null,
    uuid: opts.uuid ?? 'u1',
    parent_uuid: null,
    // Default to a fixed past date for deterministic age math. Tests that need
    // a *live* panel pass a fresh `ts` — a stale replay now settles straight to
    // mini/done instead of flashing live (see session cold-start behavior).
    ts: opts.ts ?? '2026-05-19T00:00:00Z',
    cwd: opts.cwd ?? null,
    kind: 'user_text',
    payload: { text: opts.text ?? 'hi' },
  } as Event;
}

function newMonitor() {
  // Disable hook ingestion + skip the chokidar startup; we ingest directly.
  return new TranscriptMonitor({ roots: [], hookEventsDir: null });
}

describe('TranscriptMonitor', () => {
  describe('rebuildPanel safety gates', () => {
    it('returns [] when the panel does not exist', async () => {
      const monitor = newMonitor();
      const result = await monitor.rebuildPanel('does-not-exist');
      expect(result).toEqual([]);
      // No deltas emitted.
    });

    it('refuses to tear down when no JSONL can be located for the panel', async () => {
      const monitor = newMonitor();
      // Seed a panel with a cwd that points nowhere reachable from the
      // (empty) roots list — so the JSONL lookup yields nothing.
      monitor.ingest(userTextEvent({ cwd: '/nowhere/at/all' }));
      expect(monitor.store.panel('S')).toBeDefined();
      const removed: string[] = [];
      monitor.emitter.on('delta', (d) => {
        if (d.op === 'panel_remove') removed.push(d.panel_id);
      });
      const result = await monitor.rebuildPanel('S');
      expect(result).toEqual([]);
      // Panel is still in memory; no panel_remove was broadcast.
      expect(monitor.store.panel('S')).toBeDefined();
      expect(removed).toEqual([]);
    });

    it('redirects rebuild from a subagent to its owning parent', async () => {
      const monitor = newMonitor();
      // Parent + subagent, both with no resolvable JSONL — verify the
      // redirect-to-parent path without needing real files. The parent
      // lookup will then bail via the no-files gate.
      monitor.ingest(userTextEvent({ session_id: 'P', cwd: '/nope' }));
      monitor.ingest(
        userTextEvent({ session_id: 'P', agent_id: 'sub1', uuid: 'sub-u', cwd: '/nope' }),
      );
      const result = await monitor.rebuildPanel('sub1');
      // No files to re-read, but we didn't crash and the parent panel
      // is the one that was targeted (and bailed safely).
      expect(result).toEqual([]);
    });
  });

  it('ingest creates a panel and broadcasts deltas', () => {
    const monitor = newMonitor();
    const deltas: string[] = [];
    monitor.emitter.on('delta', (d) => deltas.push(d.op));
    monitor.ingest(userTextEvent({}));
    expect(deltas).toContain('panel_upsert');
    expect(deltas).toContain('event_append');
    expect(monitor.store.panel('S')?.kind).toBe('parent');
  });

  it('stamps account_label from the sourceRoot when one matches', () => {
    const monitor = new TranscriptMonitor({
      roots: [],
      hookEventsDir: null,
      accounts: [{ path: '/root/personal', label: 'personal' }],
    });
    monitor.ingest(userTextEvent({}), '/root/personal');
    expect(monitor.store.panel('S')?.account_label).toBe('personal');
  });

  it('leaves account_label null when sourceRoot is unknown', () => {
    const monitor = new TranscriptMonitor({
      roots: [],
      hookEventsDir: null,
      accounts: [{ path: '/root/personal', label: 'personal' }],
    });
    monitor.ingest(userTextEvent({}), '/root/unknown');
    expect(monitor.store.panel('S')?.account_label).toBeNull();
  });

  it('applyHookEvent stop demotes the parent to done', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({ ts: new Date().toISOString() }));
    expect(monitor.store.panel('S')?.status).toBe('live');
    monitor.applyHookEvent({ session_id: 'S', kind: 'stop', ts: Date.now() / 1000 });
    expect(monitor.store.panel('S')?.status).toBe('done');
  });

  it('a stale (replayed) stop leaves a settled panel alone', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({ ts: new Date().toISOString() }));
    monitor.store.forceStatus('S', 'mini');
    // Boot replay: the hook watcher re-reads every sidecar file, so a stop
    // from hours ago arrives again. It must not yank the panel back to done.
    monitor.applyHookEvent({ session_id: 'S', kind: 'stop', ts: Date.now() / 1000 - 3600 });
    expect(monitor.store.panel('S')?.status).toBe('mini');
  });

  it('a stale session_end still marks ended but does not flip status', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({ ts: new Date().toISOString() }));
    monitor.store.forceStatus('S', 'mini');
    monitor.applyHookEvent({
      session_id: 'S',
      kind: 'session_end',
      ts: Date.now() / 1000 - 3600,
    });
    expect(monitor.store.panel('S')?.status).toBe('mini');
    expect(monitor.store.panel('S')?.ended).toBe(true);
  });

  it('a stale subagent_stop still marks subagents ended but does not flip status', () => {
    const monitor = newMonitor();
    const ts = new Date().toISOString();
    monitor.ingest(userTextEvent({ ts }));
    monitor.ingest(userTextEvent({ agent_id: 'sub1', uuid: 'u2', ts }));
    monitor.store.forceStatus('sub1', 'mini');
    monitor.applyHookEvent({
      session_id: 'S',
      kind: 'subagent_stop',
      ts: Date.now() / 1000 - 3600,
    });
    expect(monitor.store.panel('sub1')?.status).toBe('mini');
    expect(monitor.store.panel('sub1')?.ended).toBe(true);
  });

  it('applyHookEvent notification flags awaiting_input', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    monitor.applyHookEvent({ session_id: 'S', kind: 'notification' });
    expect(monitor.store.panel('S')?.awaiting_input).toBe(true);
  });

  it('applyHookEvent notification enqueues an alert for a fresh event (grace 0)', () => {
    const monitor = new TranscriptMonitor({
      roots: [],
      hookEventsDir: null,
      getNotificationPrefs: () => ({
        muteAll: false,
        macNative: true,
        macNativeTurnComplete: false,
        graceSeconds: 0,
      }),
    });
    monitor.ingest(userTextEvent({ ts: new Date().toISOString() }));
    monitor.applyHookEvent({ session_id: 'S', kind: 'notification', ts: Date.now() / 1000 });
    expect(monitor.alertQueue.list(-1)).toHaveLength(1);
  });

  it('applyHookEvent notification never alerts for a stale (replayed) event', () => {
    const monitor = new TranscriptMonitor({
      roots: [],
      hookEventsDir: null,
      getNotificationPrefs: () => ({
        muteAll: false,
        macNative: true,
        macNativeTurnComplete: false,
        graceSeconds: 0,
      }),
    });
    monitor.ingest(userTextEvent({ ts: new Date().toISOString() }));
    // A restart replays old sidecar lines with their original ts.
    monitor.applyHookEvent({
      session_id: 'S',
      kind: 'notification',
      ts: Date.now() / 1000 - 3600,
    });
    expect(monitor.store.panel('S')?.awaiting_input).toBe(true); // flag still set
    expect(monitor.alertQueue.list(-1)).toHaveLength(0); // but no alert
  });

  it('applyHookEvent subagent_stop demotes all live subagents of the parent', () => {
    const monitor = newMonitor();
    const ts = new Date().toISOString();
    monitor.ingest(userTextEvent({ ts }));
    monitor.ingest(userTextEvent({ agent_id: 'sub1', uuid: 'u2', text: 'sub-a', ts }));
    monitor.ingest(userTextEvent({ agent_id: 'sub2', uuid: 'u3', text: 'sub-b', ts }));
    monitor.applyHookEvent({ session_id: 'S', kind: 'subagent_stop', ts: Date.now() / 1000 });
    expect(monitor.store.panel('sub1')?.status).toBe('done');
    expect(monitor.store.panel('sub2')?.status).toBe('done');
    // Parent itself untouched by subagent_stop.
    expect(monitor.store.panel('S')?.status).toBe('live');
  });

  it('applyHookEvent auto_title renames the panel and broadcasts the cue delta', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    const seen: string[] = [];
    monitor.emitter.on('delta', (d: { op: string }) => seen.push(d.op));
    monitor.applyHookEvent({
      session_id: 'S',
      kind: 'auto_title',
      title: 'Wire auto-titling hook',
      ts: 0,
    });
    expect(monitor.store.panel('S')?.title).toBe('Wire auto-titling hook');
    // Three deltas: panel_upsert (title), event_append (breadcrumb), auto_titled (cue).
    expect(seen).toEqual(expect.arrayContaining(['panel_upsert', 'event_append', 'auto_titled']));
  });

  it('applyHookEvent auto_title with empty title is a no-op', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    const before = monitor.store.panel('S')?.title;
    monitor.applyHookEvent({ session_id: 'S', kind: 'auto_title', title: '   ', ts: 0 });
    expect(monitor.store.panel('S')?.title).toBe(before);
  });

  it('applyHookEvent hook_overhead accumulates onto the panel counter', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    expect(monitor.store.panel('S')?.hook_overhead_tokens).toBe(0);
    monitor.applyHookEvent({
      session_id: 'S',
      kind: 'hook_overhead',
      hook_name: 'context-reminder',
      tokens: 70,
      ts: 0,
    });
    monitor.applyHookEvent({
      session_id: 'S',
      kind: 'hook_overhead',
      hook_name: 'handoff-resume',
      tokens: 120,
      ts: 0,
    });
    expect(monitor.store.panel('S')?.hook_overhead_tokens).toBe(190);
  });

  it('applyHookEvent hook_overhead with zero / missing tokens is a no-op', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    monitor.applyHookEvent({ session_id: 'S', kind: 'hook_overhead', ts: 0 });
    monitor.applyHookEvent({ session_id: 'S', kind: 'hook_overhead', tokens: 0, ts: 0 });
    expect(monitor.store.panel('S')?.hook_overhead_tokens).toBe(0);
  });

  it('subagent_stop also marks each subagent as ended', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    monitor.ingest(userTextEvent({ agent_id: 'sub1', uuid: 'u2' }));
    monitor.applyHookEvent({ session_id: 'S', kind: 'subagent_stop' });
    expect(monitor.store.panel('sub1')?.ended).toBe(true);
    // Parent is never marked ended on subagent_stop.
    expect(monitor.store.panel('S')?.ended).toBe(false);
  });

  it('the background indexer records the account and the tokens of an old session', async () => {
    const { Store } = await import('./store.js');
    const store = Store.open(':memory:');
    const home = await mkdtemp(path.join(tmpdir(), 'brainhouse-indexer-'));
    const root = path.join(home, '.claude-pw', 'projects');
    const file = path.join(root, '-x', 'old-1.jsonl');
    const threeDaysAgo = Date.now() / 1000 - 3 * 86_400;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        sessionId: 'old-1',
        timestamp: new Date(threeDaysAgo * 1000).toISOString(),
        cwd: '/x',
        message: { role: 'assistant', content: 'hi', usage: { input_tokens: 3, output_tokens: 2 } },
      })}\n`,
    );
    utimesSync(file, threeDaysAgo, threeDaysAgo);
    const monitor = new TranscriptMonitor({
      roots: [root],
      hookEventsDir: null,
      store,
      discovery: {
        uiWindowSeconds: 86_400,
        backgroundMaxAgeSeconds: 30 * 86_400,
        backgroundBatchSize: 1,
        backgroundIntervalMs: 0,
      },
    });
    try {
      expect(monitor.scanProgress()).toEqual({
        transcripts: null,
        background: { done: 0, total: 0 },
      });
      await monitor.start({ watch: false });
      await vi.waitFor(() => expect(store.getSession('old-1')).not.toBeNull());
      expect(monitor.scanProgress()).toEqual({
        transcripts: { done: 0, total: 0 },
        background: { done: 1, total: 1 },
      });
      expect(store.getSession('old-1')).toMatchObject({ account_label: 'PW', total_tokens: 13 });
      expect(monitor.store.panelIds()).toEqual([]);
    } finally {
      await monitor.stop();
      store.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('Stop hook materializes a session_summary with hook_stop provenance', async () => {
    const { Store } = await import('./store.js');
    const store = Store.open(':memory:');
    const monitor = new TranscriptMonitor({ roots: [], hookEventsDir: null, store });
    monitor.ingest(userTextEvent({}));
    monitor.applyHookEvent({ session_id: 'S', kind: 'stop' });
    expect(store.getSession('S')?.ended_provenance).toBe('hook_stop');
    // But ended flag stays false — parent might prompt again.
    expect(monitor.store.panel('S')?.ended).toBe(false);
    store.close();
  });

  it('plain Stop on the parent does NOT mark it ended (only idle)', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    monitor.applyHookEvent({ session_id: 'S', kind: 'stop', ts: Date.now() / 1000 });
    expect(monitor.store.panel('S')?.status).toBe('done');
    expect(monitor.store.panel('S')?.ended).toBe(false);
  });

  it('SessionEnd hook marks the parent ended + demotes live subagents', () => {
    const monitor = newMonitor();
    monitor.ingest(userTextEvent({}));
    monitor.ingest(userTextEvent({ agent_id: 'sub1', uuid: 'u2' }));
    monitor.ingest(userTextEvent({ agent_id: 'sub2', uuid: 'u3' }));
    monitor.applyHookEvent({ session_id: 'S', kind: 'session_end', ts: Date.now() / 1000 });
    expect(monitor.store.panel('S')?.status).toBe('done');
    expect(monitor.store.panel('S')?.ended).toBe(true);
    expect(monitor.store.panel('S')?.ended_provenance).toBe('hook_session_end');
    expect(monitor.store.panel('sub1')?.ended).toBe(true);
    expect(monitor.store.panel('sub2')?.ended).toBe(true);
  });

  describe('SessionStart supersede', () => {
    const PROJECTS = '/Users/x/.claude/projects';
    const CWD = '/Users/x/work/foo';
    const ENCODED_DIR = '-Users-x-work-foo';
    const newTranscript = `${PROJECTS}/${ENCODED_DIR}/NEW.jsonl`;
    const recentTs = Date.now() / 1000;
    // Seed OLD's activity 10 seconds before the new SessionStart hook ts —
    // inside the 5-minute recency window, but old enough to clear the
    // SUPERSEDE_MIN_IDLE_SECONDS floor (which protects actively-responding
    // sessions in other terminals from being wrongly superseded).
    const oldActivityTs = recentTs - 10;
    const oldActivityIso = new Date(oldActivityTs * 1000).toISOString();

    function seedOld(monitor: TranscriptMonitor): void {
      monitor.ingest({
        ...userTextEvent({ session_id: 'OLD', uuid: 'u1', cwd: CWD }),
        ts: oldActivityIso,
      } as Event);
    }

    it('source=clear ends the prior live panel in the same project dir', () => {
      const monitor = newMonitor();
      seedOld(monitor);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      const old = monitor.store.panel('OLD');
      expect(old?.ended).toBe(true);
      expect(old?.ended_provenance).toBe('hook_session_start_supersede');
      expect(old?.status).toBe('done');
    });

    it('source=compact also supersedes', () => {
      const monitor = newMonitor();
      seedOld(monitor);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'compact',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(true);
    });

    it('source=startup does NOT supersede', () => {
      const monitor = newMonitor();
      seedOld(monitor);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'startup',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(false);
    });

    it('source=resume does NOT supersede', () => {
      const monitor = newMonitor();
      seedOld(monitor);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'resume',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(false);
    });

    it('skips panels in a different project dir', () => {
      const monitor = newMonitor();
      monitor.ingest({
        ...userTextEvent({ session_id: 'OLD', uuid: 'u1', cwd: '/Users/x/work/other' }),
        ts: oldActivityIso,
      } as Event);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(false);
    });

    it('skips panels whose last activity is outside the recency window', () => {
      const monitor = newMonitor();
      seedOld(monitor);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        // 1 hour ahead → seeded panel's last_event_at is far older than the
        // 5-minute window, so no supersession.
        ts: recentTs + 3600,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(false);
    });

    it('skips panels whose last activity is too recent (actively responding)', () => {
      // Regression: a /clear in another terminal in the same cwd was wrongly
      // ending the actively-responding session that just emitted an event
      // moments before the new SessionStart. The min-idle filter protects
      // panels whose last_event_at is within SUPERSEDE_MIN_IDLE_SECONDS of
      // `now` — they're mid-response, not the "prior session" being cleared.
      const monitor = newMonitor();
      const veryRecentIso = new Date((recentTs - 0.1) * 1000).toISOString();
      monitor.ingest({
        ...userTextEvent({ session_id: 'OLD', uuid: 'u1', cwd: CWD }),
        ts: veryRecentIso,
      } as Event);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(false);
    });

    it('does not end already-ended panels', () => {
      const monitor = newMonitor();
      seedOld(monitor);
      monitor.applyHookEvent({ session_id: 'OLD', kind: 'session_end', ts: recentTs });
      expect(monitor.store.panel('OLD')?.ended_provenance).toBe('hook_session_end');
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      // Provenance from the first authoritative end is preserved.
      expect(monitor.store.panel('OLD')?.ended_provenance).toBe('hook_session_end');
    });

    it('prefers the exact same-terminal (iTerm GUID) match over the recency heuristic', () => {
      const monitor = newMonitor();
      // OLD lives in pane GUID-OLD and emitted 0.1s ago — the min-idle floor
      // would normally protect it from the heuristic. SIBLING is the
      // heuristic's ideal candidate (same cwd, comfortably idle).
      monitor.ingest({
        ...userTextEvent({ session_id: 'OLD', uuid: 'u1', cwd: CWD }),
        ts: new Date((recentTs - 0.1) * 1000).toISOString(),
      } as Event);
      monitor.applyHookEvent({
        session_id: 'OLD',
        kind: 'session_pid',
        iterm_session_id: 'GUID-OLD',
        ts: recentTs - 60,
      });
      monitor.ingest({
        ...userTextEvent({ session_id: 'SIBLING', uuid: 'u2', cwd: CWD }),
        ts: oldActivityIso,
      } as Event);
      monitor.applyHookEvent({
        session_id: 'SIBLING',
        kind: 'session_pid',
        iterm_session_id: 'GUID-SIB',
        ts: recentTs - 60,
      });
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        iterm_session_id: 'GUID-OLD',
        ts: recentTs,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(true);
      expect(monitor.store.panel('OLD')?.ended_provenance).toBe('hook_session_start_supersede');
      expect(monitor.store.panel('SIBLING')?.ended).toBe(false);
    });

    it('exact iTerm match supersedes a predecessor idle beyond the recency window', () => {
      const monitor = newMonitor();
      // Idle 1 hour — far outside SUPERSEDE_WITHIN_SECONDS. Same pane is
      // definitive: the terminal that hosted OLD now hosts NEW.
      monitor.ingest({
        ...userTextEvent({ session_id: 'OLD', uuid: 'u1', cwd: CWD }),
        ts: new Date((recentTs - 3600) * 1000).toISOString(),
      } as Event);
      monitor.applyHookEvent({
        session_id: 'OLD',
        kind: 'session_pid',
        iterm_session_id: 'GUID-OLD',
        ts: recentTs - 3600,
      });
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        iterm_session_id: 'GUID-OLD',
        ts: recentTs,
      });
      expect(monitor.store.panel('OLD')?.ended).toBe(true);
    });

    it('heuristic skips candidates whose claude process is still live', () => {
      // Three concurrent sessions in one cwd: a /clear must not end a
      // sibling whose own process is alive. The cleared predecessor's pid
      // gets re-attributed to the new session, so it is NOT process-live.
      const tracker = {
        liveSessionIds: () => new Set(['SIBLING']),
        handleHookRecord: () => {},
        tickOnce: async () => {},
        on: () => {},
      } as unknown as import('./processes/index.js').ProcessTracker;
      const monitor = new TranscriptMonitor({ roots: [], hookEventsDir: null, tracker });
      // SIBLING is more recently active than OLD — the pre-guard heuristic
      // would have picked it.
      monitor.ingest({
        ...userTextEvent({ session_id: 'SIBLING', uuid: 'u1', cwd: CWD }),
        ts: new Date((recentTs - 5) * 1000).toISOString(),
      } as Event);
      seedOld(monitor);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('SIBLING')?.ended).toBe(false);
      expect(monitor.store.panel('OLD')?.ended).toBe(true);
    });

    it('supersedes nothing when every same-cwd candidate is process-live', () => {
      const tracker = {
        liveSessionIds: () => new Set(['SIBLING']),
        handleHookRecord: () => {},
        tickOnce: async () => {},
        on: () => {},
      } as unknown as import('./processes/index.js').ProcessTracker;
      const monitor = new TranscriptMonitor({ roots: [], hookEventsDir: null, tracker });
      monitor.ingest({
        ...userTextEvent({ session_id: 'SIBLING', uuid: 'u1', cwd: CWD }),
        ts: oldActivityIso,
      } as Event);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('SIBLING')?.ended).toBe(false);
    });

    describe('supersede self-heal', () => {
      function supersedeOld(monitor: TranscriptMonitor): void {
        seedOld(monitor);
        monitor.applyHookEvent({
          session_id: 'NEW',
          kind: 'session_start',
          source: 'clear',
          transcript_path: newTranscript,
          ts: recentTs,
        });
        expect(monitor.store.panel('OLD')?.ended).toBe(true);
      }

      it('un-ends a superseded panel when strictly-newer real activity arrives', () => {
        const monitor = newMonitor();
        supersedeOld(monitor);
        // A truly-cleared session never writes again; a new event on this
        // transcript proves the supersede guessed wrong.
        monitor.ingest({
          ...userTextEvent({ session_id: 'OLD', uuid: 'u9', cwd: CWD }),
          ts: new Date((recentTs + 5) * 1000).toISOString(),
        } as Event);
        const old = monitor.store.panel('OLD');
        expect(old?.ended).toBe(false);
        expect(old?.ended_provenance).toBeNull();
        expect(old?.status).toBe('live');
      });

      it('meta records do NOT resurrect (terminal-close death rattle)', () => {
        const monitor = newMonitor();
        supersedeOld(monitor);
        monitor.ingest({
          ...userTextEvent({ session_id: 'OLD', uuid: 'u9', cwd: CWD }),
          ts: new Date((recentTs + 5) * 1000).toISOString(),
          kind: 'meta',
          payload: {},
        } as Event);
        expect(monitor.store.panel('OLD')?.ended).toBe(true);
      });

      it('stale replayed events do NOT resurrect (bootstrap re-read)', () => {
        const monitor = newMonitor();
        supersedeOld(monitor);
        monitor.ingest({
          ...userTextEvent({ session_id: 'OLD', uuid: 'u9', cwd: CWD }),
          ts: new Date((oldActivityTs - 100) * 1000).toISOString(),
        } as Event);
        expect(monitor.store.panel('OLD')?.ended).toBe(true);
      });

      it('authoritative ends (session_end) are never undone by activity', () => {
        const monitor = newMonitor();
        seedOld(monitor);
        monitor.applyHookEvent({ session_id: 'OLD', kind: 'session_end', ts: recentTs });
        monitor.ingest({
          ...userTextEvent({ session_id: 'OLD', uuid: 'u9', cwd: CWD }),
          ts: new Date((recentTs + 5) * 1000).toISOString(),
        } as Event);
        expect(monitor.store.panel('OLD')?.ended).toBe(true);
      });
    });

    it('demotes live subagents under the superseded parent', () => {
      const monitor = newMonitor();
      seedOld(monitor);
      monitor.ingest({
        ...userTextEvent({ session_id: 'OLD', agent_id: 'sub1', uuid: 'u2', cwd: CWD }),
        ts: oldActivityIso,
      } as Event);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        ts: recentTs,
      });
      expect(monitor.store.panel('sub1')?.ended).toBe(true);
      expect(monitor.store.panel('sub1')?.ended_provenance).toBe('hook_session_start_supersede');
    });

    describe('5s mini transition after supersede', () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      it('forces the superseded parent to mini 5 seconds later', async () => {
        vi.useFakeTimers();
        const monitor = newMonitor();
        seedOld(monitor);
        monitor.applyHookEvent({
          session_id: 'NEW',
          kind: 'session_start',
          source: 'clear',
          transcript_path: newTranscript,
          ts: recentTs,
        });
        expect(monitor.store.panel('OLD')?.status).toBe('done');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(monitor.store.panel('OLD')?.status).toBe('mini');
      });

      it('also forces demoted subagents to mini', async () => {
        vi.useFakeTimers();
        const monitor = newMonitor();
        seedOld(monitor);
        monitor.ingest({
          ...userTextEvent({ session_id: 'OLD', agent_id: 'sub1', uuid: 'u2', cwd: CWD }),
          ts: oldActivityIso,
        } as Event);
        monitor.applyHookEvent({
          session_id: 'NEW',
          kind: 'session_start',
          source: 'clear',
          transcript_path: newTranscript,
          ts: recentTs,
        });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(monitor.store.panel('sub1')?.status).toBe('mini');
      });

      it('skips the mini transition when the panel is pinned', async () => {
        vi.useFakeTimers();
        const { Store } = await import('./store.js');
        const store = Store.open(':memory:');
        const monitor = new TranscriptMonitor({ roots: [], hookEventsDir: null, store });
        seedOld(monitor);
        store.upsertIntentions({
          panel_id: 'OLD',
          pinned: true,
          wide: false,
          manual_order: null,
          user_mini: false,
          hidden_at: null,
          auto_mini_at: null,
          broken_out: false,
          user_kept: false,
          updated_at: recentTs,
        });
        monitor.applyHookEvent({
          session_id: 'NEW',
          kind: 'session_start',
          source: 'clear',
          transcript_path: newTranscript,
          ts: recentTs,
        });
        // Pinned panels still dim (markEnded runs immediately) but never
        // auto-minimize on supersede.
        expect(monitor.store.panel('OLD')?.ended).toBe(true);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(monitor.store.panel('OLD')?.status).toBe('done');
        store.close();
      });
    });

    it('picks the most recently active panel when multiple match', () => {
      const monitor = newMonitor();
      // Two panels in the same cwd; OLDER seeded first with an earlier ts.
      monitor.ingest({
        ...userTextEvent({ session_id: 'OLDER', uuid: 'a', cwd: CWD }),
        ts: '2026-05-19T00:00:00Z',
      } as Event);
      monitor.ingest({
        ...userTextEvent({ session_id: 'NEWER', uuid: 'b', cwd: CWD }),
        ts: '2026-05-19T00:00:30Z',
      } as Event);
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source: 'clear',
        transcript_path: newTranscript,
        // Far enough ahead to keep both inside the 5-min window.
        ts: Date.parse('2026-05-19T00:02:00Z') / 1000,
      });
      expect(monitor.store.panel('NEWER')?.ended).toBe(true);
      expect(monitor.store.panel('OLDER')?.ended).toBe(false);
    });
  });

  it('setTimings forwards to the store and changes idle behavior', () => {
    const monitor = newMonitor();
    monitor.setTimings({ idleSeconds: 1 });
    expect(monitor.store.idleSeconds).toBe(1);
  });

  it('start() prunes events_index rows older than the retention window', async () => {
    const { Store } = await import('./store.js');
    const store = Store.open(':memory:');
    // Pre-seed an old row + a fresh row.
    const now = Date.now() / 1000;
    store.recordEvent({
      panel_id: 'S',
      event_uuid: 'old',
      ts: now - 60 * 86_400, // 60 days ago
      kind: 'user_text',
      tool_name: null,
      file_path: null,
      summary: null,
    });
    store.recordEvent({
      panel_id: 'S',
      event_uuid: 'new',
      ts: now - 1, // 1 second ago
      kind: 'user_text',
      tool_name: null,
      file_path: null,
      summary: null,
    });
    const monitor = new TranscriptMonitor({
      roots: [],
      hookEventsDir: null,
      store,
      eventsIndexRetentionDays: 30,
    });
    await monitor.start({ watch: false });
    await monitor.stop();
    const remaining = store.eventsForPanel('S');
    expect(remaining.map((e) => e.event_uuid)).toEqual(['new']);
    store.close();
  });

  it('start() prunes month-old layout state, however short the events window', async () => {
    const { Store } = await import('./store.js');
    const store = Store.open(':memory:');
    const now = Date.now() / 1000;
    for (const [panel_id, days] of [
      ['ancient', 60],
      ['last-week', 7],
    ] as const) {
      store.upsertIntentions({
        panel_id,
        pinned: false,
        wide: true,
        manual_order: null,
        user_mini: false,
        hidden_at: null,
        auto_mini_at: null,
        broken_out: false,
        user_kept: false,
        updated_at: now - days * 86_400,
      });
    }
    const monitor = new TranscriptMonitor({
      roots: [],
      hookEventsDir: null,
      store,
      eventsIndexRetentionDays: 1,
    });
    await monitor.start({ watch: false });
    await monitor.stop();
    expect(store.allIntentions().map((r) => r.panel_id)).toEqual(['last-week']);
    store.close();
  });

  it('setEventsIndexRetentionDays takes effect immediately', async () => {
    const { Store } = await import('./store.js');
    const store = Store.open(':memory:');
    const now = Date.now() / 1000;
    // Two rows: one 10 days old, one 1 day old.
    store.recordEvent({
      panel_id: 'S',
      event_uuid: 'ten',
      ts: now - 10 * 86_400,
      kind: 'user_text',
      tool_name: null,
      file_path: null,
      summary: null,
    });
    store.recordEvent({
      panel_id: 'S',
      event_uuid: 'one',
      ts: now - 86_400,
      kind: 'user_text',
      tool_name: null,
      file_path: null,
      summary: null,
    });
    const monitor = new TranscriptMonitor({
      roots: [],
      hookEventsDir: null,
      store,
      eventsIndexRetentionDays: 30, // both kept initially
    });
    await monitor.start({ watch: false });
    expect(store.eventsForPanel('S').length).toBe(2);
    // Tighten the window — only the 1-day-old row survives.
    monitor.setEventsIndexRetentionDays(5);
    expect(store.eventsForPanel('S').map((e) => e.event_uuid)).toEqual(['one']);
    await monitor.stop();
    store.close();
  });

  describe('a session whose process dies without a SessionEnd', () => {
    const START = Date.parse('2026-05-19T12:00:00Z');
    const iso = (offsetS: number) => new Date(START + offsetS * 1000).toISOString();

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A session with one subagent, both live; `kill` ends its `claude`. */
    async function crashable() {
      vi.useFakeTimers({ toFake: ['Date'], now: START });
      let running = true;
      const shell = { pid: 9, ppid: 1, start_ts: 0, rss_kb: 0, comm: 'zsh', command: 'zsh' };
      const claude = { ...shell, pid: 50, ppid: 9, comm: 'claude', command: 'claude' };
      const tracker = new ProcessTracker({
        listProcesses: async () => (running ? [shell, claude] : [shell]),
        listListeningPorts: async () => [],
        listCwds: async () => new Map(),
      });
      const monitor = new TranscriptMonitor({ roots: [], hookEventsDir: null, tracker });
      const register = () =>
        monitor.applyHookEvent({
          session_id: 'S',
          kind: 'session_pid',
          pid: 50,
          cwd: '/x',
          ts: Date.now() / 1000,
        });
      register();
      monitor.ingest(userTextEvent({ uuid: 'p1', ts: iso(0) }));
      monitor.ingest(userTextEvent({ uuid: 'a1', agent_id: 'sub', ts: iso(0) }));
      await tracker.tickOnce();
      return {
        monitor,
        kill: async () => {
          running = false;
          vi.setSystemTime(START + 10_000);
          await tracker.tickOnce();
          await tracker.tickOnce();
        },
      };
    }

    it('ends the panel and its subagents, off the grid', async () => {
      const { monitor, kill } = await crashable();
      expect(monitor.store.panel('S')).toMatchObject({ ended: false, status: 'live' });
      await kill();
      for (const id of ['S', 'sub']) {
        expect(monitor.store.panel(id)).toMatchObject({
          ended: true,
          ended_provenance: 'process_dead',
          status: 'done',
        });
      }
    });

    it('leaves a docked panel docked', async () => {
      const { monitor, kill } = await crashable();
      monitor.store.forceStatus('S', 'mini');
      await kill();
      expect(monitor.store.panel('S')).toMatchObject({ ended: true, status: 'mini' });
    });

    it('stays ended when its last lines are read late, and comes back when resumed', async () => {
      const { monitor, kill } = await crashable();
      await kill();
      monitor.ingest(userTextEvent({ uuid: 'p2', ts: iso(5) }));
      expect(monitor.store.panel('S')?.ended).toBe(true);
      vi.setSystemTime(START + 60_000);
      monitor.ingest(userTextEvent({ uuid: 'p3', ts: iso(60) }));
      expect(monitor.store.panel('S')).toMatchObject({
        ended: false,
        ended_provenance: null,
        status: 'live',
      });
    });
  });

  describe('restorePanel', () => {
    it('reloads an event-less hydrated panel from its transcript before promoting', async () => {
      const { Store } = await import('./store.js');
      const store = Store.open(':memory:');
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-restore-'));
      try {
        const sessionId = 'hydrated-1';
        const cwd = '/Users/test/src/proj';
        // Stale-but-hydratable: hours old, inside the 48h hydrate window.
        // Replayed events must NOT flash the panel live (they're stale), so
        // the promote goes mini→done and carries the reseed.
        const staleTs = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const projDir = path.join(root, encodeCwdToProjectDir(cwd));
        mkdirSync(projDir, { recursive: true });
        const line = JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          sessionId,
          timestamp: staleTs,
          cwd,
          message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        });
        writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${line}\n`);

        // First run persists the panel; a second monitor hydrates it back
        // WITHOUT events (the boot walk only replays recently-touched files).
        const first = new TranscriptMonitor({ roots: [root], hookEventsDir: null, store });
        first.ingest(userTextEvent({ session_id: sessionId, cwd, ts: staleTs }));
        const monitor = new TranscriptMonitor({ roots: [root], hookEventsDir: null, store });
        monitor.hydrate();
        expect(monitor.store.panel(sessionId)?.events).toHaveLength(0);
        monitor.store.forceStatus(sessionId, 'mini');

        const reseeds: number[] = [];
        monitor.emitter.on('delta', (d) => {
          if (d.op === 'panel_upsert' && d.panel.id === sessionId && d.events)
            reseeds.push(d.events.length);
        });
        await monitor.restorePanel(sessionId);
        expect(monitor.store.panel(sessionId)?.status).toBe('done');
        expect(monitor.store.panel(sessionId)?.events.length).toBeGreaterThan(0);
        expect(reseeds.some((n) => n > 0)).toBe(true);
      } finally {
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('promotes without a disk read when events are already in memory', async () => {
      const monitor = newMonitor();
      monitor.ingest(userTextEvent({ ts: new Date().toISOString() }));
      monitor.store.forceStatus('S', 'mini');
      await monitor.restorePanel('S');
      expect(monitor.store.panel('S')?.status).toBe('done');
    });
  });

  describe('reopenSession', () => {
    it('parses a never-surfaced session from disk and surfaces it via ingest', async () => {
      const { Store } = await import('./store.js');
      const store = Store.open(':memory:');
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-reopen-'));
      try {
        const sessionId = 'reaped-1';
        const cwd = '/Users/test/src/proj';
        // Lay down the transcript under <root>/<encoded cwd>/<id>.jsonl with a
        // valid parent record, but DON'T bootstrap it into a panel.
        const projDir = path.join(root, encodeCwdToProjectDir(cwd));
        mkdirSync(projDir, { recursive: true });
        const line = JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          sessionId,
          timestamp: 't',
          cwd,
          message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        });
        writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${line}\n`);
        // Materialize a summary row so getSession resolves the cwd — without
        // ever creating a live panel for it.
        store.materializeSession({
          session_id: sessionId,
          kind: 'parent',
          parent_session_id: null,
          account_label: null,
          title: null,
          agent_type: null,
          cwd,
          started_at: 0,
          ended_at: 100,
          duration_active_s: 0,
          ended_provenance: 'idle_timeout',
          event_count: 1,
          tool_call_count: 0,
          error_count: 0,
          unique_files_touched: 0,
          tool_mix_json: '{}',
          key_files_json: '[]',
          total_tokens: null,
          key_decisions: null,
          open_threads_json: null,
          pinned_checklist_json: null,
          rolled_up_at: 100,
        });

        const monitor = new TranscriptMonitor({ roots: [root], hookEventsDir: null, store });
        // Not live yet.
        expect(monitor.store.snapshotHas(sessionId)).toBe(false);

        const ok = await monitor.reopenSession(sessionId);
        expect(ok).toBe(true);

        // Now surfaced: the parsed events were fed through ingest().
        expect(monitor.store.snapshotHas(sessionId)).toBe(true);
        expect(monitor.store.snapshot().some((p) => p.id === sessionId)).toBe(true);
      } finally {
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('reopens a session with NO summary row by scanning watched roots for its transcript', async () => {
      // The background indexer hasn't reached this session yet, so getSession
      // misses. Reopen must still find the transcript on disk (prod layout:
      // <root>/projects/<encoded cwd>/<id>.jsonl) and surface it — "open
      // regardless of status" can't depend on a summary row existing.
      const { Store } = await import('./store.js');
      const store = Store.open(':memory:');
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-reopen-scan-'));
      try {
        const sessionId = 'unsummarized-1';
        const cwd = '/Users/test/src/proj';
        const projDir = path.join(root, 'projects', encodeCwdToProjectDir(cwd));
        mkdirSync(projDir, { recursive: true });
        const line = JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          sessionId,
          timestamp: 't',
          cwd,
          message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        });
        writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${line}\n`);
        // Deliberately NO materializeSession — getSession must miss.

        const monitor = new TranscriptMonitor({ roots: [root], hookEventsDir: null, store });
        expect(store.getSession(sessionId)).toBeNull();
        expect(monitor.store.snapshotHas(sessionId)).toBe(false);

        expect(await monitor.reopenSession(sessionId)).toBe(true);
        expect(monitor.store.snapshotHas(sessionId)).toBe(true);
      } finally {
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('resolves an account-level root (<root>/projects/<encoded>/) and durably surfaces an OLD reopened session', async () => {
      // Mirrors the real prod config: roots are the account dirs
      // (`~/.claude-pw`), with transcripts nested under `projects/`. The
      // reconstructed path must include that segment.
      const { Store } = await import('./store.js');
      const store = Store.open(':memory:');
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-reopen-pl-'));
      try {
        const sessionId = 'reaped-old';
        const cwd = '/Users/test/src/proj';
        const projDir = path.join(root, 'projects', encodeCwdToProjectDir(cwd));
        mkdirSync(projDir, { recursive: true });
        const oldTs = new Date('2020-01-01T00:00:00.000Z').toISOString();
        const line = JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          sessionId,
          timestamp: oldTs,
          cwd,
          message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        });
        writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${line}\n`);
        store.materializeSession({
          session_id: sessionId,
          kind: 'parent',
          parent_session_id: null,
          account_label: null,
          title: null,
          agent_type: null,
          cwd,
          started_at: 1_577_836_800,
          ended_at: 1_577_836_810,
          duration_active_s: 0,
          ended_provenance: 'idle_timeout',
          event_count: 1,
          tool_call_count: 0,
          error_count: 0,
          unique_files_touched: 0,
          tool_mix_json: '{}',
          key_files_json: '[]',
          total_tokens: null,
          key_decisions: null,
          open_threads_json: null,
          pinned_checklist_json: null,
          rolled_up_at: 1_577_836_810,
        });

        // Tiny UI window so the 2020 session is firmly out-of-window.
        const monitor = new TranscriptMonitor({
          roots: [root],
          hookEventsDir: null,
          store,
          discovery: {
            uiWindowSeconds: 1,
            backgroundMaxAgeSeconds: 0,
            backgroundBatchSize: 1,
            backgroundIntervalMs: 0,
          },
        });
        expect(monitor.store.snapshotHas(sessionId)).toBe(false);
        expect(await monitor.reopenSession(sessionId)).toBe(true);
        // In memory (age-independent) — delivered live via deltas to a
        // connected client.
        expect(monitor.store.snapshotHas(sessionId)).toBe(true);
        // A fresh snapshot() re-applies the surfacing gate, but reopen now
        // marks the owner force-surfaced, so the old session stays in the
        // hello frame instead of being re-hidden.
        expect(monitor.store.snapshot().some((p) => p.id === sessionId)).toBe(true);
        // And it survives a reload: the kept state was persisted to
        // intentions, so a fresh monitor re-seeds the allowlist on hydrate.
        const reopened = new TranscriptMonitor({
          roots: [root],
          hookEventsDir: null,
          store,
          discovery: {
            uiWindowSeconds: 1,
            backgroundMaxAgeSeconds: 0,
            backgroundBatchSize: 1,
            backgroundIntervalMs: 0,
          },
        });
        reopened.store.hydrate();
        expect(reopened.store.snapshot().some((p) => p.id === sessionId)).toBe(true);
      } finally {
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('restores the session subagents, not just the parent panel', async () => {
      const { Store } = await import('./store.js');
      const store = Store.open(':memory:');
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-reopen-sub-'));
      try {
        const sessionId = 'reaped-with-subs';
        const cwd = '/Users/test/src/proj';
        const projDir = path.join(root, encodeCwdToProjectDir(cwd));
        mkdirSync(projDir, { recursive: true });
        const parentLine = JSON.stringify({
          type: 'assistant',
          uuid: 'p1',
          sessionId,
          timestamp: 't',
          cwd,
          message: { role: 'assistant', content: [{ type: 'text', text: 'parent' }] },
        });
        writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${parentLine}\n`);
        // A subagent transcript + meta sidecar under <session>/subagents/.
        const subDir = path.join(projDir, sessionId, 'subagents');
        mkdirSync(subDir, { recursive: true });
        const subLine = JSON.stringify({
          type: 'assistant',
          uuid: 's1',
          sessionId,
          timestamp: 't',
          cwd,
          message: { role: 'assistant', content: [{ type: 'text', text: 'sub work' }] },
        });
        writeFileSync(path.join(subDir, 'agent-zzz.jsonl'), `${subLine}\n`);
        writeFileSync(
          path.join(subDir, 'agent-zzz.meta.json'),
          JSON.stringify({ name: 'helper', color: '#abc' }),
        );
        store.materializeSession({
          session_id: sessionId,
          kind: 'parent',
          parent_session_id: null,
          account_label: null,
          title: null,
          agent_type: null,
          cwd,
          started_at: 0,
          ended_at: 100,
          duration_active_s: 0,
          ended_provenance: 'idle_timeout',
          event_count: 1,
          tool_call_count: 0,
          error_count: 0,
          unique_files_touched: 0,
          tool_mix_json: '{}',
          key_files_json: '[]',
          total_tokens: null,
          key_decisions: null,
          open_threads_json: null,
          pinned_checklist_json: null,
          rolled_up_at: 100,
        });

        const monitor = new TranscriptMonitor({ roots: [root], hookEventsDir: null, store });
        expect(await monitor.reopenSession(sessionId)).toBe(true);

        const ids = monitor.store.snapshot().map((p) => p.id);
        // Parent surfaces...
        expect(ids).toContain(sessionId);
        // ...and so does its subagent (panel id is the bare agent id).
        const sub = monitor.store.panel('zzz');
        expect(sub?.kind).toBe('subagent');
        expect(sub?.parent_panel_id).toBe(sessionId);
        expect(ids).toContain('zzz');
      } finally {
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    /** What a connected client would hold: panel ids and how many events each. */
    function clientOf(monitor: TranscriptMonitor): Map<string, number> {
      const held = new Map<string, number>();
      monitor.emitter.on('delta', (d) => {
        if (d.op === 'panel_remove') held.delete(d.panel_id);
        else if (d.op === 'panel_upsert')
          held.set(d.panel.id, d.events?.length ?? held.get(d.panel.id) ?? 0);
        else if (d.op === 'event_append' && held.has(d.panel_id))
          held.set(d.panel_id, (held.get(d.panel_id) ?? 0) + 1);
      });
      return held;
    }

    it('takes a binned session out of the bin and gives clients its events back', async () => {
      const monitor = newMonitor();
      const client = clientOf(monitor);
      monitor.ingest(userTextEvent({ session_id: 'binned-1', cwd: '/x' }));
      for (const d of monitor.store.bin('binned-1')) monitor.emitter.emit('delta', d);
      expect(client.has('binned-1')).toBe(false);

      expect(await monitor.reopenSession('binned-1')).toBe(true);
      expect(client.get('binned-1')).toBe(1);
      expect(monitor.store.binnedDtos()).toEqual([]);
      expect(monitor.store.panel('binned-1')?.events).toHaveLength(1);
    });

    it('hands over a session the store holds but the snapshot had left out', async () => {
      const monitor = new TranscriptMonitor({
        roots: [],
        hookEventsDir: null,
        discovery: {
          uiWindowSeconds: 1,
          backgroundMaxAgeSeconds: 0,
          backgroundBatchSize: 1,
          backgroundIntervalMs: 0,
        },
      });
      monitor.ingest(
        userTextEvent({ session_id: 'aged-1', cwd: '/x', ts: '2020-01-01T00:00:00.000Z' }),
      );
      expect(monitor.store.snapshot()).toEqual([]);
      const client = clientOf(monitor);

      expect(await monitor.reopenSession('aged-1')).toBe(true);
      expect(client.get('aged-1')).toBe(1);
      expect(monitor.store.snapshot().map((p) => p.id)).toEqual(['aged-1']);
    });

    it('returns true when the session is already live', async () => {
      const monitor = newMonitor();
      monitor.ingest(userTextEvent({ session_id: 'live-1', cwd: '/x' }));
      expect(monitor.store.snapshotHas('live-1')).toBe(true);
      expect(await monitor.reopenSession('live-1')).toBe(true);
    });

    it('returns false for an unknown session with no persistence', async () => {
      const monitor = newMonitor();
      expect(await monitor.reopenSession('nope')).toBe(false);
    });
  });

  describe('sourceFileForPanel', () => {
    it('resolves a parent transcript under an account-level root (projects/ layout)', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-srcfile-'));
      try {
        const cwd = '/Users/test/src/proj';
        const monitor = new TranscriptMonitor({ roots: [root], hookEventsDir: null });
        monitor.ingest(userTextEvent({ session_id: 'S', cwd }));
        // Account-level root: the file lives under <root>/projects/<encoded>/.
        const projDir = path.join(root, 'projects', encodeCwdToProjectDir(cwd));
        mkdirSync(projDir, { recursive: true });
        const file = path.join(projDir, 'S.jsonl');
        writeFileSync(file, '{}\n');
        expect(monitor.sourceFileForPanel('S')).toBe(file);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('still resolves a parent transcript at the transcripts-level root', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-srcfile-tl-'));
      try {
        const cwd = '/Users/test/src/proj';
        const monitor = new TranscriptMonitor({ roots: [root], hookEventsDir: null });
        monitor.ingest(userTextEvent({ session_id: 'S', cwd }));
        // Transcripts-level root (defaultRoots shape): <root>/<encoded>/.
        const projDir = path.join(root, encodeCwdToProjectDir(cwd));
        mkdirSync(projDir, { recursive: true });
        const file = path.join(projDir, 'S.jsonl');
        writeFileSync(file, '{}\n');
        expect(monitor.sourceFileForPanel('S')).toBe(file);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('resolves a subagent transcript under an account-level root (projects/ layout)', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-srcfile-sub-'));
      try {
        const cwd = '/Users/test/src/proj';
        const monitor = new TranscriptMonitor({ roots: [root], hookEventsDir: null });
        monitor.ingest(userTextEvent({ session_id: 'P', cwd }));
        monitor.ingest(userTextEvent({ session_id: 'P', agent_id: 'sub1', uuid: 'u2', cwd }));
        const subDir = path.join(root, 'projects', encodeCwdToProjectDir(cwd), 'P', 'subagents');
        mkdirSync(subDir, { recursive: true });
        const file = path.join(subDir, 'agent-sub1.jsonl');
        writeFileSync(file, '{}\n');
        expect(monitor.sourceFileForPanel('sub1')).toBe(file);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  describe('follows a renamed session cwd', () => {
    it('re-points a panel when its cwd is renamed in place', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'brainhouse-monitor-rename-'));
      try {
        const oldCwd = path.join(root, 'old-name');
        mkdirSync(oldCwd);
        const monitor = newMonitor();
        // Fresh ts so the panel is surfaceable (pollThemes walks snapshot()).
        monitor.ingest(userTextEvent({ cwd: oldCwd, ts: new Date().toISOString() }));
        expect(monitor.store.panel('S')?.cwd).toBe(oldCwd);

        // First poll records the cwd's inode while the dir still exists.
        await (monitor as unknown as { pollThemes(): Promise<void> }).pollThemes();
        // Rename in place; the inode is preserved.
        const newCwd = path.join(root, 'new-name');
        renameSync(oldCwd, newCwd);
        // Next poll notices the disappearance and follows the rename.
        await (monitor as unknown as { pollThemes(): Promise<void> }).pollThemes();

        expect(monitor.store.panel('S')?.cwd).toBe(newCwd);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  // setRoots is an integration with chokidar; not unit-testable without a
  // real watch path. Covered indirectly by the watcher tests.

  describe('post-/clear panel starts minimized', () => {
    const PROJECTS = '/Users/x/.claude/projects';
    const CWD = '/Users/x/work/foo';
    const ENCODED_DIR = '-Users-x-work-foo';
    const newTranscript = `${PROJECTS}/${ENCODED_DIR}/NEW.jsonl`;
    const recentTs = Date.now() / 1000;
    const freshIso = () => new Date().toISOString();

    function clearHook(monitor: TranscriptMonitor, source = 'clear'): void {
      monitor.applyHookEvent({
        session_id: 'NEW',
        kind: 'session_start',
        source,
        transcript_path: newTranscript,
        ts: recentTs,
      });
    }

    function artifactEvent(uuid: string, text: string): Event {
      return {
        ...userTextEvent({ session_id: 'NEW', uuid, cwd: CWD, text }),
        ts: freshIso(),
      } as Event;
    }

    it('creates the new panel mini and holds through the /clear artifact trio', () => {
      const monitor = newMonitor();
      clearHook(monitor);
      monitor.ingest(artifactEvent('a1', '<local-command-caveat>Caveat: …</local-command-caveat>'));
      expect(monitor.store.panel('NEW')?.status).toBe('mini');
      monitor.ingest(artifactEvent('a2', '<command-name>/clear</command-name>'));
      monitor.ingest(artifactEvent('a3', '<local-command-stdout></local-command-stdout>'));
      expect(monitor.store.panel('NEW')?.status).toBe('mini');
    });

    it('promotes to live on the first real prompt after the artifacts', () => {
      const monitor = newMonitor();
      clearHook(monitor);
      monitor.ingest(artifactEvent('a1', '<command-name>/clear</command-name>'));
      expect(monitor.store.panel('NEW')?.status).toBe('mini');
      monitor.ingest({
        ...userTextEvent({ session_id: 'NEW', uuid: 'p1', cwd: CWD, text: 'real prompt' }),
        ts: freshIso(),
      } as Event);
      expect(monitor.store.panel('NEW')?.status).toBe('live');
    });

    it('demotes an already-created panel when the hook arrives late', () => {
      const monitor = newMonitor();
      monitor.ingest(artifactEvent('a1', '<command-name>/clear</command-name>'));
      expect(monitor.store.panel('NEW')?.status).toBe('live');
      clearHook(monitor);
      expect(monitor.store.panel('NEW')?.status).toBe('mini');
    });

    it('leaves the panel live when a real prompt beat the late hook', () => {
      const monitor = newMonitor();
      monitor.ingest(artifactEvent('a1', '<command-name>/clear</command-name>'));
      monitor.ingest({
        ...userTextEvent({ session_id: 'NEW', uuid: 'p1', cwd: CWD, text: 'real prompt' }),
        ts: freshIso(),
      } as Event);
      clearHook(monitor);
      expect(monitor.store.panel('NEW')?.status).toBe('live');
    });

    // Claude Code writes the command's stdout echo as a `system` record with
    // subtype `local_command`, NOT as a user_text — `artifactEvent` above
    // models the other three records of the trio, not this one.
    function stdoutEvent(uuid: string): Event {
      return {
        session_id: 'NEW',
        agent_id: null,
        uuid,
        parent_uuid: null,
        ts: freshIso(),
        cwd: CWD,
        kind: 'system',
        tags: ['system'],
        payload: {
          subtype: 'local_command',
          content: '<local-command-stdout></local-command-stdout>',
          level: 'info',
        },
      } as Event;
    }

    it('holds mini through the stdout echo of the cleared command', () => {
      const monitor = newMonitor();
      clearHook(monitor);
      monitor.ingest(artifactEvent('a1', '<command-name>/clear</command-name>'));
      monitor.ingest(stdoutEvent('a2'));
      expect(monitor.store.panel('NEW')?.status).toBe('mini');
    });

    it('demotes a late-hooked panel whose stdout echo already landed', () => {
      const monitor = newMonitor();
      monitor.ingest(artifactEvent('a1', '<command-name>/clear</command-name>'));
      monitor.ingest(stdoutEvent('a2'));
      clearHook(monitor);
      expect(monitor.store.panel('NEW')?.status).toBe('mini');
    });

    it('does not minimize when autoMinimizeOnClear is off', () => {
      const monitor = new TranscriptMonitor({
        roots: [],
        hookEventsDir: null,
        autoMinimizeOnClear: false,
      });
      clearHook(monitor);
      monitor.ingest(artifactEvent('a1', '<command-name>/clear</command-name>'));
      expect(monitor.store.panel('NEW')?.status).toBe('live');
    });

    it('does not minimize on /compact', () => {
      const monitor = newMonitor();
      clearHook(monitor, 'compact');
      monitor.ingest(artifactEvent('a1', 'compacted summary'));
      expect(monitor.store.panel('NEW')?.status).toBe('live');
    });
  });
});
