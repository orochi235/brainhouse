import { closeSync, mkdirSync, openSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Event } from './parser.js';
import { Store } from './store.js';
import { classifyPath, TranscriptWatcher } from './watcher.js';

function record(uuid: string, text: string, session: string): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid,
    sessionId: session,
    timestamp: 't',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

function summaryRow(sessionId: string, rolledUpAt: number) {
  return {
    session_id: sessionId,
    kind: 'parent',
    parent_session_id: null,
    account_label: null,
    title: null,
    agent_type: null,
    cwd: '/x',
    started_at: 0,
    ended_at: rolledUpAt,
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
    rolled_up_at: rolledUpAt,
  };
}

describe('classifyPath', () => {
  it('classifies a parent jsonl', () => {
    const info = classifyPath('/tmp/-Users-mike-src-foo/abc-123.jsonl');
    expect(info).toEqual({ session_id: 'abc-123', agent_id: null, is_meta: false });
  });

  it('classifies a subagent jsonl', () => {
    const info = classifyPath('/tmp/proj/session-xyz/subagents/agent-aaa.jsonl');
    expect(info).toEqual({ session_id: 'session-xyz', agent_id: 'aaa', is_meta: false });
  });

  it('classifies a subagent meta', () => {
    const info = classifyPath('/tmp/proj/session-xyz/subagents/agent-aaa.meta.json');
    expect(info).toEqual({ session_id: 'session-xyz', agent_id: 'aaa', is_meta: true });
  });

  it('returns null for unrelated paths', () => {
    expect(classifyPath('/tmp/proj/.DS_Store')).toBeNull();
    expect(classifyPath('/tmp/proj/notes.txt')).toBeNull();
  });

  it('jsonl and meta sibling produce the same bare agent_id', () => {
    const jsonl = classifyPath('/tmp/proj/sess/subagents/agent-zzz.jsonl');
    const meta = classifyPath('/tmp/proj/sess/subagents/agent-zzz.meta.json');
    expect(jsonl?.agent_id).toBe(meta?.agent_id);
    expect(jsonl?.agent_id).toBe('zzz');
  });
});

