import { describe, expect, it } from 'vitest';

import {
  buildDelegationResultMessages,
  buildSessionContextMessages,
  formatBoundedFinalResult,
  parseRealtimeEvent,
  readbackIdentity,
  truncateHeadTailUtf8,
} from '../src/services/realtimeProtocol';

describe('V3 realtime event parsing', () => {
  it('parses ready, transcript delta and completed turn events', () => {
    expect(parseRealtimeEvent('{"type":"session.started","session":{"id":"session-1"}}')).toEqual({ type: 'ready' });
    expect(
      parseRealtimeEvent(
        '{"type":"input_transcript.added","item":{"id":"input-1","type":"input_transcript","text":"hello"}}',
      ),
    ).toEqual({ type: 'transcript', role: 'user', text: 'hello', complete: false, itemId: 'input-1' });
    expect(
      parseRealtimeEvent(
        '{"type":"output_transcript.added","item":{"id":"output-1","type":"output_transcript","text":"hi"}}',
      ),
    ).toEqual({ type: 'transcript', role: 'assistant', text: 'hi', complete: false, itemId: 'output-1' });
    expect(
      parseRealtimeEvent('{"type":"turn.done","turn":{"id":"turn-1","role":"assistant","transcript":"done"}}'),
    ).toEqual({ type: 'transcript', role: 'assistant', text: 'done', complete: true, turnId: 'turn-1' });
  });

  it('turns a client delegation into request text without inventing tool dispatch', () => {
    expect(
      parseRealtimeEvent(
        JSON.stringify({
          type: 'delegation.created',
          item: {
            id: 'delegation-1',
            type: 'delegation',
            target: 'client',
            content: [
              { type: 'input_text', text: 'check ' },
              { type: 'audio', audio: 'ignored' },
              { type: 'input_text', text: 'the tests' },
            ],
          },
        }),
      ),
    ).toEqual({ type: 'request', requestId: 'delegation-1', text: 'check the tests' });
    expect(
      parseRealtimeEvent(
        '{"type":"delegation.created","item":{"id":"x","type":"delegation","target":"server","content":[]}}',
      ),
    ).toBeUndefined();
  });

  it('sanitizes errors and ignores unsupported, malformed and oversized events', () => {
    expect(parseRealtimeEvent('{"type":"error","error":{"code":"rate_limit"},"message":"secret detail"}')).toEqual({
      type: 'error',
      code: 'rate_limit',
    });
    expect(parseRealtimeEvent('{"type":"error","message":"credential detail"}')).toEqual({
      type: 'error',
      code: 'realtime_error',
    });
    expect(parseRealtimeEvent('{')).toBeUndefined();
    expect(parseRealtimeEvent('{"type":"output_audio.delta","audio":"AAE="}')).toBeUndefined();
    expect(parseRealtimeEvent(JSON.stringify({ type: 'turn.done', padding: 'x'.repeat(65_536) }))).toBeUndefined();
  });

  it('rejects structurally invalid bounded events and unsafe error codes', () => {
    const invalid = [
      'null',
      '{}',
      '{"type":"session.updated","session":{}}',
      '{"type":"input_transcript.added","item":{"text":4}}',
      '{"type":"turn.done","turn":{"role":"system","transcript":"no"}}',
      '{"type":"delegation.created","item":{"id":"x","type":"delegation","target":"client"}}',
      '{"type":"delegation.created","item":{"id":"x","type":"delegation","target":"client","content":[{"type":"input_text","text":4}]}}',
    ];
    expect(invalid.map(parseRealtimeEvent)).toEqual(invalid.map(() => undefined));
    expect(parseRealtimeEvent('{"type":"error","code":"unsafe code"}')).toEqual({
      type: 'error',
      code: 'realtime_error',
    });
    expect(parseRealtimeEvent('{"type":"error","code":"top_level"}')).toEqual({ type: 'error', code: 'top_level' });
  });
});

