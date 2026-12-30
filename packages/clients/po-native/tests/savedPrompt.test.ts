import { expect, it, vi } from 'vitest';

import { submitSavedNativePrompt } from '../src/services/sessionRuntime/savedPrompt';

vi.mock('expo-secure-store', () => {
  const items = new Map<string, string>();
  return {
    getItemAsync: (key: string) => items.get(key),
    setItemAsync: (key: string, value: string) => items.set(key, value),
    deleteItemAsync: (key: string) => items.delete(key),
  };
});

it.each(['lost', 'reload', 'retry', 'ack'])(
  'claims a saved submit and reconciles %s without automatic replay',
  async (scenario) => {
    const accepted = () => Response.json({ ok: true, receiptId: 'receipt' });
    const request = vi.fn(async (_path: string, _init?: RequestInit) => accepted());
    if (scenario !== 'ack') request.mockRejectedValueOnce(new Error('lost'));
    if (scenario === 'reload') request.mockRejectedValueOnce(new Error('offline'));
    if (scenario === 'retry')
      request
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const send = (live?: () => Promise<boolean>) =>
      submitSavedNativePrompt(
        { request, key: 'host', workspaceId: 'w' },
        scenario,
        's',
        { message: 'hello', images: [] },
        () => true,
        live,
      );
    const first = send();
    expect(await send()).toBe(false);
    const retry = scenario === 'retry' || scenario === 'reload';
    expect(await first).toBe(!retry);
    expect(request).toHaveBeenCalledTimes(scenario === 'ack' ? 1 : 2);
    const body = request.mock.calls[0]![1]!.body as string;
    expect(request.mock.calls[0]![0]).toBe('/api/workspaces/w/sessions/s/submit');
    if (scenario !== 'ack')
      expect(request.mock.calls[1]).toEqual([
        '/api/workspaces/w/sessions/s/receipts/' + encodeURIComponent(JSON.parse(body).clientRequestId),
        expect.objectContaining({ method: 'GET' }),
      ]);
    if (retry) {
      const live = vi.fn(async () => false);
      expect(await send(live)).toBe(true);
      expect(live).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(scenario === 'retry' ? 4 : 3);
      if (scenario === 'retry') expect(request.mock.calls[3]![1]!.body).toBe(body);
    }
  },
);

it('does not reconcile under a replacement owner', async () => {
  let current = true;
  const request = vi.fn(async () => {
    current = false;
    throw new Error('lost');
  });
  expect(
    await submitSavedNativePrompt(
      { request, key: 'host', workspaceId: 'w' },
      'revoked',
      's',
      { message: 'hello', images: [] },
      () => current,
    ),
  ).toBe(false);
  expect(request).toHaveBeenCalledOnce();
});
