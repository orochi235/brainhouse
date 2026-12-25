import { describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProcessTracker } from './index.js';

describe('ProcessTracker', () => {
  it('emits process_upsert when a qualifying process appears', async () => {
    const psFake = vi.fn().mockResolvedValueOnce([
      { pid: 50, ppid: 1, start_ts: 0, comm: 'node', command: 'claude' },
      { pid: 100, ppid: 50, start_ts: 0, comm: 'node', command: 'node /p/node_modules/vite/bin/vite.js' },
    ]);
    const t = new ProcessTracker({
      listProcesses: psFake,
      listListeningPorts: async () => [],
      now: () => 10,
    });
    const events: any[] = [];
    t.on('upsert', r => events.push({ kind: 'upsert', r }));
    t.on('delete', id => events.push({ kind: 'delete', id }));
    t.handleHookRecord({ kind: 'session_pid', session_id: 's1', pid: 50, ppid: 1, cwd: '/p', start_ts: 0, ts: 0 } as any);
    await t.tickOnce();
    expect(events.some(e => e.kind === 'upsert' && e.r.framework === 'vite')).toBe(true);
  });

  it("stamps the project's .hued background on its rows", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bh-proj-'));
    try {
      await writeFile(path.join(dir, '.hued'), 'background=#fa8072  # salmon\n');
      const t = new ProcessTracker({
        listProcesses: async () => [{ pid: 50, ppid: 1, start_ts: 0, comm: 'node', command: 'claude' }] as any,
        listListeningPorts: async () => [],
        listCwds: async () => new Map(),
        now: () => 10,
      });
      const rows: any[] = [];
      t.on('upsert', (r) => rows.push(r));
      t.handleHookRecord({ kind: 'session_pid', session_id: 's1', pid: 50, cwd: dir } as any);
      await t.tickOnce();
      expect(rows[0]?.project_theme_bg).toBe('#fa8072');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('learns the repos past sessions ran in, worktrees included', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bh-learn-'));
    try {
      const repo = path.join(dir, 'app');
      await mkdir(path.join(repo, '.git'), { recursive: true });
      await mkdir(path.join(repo, 'client'));
      const cwds = new Map([
        [100, path.join(repo, 'server')],
        [101, path.join(dir, 'app-wt', 'feature')],
        [102, dir],
      ]);
      const t = new ProcessTracker({
        listProcesses: async () =>
          [...cwds.keys()].map((pid) => ({
            pid, ppid: 1, start_ts: 0, rss_kb: 0, comm: 'node', command: 'node x',
          })),
        listListeningPorts: async () =>
          [...cwds.keys()].map((pid) => ({
            pid, ports: [{ proto: 'TCP' as const, addr: '127.0.0.1', port: pid }],
          })),
        listCwds: async () => cwds,
        now: () => 10,
      });
      t.addSubscriber();
      t.learnProjects([path.join(repo, 'client'), '/no/such/dir']);
      await t.tickOnce();
      await t.maybeSweepPorts();
      const projects = new Map(t.snapshot().map((r) => [r.pid, r.project]));
      expect(projects).toEqual(new Map([[100, repo], [101, repo], [102, null]]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps known ports when an lsof sweep transiently fails', async () => {
    // A successful sweep observes vite bound to :5173. A subsequent
    // sweep where lsof times out / errors (modeled as null, the failure
    // signal) must NOT be treated as "the port is gone" — otherwise the
    // row flickers out of the Network view and back on the next good
    // sample (the 0 ↔ same-5 oscillation).
    let lsofResult: any = [
      { pid: 100, ports: [{ proto: 'TCP', addr: '127.0.0.1', port: 5173 }] },
    ];
    const t = new ProcessTracker({
      listProcesses: async () => [
        { pid: 50, ppid: 1, start_ts: 0, comm: 'claude', command: 'claude' },
        { pid: 100, ppid: 50, start_ts: 0, comm: 'node', command: 'node /p/node_modules/vite/bin/vite.js' },
      ],
      listListeningPorts: async () => lsofResult,
      listCwds: async () => new Map(),
      now: () => 10,
    });
    t.addSubscriber();
    t.handleHookRecord({ kind: 'session_pid', session_id: 's1', pid: 50, ppid: 1, cwd: '/p', start_ts: 0, ts: 0 } as any);
    await t.tickOnce();
    await t.maybeSweepPorts(); // good sample → row owns :5173

    const portEvents: any[] = [];
    t.on('ports', (e: any) => portEvents.push(e));
    lsofResult = null; // simulate lsof timeout / spawn failure
    await t.maybeSweepPorts();

    const row = t.snapshot().find(r => r.pid === 100);
    expect(row?.ports.map(p => p.port)).toContain(5173);
    expect(portEvents.some(e => e.ports.length === 0)).toBe(false);
  });

  it('never runs overlapping ticks (reentrancy guard caps concurrent spawns)', async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const slowPs = async () => {
      calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return [];
    };
    const t = new ProcessTracker({
      listProcesses: slowPs,
      listListeningPorts: async () => [],
      listCwds: async () => new Map(),
      now: () => 0,
    });
    // Three ticks fired while the first is still awaiting its slow `ps`.
    await Promise.all([t.tickOnce(), t.tickOnce(), t.tickOnce()]);
    expect(maxActive).toBe(1); // never two `ps` spawns in flight at once
    expect(calls).toBe(1); // overlapping ticks are skipped, not queued
  });

  it('port sweeper idles when no subscribers', async () => {
    const lsof = vi.fn().mockResolvedValue([]);
    const t = new ProcessTracker({
      listProcesses: async () => [],
      listListeningPorts: lsof,
      now: () => 0,
    });
    await t.maybeSweepPorts();
    expect(lsof).not.toHaveBeenCalled();
    t.addSubscriber();
    await t.maybeSweepPorts();
    expect(lsof).toHaveBeenCalledOnce();
  });
});
