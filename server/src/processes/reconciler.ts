import { homedir } from 'node:os';
import path from 'node:path';
import { findRepoRoot } from '../session.js';
import type { PsRow } from './native.js';
import { detectRuntimeFromPath, detectRuntimeFromArgv } from './runtime.js';
import { detectFrameworkFromArgv, readPackageVersion } from './framework.js';

export type Provenance = 'hooked' | 'observed' | 'heuristic' | 'discovered';

export interface ProcessRow {
  process_id: string;
  host: 'local';
  pid: number; ppid: number; start_ts: number;
  command: string; cwd: string | null;
  session_id: string | null;
  hook_command: string | null;
  run_in_background: boolean;
  provenance: Provenance;
  runtime: string | null; runtime_version: string | null; runtime_source: string | null;
  framework: string | null; framework_version: string | null;
  /** Listening sockets the panel surfaces for this row. May include
   * both ports the process directly binds (no `inherited` flag) and
   * ports its tracked descendants bind (`inherited: true`). The UI
   * grays the inherited ones so it's clear which row "owns" the
   * binding. */
  /**
   * `is_http`:
   *   null  → not yet probed (or just appeared)
   *   true  → HEAD / returned an HTTP response (any status)
   *   false → connection refused / timeout twice in a row
   */
  ports: Array<{ proto: 'TCP'; addr: string; port: number; inherited?: boolean; is_http?: boolean | null }>;
  ended_ts: number | null; ended_reason: string | null;
  uptime_s: number;
  /** Resident set size in KB, resampled from `ps` on every tick. Summing
   * it across a subtree double-counts shared pages, so a tree total is an
   * upper bound — the UI says so rather than correcting it. */
  rss_kb: number;
  /** Claude Code background bash id (`bash_1` style) when this row was
   * matched to a `run_in_background: true` Bash invocation via the
   * PostToolUse `bash_id_map` hook record. Lets the UI query
   * `processes.tailStdout` to fetch the latest captured stdout. */
  bash_id: string | null;
  /** Project identity for the row: the attributed session's `repoRoot`
   * (its `findRepoRoot(cwd)`), falling back to the raw cwd for non-repo
   * scratch dirs. Keying on the repo root — not the session's working
   * subdir — keeps the chip's label + hash color stable and in sync with
   * the project widget, so a session run from a subdir (or adding a deeper
   * same-repo session) can't reshuffle it. Without a session it is set
   * because several share the cwd (ambiguous) or because the cwd is inside a
   * repo some past session worked in ({@link Reconciler.learnProject}). The
   * second is about the directory, not the process, so such a row stays
   * `discovered`. The UI shows this as a project chip in the Session column when session_id is
   * null. */
  project: string | null;
  /** `.hued` background for {@link project}, stamped by the tracker each tick
   * so the chip is colored even when no panel for the project is loaded. */
  project_theme_bg: string | null;
  /** Account label this row should be attributed to. Set when the
   * spawning Claude session's hook carries a CLAUDE_CONFIG_DIR we can
   * resolve to a prefs root, or via brainhouse's own self-stamp for
   * its server + descendants. Survives session unregistration: a panel
   * teardown no longer erases the chip on the row. */
  account_label: string | null;
  /** iTerm2 session GUID of the terminal pane the owning Claude session was
   * launched from, captured by the session_pid hook from $ITERM_SESSION_ID
   * and inherited down the session's process subtree (same sticky-once
   * propagation as {@link account_label}). Lets the UI reveal the owning
   * iTerm2 tab. Null for sessions not started under iTerm2. */
  iterm_session_id: string | null;
  /** Ancestor PIDs (immediate parent → root, exclusive of self) snapshotted
   * the first time we saw this row in ps. Used to retroactively attribute
   * a process to a Claude session that registers AFTER the process has
   * been reparented (e.g. brainhouse spawned via `npm run dev &` from a
   * Bash tool, then orphaned when the Bash subshell exits). The live ps
   * tree no longer reaches them from the session root; this remembered
   * chain still does. */
  original_ancestors: number[];
}