describe('V3 realtime control serialization', () => {
  it('builds correlated delegation result and session context appends', () => {
    expect(
      buildDelegationResultMessages('delegation-1', 'finished', 'commentary').map((value) => JSON.parse(value)),
    ).toEqual([
      {
        type: 'delegation.context.append',
        delegation_item_id: 'delegation-1',
        channel: 'commentary',
        content: [{ type: 'input_text', text: 'finished' }],
      },
    ]);
    expect(buildSessionContextMessages('context').map((value) => JSON.parse(value))).toEqual([
      { type: 'session.context.append', content: [{ type: 'input_text', text: 'context' }] },
    ]);
  });

  it('chunks context at 500 UTF-8 bytes without splitting characters', () => {
    const messages = buildDelegationResultMessages('delegation-1', `${'a'.repeat(499)}😀tail`);
    const parsed = messages.map((message) => JSON.parse(message) as { content: Array<{ text: string }> });
    const chunks = parsed.map((message) => message.content[0]?.text ?? '');
    expect(chunks.join('')).toBe(`${'a'.repeat(499)}😀tail`);
    expect(chunks).toEqual(['a'.repeat(499), '😀tail']);
    expect(chunks.every((chunk) => new TextEncoder().encode(chunk).byteLength <= 500)).toBe(true);
  });

  it('rejects over-limit identifiers and text', () => {
    expect(() => buildDelegationResultMessages('x'.repeat(257), 'result')).toThrow('configured limit');
    expect(() => buildSessionContextMessages('x'.repeat(8_193))).toThrow('configured limit');
  });

  it('supports empty context while rejecting empty correlation IDs', () => {
    expect(buildSessionContextMessages('', 'speakable').map((value) => JSON.parse(value))).toEqual([
      {
        type: 'session.context.append',
        channel: 'speakable',
        content: [{ type: 'input_text', text: '' }],
      },
    ]);
    expect(() => buildDelegationResultMessages('', 'result')).toThrow('configured limit');
  });
});

describe('approval readback envelopes', () => {
  const identity = { activationId: 'call', approvalId: 'approval', revision: 1, readbackCorrelationId: 'nonce' };
  const readback = { kind: 'approval_readback', ...identity, text: 'Run tests?' };
  it('admits only a single dedicated envelope and leaves announcements unrelated', () => {
    const announcement = JSON.stringify({ type: 'po.announce', text: readback.text });
    expect(readbackIdentity([announcement])).toBeUndefined();
    expect(readbackIdentity([JSON.stringify(readback)])).toEqual(identity);
    expect(readbackIdentity([announcement, JSON.stringify(readback)])).toBe(false);
    for (const invalid of [
      { revision: 0 },
      { revision: 1.5 },
      { text: ' ' },
      { approvalId: 'x'.repeat(257) },
      { batch: true },
    ]) {
      expect(readbackIdentity([JSON.stringify({ ...readback, ...invalid })])).toBe(false);
    }
  });
  it('never parses a receipt through the ordinary provider event path', () => {
    expect(
      parseRealtimeEvent(
        JSON.stringify({
          ...identity,
          type: 'approval_readback.completed',
          suppressOutput: false,
          uninterrupted: true,
        }),
      ),
    ).toBeUndefined();
  });
});

describe('head+tail UTF-8-safe truncation', () => {
  it('extracts wire turnId correlation on delegation.created and turn.done', () => {
    expect(
      parseRealtimeEvent(
        JSON.stringify({
          type: 'delegation.created',
          turn_id: 'turn-9',
          item: { id: 'del-9', type: 'delegation', target: 'client', content: [{ type: 'input_text', text: 'run' }] },
        }),
      ),
    ).toEqual({ type: 'request', requestId: 'del-9', text: 'run', turnId: 'turn-9' });
    expect(
      parseRealtimeEvent(
        JSON.stringify({
          type: 'turn.done',
          turn: { id: 'turn-9', item_id: 'item-9', role: 'user', transcript: 'please run it' },
        }),
      ),
    ).toEqual({
      type: 'transcript',
      role: 'user',
      text: 'please run it',
      complete: true,
      turnId: 'turn-9',
      itemId: 'item-9',
    });
  });

  it('preserves head and tail without splitting surrogate pairs', () => {
    const input = `HEAD-😀-${'x'.repeat(200)}-😀-TAIL`;
    const result = truncateHeadTailUtf8(input, 90);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(90);
    expect(result.text.startsWith('HEAD-😀-')).toBe(true);
    expect(result.text.endsWith('-😀-TAIL')).toBe(true);
  });

  it('formats oversized backend final responses within the configured limit with head and tail preserved', () => {
    const input = `START_SENTINEL ${'a'.repeat(9_000)} END_SENTINEL`;
    const formatted = formatBoundedFinalResult(input, 8_192);
    expect(formatted.truncated).toBe(true);
    expect(formatted.text.length).toBeLessThanOrEqual(8_192);
    expect(formatted.text).toContain('START_SENTINEL');
    expect(formatted.text).toContain('END_SENTINEL');
    expect(formatted.text).toContain('middle omitted');
  });
});
