import { parseLine } from '@server/parser.ts';
import { emptyPanelTokens } from '@server/tokens.ts';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LINES: Array<[string, string, string]> = [
  ['user', '2026-01-01T00:00:00Z', 'first prompt'],
  ['assistant', '2026-01-01T00:00:10Z', 'first answer'],
  ['user', '2026-01-01T00:01:00Z', 'second prompt'],
  ['assistant', '2026-01-01T00:01:30Z', 'second answer'],
];
const events = LINES.flatMap(([type, timestamp, content], i) =>
  parseLine({
    type,
    uuid: `u${i}`,
    sessionId: 's',
    timestamp,
    message: { role: type, content },
  }),
);
const payload = {
  panel: {
    id: 'replay:x',
    kind: 'parent',
    parent_panel_id: null,
    title: 'a transcript',
    status: 'done',
    started_at: Date.parse('2026-01-01T00:00:00Z') / 1000,
    last_event_at: Date.parse('2026-01-01T00:01:30Z') / 1000,
    event_count: events.length,
    cwd: null,
    theme: null,
    peer: null,
    ended: true,
    tokens: emptyPanelTokens(),
    context_size: 0,
  },
  events,
  parseErrors: [],
};

vi.mock('./trpc.ts', () => {
  const query = async () => payload;
  return { trpc: { debug: { replayJsonl: { query }, replayJsonlInline: { query } } } };
});

import { ReplayView } from './ReplayView.tsx';

const slider = () => screen.getByRole<HTMLInputElement>('slider');
const press = (key: string, shiftKey = false) => fireEvent.keyDown(document, { key, shiftKey });
const at = () => new URLSearchParams(window.location.search).get('at');

async function open(search: string, source: Parameters<typeof ReplayView>[0]['source']) {
  window.history.replaceState(null, '', search);
  await act(async () => {
    render(<ReplayView source={source} />);
  });
}
const PATH = { kind: 'path', path: '/t.jsonl' } as const;

describe('ReplayView scrubber', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  it('shows the whole transcript first, then only what the keys leave in', async () => {
    await open('/?replay=/t.jsonl', PATH);
    expect(slider().value).toBe('4');
    expect(screen.getByText('second answer')).toBeTruthy();

    press('ArrowLeft', true);
    expect(slider().value).toBe('3');
    expect(screen.getByText('second prompt')).toBeTruthy();
    expect(screen.queryByText('second answer')).toBeNull();

    press('ArrowLeft', true);
    expect(slider().value).toBe('1');
    expect(screen.queryByText('first answer')).toBeNull();
    press('End');
    expect(screen.getByText('second answer')).toBeTruthy();
  });

  it('marks each prompt', async () => {
    await open('/?replay=/t.jsonl', PATH);
    const ticks = document.querySelectorAll<HTMLElement>('.replay-ticks span');
    expect(Array.from(ticks, (t) => t.style.getPropertyValue('--at'))).toEqual(['0.25', '0.75']);
  });

  it('keeps time as of the event it stops at', async () => {
    await open('/?replay=/t.jsonl&at=3', PATH);
    // A minute into the session, waiting on the model since just now.
    expect(screen.getByLabelText('total session time').textContent).toBe('1m');
    expect(document.querySelector('.thinking-timer')?.textContent).toBe('0s');
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(document.querySelector('.thinking-timer')?.textContent).toBe('0s');
  });

  it('keeps the cut in the address, except at the end', async () => {
    await open('/?replay=/t.jsonl&at=2', PATH);
    expect(slider().value).toBe('2');
    fireEvent.change(slider(), { target: { value: '1' } });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(at()).toBe('1');
    press('End');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(at()).toBeNull();
    expect(window.location.search).toContain('replay=');
  });

  it('neither reads nor writes the address for a dropped file', async () => {
    await open('/?at=2', { kind: 'inline', label: 'x', contents: '' });
    expect(slider().value).toBe('4');
    press('Home');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(at()).toBe('2');
  });

  it('leaves keys to a text field and to an open lightbox', async () => {
    await open('/?replay=/t.jsonl', PATH);
    const field = document.body.appendChild(document.createElement('textarea'));
    fireEvent.keyDown(field, { key: 'ArrowLeft' });
    expect(slider().value).toBe('4');
    field.remove();
    const dialog = document.body.appendChild(document.createElement('dialog'));
    dialog.setAttribute('open', '');
    press('ArrowLeft');
    expect(slider().value).toBe('4');
    dialog.remove();
    press('ArrowLeft');
    expect(slider().value).toBe('3');
  });
});
