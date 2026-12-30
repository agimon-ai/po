import { describe, expect, it, vi } from 'vitest';

import { resolveNativeSpaceHostId, resolveNativeSpaceTransport } from '../src/app/spaceTransport';

const HOST_A_ID = '11111111-1111-4111-8111-111111111111';
const HOST_B_ID = '22222222-2222-4222-8222-222222222222';
const HOST_A = { host: { id: HOST_A_ID, name: 'Studio Mac' } };
const HOST_B = { host: { id: HOST_B_ID, name: 'Office Mac' } };

describe('native spaceTransport resolution', () => {
  it('binds a qualified route strictly to host B without touching host A', async () => {
    const calls: Array<{ hostId: string; input: string }> = [];
    const transportForHost = vi.fn((hostId: string) => async (input: string) => {
      calls.push({ hostId, input });
      return new Response(JSON.stringify({ hostId }), { status: 200 });
    });

    const hostId = resolveNativeSpaceHostId({
      pageId: `${HOST_B_ID}/space`,
      pluginId: `${HOST_B_ID}/@agimon-ai/po-space`,
      hostStates: [HOST_A, HOST_B],
      activeHostId: HOST_A_ID,
    });
    expect(hostId).toBe(HOST_B_ID);

    const binding = resolveNativeSpaceTransport({
      hostId,
      hostStates: [HOST_A, HOST_B],
      transportForHost,
      hostDisplayName: (host) => host.name,
    });
    expect(binding?.hostId).toBe(HOST_B_ID);
    expect(binding?.hostLabel).toBe('Office Mac');

    await binding?.request('/api/space/spaces/personal/tree');
    expect(calls).toEqual([{ hostId: HOST_B_ID, input: '/api/space/spaces/personal/tree' }]);
  });

  it('falls back to active host for an unqualified space route', () => {
    const hostId = resolveNativeSpaceHostId({
      pageId: 'space',
      pluginId: '@agimon-ai/po-space',
      hostStates: [HOST_A, HOST_B],
      activeHostId: HOST_B_ID,
    });
    expect(hostId).toBe(HOST_B_ID);

    const soleHostId = resolveNativeSpaceHostId({
      pageId: 'space',
      hostStates: [HOST_A],
    });
    expect(soleHostId).toBe(HOST_A_ID);
  });

  it('fails closed with zero requests to host A when qualified host B is unpaired', () => {
    const transportForHost = vi.fn(() => vi.fn());

    const hostId = resolveNativeSpaceHostId({
      pageId: `${HOST_B_ID}/space`,
      hostStates: [HOST_A],
      activeHostId: HOST_A_ID,
    });
    expect(hostId).toBe(HOST_B_ID);

    const binding = resolveNativeSpaceTransport({
      hostId,
      hostStates: [HOST_A],
      transportForHost,
      hostDisplayName: (host) => host.name,
    });
    expect(binding).toBeUndefined();
    expect(transportForHost).not.toHaveBeenCalled();
  });
});
