/**
 * What `session_summary` knows of each repo, for the project widgets. The
 * client only holds sessions that are still loaded; this is everything that
 * has run, so a repo keeps its widget and its totals once they are reaped.
 */

import { findRepoRoot } from './session.js';
import type { Store } from './store.js';
import { type PanelTheme, readPanelTheme } from './theme.js';

export interface ProjectHistory {
  repo_root: string;
  /** Parent sessions only; the other totals include their subagents. */
  session_count: number;
  /** Distinct files among those each session edited most. A summary keeps only
   * its top few, so the true count can be higher. */
  file_count: number;
  /** Input-equivalent. Null when no session's tokens were recorded. */
  total_tokens: number | null;
  last_event_at: number;
  /** Of the latest session that had one: a repo can move between accounts. */
  account_label: string | null;
  theme: PanelTheme | null;
}

/** What one session contributed to its repo's {@link ProjectHistory}. */
export interface ProjectShare {
  session_id: string;
  repo_root: string;
  session_count: 0 | 1;
  total_tokens: number | null;
}

export interface ProjectRollups {
  projects: ProjectHistory[];
  /** Sessions the server still holds a panel for. A client that has the panel
   * too counts it from there, and takes this share out of the totals. */
  loaded: ProjectShare[];
}

/** Sessions outside any repo are left out: a scratch directory isn't a
 * project worth keeping. */
export async function getProjectRollups(
  store: Store,
  loadedIds: string[],
  excludedIds: string[],
): Promise<ProjectRollups> {
  const { cwds, files, shares } = store.projectRollupRows(loadedIds, excludedIds);
  type Acc = Omit<ProjectHistory, 'file_count' | 'theme'> & {
    files: Set<string>;
    labeled_at: number;
  };
  const byRoot = new Map<string, Acc>();
  for (const row of cwds) {
    const root = findRepoRoot(row.cwd);
    if (!root) continue;
    let acc = byRoot.get(root);
    if (!acc) {
      acc = {
        repo_root: root,
        session_count: 0,
        total_tokens: null,
        last_event_at: 0,
        account_label: null,
        labeled_at: 0,
        files: new Set(),
      };
      byRoot.set(root, acc);
    }
    acc.session_count += row.session_count;
    if (row.total_tokens !== null) acc.total_tokens = (acc.total_tokens ?? 0) + row.total_tokens;
    acc.last_event_at = Math.max(acc.last_event_at, row.last_event_at);
    if (row.account_label !== null && row.labeled_at > acc.labeled_at) {
      acc.account_label = row.account_label;
      acc.labeled_at = row.labeled_at;
    }
  }
  for (const { cwd, file } of files) byRoot.get(findRepoRoot(cwd) ?? '')?.files.add(file);

  const projects = await Promise.all(
    Array.from(byRoot.values(), async ({ files, labeled_at: _, ...project }) => ({
      ...project,
      file_count: files.size,
      theme: await readPanelTheme(project.repo_root),
    })),
  );
  const loaded = shares.flatMap((s) => {
    const root = findRepoRoot(s.cwd);
    if (!root) return [];
    return {
      session_id: s.session_id,
      repo_root: root,
      session_count: s.kind === 'parent' ? (1 as const) : (0 as const),
      total_tokens: s.total_tokens,
    };
  });
  return { projects, loaded };
}
