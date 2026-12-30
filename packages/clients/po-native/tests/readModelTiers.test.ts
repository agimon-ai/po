import { describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => vi.fn());
vi.mock('../src/services/apiTransport', () => ({
  hostApiTransport: transport,
  settingsTransportForHost: () => transport,
}));

import { readModelTiers } from '../src/services/settingsApi';

const reply = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as unknown as Response;

describe('readModelTiers', () => {
  it('reads every tier from the same route the web Model tiers page uses', async () => {
    transport.mockResolvedValueOnce(
      reply(200, {
        tiers: {
          fast: { models: ['vertex-gemini/gemini-helium:off'], thinking: 'off' },
          standard: { models: ['vertex-gemini/gemini-helium'], thinking: 'medium' },
        },
      }),
    );
    const result = await readModelTiers();
    expect(transport).toHaveBeenCalledWith('/api/plugins/po/model-tiers', undefined);
    expect(result).toEqual({
      tiers: {
        fast: { models: ['vertex-gemini/gemini-helium:off'], thinking: 'off' },
        standard: { models: ['vertex-gemini/gemini-helium'], thinking: 'medium' },
        strong: { models: [] },
      },
    });
  });

  it('turns a malformed body or a failed answer into an error', async () => {
    transport.mockResolvedValueOnce(reply(200, { tiers: { fast: { models: [1] } } }));
    expect(await readModelTiers()).toHaveProperty('error');
    transport.mockResolvedValueOnce(reply(500, { error: 'boom' }));
    expect(await readModelTiers()).toEqual({ error: 'boom', status: 500 });
  });
});