// `repoRoot` (`findRepoRoot(cwd)`, stamped at registration) is the stable repo
// identity the Project chip keys on instead of `cwd` — so a session running from
// a subdir tags the same repo as the project widget, and adding a deeper
// same-repo session can't shift an existing row's chip color.
// `registeredAt` is when the hook reported `pid` (epoch seconds); a process that
// started after it is a different one that got the same pid.
interface SessionInfo { pid: number; cwd: string; repoRoot?: string | null; accountLabel?: string | null; itermSessionId?: string | null; registeredAt?: number; }
interface BashIntent { command: string; run_in_background: boolean; cwd: string; ts: number; }

const SIGNAL_MIN_UPTIME_S = 3;
const INTENT_TTL_S = 30;
const INTENT_BUFFER_SIZE = 50;
const INTENT_MATCH_WINDOW_S = 2;
/** Consecutive samples a process must be missing from before it counts as gone. */
const MISSED_TICKS_TO_LOSE = 2;
/** Slack between `ps` start times (whole seconds) and hook timestamps. */
const PID_REUSE_SLACK_S = 60;

const HOME = homedir();

/** Discovered rows (no Claude session attribution) only qualify if they
 * bind a port — otherwise every long-running system process (launchd,
 * kernel_task, etc.) drowns the dashboard. Session-attributed rows keep
 * the wider signal-strong filter. Applied to BOTH the broadcast path
 * and the snapshot path so subscribers never see noise rows. */
export function qualifiesForBroadcast(row: ProcessRow): boolean {
  // Claude sessions themselves are always interesting, even when they
  // aren't tied to a brainhouse-known session_id (typical when brainhouse
  // started after the user's existing Claude sessions). The 'claude'
  // runtime label is set in runtime.ts → ARGV0_KNOWN.
  if (row.runtime === 'claude') return true;
  if (row.provenance === 'discovered') return row.ports.length > 0;
  return row.run_in_background || row.uptime_s >= SIGNAL_MIN_UPTIME_S || row.ports.length > 0;
}

/** Whether `p` is still the process the session registered, not a stranger that
 * was handed its pid. The runtime check spares a real `claude` whose start time
 * reads late because the machine changed time zone since this server started. */
function isSessionRoot(p: PsRow, info: SessionInfo): boolean {
  if (info.registeredAt === undefined) return true;
  if (p.start_ts / 1_000_000_000 <= info.registeredAt + PID_REUSE_SLACK_S) return true;
  return detectRuntimeFromArgv(p.command.split(/\s+/))?.runtime === 'claude';
}

export class Reconciler {
  private sessions = new Map<string, SessionInfo>();
  /** Consecutive ticks a registered session's own process has been absent. */
  private sessionMissingTicks = new Map<string, number>();
  /** Root of every repo a Claude session has worked in, live or not. */
  private projectRoots = new Set<string>();
  private intents = new Map<string, BashIntent[]>();
  private rows = new Map<string, ProcessRow>();
  private missingTicks = new Map<string, number>();
  private broadcasted = new Set<string>();
  private bashIdsBySession = new Map<string, string[]>();
  private transcriptPathBySession = new Map<string, string>();
  /** Brainhouse-internal "self" attribution. When set, the row for
   * `selfPid` and every row whose snapshotted ancestor chain contains
   * `selfPid` gets `account_label = selfAccountLabel` (unless already
   * attributed by a hook). Used to badge the brainhouse server and
   * its dev-mode children (vite, tsx watch, etc.) when no Claude
   * session spawned them. */
  private selfPid: number | null = null;
  private selfAccountLabel: string | null = null;
  /** Framework name to stamp on the self row (and only the self row,
   * not its descendants — those still get framework-detected by argv).
   * Set via `registerSelf` so the brainhouse server identifies itself
   * in the Network view's Framework column instead of showing up as a
   * generic `tsx watch src/index.ts` row. */
  private selfFramework: string | null = null;
  private selfFrameworkVersion: string | null = null;