describe('TranscriptWatcher', () => {
  let dir: string;
  let events: Event[];
  let sink: (e: Event) => void;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'brainhouse-watcher-'));
    events = [];
    sink = (e) => events.push(e);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('bootstrap knows how many files it has to read before it reads one', async () => {
    const other = path.join(dir, 'b');
    const subs = path.join(dir, 'a', 'sess-1', 'subagents');
    mkdirSync(subs, { recursive: true });
    mkdirSync(other);
    const line = (id: string) => `${JSON.stringify(record(id, 'hi', id))}\n`;
    writeFileSync(path.join(dir, 'a', 'sess-1.jsonl'), line('u1'));
    writeFileSync(path.join(subs, 'agent-x.jsonl'), line('u2'));
    writeFileSync(path.join(other, 'sess-2.jsonl'), line('u3'));
    writeFileSync(path.join(other, 'sess-old.jsonl'), line('u4'));
    const old = Date.now() / 1000 - 20_000;
    utimesSync(path.join(other, 'sess-old.jsonl'), old, old);

    const seen: unknown[] = [];
    const w: TranscriptWatcher = new TranscriptWatcher(
      [path.join(dir, 'a'), other],
      (e) => seen.push([e.uuid, w.scan?.done, w.scan?.total]),
      { bootstrapAgeSeconds: 10_000, deferredMaxAgeSeconds: 30_000 },
    );
    expect(w.scan).toBeNull();
    await w.bootstrap();
    expect(seen).toEqual([
      ['u1:0', 0, 3],
      ['u2:0', 1, 3],
      ['u3:0', 2, 3],
    ]);
    expect(w.scan).toEqual({ done: 3, total: 3 });
    expect(w.deferredCount).toBe(1);
  });

  it('bootstrap reads a full jsonl file', async () => {
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const f = path.join(proj, 'sess-1.jsonl');
    writeFileSync(
      f,
      `${[0, 1, 2].map((i) => JSON.stringify(record(`u${i}`, `hi ${i}`, 'sess-1'))).join('\n')}\n`,
    );
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.bootstrap();
    expect(events.map((e) => (e.kind === 'assistant_text' ? e.payload.text : null))).toEqual([
      'hi 0',
      'hi 1',
      'hi 2',
    ]);
    expect(events.every((e) => e.session_id === 'sess-1' && e.agent_id === null)).toBe(true);
  });

  it('stamps the file mtime as the fallback ts for records that omit a timestamp', async () => {
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const f = path.join(proj, 'sess-1.jsonl');
    // A side-channel record (e.g. custom-title) — Claude Code omits `timestamp`
    // on these. Without the mtime fallback the panel's age would be pinned to
    // wall-clock-now instead of the session's real last activity.
    const tsless = { type: 'user', uuid: 'm1', sessionId: 'sess-1', message: { role: 'user', content: 'x' } };
    writeFileSync(f, `${JSON.stringify(tsless)}\n`);
    const mtime = new Date('2020-01-02T03:04:05.000Z');
    utimesSync(f, mtime, mtime);
    const w = new TranscriptWatcher([dir], sink);
    await w.processPath(f);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.ts === mtime.toISOString())).toBe(true);
  });

  it('appending only emits new events', async () => {
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const f = path.join(proj, 'sess-1.jsonl');
    writeFileSync(f, `${JSON.stringify(record('u1', 'first', 'sess-1'))}\n`);
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.bootstrap();
    expect(events).toHaveLength(1);

    const fd = openSync(f, 'a');
    writeSync(fd, `${JSON.stringify(record('u2', 'second', 'sess-1'))}\n`);
    closeSync(fd);
    await w.processPath(f);
    expect(events.map((e) => (e.kind === 'assistant_text' ? e.payload.text : null))).toEqual([
      'first',
      'second',
    ]);
  });

  it('partial trailing line is buffered until newline arrives', async () => {
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const f = path.join(proj, 'sess-1.jsonl');
    const fullLine = JSON.stringify(record('u1', 'complete', 'sess-1'));
    const partial = JSON.stringify(record('u2', 'partial', 'sess-1'));
    writeFileSync(f, `${fullLine}\n${partial.slice(0, 20)}`);
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.processPath(f);
    expect(events.map((e) => (e.kind === 'assistant_text' ? e.payload.text : null))).toEqual([
      'complete',
    ]);

    const fd = openSync(f, 'a');
    writeSync(fd, `${partial.slice(20)}\n`);
    closeSync(fd);
    await w.processPath(f);
    expect(events.map((e) => (e.kind === 'assistant_text' ? e.payload.text : null))).toEqual([
      'complete',
      'partial',
    ]);
  });

  it('jsonl row agentId and meta sidecar funnel into the same panel id', async () => {
    const subDir = path.join(dir, 'proj', 'sess-1', 'subagents');
    mkdirSync(subDir, { recursive: true });
    const meta = path.join(subDir, 'agent-ccc.meta.json');
    writeFileSync(meta, JSON.stringify({ agentType: 'Explore', description: 'find X' }));
    const jsonl = path.join(subDir, 'agent-ccc.jsonl');
    // Critically: the row's `agentId` is the bare uuid (no `agent-` prefix),
    // matching how Claude Code writes the JSONL. Path-derived id must also
    // strip the prefix or we end up with two panels for one subagent.
    const row = { ...record('u1', 'from sub', 'sess-1'), agentId: 'ccc' };
    writeFileSync(jsonl, `${JSON.stringify(row)}\n`);
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.processPath(jsonl);
    expect(events.map((e) => e.agent_id)).toEqual(['ccc', 'ccc']);
  });

  it('subagent jsonl carries agent_id derived from path', async () => {
    const subDir = path.join(dir, 'proj', 'sess-1', 'subagents');
    mkdirSync(subDir, { recursive: true });
    const f = path.join(subDir, 'agent-bbb.jsonl');
    writeFileSync(f, `${JSON.stringify(record('u1', 'from sub', 'sess-1'))}\n`);
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.processPath(f);
    // Two events: the synthetic subagent-meta lookup (no .meta.json so it's
    // skipped) + the assistant_text. With no meta on disk, just one event.
    expect(events).toHaveLength(1);
    expect(events[0]?.agent_id).toBe('bbb');
    expect(events[0]?.session_id).toBe('sess-1');
  });

  it('first-sight read of sibling .meta.json emits a synthetic event before the body', async () => {
    const subDir = path.join(dir, 'proj', 'sess-1', 'subagents');
    mkdirSync(subDir, { recursive: true });
    const meta = path.join(subDir, 'agent-bbb.meta.json');
    writeFileSync(meta, JSON.stringify({ agentType: 'Explore', description: 'find X' }));
    const jsonl = path.join(subDir, 'agent-bbb.jsonl');
    writeFileSync(jsonl, `${JSON.stringify(record('u1', 'from sub', 'sess-1'))}\n`);
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.processPath(jsonl);
    expect(events).toHaveLength(2);
    const [metaEv, bodyEv] = events;
    expect(metaEv?.kind).toBe('meta');
    if (metaEv?.kind === 'meta') {
      expect(metaEv.payload.record_type).toBe('subagent-meta');
      expect((metaEv.payload.raw as Record<string, string>).agentType).toBe('Explore');
    }
    expect(bodyEv?.kind).toBe('assistant_text');
  });

  it('processing a .meta.json file directly emits a synthetic event', async () => {
    const subDir = path.join(dir, 'proj', 'sess-1', 'subagents');
    mkdirSync(subDir, { recursive: true });
    const meta = path.join(subDir, 'agent-bbb.meta.json');
    writeFileSync(meta, JSON.stringify({ agentType: 'Explore', description: 'find X' }));
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.processPath(meta);
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e?.kind).toBe('meta');
    expect(e?.agent_id).toBe('bbb');
    if (e?.kind === 'meta') {
      expect(e.payload.record_type).toBe('subagent-meta');
    }
  });

  it('bootstrap skips files older than the age window', async () => {
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const fresh = path.join(proj, 'fresh.jsonl');
    const stale = path.join(proj, 'stale.jsonl');
    writeFileSync(fresh, `${JSON.stringify(record('u1', 'fresh', 'fresh'))}\n`);
    writeFileSync(stale, `${JSON.stringify(record('u2', 'stale', 'stale'))}\n`);
    const oldSeconds = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(stale, oldSeconds, oldSeconds);

    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10 * 60 });
    await w.bootstrap();
    expect(events.map((e) => (e.kind === 'assistant_text' ? e.payload.text : null))).toEqual([
      'fresh',
    ]);
  });

  it('bootstrap replays stale subagent files when their parent session is live', async () => {
    // Repro for: parent session still being appended to, but its earlier
    // subagent transcripts (already completed, mtime > bootstrap cutoff)
    // got silently dropped — leaving phantom rows in the UI with no panel.
    const proj = path.join(dir, 'proj');
    const sessDir = path.join(proj, 'sess-1');
    const subDir = path.join(sessDir, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const parent = path.join(proj, 'sess-1.jsonl');
    const staleSub = path.join(subDir, 'agent-old.jsonl');
    const freshSub = path.join(subDir, 'agent-new.jsonl');
    writeFileSync(parent, `${JSON.stringify(record('u1', 'parent', 'sess-1'))}\n`);
    writeFileSync(staleSub, `${JSON.stringify(record('u2', 'stale sub', 'sess-1'))}\n`);
    writeFileSync(freshSub, `${JSON.stringify(record('u3', 'fresh sub', 'sess-1'))}\n`);
    const oldSeconds = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(staleSub, oldSeconds, oldSeconds);
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10 * 60 });
    await w.bootstrap();
    const texts = events.flatMap((e) =>
      e.kind === 'assistant_text' && typeof e.payload.text === 'string' ? [e.payload.text] : [],
    );
    expect(texts.sort()).toEqual(['fresh sub', 'parent', 'stale sub']);
  });

  it('bootstrap still skips stale subagents whose parent session is also stale', async () => {
    const proj = path.join(dir, 'proj');
    const sessDir = path.join(proj, 'sess-1');
    const subDir = path.join(sessDir, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const parent = path.join(proj, 'sess-1.jsonl');
    const sub = path.join(subDir, 'agent-old.jsonl');
    writeFileSync(parent, `${JSON.stringify(record('u1', 'parent', 'sess-1'))}\n`);
    writeFileSync(sub, `${JSON.stringify(record('u2', 'sub', 'sess-1'))}\n`);
    const oldSeconds = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(parent, oldSeconds, oldSeconds);
    utimesSync(sub, oldSeconds, oldSeconds);
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10 * 60 });
    await w.bootstrap();
    expect(events).toEqual([]);
  });

  it('unrelated file is ignored', async () => {
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const p = path.join(proj, 'notes.txt');
    writeFileSync(p, 'hello');
    const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000 });
    await w.processPath(p);
    expect(events).toEqual([]);
  });

  it('chokidar observer picks up live appends', async () => {
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const f = path.join(proj, 'sess-live.jsonl');
    writeFileSync(f, `${JSON.stringify(record('u1', 'first', 'sess-live'))}\n`);
    const w = new TranscriptWatcher([dir], sink, {
      bootstrapAgeSeconds: 10_000,
      chokidarOptions: { usePolling: true, interval: 30 },
    });
    await w.start({ watch: true });
    try {
      expect(events.some((e) => e.kind === 'assistant_text' && e.payload.text === 'first')).toBe(
        true,
      );
      // Brief settle so the append's mtime differs from bootstrap's write
      // by more than fs-poll granularity.
      await new Promise((r) => setTimeout(r, 50));
      const fd = openSync(f, 'a');
      writeSync(fd, `${JSON.stringify(record('u2', 'second', 'sess-live'))}\n`);
      closeSync(fd);

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (events.some((e) => e.kind === 'assistant_text' && e.payload.text === 'second')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(events.some((e) => e.kind === 'assistant_text' && e.payload.text === 'second')).toBe(
        true,
      );
    } finally {
      await w.stop();
    }
  });

  describe('bootstrap_offsets persistence', () => {
    it('persists byte offset after tailing; resumes from there on next start', async () => {
      const store = Store.open(':memory:');
      const f = path.join(dir, 'sess-x.jsonl');
      const line1 = `${JSON.stringify(record('u1', 'first', 'sess-x'))}\n`;
      const line2 = `${JSON.stringify(record('u2', 'second', 'sess-x'))}\n`;

      // First run: read first line, persist offset.
      const w1 = new TranscriptWatcher([dir], sink, {
        bootstrapAgeSeconds: 10_000,
        store,
      });
      writeFileSync(f, line1);
      await w1.start({ watch: false });
      const recordedOffset = store.getBootstrapOffset(f);
      expect(recordedOffset).toBe(Buffer.byteLength(line1));

      // Append another line, then "restart" by constructing a fresh watcher
      // backed by the same store. The new watcher should hydrate the offset
      // and only emit the appended line on its bootstrap pass.
      writeFileSync(f, line1 + line2);
      events.length = 0;
      const w2 = new TranscriptWatcher([dir], sink, {
        bootstrapAgeSeconds: 10_000,
        store,
      });
      await w2.start({ watch: false });
      const texts = events.flatMap((e) =>
        e.kind === 'assistant_text' && typeof e.payload.text === 'string' ? [e.payload.text] : [],
      );
      expect(texts).toEqual(['second']);
      expect(store.getBootstrapOffset(f)).toBe(Buffer.byteLength(line1 + line2));
      store.close();
    });

    it('drops offset entries for files that no longer exist', async () => {
      const store = Store.open(':memory:');
      // Pre-seed a stale offset for a path that was never created.
      store.setBootstrapOffset(path.join(dir, 'gone.jsonl'), 9999);
      expect(store.getBootstrapOffset(path.join(dir, 'gone.jsonl'))).toBe(9999);
      const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000, store });
      await w.start({ watch: false });
      // The hydrate pass pruned the dead entry.
      expect(store.getBootstrapOffset(path.join(dir, 'gone.jsonl'))).toBeNull();
      store.close();
    });

    it('forgets a deleted file, so one written in its place is read whole', async () => {
      const store = Store.open(':memory:');
      const f = path.join(dir, 'sess-d.jsonl');
      writeFileSync(f, `${JSON.stringify(record('u1', 'a long first line', 'sess-d'))}\n`);
      const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000, store });
      await w.start({ watch: false });

      await rm(f);
      await w.processPath(f);
      expect(store.getBootstrapOffset(f)).toBeNull();

      events.length = 0;
      writeFileSync(f, `${JSON.stringify(record('u2', 'new', 'sess-d'))}\n`);
      await w.processPath(f);
      expect(events.map((e) => e.uuid)).toEqual(['u2:0']);
      store.close();
    });

    it('bypasses the bootstrapAgeSeconds cutoff for files that have a saved offset', async () => {
      const store = Store.open(':memory:');
      const f = path.join(dir, 'ancient.jsonl');
      const line = `${JSON.stringify(record('u1', 'old', 'ancient'))}\n`;
      writeFileSync(f, line);
      // Backdate the file so it's older than the cutoff.
      const twoDaysAgo = (Date.now() - 2 * 86_400_000) / 1000;
      utimesSync(f, twoDaysAgo, twoDaysAgo);

      // First watcher: tight cutoff, no saved offset → skipped.
      const w1 = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 60, store });
      await w1.start({ watch: false });
      expect(events.length).toBe(0);

      // Seed a saved offset of 0 (pretend we'd seen but not read this file).
      store.setBootstrapOffset(f, 0);

      // Second watcher: same tight cutoff, but the saved offset overrides
      // the mtime check so the line gets emitted.
      events.length = 0;
      const w2 = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 60, store });
      await w2.start({ watch: false });
      expect(events.some((e) => e.kind === 'assistant_text' && e.payload.text === 'old')).toBe(
        true,
      );
      store.close();
    });
  });

  describe('bootstrap deferred-file collection', () => {
    it('defers files older than the UI window but within the max-age bound', async () => {
      const proj = path.join(dir, 'proj');
      mkdirSync(proj, { recursive: true });
      const recent = path.join(proj, 'recent.jsonl');
      const oldish = path.join(proj, 'oldish.jsonl');
      const ancient = path.join(proj, 'ancient.jsonl');
      writeFileSync(recent, `${JSON.stringify(record('u1', 'recent', 'recent'))}\n`);
      writeFileSync(oldish, `${JSON.stringify(record('u2', 'oldish', 'oldish'))}\n`);
      writeFileSync(ancient, `${JSON.stringify(record('u3', 'ancient', 'ancient'))}\n`);
      const now = Date.now() / 1000;
      utimesSync(recent, now - 60, now - 60);
      utimesSync(oldish, now - 3 * 24 * 3600, now - 3 * 24 * 3600);
      utimesSync(ancient, now - 200 * 24 * 3600, now - 200 * 24 * 3600);

      const ingested: string[] = [];
      const w = new TranscriptWatcher([dir], (e) => ingested.push(e.session_id), {
        bootstrapAgeSeconds: 172800,
        deferredMaxAgeSeconds: 7776000,
      });
      await w.bootstrap();
      expect(ingested).toContain('recent');
      expect(ingested).not.toContain('oldish');
      expect(w.takeDeferredFiles().map((p) => p.split('/').pop())).toEqual(['oldish.jsonl']);
    });

    it('does not re-defer files the store has already summarized (durable back-fill)', async () => {
      // Sessions already in session_summary are finished work; re-deferring
      // them just to re-summarize means a restart-interrupted indexer pass
      // keeps reprocessing the same prefix and never reaches the unfinished
      // tail. Skipping them shrinks the queue to outstanding files so the
      // back-fill makes monotonic progress across restarts.
      const store = Store.open(':memory:');
      const proj = path.join(dir, 'proj');
      mkdirSync(proj, { recursive: true });
      const done = path.join(proj, 'done.jsonl');
      const todo = path.join(proj, 'todo.jsonl');
      writeFileSync(done, `${JSON.stringify(record('u1', 'done', 'done'))}\n`);
      writeFileSync(todo, `${JSON.stringify(record('u2', 'todo', 'todo'))}\n`);
      const now = Date.now() / 1000;
      const threeDaysAgo = now - 3 * 24 * 3600;
      utimesSync(done, threeDaysAgo, threeDaysAgo);
      utimesSync(todo, threeDaysAgo, threeDaysAgo);
      // 'done' has a fresh summary; 'todo' has none.
      store.materializeSession(summaryRow('done', now));

      const w = new TranscriptWatcher([dir], sink, {
        bootstrapAgeSeconds: 172800,
        deferredMaxAgeSeconds: 7776000,
        store,
      });
      await w.bootstrap();
      expect(w.takeDeferredFiles().map((p) => p.split('/').pop())).toEqual(['todo.jsonl']);
      store.close();
    });

    it('re-defers a session whose existing summary has an empty cwd (heals stale backfill)', async () => {
      // Older indexer runs wrote summaries with a blank cwd; those rows are
      // invisible in cwd-keyed project widgets. Treat a cwd-less summary as
      // not-properly-summarized so the back-fill re-runs it (current
      // summarizeOffline recovers the cwd from the transcript).
      const store = Store.open(':memory:');
      const proj = path.join(dir, 'proj');
      mkdirSync(proj, { recursive: true });
      const f = path.join(proj, 'nocwd.jsonl');
      writeFileSync(f, `${JSON.stringify(record('u1', 'x', 'nocwd'))}\n`);
      const now = Date.now() / 1000;
      const threeDaysAgo = now - 3 * 24 * 3600;
      utimesSync(f, threeDaysAgo, threeDaysAgo);
      store.materializeSession({ ...summaryRow('nocwd', now), cwd: '' });

      const w = new TranscriptWatcher([dir], sink, {
        bootstrapAgeSeconds: 172800,
        deferredMaxAgeSeconds: 7776000,
        store,
      });
      await w.bootstrap();
      expect(w.takeDeferredFiles().map((p) => p.split('/').pop())).toEqual(['nocwd.jsonl']);
      store.close();
    });
  });

  describe('rereadFromStart', () => {
    it('replays the file from byte 0 after wiping the persisted offset', async () => {
      const store = Store.open(':memory:');
      const proj = path.join(dir, 'proj');
      mkdirSync(proj, { recursive: true });
      const f = path.join(proj, 'sess-1.jsonl');
      writeFileSync(
        f,
        `${[0, 1].map((i) => JSON.stringify(record(`u${i}`, `hi ${i}`, 'sess-1'))).join('\n')}\n`,
      );
      const w = new TranscriptWatcher([dir], sink, { bootstrapAgeSeconds: 10_000, store });
      await w.start({ watch: false });
      expect(events.length).toBe(2);
      // After bootstrap, the offset is at end-of-file — a re-process is a
      // no-op.
      events.length = 0;
      await w.processPath(f);
      expect(events.length).toBe(0);
      // rereadFromStart wipes the offset (in-memory + persisted) and
      // replays both lines.
      await w.rereadFromStart(f);
      expect(events.map((e) => (e.kind === 'assistant_text' ? e.payload.text : null))).toEqual([
        'hi 0',
        'hi 1',
      ]);
      // Persisted offset row was cleared and then re-set by the replay.
      // After the replay we expect a fresh offset > 0 (end of file again).
      const offsets = store.allBootstrapOffsets();
      const entry = offsets.find(([p]) => p === f);
      expect(entry?.[1]).toBeGreaterThan(0);
      store.close();
    });

    it('is a no-op for unclassified or missing paths', async () => {
      const w = new TranscriptWatcher([dir], sink);
      // Doesn't classify as a transcript.
      await w.rereadFromStart(path.join(dir, 'notes.txt'));
      // Classifies, but file doesn't exist.
      await w.rereadFromStart(path.join(dir, 'proj', 'ghost.jsonl'));
      expect(events).toEqual([]);
    });
  });
});
