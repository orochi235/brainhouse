import { describe, expect, it } from 'vitest';
import { parseLine } from './parser.js';

describe('parseLine', () => {
  it('user string content → single user_text', () => {
    const events = parseLine({
      type: 'user',
      uuid: 'u1',
      parentUuid: 'p0',
      sessionId: 's1',
      timestamp: '2026-04-27T17:12:39.512Z',
      message: { role: 'user', content: 'hello' },
    });
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e?.kind).toBe('user_text');
    expect(e?.payload).toEqual({ text: 'hello' });
    expect(e?.session_id).toBe('s1');
    expect(e?.uuid).toBe('u1');
  });

  it('assistant text block', () => {
    const events = parseLine({
      type: 'assistant',
      uuid: 'u2',
      sessionId: 's1',
      timestamp: 't',
      message: { role: 'assistant', content: [{ type: 'text', text: 'writing the doc now.' }] },
    });
    expect(events.map((e) => e.kind)).toEqual(['assistant_text']);
    expect(events[0]?.payload).toMatchObject({ text: 'writing the doc now.' });
  });

  it('assistant thinking + text + tool_use fans out into three events', () => {
    const events = parseLine({
      type: 'assistant',
      uuid: 'u3',
      sessionId: 's1',
      timestamp: 't',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'consider...', signature: 'x' },
          { type: 'text', text: 'ok' },
          { type: 'tool_use', id: 'toolu_abc', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    });
    expect(events.map((e) => e.kind)).toEqual(['thinking', 'assistant_text', 'tool_use']);
    expect(events[0]?.payload).toMatchObject({ text: 'consider...' });
    expect(events[2]?.payload).toEqual({
      tool_use_id: 'toolu_abc',
      name: 'Bash',
      input: { command: 'ls' },
    });
    expect(new Set(events.map((e) => e.uuid)).size).toBe(3);
  });

  it('tool_result inside a user message', () => {
    const events = parseLine({
      type: 'user',
      uuid: 'u4',
      sessionId: 's1',
      timestamp: 't',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_abc', content: 'total 0\n' }],
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('tool_result');
    expect(events[0]?.payload).toMatchObject({ tool_use_id: 'toolu_abc', is_error: false });
  });

  it('system local_command record', () => {
    const events = parseLine({
      type: 'system',
      uuid: 'u5',
      sessionId: 's1',
      timestamp: 't',
      subtype: 'local_command',
      content: '<command-name>/color</command-name>',
      level: 'info',
    });
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e?.kind).toBe('system');
    expect(e?.payload).toMatchObject({ subtype: 'local_command', level: 'info' });
  });

  it('metadata record without session uses fallback', () => {
    const events = parseLine(
      {
        type: 'file-history-snapshot',
        messageId: 'm1',
        snapshot: { trackedFileBackups: {} },
        isSnapshotUpdate: false,
      },
      { session_id: 's-fallback' },
    );
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e?.kind).toBe('meta');
    expect(e?.session_id).toBe('s-fallback');
    if (e?.kind === 'meta') {
      expect(e.payload.record_type).toBe('file-history-snapshot');
    }
  });

  it('subagent record carries its own agentId', () => {
    const events = parseLine({
      type: 'user',
      isSidechain: true,
      agentId: 'agent-abc',
      uuid: 'u6',
      sessionId: 'parent-session',
      timestamp: 't',
      message: { role: 'user', content: 'go find X' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.agent_id).toBe('agent-abc');
    expect(events[0]?.session_id).toBe('parent-session');
    expect(events[0]?.kind).toBe('user_text');
  });

  it('agent_id fallback when record omits it', () => {
    const events = parseLine(
      {
        type: 'assistant',
        uuid: 'u7',
        sessionId: 's1',
        timestamp: 't',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      },
      { agent_id: 'agent-fallback' },
    );
    expect(events[0]?.agent_id).toBe('agent-fallback');
  });

  it('unknown block type becomes a meta event', () => {
    const events = parseLine({
      type: 'assistant',
      uuid: 'u8',
      sessionId: 's1',
      timestamp: 't',
      message: { role: 'assistant', content: [{ type: 'future_block_type', foo: 'bar' }] },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('meta');
    if (events[0]?.kind === 'meta') {
      expect(events[0].payload.block_type).toBe('future_block_type');
    }
  });

  it('session metadata records pass through as meta', () => {
    const events = parseLine({
      type: 'pr-link',
      sessionId: 's1',
      prNumber: 107,
      prUrl: 'https://example/pr/107',
      timestamp: 't',
    });
    expect(events[0]?.kind).toBe('meta');
    if (events[0]?.kind === 'meta') {
      expect(events[0].payload.record_type).toBe('pr-link');
      const raw = events[0].payload.raw as Record<string, unknown>;
      expect(raw.prNumber).toBe(107);
    }
  });

  it('uuid-less meta records get content-derived synthetic uuids', () => {
    // Two custom-title records with the same payload collapse to the same
    // uuid (so SessionStore's dedupe drops the repeat); a different title
    // gets a different uuid (so the change actually flows through).
    const a = parseLine({ type: 'custom-title', customTitle: 'one', sessionId: 's1' });
    const b = parseLine({ type: 'custom-title', customTitle: 'one', sessionId: 's1' });
    const c = parseLine({ type: 'custom-title', customTitle: 'two', sessionId: 's1' });
    expect(a[0]?.uuid).toBe(b[0]?.uuid);
    expect(a[0]?.uuid).not.toBe(c[0]?.uuid);
    // Different record types with no uuid don't collide either.
    const d = parseLine({ type: 'last-prompt', lastPrompt: 'one', sessionId: 's1' });
    expect(a[0]?.uuid).not.toBe(d[0]?.uuid);
    // Synthesized uuids are namespaced so they're identifiable.
    expect(a[0]?.uuid.startsWith('synth:custom-title:')).toBe(true);
  });

  it('non-list / non-string content yields no events', () => {
    const events = parseLine({
      type: 'user',
      uuid: 'u9',
      sessionId: 's1',
      timestamp: 't',
      message: { role: 'user', content: null },
    });
    expect(events).toEqual([]);
  });

  describe('resource_usage', () => {
    it('assistant message with usage emits a sibling resource_usage event', () => {
      const events = parseLine({
        type: 'assistant',
        uuid: 'u10',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-7',
          content: [{ type: 'text', text: 'response' }],
          usage: {
            input_tokens: 1500,
            output_tokens: 280,
            cache_creation_input_tokens: 200,
            cache_read_input_tokens: 4400,
          },
        },
      });
      const usage = events.find((e) => e.kind === 'resource_usage');
      expect(usage).toBeDefined();
      if (usage?.kind !== 'resource_usage') throw new Error('expected resource_usage');
      expect(usage.payload.model).toBe('claude-opus-4-7');
      expect(usage.payload.input_tokens).toBe(1500);
      expect(usage.payload.output_tokens).toBe(280);
      expect(usage.payload.cache_creation_input_tokens).toBe(200);
      expect(usage.payload.cache_read_input_tokens).toBe(4400);
      expect(usage.uuid).toBe('u10:usage');
    });

    it.each([
      ['splits off', { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 150 }, 150],
      ['caps at the total', { ephemeral_1h_input_tokens: 999 }, 200],
      ['reads as zero without a split', undefined, 0],
    ])('hour-long cache writes: %s', (_name, cache_creation, expected) => {
      const events = parseLine({
        type: 'assistant',
        uuid: 'u10',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'assistant',
          content: [],
          usage: { output_tokens: 1, cache_creation_input_tokens: 200, cache_creation },
        },
      });
      const usage = events.find((e) => e.kind === 'resource_usage');
      if (usage?.kind !== 'resource_usage') throw new Error('expected resource_usage');
      expect(usage.payload.cache_creation_input_tokens).toBe(200);
      expect(usage.payload.cache_creation_1h_input_tokens).toBe(expected);
    });

    it('user message ignores any usage block (only assistants report it)', () => {
      const events = parseLine({
        type: 'user',
        uuid: 'u11',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'user',
          content: 'hi',
          usage: { input_tokens: 9999, output_tokens: 9999 },
        },
      });
      expect(events.map((e) => e.kind)).toEqual(['user_text']);
    });

    it('all-zero usage is dropped (nothing to report)', () => {
      const events = parseLine({
        type: 'assistant',
        uuid: 'u12',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      expect(events.some((e) => e.kind === 'resource_usage')).toBe(false);
    });

    it('handles string content shape too', () => {
      const events = parseLine({
        type: 'assistant',
        uuid: 'u13',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'assistant',
          content: 'plain string response',
          usage: { input_tokens: 5, output_tokens: 10 },
        },
      });
      expect(events.map((e) => e.kind)).toEqual(['assistant_text', 'resource_usage']);
    });
  });

  describe('tags', () => {
    const lineWith = (over: Record<string, unknown>) =>
      parseLine({
        sessionId: 's1',
        uuid: 'u',
        timestamp: 't',
        ...over,
      });

    it('tags a plain user_text as dialogue', () => {
      const [e] = lineWith({
        type: 'user',
        message: { role: 'user', content: 'hello' },
      });
      expect(e?.tags).toEqual(['dialogue']);
    });

    it('tags an assistant_text as dialogue (and excludes thinking)', () => {
      const events = lineWith({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'reply' },
            { type: 'thinking', thinking: 'wondering' },
          ],
        },
      });
      const byKind = Object.fromEntries(events.map((e) => [e.kind, e.tags]));
      expect(byKind.assistant_text).toEqual(['dialogue']);
      expect(byKind.thinking).toEqual(['thinking']);
    });

    it('tags slash-command artifact user_texts as artifact + slash_command, not dialogue', () => {
      const [e] = lineWith({
        type: 'user',
        message: {
          role: 'user',
          content: '<command-name>/clear</command-name>',
        },
      });
      expect(e?.tags).toContain('artifact');
      expect(e?.tags).toContain('slash_command');
      expect(e?.tags).not.toContain('dialogue');
    });

    it('tags other slash-command scaffolding artifacts but not slash_command', () => {
      const [caveat] = lineWith({
        type: 'user',
        message: {
          role: 'user',
          content: '<local-command-caveat>x</local-command-caveat>',
        },
      });
      expect(caveat?.tags).toContain('artifact');
      expect(caveat?.tags).not.toContain('slash_command');
      expect(caveat?.tags).not.toContain('dialogue');
    });

    it('tags is_meta user_texts as meta (not dialogue)', () => {
      const [e] = lineWith({
        type: 'user',
        isMeta: true,
        message: { role: 'user', content: 'skill prelude' },
      });
      expect(e?.tags).toContain('meta');
      expect(e?.tags).not.toContain('dialogue');
    });

    it('tool_use and tool_result get the tool tag (not dialogue)', () => {
      const events = lineWith({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
        },
      });
      const tu = events.find((e) => e.kind === 'tool_use');
      expect(tu?.tags).toEqual(['tool']);
    });

    it('isSidechain on the raw record produces a sidechain tag on every event', () => {
      const events = lineWith({
        type: 'user',
        isSidechain: true,
        agentId: 'sub-a',
        message: { role: 'user', content: 'go find X' },
      });
      expect(events[0]?.tags).toContain('sidechain');
      expect(events[0]?.tags).toContain('dialogue');
    });

    it('resource_usage events are tagged with usage', () => {
      const events = lineWith({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
          usage: {
            input_tokens: 5,
            output_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      const usage = events.find((e) => e.kind === 'resource_usage');
      expect(usage?.tags).toEqual(['usage']);
    });

    it('system events are tagged with system', () => {
      const [e] = lineWith({ type: 'system', content: 'note' });
      expect(e?.tags).toEqual(['system']);
    });

    it('fallback meta records are tagged with meta', () => {
      const [e] = lineWith({ type: 'permission-mode', mode: 'bypass' });
      expect(e?.tags).toEqual(['meta']);
    });
  });

  describe('image blocks', () => {
    // "AAAA" decodes to 3 bytes; the trailing "==" in the padded form marks
    // a 1-byte tail.
    const PNG = { type: 'base64', media_type: 'image/png', data: 'AAAAAA==' };

    const pastedImage = (extra: Record<string, unknown> = {}) => ({
      type: 'user',
      uuid: 'ui',
      sessionId: 's1',
      timestamp: 't',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'look at this [Image #1]' },
          { type: 'image', source: PNG },
        ],
      },
      ...extra,
    });

    it('becomes its own image event carrying an unstashed ref', () => {
      const events = parseLine(pastedImage());
      expect(events.map((e) => e.kind)).toEqual(['user_text', 'image']);
      const img = events[1];
      if (img?.kind !== 'image') throw new Error('expected an image event');
      expect(img.payload.ref).toEqual({
        type: 'brainhouse-image',
        media_type: 'image/png',
        bytes: 4,
        data: 'AAAAAA==',
      });
      expect(img.tags).toEqual(['dialogue']);
    });

    it('paste_id comes from imagePasteIds when the record declares them', () => {
      const events = parseLine(pastedImage({ imagePasteIds: [7] }));
      const img = events[1];
      if (img?.kind !== 'image') throw new Error('expected an image event');
      expect(img.payload.paste_id).toBe(7);
    });

    it('paste_id falls back to 1-based block order', () => {
      const events = parseLine({
        type: 'user',
        uuid: 'ui2',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'user',
          content: [
            { type: 'image', source: PNG },
            { type: 'image', source: PNG },
          ],
        },
      });
      const ids = events.map((e) => (e.kind === 'image' ? e.payload.paste_id : null));
      expect(ids).toEqual([1, 2]);
    });

    it('images nested in a tool_result are dereferenced in place', () => {
      const events = parseLine({
        type: 'user',
        uuid: 'ui3',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [
                { type: 'text', text: 'screenshot taken' },
                { type: 'image', source: PNG },
              ],
            },
          ],
        },
      });
      const [e] = events;
      if (e?.kind !== 'tool_result') throw new Error('expected a tool_result event');
      expect(e.payload.content).toEqual([
        { type: 'text', text: 'screenshot taken' },
        {
          type: 'image',
          source: { type: 'brainhouse-image', media_type: 'image/png', bytes: 4, data: 'AAAAAA==' },
        },
      ]);
    });

    it('a text-only tool_result keeps its content identity', () => {
      const content = [{ type: 'text', text: 'ok' }];
      const events = parseLine({
        type: 'user',
        uuid: 'ui4',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content }],
        },
      });
      const [e] = events;
      if (e?.kind !== 'tool_result') throw new Error('expected a tool_result event');
      expect(e.payload.content).toBe(content);
    });

    it('a non-base64 image block falls through to meta', () => {
      const events = parseLine({
        type: 'user',
        uuid: 'ui5',
        sessionId: 's1',
        timestamp: 't',
        message: {
          role: 'user',
          content: [{ type: 'image', source: { type: 'url', url: 'https://example/x.png' } }],
        },
      });
      expect(events[0]?.kind).toBe('meta');
    });
  });
});
