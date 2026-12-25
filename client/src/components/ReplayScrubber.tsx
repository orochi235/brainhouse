import type { Event } from '@server/parser.ts';
import { type CSSProperties, useEffect, useMemo } from 'react';
import { cutForKey, promptCuts } from '../lib/replayCut.ts';

/** Slider over a transcript's events, with a tick at each prompt. Its keys work
 * from anywhere on the page but a text field or an open lightbox. */
export function ReplayScrubber({
  events,
  cut,
  onCut,
}: {
  events: Event[];
  cut: number;
  onCut: (n: number) => void;
}) {
  const max = events.length;
  const prompts = useMemo(() => promptCuts(events), [events]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input:not([type=range]), textarea, select, [contenteditable]')) return;
      if (document.querySelector('dialog[open]')) return;
      const next = cutForKey(e, cut, max, prompts);
      if (next === null) return;
      e.preventDefault();
      onCut(next);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [cut, max, prompts, onCut]);

  return (
    <div
      className="replay-scrubber"
      title="← → step · Shift+← → previous or next prompt · Home End"
    >
      <input
        type="range"
        min={0}
        max={max}
        value={cut}
        aria-label="events shown"
        onChange={(e) => onCut(e.currentTarget.valueAsNumber)}
      />
      <div className="replay-ticks" aria-hidden="true">
        {prompts.map((c) => (
          <span key={c} style={{ '--at': c / max } as CSSProperties} />
        ))}
      </div>
    </div>
  );
}
