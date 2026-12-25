import { mkdtempSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type HookEvent, HookEventSchema, HookEventWatcher } from './hookEvents.js';

describe('HookEventSchema', () => {
  test('accepts a minimal Stop event', () => {
    const raw = { kind: 'stop', session_id: 'abc', ts: 1700000000 };
    expect(HookEventSchema.parse(raw)).toMatchObject(raw);
  });

  test('rejects unknown kinds', () => {
    const result = HookEventSchema.safeParse({ kind: 'wat', session_id: 'a', ts: 0 });
    expect(result.success).toBe(false);
  });

  test('rejects empty session_id', () => {
    const result = HookEventSchema.safeParse({ kind: 'stop', session_id: '', ts: 0 });
    expect(result.success).toBe(false);
  });

  test('accepts subagent_start with task metadata', () => {
    const raw = {
      kind: 'subagent_start',
      session_id: 'S',
      subagent_type: 'Explore',
      description: 'Scan the repo for flaky tests',
      ts: 1700000000,
    };
    const result = HookEventSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.subagent_type).toBe('Explore');
  });

  test('accepts auto_title with a title payload', () => {
    const raw = {
      kind: 'auto_title',
      session_id: 'S',
      title: 'A better title',
      ts: 1700000000,
    };
    const result = HookEventSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.title).toBe('A better title');
  });
});

describe('HookEventSchema — process kinds', () => {
  test('parses session_pid', () => {
    const r = HookEventSchema.parse({
      kind: 'session_pid',
      session_id: 's1',
      pid: 123,
      ppid: 1,
      cwd: '/x',
      start_ts: 999,
      ts: 1.5,
    });
    expect(r.kind).toBe('session_pid');
    expect(r.pid).toBe(123);
  });

  test('parses bash_intent', () => {
    const r = HookEventSchema.parse({
      kind: 'bash_intent',
      session_id: 's1',
      command: 'npm run dev',
      run_in_background: true,
      cwd: '/x',
      ts: 1.5,
    });
    expect(r.command).toBe('npm run dev');
    expect(r.run_in_background).toBe(true);
  });

  test('parses bash_id_map', () => {
    const r = HookEventSchema.parse({
      kind: 'bash_id_map',
      session_id: 's1',
      tool_use_id: 'tu1',
      bash_id: 'bg1',
      ts: 1.5,
    });
    expect(r.bash_id).toBe('bg1');
  });
});

describe('HookEventWatcher', () => {
  let dir: string;
  let received: HookEvent[];
  let watcher: HookEventWatcher;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'brainhouse-hooks-'));
    await mkdir(dir, { recursive: true });
    received = [];
    watcher = new HookEventWatcher(dir, (e) => {
      received.push(e);
    });
  });

  afterEach(async () => {
    await watcher.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test('reads existing lines on start', async () => {
    const file = path.join(dir, 'sess1.jsonl');
    writeFileSync(file, `${JSON.stringify({ kind: 'stop', session_id: 'sess1', ts: 1 })}\n`);
    await watcher.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(received).toEqual([{ kind: 'stop', session_id: 'sess1', ts: 1 }]);
  });

  test('replays existing records deterministically — delivered before start() resolves', async () => {
    // Cold-start liveness priming depends on every historical session_pid being
    // registered by the time start() resolves (the monitor runs the first
    // process tick immediately after). Assert delivery with NO post-start wait.
    const file = path.join(dir, 'weasel.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ kind: 'session_pid', session_id: 'weasel', pid: 4242, ppid: 1, cwd: '/x', start_ts: 1, ts: 1 })}\n`,
    );
    await watcher.start();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ kind: 'session_pid', session_id: 'weasel', pid: 4242 });
  });

  test('appended lines arrive once each', async () => {
    await watcher.start();
    await new Promise((r) => setTimeout(r, 50));
    const file = path.join(dir, 'sess2.jsonl');
    await appendFile(
      file,
      `${JSON.stringify({ kind: 'notification', session_id: 'sess2', ts: 5 })}\n`,
    );
    await new Promise((r) => setTimeout(r, 200));
    await appendFile(
      file,
      `${JSON.stringify({ kind: 'subagent_stop', session_id: 'sess2', ts: 6 })}\n`,
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(received.map((e) => e.kind)).toEqual(['notification', 'subagent_stop']);
  });

  test('lines appended while a drain is under way arrive once each, in order', async () => {
    const file = path.join(dir, 'burst.jsonl');
    const line = (ts: number) =>
      `${JSON.stringify({ kind: 'notification', session_id: 'burst', ts })}\n`;
    await watcher.stop();
    // A slow handler keeps the first drain open across every later append.
    watcher = new HookEventWatcher(dir, async (e) => {
      received.push(e);
      await new Promise((r) => setTimeout(r, 100));
    });
    await watcher.start();
    for (let ts = 1; ts <= 5; ts++) {
      await appendFile(file, line(ts));
      await new Promise((r) => setTimeout(r, 60));
    }
    await new Promise((r) => setTimeout(r, 700));
    expect(received.map((e) => e.ts)).toEqual([1, 2, 3, 4, 5]);
  });

  test('silently skips malformed lines', async () => {
    await watcher.start();
    await new Promise((r) => setTimeout(r, 50));
    const file = path.join(dir, 'sess3.jsonl');
    await appendFile(file, 'not json\n');
    await appendFile(file, `${JSON.stringify({ kind: 'bogus', session_id: 'sess3', ts: 1 })}\n`);
    await appendFile(file, `${JSON.stringify({ kind: 'stop', session_id: 'sess3', ts: 1 })}\n`);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(1);
    expect(received[0]?.kind).toBe('stop');
  });
});
