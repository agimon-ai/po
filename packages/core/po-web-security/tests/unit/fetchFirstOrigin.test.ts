import { describe, expect, it } from 'vitest';

import { fetchFirstOrigin, hostOrigins } from '../../src/services/federationVerifier';

describe('fetchFirstOrigin', () => {
  it('keeps https endpoints in roster order', () => {
    expect(hostOrigins(['http://a.example', 'https://b.ts.net', 'https://c.example'])).toEqual([
      'https://b.ts.net',
      'https://c.example',
    ]);
  });

  it('moves on only after a network failure', async () => {
    const tried: string[] = [];
    const response = await fetchFirstOrigin(['https://down', 'https://refuses', 'https://never'], async (origin) => {
      tried.push(origin);
      if (origin === 'https://down') throw new TypeError('fetch failed');
      return new Response(null, { status: 401 });
    });
    expect(response.status).toBe(401);
    expect(tried).toEqual(['https://down', 'https://refuses']);
  });

  it('rethrows the last failure when every origin is unreachable', async () => {
    await expect(fetchFirstOrigin([], async () => new Response())).rejects.toThrow('no https endpoint');
    await expect(
      fetchFirstOrigin(['https://a', 'https://b'], async (origin) => {
        throw new Error(origin);
      }),
    ).rejects.toThrow('https://b');
  });
});
