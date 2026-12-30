import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { describe, expect, it } from 'vitest';

import { boundOutput, OutputBuffer, sanitizeOutput, utf8ByteLength } from '../src/services/output';
import { Watch } from '../src/services/watch';

describe('po-agent vendored watch & output', () => {
  it('counts UTF-8 bytes including surrogate pairs and lone surrogates', () => {
    const encoder = new TextEncoder();
    for (const text of ['', 'ascii\r\n', 'prefixé中😀!', '\ud800x\udc00', '\ud800']) {
      expect(utf8ByteLength(text)).toBe(encoder.encode(text).byteLength);
    }
  });

  it('bounds and buffers shell output', () => {
    expect(sanitizeOutput('a\rb\n')).toBe('ab\n');
    const bounded = boundOutput('line1\nline2\nline3\n', { maxBytes: 1024, maxLines: 2, retain: 'tail' });
    expect(bounded.text).toContain('line3');
    const buf = new OutputBuffer({ maxBytes: 16, maxLines: 2, retain: 'tail' });
    buf.push('hello\nworld\nagain\n');
    expect(buf.snapshot().text).toContain('again');
  });

  it('delivers updated revisions through Watch', async () => {
    const received: Array<{ count: number }> = [];
    let detached = false;
    const watch = new Watch<{ count: number }>(
      { count: 0 },
      () => {
        detached = true;
      },
      (err) => {
        throw err;
      },
    );
    watch.start(async (call) => {
      if (call.kind === 'value') received.push(call.value);
    });
    watch.advance(
      { kind: 'value', value: { count: 1 }, ops: [['s', ['count'], 1]], retired: false },
      BACKGROUND_CONTEXT,
    );
    watch.endAfterDelivery();
    const end = await watch.closed;
    expect(end.kind).toBe('ended');
    expect(detached).toBe(true);
    expect(received).toEqual([{ count: 1 }]);
  });
});
