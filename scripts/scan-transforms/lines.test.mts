import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLines } from './lines.mts';

describe('readLines', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scan-lines-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const file = (name: string, text: string) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };

  it('yields the same lines whatever size the chunks are', () => {
    const texts = [
      '{"a":"né 日本 🦡"}\n\n  \n{"b":2}\n',
      '{"c":3}\n{"no":"newline at the end"}',
      '',
    ];
    const files = texts.map((t, i) => file(`${i}.jsonl`, t));
    const whole = texts.flatMap((t) => t.split('\n').filter((l) => l.trim().length > 0));
    expect(whole).toHaveLength(4);
    for (const size of [1, 2, 3, 7, 1 << 20]) {
      expect([...readLines(files, () => {}, size)]).toEqual(whole);
    }
  });

  it('reports an unreadable file and goes on to the next', () => {
    const missing = join(dir, 'gone.jsonl');
    const bad: string[] = [];
    const got = [...readLines([missing, file('ok.jsonl', '{}\n')], (f) => bad.push(f))];
    expect(got).toEqual(['{}']);
    expect(bad).toEqual([missing]);
  });
});
