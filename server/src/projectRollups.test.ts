import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getProjectRollups } from './projectRollups.js';
import { type SessionSummaryRow, Store } from './store.js';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'bh-rollups-'));
const repo = path.join(tmp, 'weasel');
const other = path.join(tmp, 'heron');

let n = 0;
function summary(over: Partial<SessionSummaryRow>): SessionSummaryRow {
  return {
    session_id: `s${++n}`,
    kind: 'parent',
    parent_session_id: null,
    account_label: null,
    title: 't',
    agent_type: null,
    cwd: repo,
    started_at: 0,
    ended_at: 100,
    duration_active_s: 1,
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
    ...over,
  };
}

describe('getProjectRollups', () => {
  let store: Store;
  const add = (...rows: Array<Partial<SessionSummaryRow>>) => {
    for (const r of rows) store.materializeSession(summary(r));
  };

  beforeEach(() => {
    for (const r of [repo, other]) mkdirSync(path.join(r, '.git'), { recursive: true });
    store = Store.open(':memory:');
  });
  afterEach(() => {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('adds up every session of a repo, whichever directory it ran in', async () => {
    add(
      { ended_at: 100, total_tokens: 10, key_files_json: '["/a","/b"]' },
      { cwd: `${repo}/client`, ended_at: 300, total_tokens: 20, key_files_json: '["/b","/c"]' },
      { cwd: `${repo}/.claude/worktrees/gone`, ended_at: 200 },
      { cwd: other, total_tokens: null },
    );
    const { projects, loaded } = await getProjectRollups(store, [], []);
    expect(loaded).toEqual([]);
    expect(projects).toEqual([
      {
        repo_root: other,
        session_count: 1,
        file_count: 0,
        total_tokens: null,
        last_event_at: 100,
        account_label: null,
        theme: null,
      },
      {
        repo_root: repo,
        session_count: 3,
        file_count: 3,
        total_tokens: 30,
        last_event_at: 300,
        account_label: null,
        theme: null,
      },
    ]);
  });

  it('counts a subagent in the tokens and files, not as a session', async () => {
    add({
      kind: 'subagent',
      parent_session_id: 'p',
      total_tokens: 5,
      key_files_json: '["/a"]',
    });
    const { projects } = await getProjectRollups(store, [], []);
    expect(projects).toMatchObject([{ session_count: 0, total_tokens: 5, file_count: 1 }]);
  });

  it("takes the account of the repo's latest labeled session", async () => {
    add(
      { ended_at: 300, account_label: 'OLD' },
      { ended_at: 400, cwd: `${repo}/server`, account_label: 'NEW' },
      { ended_at: 200, cwd: `${repo}/server`, account_label: 'OLD' },
      { ended_at: 500, account_label: null },
    );
    const { projects } = await getProjectRollups(store, [], []);
    expect(projects[0]?.account_label).toBe('NEW');
  });

  it("reads the repo's theme", async () => {
    writeFileSync(path.join(repo, '.hued'), 'background=#320053\n');
    add({ cwd: `${repo}/client` });
    const { projects } = await getProjectRollups(store, [], []);
    expect(projects[0]?.theme).toEqual({ background: '#320053', foreground: '#fff' });
  });

  it('leaves out sessions outside any repo', async () => {
    add({ cwd: path.join(tmp, 'scratch') }, { cwd: '' }, { cwd: null });
    expect((await getProjectRollups(store, [], [])).projects).toEqual([]);
  });

  it('leaves out excluded sessions with their subagents', async () => {
    add(
      { session_id: 'keep', total_tokens: 1 },
      { session_id: 'drop', total_tokens: 10, account_label: 'X', key_files_json: '["/a"]' },
      { kind: 'subagent', parent_session_id: 'drop', total_tokens: 100 },
      { session_id: 'alone', cwd: other },
    );
    const { projects, loaded } = await getProjectRollups(store, ['drop'], ['drop', 'alone']);
    expect(projects).toMatchObject([
      { repo_root: repo, session_count: 1, total_tokens: 1, file_count: 0, account_label: null },
    ]);
    expect(loaded).toEqual([]);
  });

  it('says what each loaded session contributed', async () => {
    add(
      { session_id: 'a', cwd: `${repo}/client`, total_tokens: 7 },
      { session_id: 'b', kind: 'subagent', parent_session_id: 'a' },
      { session_id: 'c' },
    );
    const { projects, loaded } = await getProjectRollups(store, ['a', 'b', 'unknown'], []);
    expect(projects[0]?.session_count).toBe(2);
    expect(loaded).toEqual([
      { session_id: 'a', repo_root: repo, session_count: 1, total_tokens: 7 },
      { session_id: 'b', repo_root: repo, session_count: 0, total_tokens: null },
    ]);
  });
});
