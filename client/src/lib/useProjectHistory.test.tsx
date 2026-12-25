import type { ProjectRollups } from '@server/projectRollups.ts';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trpc } from '../trpc.ts';
import { PROJECT_HISTORY_REFRESH_MS, useProjectHistory } from './useProjectHistory.ts';

vi.mock('../trpc.ts', () => ({ trpc: { projects: { rollup: { query: vi.fn() } } } }));

const query = vi.mocked(trpc.projects.rollup.query);
const answer = (id: string): ProjectRollups => ({
  projects: [],
  loaded: [{ session_id: id, repo_root: '/r', session_count: 1, total_tokens: null }],
});

describe('useProjectHistory', () => {
  beforeEach(() => {
    query.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks on mount, on focus, and when the blacklist changes', async () => {
    query.mockResolvedValue(answer('a'));
    const { result, rerender } = renderHook(({ list }) => useProjectHistory(list), {
      initialProps: { list: [] as string[] },
    });
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toEqual(answer('a')));
    rerender({ list: [] });
    expect(query).toHaveBeenCalledTimes(1);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(query).toHaveBeenCalledTimes(2);
    rerender({ list: ['s'] });
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('asks again every few minutes until it unmounts', async () => {
    vi.useFakeTimers();
    query.mockResolvedValue(answer('a'));
    const { unmount } = renderHook(() => useProjectHistory([]));
    await act(() => vi.advanceTimersByTimeAsync(2 * PROJECT_HISTORY_REFRESH_MS));
    expect(query).toHaveBeenCalledTimes(3);
    unmount();
    await vi.advanceTimersByTimeAsync(2 * PROJECT_HISTORY_REFRESH_MS);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('ignores a late answer, and keeps the last one through a failure', async () => {
    let resolveFirst: (r: ProjectRollups) => void = () => {};
    const first = new Promise<ProjectRollups>((r) => {
      resolveFirst = r;
    });
    query.mockReturnValueOnce(first as ReturnType<typeof query>);
    query.mockResolvedValueOnce(answer('second'));
    query.mockRejectedValueOnce(new Error('down'));
    const { result } = renderHook(() => useProjectHistory([]));
    const focus = () =>
      act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
    await focus();
    expect(result.current).toEqual(answer('second'));
    await act(async () => resolveFirst(answer('first')));
    expect(result.current).toEqual(answer('second'));
    await focus();
    expect(result.current).toEqual(answer('second'));
  });
});
