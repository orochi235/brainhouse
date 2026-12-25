import { describe, it, expect } from 'vitest';
import { homedir } from 'node:os';
import { Reconciler } from './reconciler.js';
import type { PsRow } from './native.js';

const baseProc = (over: Partial<PsRow>): PsRow => ({
  pid: 100, ppid: 1, start_ts: 1000, rss_kb: 0, comm: 'node', command: 'node x', ...over,
});

describe('Reconciler', () => {
  it('attributes a new descendant to its session', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 100, ppid: 50, command: 'node /p/node_modules/vite/bin/vite.js' }),
    ], 5000);
    const vite = upserts.find(u => u.pid === 100);
    expect(vite).toBeDefined();
    expect(vite!.session_id).toBe('s1');
    expect(vite!.provenance).toBe('observed');
    expect(vite!.framework).toBe('vite');
  });

  it('project chip uses the session repo root, not its working subdir', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/repo/client', repoRoot: '/repo' });
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 100, ppid: 50, command: 'node /repo/client/node_modules/vite/bin/vite.js' }),
    ], 5);
    // The Project chip identifies the repo, not whichever subdir the session
    // happened to run from — so it stays stable and matches the project widget.
    expect(upserts.find(u => u.pid === 100)?.project).toBe('/repo');
  });

  it('multi-session cwd match resolves project to the repo root, not the deepest cwd', () => {
    const r = new Reconciler();
    // Two sessions in the same repo, one in a subdir. A non-tree process deep
    // inside the repo matches both; the deepest session is /repo/client, but the
    // project identity must remain the repo so adding the subdir session can't
    // shift an existing row's tag color.
    r.registerSession('s1', { pid: 50, cwd: '/repo', repoRoot: '/repo' });
    r.registerSession('s2', { pid: 60, cwd: '/repo/client', repoRoot: '/repo' });
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1 }),
      baseProc({ pid: 60, ppid: 1 }),
      baseProc({ pid: 200, ppid: 1, command: 'node x', start_ts: 0 }),
    ], 5, (pid) => pid === 200 ? '/repo/client/sub' : null);
    expect(upserts.find(u => u.pid === 200)?.project).toBe('/repo');
  });

  it('promotes provenance to hooked when bash_intent matches', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    r.recordBashIntent('s1', { command: 'npm run dev', run_in_background: true, cwd: '/p', ts: 4.9 });
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 100, ppid: 50, start_ts: 5_000_000_000, command: 'node vite' }),
    ], 5);
    const row = upserts.find(u => u.pid === 100)!;
    expect(row.provenance).toBe('hooked');
    expect(row.hook_command).toBe('npm run dev');
    expect(row.run_in_background).toBe(true);
  });

  it('attaches bash_id to backgrounded run_in_background row', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    r.recordBashIntent('s1', { command: 'npm run dev', run_in_background: true, cwd: '/p', ts: 4.9 });
    r.recordBashId('s1', 'bg_1');
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 100, ppid: 50, start_ts: 5_000_000_000, command: 'node vite' }),
    ], 5);
    expect(upserts.find(u => u.pid === 100)?.bash_id).toBe('bg_1');
  });

  it('does not emit deltas for sub-3s commands with no port and no run_in_background', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1 }),
      baseProc({ pid: 100, ppid: 50, comm: 'grep', command: 'grep foo' }),
    ], 1);
    expect(upserts.find(u => u.pid === 100)).toBeUndefined();
  });

  it('two-tick absence rule', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    r.tick([
      baseProc({ pid: 50 }),
      baseProc({ pid: 100, ppid: 50, command: 'node x', start_ts: 0 }),
    ], 4); // qualifies (uptime 4s)
    // First missing tick: no delete yet
    let result = r.tick([baseProc({ pid: 50 })], 6);
    expect(result.deletes).toHaveLength(0);
    // Second missing tick: delete
    result = r.tick([baseProc({ pid: 50 })], 8);
    expect(result.deletes).toHaveLength(1);
  });

  it('heuristic attribution by cwd when not in tree', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1 }),
      baseProc({ pid: 200, ppid: 1, command: 'node x', start_ts: 0 }),
    ], 5, /* cwdLookup */ (pid) => pid === 200 ? '/p' : null);
    const row = upserts.find(u => u.pid === 200);
    expect(row?.provenance).toBe('heuristic');
    expect(row?.session_id).toBe('s1');
  });

  it('heuristic attribution by cwd descends into the session repo', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/repo', repoRoot: '/repo' });
    const { upserts } = r.tick([
      baseProc({ pid: 50, ppid: 1 }),
      baseProc({ pid: 200, ppid: 1, command: 'node x', start_ts: 0 }),
    ], 5, (pid) => pid === 200 ? '/repo/client/sub' : null);
    const row = upserts.find(u => u.pid === 200);
    expect(row?.session_id).toBe('s1');
    expect(row?.provenance).toBe('heuristic');
  });

  it('a session outside any repo claims only an exact cwd match', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/Users/u' });
    r.tick([
      baseProc({ pid: 50, ppid: 1 }),
      baseProc({ pid: 200, ppid: 1, command: 'steam_osx', start_ts: 0 }),
    ], 5, (pid) => pid === 200 ? '/Users/u/Library/Application Support/Steam' : null);
    const row = r.getRow('p_local_200_0');
    expect(row?.session_id).toBeNull();
    expect(row?.project).toBeNull();
    // Staying 'discovered' is what keeps a port-binding system app out of
    // the Network view's default (non-Show-all) list.
    expect(row?.provenance).toBe('discovered');
  });

  describe('a process in a repo with no session in it', () => {
    const inDir = (dir: string) => (pid: number) => (pid === 200 ? dir : null);
    const vite = baseProc({ pid: 200, command: 'node vite', start_ts: 0 });
    const claude = baseProc({ pid: 50, command: 'claude' });

    it('names the project of a past session, and stays discovered', () => {
      const r = new Reconciler();
      r.registerSession('s1', { pid: 50, cwd: '/repo/client', repoRoot: '/repo' });
      r.tick([claude], 5);
      r.unregisterSession('s1');
      r.tick([vite], 6, inDir('/repo/server/src'));
      const row = r.getRow('p_local_200_0');
      expect(row).toMatchObject({ project: '/repo', session_id: null, provenance: 'discovered' });
      // Portless: a project alone must not bring every editor and shell in the
      // repo into the panel.
      expect(r.getQualifyingRows().map((q) => q.pid)).not.toContain(200);
    });

    it('takes the nearest known repo around it', () => {
      const r = new Reconciler();
      r.learnProject('/src');
      r.learnProject('/src/app');
      r.tick([vite], 5, inDir('/src/app/lib'));
      expect(r.getRow('p_local_200_0')?.project).toBe('/src/app');
      r.tick([vite], 6, inDir('/src/apple'));
      expect(r.getRow('p_local_200_0')?.project).toBe('/src');
      r.tick([vite], 7, () => null);
      expect(r.getRow('p_local_200_0')?.project).toBe('/src');
      r.tick([vite], 8, inDir('/elsewhere'));
      expect(r.getRow('p_local_200_0')?.project).toBeNull();
    });

    it('names no project for the home directory', () => {
      const r = new Reconciler();
      r.learnProject(homedir());
      r.tick([vite], 5, inDir(`${homedir()}/Downloads`));
      expect(r.getRow('p_local_200_0')?.project).toBeNull();
    });

    it('is handed to a session that starts there', () => {
      const r = new Reconciler();
      r.learnProject('/repo');
      r.tick([vite], 5, inDir('/repo'));
      r.registerSession('s1', { pid: 50, cwd: '/repo', repoRoot: '/repo' });
      r.tick([claude, vite], 6, inDir('/repo'));
      expect(r.getRow('p_local_200_0')).toMatchObject({
        session_id: 's1',
        project: '/repo',
        provenance: 'heuristic',
      });
    });

    it('takes its session\'s project over the one its cwd is in', () => {
      const r = new Reconciler();
      r.learnProject('/other');
      const child = { ...vite, ppid: 50 };
      r.tick([claude, child], 5, inDir('/other'));
      expect(r.getRow('p_local_200_0')?.project).toBe('/other');
      r.registerSession('s1', { pid: 50, cwd: '/repo', repoRoot: '/repo' });
      r.tick([claude, child], 6, inDir('/other'));
      expect(r.getRow('p_local_200_0')).toMatchObject({ session_id: 's1', project: '/repo' });
    });
  });

  it('a home-directory repo does not count as a project boundary', () => {
    const r = new Reconciler();
    // A dotfiles repo at $HOME gives the session a repo_root, but it's the
    // whole machine — descendant matching there claims every process.
    const home = homedir();
    r.registerSession('s1', { pid: 50, cwd: home, repoRoot: home });
    r.tick([
      baseProc({ pid: 50, ppid: 1 }),
      baseProc({ pid: 200, ppid: 1, command: 'steam_osx', start_ts: 0 }),
    ], 5, (pid) => pid === 200 ? `${home}/Library/Application Support/Steam` : null);
    const row = r.getRow('p_local_200_0');
    expect(row?.session_id).toBeNull();
    expect(row?.provenance).toBe('discovered');
  });

  it('PID recycling: same pid, different start_ts → new row', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    r.tick([baseProc({ pid: 50 }), baseProc({ pid: 100, ppid: 50, start_ts: 1, command: 'node a' })], 5);
    r.tick([baseProc({ pid: 50 }), baseProc({ pid: 100, ppid: 50, start_ts: 1, command: 'node a' })], 6);
    const result = r.tick([baseProc({ pid: 50 }), baseProc({ pid: 100, ppid: 50, start_ts: 999, command: 'node b' })], 7);
    // New row appears with the new process_id (start_ts disambiguates).
    const newRow = result.upserts.find(u => u.command === 'node b');
    expect(newRow).toBeDefined();
    expect(newRow!.process_id).toBe('p_local_100_999');
    // Old row is dropped from the table outright (not a 2-tick absence).
    expect(r.getRow('p_local_100_1')).toBeUndefined();
  });

  it('reports the row a recycled PID replaces as deleted', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    const claude = baseProc({ pid: 50 });
    r.tick([claude, baseProc({ pid: 100, ppid: 50, start_ts: 1 })], 5);
    const { upserts, deletes } = r.tick([claude, baseProc({ pid: 100, ppid: 50, start_ts: 2 })], 6);
    expect(upserts.map((u) => u.process_id)).toContain('p_local_100_2');
    expect(deletes).toEqual(['p_local_100_1']);
  });

  it('keeps a transcript path while its session or one of its processes lives', () => {
    const r = new Reconciler();
    r.setTranscriptPath('never-registered', '/t/x.jsonl');
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    r.setTranscriptPath('s1', '/t/s1.jsonl');
    const claude = baseProc({ pid: 50, command: 'claude' });
    const vite = baseProc({ pid: 100, ppid: 50, command: 'node vite' });
    r.tick([claude, vite], 5);
    expect(r.getTranscriptPath('never-registered')).toBeUndefined();

    r.unregisterSession('s1');
    r.tick([{ ...vite, ppid: 1 }], 6);
    expect(r.getTranscriptPath('s1')).toBe('/t/s1.jsonl');

    const other = baseProc({ pid: 9, command: 'zsh' });
    r.tick([other], 7);
    r.tick([other], 8);
    expect(r.getTranscriptPath('s1')).toBeUndefined();
  });

  it('retroactive attribution: orphaned descendant stays linked after reparenting', () => {
    const r = new Reconciler();
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    // First tick: full tree. claude (50) → bash (60) → npm (100).
    r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 60, ppid: 50, command: 'bash' }),
      baseProc({ pid: 100, ppid: 60, command: 'node dev-server' }),
    ], 5);
    // Confirm initial attribution worked.
    expect(r.getQualifyingRows().find(u => u.pid === 100)?.session_id).toBe('s1');
    // Second tick: bash (60) has exited, npm (100) reparented to launchd (ppid=1).
    // The live BFS from session root 50 no longer reaches pid 100.
    const result = r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 100, ppid: 1, command: 'node dev-server' }),
    ], 10);
    const stillLinked = result.upserts.find(u => u.pid === 100);
    expect(stillLinked).toBeDefined();
    expect(stillLinked!.session_id).toBe('s1');
  });

  it('retroactive attribution: row created before session registers gets attributed later', () => {
    const r = new Reconciler();
    // Tick 1: process tree exists but no sessions registered yet.
    r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 60, ppid: 50, command: 'bash' }),
      baseProc({ pid: 100, ppid: 60, command: 'node x' }),
    ], 5);
    const orphan = r.getRow('p_local_100_1000');
    expect(orphan?.session_id).toBeNull();
    // Session registers AFTER the row exists.
    r.registerSession('s1', { pid: 50, cwd: '/p' });
    // Tick 2: bash already exited, pid 100 reparented. But ancestor chain
    // remembered from tick 1 still includes pid 50, so attribution lands.
    r.tick([
      baseProc({ pid: 50, ppid: 1, command: 'claude' }),
      baseProc({ pid: 100, ppid: 1, command: 'node x' }),
    ], 8);
    expect(r.getRow('p_local_100_1000')?.session_id).toBe('s1');
    expect(r.getRow('p_local_100_1000')?.provenance).toBe('observed');
  });
});