  registerSession(sessionId: string, info: SessionInfo) {
    this.sessions.set(sessionId, info);
    this.sessionMissingTicks.delete(sessionId);
    this.learnProject(info.repoRoot);
  }

  /** Remember a repo, so a process running in it can name its project with no
   * session there. A home directory that is itself a repo would claim nearly
   * every process. */
  learnProject(repoRoot: string | null | undefined) {
    if (repoRoot && repoRoot !== HOME) this.projectRoots.add(repoRoot);
  }

  /** The known project `cwd` is in: the nearest one around it, or the one it is
   * a worktree of. */
  private projectAround(cwd: string): string | null {
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      if (this.projectRoots.has(dir)) return dir;
      if (dir === path.dirname(dir)) break;
    }
    const root = findRepoRoot(cwd);
    return root && this.projectRoots.has(root) ? root : null;
  }

  /** Stamp brainhouse's own pid + descendants with a synthetic label.
   * Pass `null` for label to clear. The optional framework / version
   * are stamped only on the self pid's row (descendants keep their
   * argv-detected framework). */
  registerSelf(
    pid: number,
    label: string | null,
    framework: string | null = null,
    frameworkVersion: string | null = null,
  ) {
    this.selfPid = pid;
    this.selfAccountLabel = label;
    this.selfFramework = framework;
    this.selfFrameworkVersion = frameworkVersion;
  }
  unregisterSession(sessionId: string) {
    this.sessions.delete(sessionId);
    this.sessionMissingTicks.delete(sessionId);
    this.intents.delete(sessionId);
    this.bashIdsBySession.delete(sessionId);
  }
  recordBashId(sessionId: string, bashId: string) {
    const arr = this.bashIdsBySession.get(sessionId) ?? [];
    arr.push(bashId);
    while (arr.length > 20) arr.shift();
    this.bashIdsBySession.set(sessionId, arr);
  }
  setTranscriptPath(sessionId: string, transcriptPath: string) {
    this.transcriptPathBySession.set(sessionId, transcriptPath);
  }
  getTranscriptPath(sessionId: string): string | undefined {
    return this.transcriptPathBySession.get(sessionId);
  }
  recordBashIntent(sessionId: string, intent: BashIntent) {
    const arr = this.intents.get(sessionId) ?? [];
    arr.push(intent);
    while (arr.length > INTENT_BUFFER_SIZE) arr.shift();
    this.intents.set(sessionId, arr);
  }

  /** Fold one `ps` sample in. `gone` lists the registered sessions whose own
   * process has exited without a `session_end`; they are unregistered here. */
  tick(
    ps: PsRow[],
    nowS: number,
    cwdLookup?: (pid: number) => string | null,
  ): { upserts: ProcessRow[]; deletes: string[]; gone: string[] } {
    const psByPid = new Map(ps.map((p) => [p.pid, p]));
    const sessionOf = new Map<number, string>();
    // PID → session_id for each session whose process is running.
    const sessionRootByPid = new Map<number, string>();
    const absent: string[] = [];
    for (const [sid, info] of this.sessions) {
      const root = psByPid.get(info.pid);
      if (!root || !isSessionRoot(root, info)) {
        absent.push(sid);
        // Its orphans still carry the pid in their ancestor chains.
        if (!root) sessionRootByPid.set(info.pid, sid);
        continue;
      }
      this.sessionMissingTicks.delete(sid);
      sessionRootByPid.set(info.pid, sid);
      // Attribute the session's root PID itself so the Claude process
      // shows up in the panel alongside its descendants. Without this,
      // the user can't see "the process this session is running."
      sessionOf.set(info.pid, sid);
      const stack = [info.pid];
      const seen = new Set<number>([info.pid]);
      while (stack.length) {
        const parent = stack.pop()!;
        for (const p of ps) {
          if (p.ppid === parent && !seen.has(p.pid)) {
            seen.add(p.pid);
            sessionOf.set(p.pid, sid);
            stack.push(p.pid);
          }
        }
      }
    }

    const presentIds = new Set<string>();
    const upserts: ProcessRow[] = [];
    const deletes: string[] = [];

    for (const p of ps) {
      const processId = `p_local_${p.pid}_${p.start_ts}`;
      presentIds.add(processId);

      let row = this.rows.get(processId);
      if (!row) {
        // PID recycling: same pid, different start_ts → drop old row
        for (const [oldId, oldRow] of this.rows) {
          if (oldRow.pid === p.pid && oldRow.start_ts !== p.start_ts) {
            if (this.forgetRow(oldId)) deletes.push(oldId);
          }
        }
        // Snapshot the ancestor chain at first observation. After this
        // row exists, reparenting events (PPID → 1) can't erase the
        // historical lineage.
        const ancestors: number[] = [];
        const seenAnc = new Set<number>();
        let cur = p.ppid;
        while (cur > 1 && !seenAnc.has(cur)) {
          ancestors.push(cur);
          seenAnc.add(cur);
          const next = psByPid.get(cur)?.ppid;
          if (next === undefined) break;
          cur = next;
        }
        row = this.createRow(processId, p, sessionOf.get(p.pid) ?? null, cwdLookup?.(p.pid) ?? null, ancestors);
        this.rows.set(processId, row);
      }

      // A project read off the cwd alone gives way to anything a session says.
      const projectByCwd = row.provenance === 'discovered' ? row.project : null;
      if (row.provenance === 'discovered') row.project = null;

      const sid = sessionOf.get(p.pid) ?? row.session_id;
      if (sid && !row.session_id) {
        row.session_id = sid;
        if (row.provenance === 'discovered') row.provenance = 'observed';
      }
      // Retroactive attribution via the snapshotted ancestor chain.
      // Survives reparenting: if any captured ancestor is now a
      // registered session root, attribute to that session.
      if (!row.session_id) {
        for (const ancPid of row.original_ancestors) {
          const ancSid = sessionRootByPid.get(ancPid);
          if (ancSid) {
            row.session_id = ancSid;
            if (row.provenance === 'discovered') row.provenance = 'observed';
            break;
          }
        }
      }
      // Account inheritance from the attributed session, when the
      // session was registered with a label (hook carried CLAUDE_CONFIG_DIR
      // that resolved to a prefs root). Sticky — once stamped we don't
      // clobber it, so the chip survives the session unregistering.
      if (row.session_id && !row.account_label) {
        const info = this.sessions.get(row.session_id);
        if (info?.accountLabel) row.account_label = info.accountLabel;
      }
      // iTerm2 GUID inheritance from the attributed session. Same sticky
      // rationale as account_label above: stamp once, survive the session
      // unregistering so the "reveal in iTerm" affordance persists.
      if (row.session_id && !row.iterm_session_id) {
        const info = this.sessions.get(row.session_id);
        if (info?.itermSessionId) row.iterm_session_id = info.itermSessionId;
      }
      // Whenever we have a session_id, also surface its cwd as the
      // project so the panel's Project column has something to show
      // for every attributed row (not just rows attributed via the
      // cwd-heuristic tier).
      if (row.session_id && !row.project) {
        const info = this.sessions.get(row.session_id);
        if (info?.cwd) row.project = info.repoRoot ?? info.cwd;
      }
      // cwd-based attribution if not in tree. We treat exact and
      // descendant matches the same way: a session's cwd is either
      // identical to the process's cwd, or an ancestor of it. The
      // attribution outcome depends on how many sessions qualify.
      //   - One session qualifies → attribute to that session
      //     (heuristic). Also set project so the UI can still surface
      //     the project context if needed.
      //   - Multiple qualify → can't pin a session; attribute to the
      //     deepest shared project root.
      if (!row.session_id && !row.project && cwdLookup) {
        const cwd = cwdLookup(p.pid);
        if (cwd) {
          const matches: Array<{ sid: string; cwd: string; repoRoot: string | null }> = [];
          for (const [sid, info] of this.sessions) {
            if (!info.cwd) continue;
            // Descendant matching needs a project boundary to be meaningful.
            // Without one (a session opened in $HOME, /tmp, …, or in a
            // dotfiles repo rooted at $HOME) the prefix walk claims every
            // unrelated process under that path.
            const bounded = info.repoRoot != null && info.repoRoot !== HOME;
            const descends = bounded && cwd.startsWith(`${info.cwd}/`);
            if (info.cwd === cwd || descends) {
              matches.push({ sid, cwd: info.cwd, repoRoot: info.repoRoot ?? null });
            }
          }
          if (matches.length === 1) {
            const only = matches[0]!;
            row.session_id = only.sid;
            row.project = only.repoRoot ?? only.cwd;
            if (row.provenance === 'discovered') row.provenance = 'heuristic';
          } else if (matches.length > 1) {
            // Multiple sessions are candidates. Pick the deepest cwd as the
            // most-specific session, but tag the row with its repo root so
            // every session in the same repo collapses to one stable project
            // identity (matching the project widget). Don't set session_id —
            // we genuinely can't tell which session it belongs to.
            const deepest = matches.sort((a, b) => b.cwd.length - a.cwd.length)[0]!;
            row.project = deepest.repoRoot ?? deepest.cwd;
            if (row.provenance === 'discovered') row.provenance = 'heuristic';
          }
        }
      }

      if (row.provenance === 'discovered') {
        const cwd = cwdLookup?.(p.pid);
        // No cwd is a failed lookup as often as not, so the last answer stands.
        row.project = cwd ? this.projectAround(cwd) : projectByCwd;
      }

      // Intent matching (only if not already hooked)
      if (row.session_id && row.provenance === 'observed') {
        const intents = this.intents.get(row.session_id) ?? [];
        const procStartS = p.start_ts / 1_000_000_000;
        const match = intents.find(i => Math.abs(i.ts - procStartS) <= INTENT_MATCH_WINDOW_S);
        if (match) {
          row.provenance = 'hooked';
          row.hook_command = match.command;
          row.run_in_background = match.run_in_background;
          if (match.run_in_background && row.bash_id === null) {
            const arr = this.bashIdsBySession.get(row.session_id) ?? [];
            const id = arr.shift();
            if (id) row.bash_id = id;
            this.bashIdsBySession.set(row.session_id, arr);
          }
        }
      }

      // Self-stamp: brainhouse's own process and anything spawned by
      // it inherit the synthetic label. Runs after hook/session
      // attribution so a real account always wins.
      if (!row.account_label && this.selfPid !== null && this.selfAccountLabel) {
        if (row.pid === this.selfPid || row.original_ancestors.includes(this.selfPid)) {
          row.account_label = this.selfAccountLabel;
        }
      }
      // The self row itself also identifies as 'brainhouse' in the
      // framework column so the Network view shows it as a recognized
      // service rather than a bare `tsx watch src/index.ts` node row.
      // Descendants (vite, the client dev server, etc.) keep their
      // argv-detected framework — only the literal self pid is
      // stamped here.
      if (
        this.selfPid !== null &&
        this.selfFramework !== null &&
        row.pid === this.selfPid &&
        !row.framework
      ) {
        row.framework = this.selfFramework;
        if (this.selfFrameworkVersion) row.framework_version = this.selfFrameworkVersion;
      }

      row.uptime_s = nowS - p.start_ts / 1_000_000_000;
      row.rss_kb = p.rss_kb;
      this.missingTicks.delete(processId);

      if (qualifiesForBroadcast(row)) {
        upserts.push(row);
        this.broadcasted.add(processId);
      }
    }

    for (const [id, row] of this.rows) {
      if (presentIds.has(id)) continue;
      const n = (this.missingTicks.get(id) ?? 0) + 1;
      if (n >= MISSED_TICKS_TO_LOSE) {
        row.ended_ts = nowS;
        row.ended_reason = row.ended_reason ?? 'lost';
        if (this.forgetRow(id)) deletes.push(id);
      } else {
        this.missingTicks.set(id, n);
      }
    }

    // Prune stale intents
    for (const [sid, arr] of this.intents) {
      this.intents.set(sid, arr.filter(i => nowS - i.ts < INTENT_TTL_S));
    }

    const gone = this.dropGoneSessions(absent, ps.length > 0);
    this.pruneSessionState();
    return { upserts, deletes, gone };
  }

  /** Drop a row. True when subscribers were told of it, so need a delete. */
  private forgetRow(id: string): boolean {
    this.rows.delete(id);
    this.missingTicks.delete(id);
    return this.broadcasted.delete(id);
  }

  /** Drop what hooks recorded for sessions that are neither registered nor the
   * owner of a row that outlived them. */
  private pruneSessionState() {
    const wanted = new Set(this.sessions.keys());
    for (const row of this.rows.values()) if (row.session_id) wanted.add(row.session_id);
    for (const state of [this.intents, this.bashIdsBySession, this.transcriptPathBySession]) {
      for (const sid of state.keys()) if (!wanted.has(sid)) state.delete(sid);
    }
  }

  /** Count a missed tick for each absent session and unregister those that ran
   * out. An empty sample is a `ps` that failed, which says nothing about them. */
  private dropGoneSessions(absent: string[], sampled: boolean): string[] {
    if (!sampled) return [];
    const gone: string[] = [];
    for (const sid of absent) {
      const n = (this.sessionMissingTicks.get(sid) ?? 0) + 1;
      if (n >= MISSED_TICKS_TO_LOSE) {
        this.unregisterSession(sid);
        gone.push(sid);
      } else {
        this.sessionMissingTicks.set(sid, n);
      }
    }
    return gone;
  }

  setPorts(processId: string, ports: ProcessRow['ports']) {
    const row = this.rows.get(processId);
    if (row) row.ports = ports;
  }

  getRow(processId: string): ProcessRow | undefined { return this.rows.get(processId); }
  getRows(): ProcessRow[] { return Array.from(this.rows.values()); }
  /** Rows that would currently broadcast — for snapshot delivery. */
  getQualifyingRows(): ProcessRow[] {
    return Array.from(this.rows.values()).filter(qualifiesForBroadcast);
  }
  rowByPid(pid: number): ProcessRow | undefined {
    for (const r of this.rows.values()) if (r.pid === pid) return r;
    return undefined;
  }

  private createRow(
    id: string,
    p: PsRow,
    sessionId: string | null,
    cwd: string | null,
    originalAncestors: number[],
  ): ProcessRow {
    const argv = p.command.split(/\s+/);
    const rtPath = detectRuntimeFromPath(argv[0] ?? '');
    const rtArgv = rtPath ? null : detectRuntimeFromArgv(argv);
    const rt = rtPath ?? rtArgv;
    const fw = detectFrameworkFromArgv(argv);
    return {
      process_id: id, host: 'local',
      pid: p.pid, ppid: p.ppid, start_ts: p.start_ts,
      command: p.command, cwd,
      session_id: sessionId,
      hook_command: null, run_in_background: false,
      provenance: sessionId ? 'observed' : 'discovered',
      runtime: rt?.runtime ?? null, runtime_version: rt?.runtime_version ?? null, runtime_source: rt?.runtime_source ?? null,
      framework: fw?.framework ?? null,
      framework_version: fw?.package_path ? readPackageVersion(fw.package_path) : null,
      ports: [],
      ended_ts: null, ended_reason: null,
      uptime_s: 0,
      rss_kb: p.rss_kb,
      bash_id: null,
      project: null,
      project_theme_bg: null,
      account_label: null,
      iterm_session_id: null,
      original_ancestors: originalAncestors,
    };
  }
}
