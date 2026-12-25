/**
 * The server's totals per repo over every session it has summarized, so a
 * project widget can count sessions whose panels are gone. They only change
 * when a session ends or idles out, hence the slow refresh.
 */

import type { ProjectRollups } from '@server/projectRollups.ts';
import { useEffect, useState } from 'react';
import { trpc } from '../trpc.ts';

export const PROJECT_HISTORY_REFRESH_MS = 5 * 60_000;

/** Null until the first answer. Refetches when the window regains focus and
 * when `blacklist` changes, since the server leaves those sessions out. */
export function useProjectHistory(blacklist: string[]): ProjectRollups | null {
  const [history, setHistory] = useState<ProjectRollups | null>(null);
  const blacklistKey = blacklist.join(',');

  // biome-ignore lint/correctness/useExhaustiveDependencies: the server reads the blacklist itself; the key only says when to ask again.
  useEffect(() => {
    let latest = 0;
    const refresh = () => {
      const request = ++latest;
      trpc.projects.rollup
        .query()
        .then((data) => {
          if (request === latest) setHistory(data);
        })
        .catch(() => {
          // Server down: keep the last answer, or show the loaded panels only.
        });
    };
    refresh();
    const timer = setInterval(refresh, PROJECT_HISTORY_REFRESH_MS);
    window.addEventListener('focus', refresh);
    return () => {
      latest = -1;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [blacklistKey]);

  return history;
}
