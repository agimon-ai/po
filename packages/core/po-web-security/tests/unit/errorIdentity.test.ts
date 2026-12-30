import { describe, expect, it } from 'vitest';

import { OutboundRefusedError } from '../../src/exports/outboundHost';

describe('@agimon-ai/po-web-security error identity', () => {
  it('preserves OutboundRefusedError identity, message, and JSON shape', () => {
    const err = new OutboundRefusedError({ message: 'Redirects are refused.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(OutboundRefusedError);
    expect(err._tag).toBe('OutboundRefusedError');
    expect(err.name).toBe('OutboundRefusedError');
    expect(err.message).toBe('Redirects are refused.');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'OutboundRefusedError',
      message: 'Redirects are refused.',
    });
  });
});
