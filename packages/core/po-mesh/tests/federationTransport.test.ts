import { expect, it, vi } from 'vitest';

import { createFederationTransport } from '../src/exports';

it('dispatches once by current network membership and never retries an uncertain write', async () => {
  const response = new Response('ok');
  const local = vi.fn(async () => response);
  const direct = vi.fn(async () => response);
  const relay = vi.fn(async () => {
    throw new Error('uncertain');
  });
  const transport = createFederationTransport({
    hostId: 'here',
    networkId: 'n',
    local,
    direct,
    relay,
    route: (id) => (id === 'public' ? 'direct' : id === 'private' ? 'relay' : undefined),
  });
  const request = { method: 'POST', url: 'https://po.local/api/network/fire', headers: [], body: '{}' };
  const controller = new AbortController();
  const send = (hostId: string, networkId = 'n') =>
    transport.request({ hostId, networkId }, request, controller.signal);
  expect(await send('here')).toBe(response);
  expect(await send('public')).toBe(response);
  await expect(send('private')).rejects.toThrow('uncertain');
  await expect(send('unknown')).rejects.toThrow('unavailable');
  await expect(send('here', 'other')).rejects.toThrow('Invalid');
  controller.abort();
  await expect(send('public')).rejects.toMatchObject({ name: 'AbortError' });
  expect(local).toHaveBeenCalledExactlyOnceWith(request, controller.signal);
  expect(direct).toHaveBeenCalledExactlyOnceWith('public', request, controller.signal);
  expect(relay).toHaveBeenCalledExactlyOnceWith('private', request, controller.signal);
});
