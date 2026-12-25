import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LightboxProvider } from '../lib/lightbox.tsx';
import type { ProjectRollup } from '../lib/projectWidgets.ts';
import { ProjectWidgetCard } from './ProjectWidgetCard.tsx';

vi.mock('../trpc.ts', () => ({
  trpc: { sessions: { forProject: { query: async () => ({ sessions: [] }) } } },
}));

function stats(over: Partial<ProjectRollup>) {
  const rollup: ProjectRollup = {
    widget: { id: 'project:/r', kind: 'project', repo: 'r', cwd: '/r', last_event_at: 1 },
    account_label: null,
    theme: null,
    sessionCount: 3,
    fileCount: 4,
    totalTokens: 5000,
    recentSessions: [],
    ...over,
  };
  const { container } = render(
    <LightboxProvider>
      <ProjectWidgetCard rollup={rollup} />
    </LightboxProvider>,
  );
  return Array.from(
    container.querySelectorAll('.project-widget-stat-value'),
    (el) => el.textContent,
  );
}

describe('ProjectWidgetCard', () => {
  it("shows the project's totals, though none of its sessions is loaded", () => {
    expect(stats({})).toEqual(['3', '4', '5k']);
  });

  it('shows a dash for a token total nobody recorded', () => {
    expect(stats({ totalTokens: null })).toEqual(['3', '4', '—']);
  });
});