describe('rss', () => {
  describe('a session whose process is gone', () => {
    const REGISTERED_AT = 1_000_000;
    const registered = (r: Reconciler) =>
      r.registerSession('s1', { pid: 50, cwd: '/p', registeredAt: REGISTERED_AT });
    const shell = baseProc({ pid: 9, command: 'zsh' });
    const ns = (s: number) => s * 1_000_000_000;

    it('is reported once, after two samples without it', () => {
      const r = new Reconciler();
      registered(r);
      expect(r.tick([shell, baseProc({ pid: 50, command: 'claude' })], REGISTERED_AT).gone).toEqual([]);
      expect(r.tick([shell], REGISTERED_AT + 1).gone).toEqual([]);
      expect(r.tick([shell], REGISTERED_AT + 2).gone).toEqual(['s1']);
      expect(r.tick([shell], REGISTERED_AT + 3).gone).toEqual([]);
    });

    it('starts the count again when it reappears or registers anew', () => {
      const r = new Reconciler();
      registered(r);
      r.tick([shell], REGISTERED_AT);
      r.tick([shell, baseProc({ pid: 50, command: 'claude' })], REGISTERED_AT + 1);
      expect(r.tick([shell], REGISTERED_AT + 2).gone).toEqual([]);
      registered(r);
      expect(r.tick([shell], REGISTERED_AT + 3).gone).toEqual([]);
    });

    it('is not inferred from an empty ps sample', () => {
      const r = new Reconciler();
      registered(r);
      for (let i = 0; i < 5; i++) expect(r.tick([], REGISTERED_AT + i).gone).toEqual([]);
    });

    it('is seen through a later process that got its pid', () => {
      const r = new Reconciler();
      registered(r);
      const sample = [
        shell,
        baseProc({ pid: 50, start_ts: ns(REGISTERED_AT + 5_000), command: 'node server.js' }),
        baseProc({ pid: 51, ppid: 50, start_ts: ns(REGISTERED_AT + 5_000), command: 'node worker.js' }),
      ];
      const { upserts } = r.tick(sample, REGISTERED_AT + 9_000);
      expect(upserts.filter((u) => u.session_id)).toEqual([]);
      expect(r.tick(sample, REGISTERED_AT + 9_001).gone).toEqual(['s1']);
    });

    it('is not inferred from a claude process whose start time reads late', () => {
      const r = new Reconciler();
      registered(r);
      const sample = [
        baseProc({ pid: 50, start_ts: ns(REGISTERED_AT + 5 * 3_600), command: 'claude --continue' }),
      ];
      for (let i = 0; i < 3; i++) {
        const { upserts, gone } = r.tick(sample, REGISTERED_AT + 6 * 3_600 + i);
        expect(gone).toEqual([]);
        expect(upserts[0]?.session_id).toBe('s1');
      }
    });

    it('still claims a process it left behind', () => {
      const r = new Reconciler();
      registered(r);
      const vite = baseProc({ pid: 100, ppid: 50, command: 'node vite' });
      r.tick([baseProc({ pid: 50, command: 'claude' }), vite], REGISTERED_AT);
      const orphan = { ...vite, ppid: 1 };
      r.tick([shell, orphan], REGISTERED_AT + 1);
      const { upserts } = r.tick([shell, orphan], REGISTERED_AT + 2);
      expect(upserts.find((u) => u.pid === 100)?.session_id).toBe('s1');
    });
  });

  it('stamps rss_kb on a new row and refreshes it on the next tick', () => {
    const rec = new Reconciler();
    const ps = (rss: number) => [baseProc({ pid: 4242, ppid: 1, start_ts: 0, rss_kb: rss, command: 'claude' })];
    const first = rec.tick(ps(120_000), 10);
    expect(first.upserts[0]).toMatchObject({ pid: 4242, rss_kb: 120_000 });
    const second = rec.tick(ps(180_500), 11);
    expect(second.upserts[0]).toMatchObject({ pid: 4242, rss_kb: 180_500 });
  });
});
