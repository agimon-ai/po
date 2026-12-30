import { afterEach, expect, it, vi } from 'vitest';

import { changeRelayGrant, readRelayGrant } from '../../src/extensions/(frontend)/_lib/relayGrant';

const scope = {
  workspaces: [{ workspaceId: 'launch', sessionIds: ['one'] }],
  view: true,
  send: false,
  start: false,
  reviewApprovals: false,
};
const grant = {
  link: 'mac',
  grantEpoch: '1',
  scope,
  enabled: true,
  reviewRequired: false,
  devices: [{ deviceAdmissionId: 'first' }, { deviceAdmissionId: 'second' }],
};
const confirm = { action: 'confirm', link: 'mac', grantEpoch: '1', scope } as const;
const route = '/api/remote/relay/grant';
afterEach(() => vi.unstubAllGlobals());
function answers(...responses: Response[]) {
  const fetch = vi.fn(async () => responses.shift());
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
it('does not interpret unavailable or malformed state as stopped', async () => {
  answers(Response.json({ ...grant, scope: { ...scope, start: 'false' } }), Response.json({}, { status: 503 }));
  expect(await readRelayGrant()).toBeUndefined();
  expect(await readRelayGrant()).toBeUndefined();
});
it.each([
  { ...grant, link: 'other' },
  { ...grant, grantEpoch: '2' },
])('never rebases a reviewed draft onto a changed host or epoch', async (current) => {
  const fetch = answers(Response.json(current));
  expect(await changeRelayGrant(confirm)).toEqual({ status: 'stale' });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('posts the reviewed snapshot and respects a racing conflict', async () => {
  const fetch = answers(Response.json(grant), new Response(null, { status: 409 }));
  expect(await changeRelayGrant(confirm)).toEqual({ status: 'stale' });
  for (const call of fetch.mock.calls as unknown as [string, RequestInit][])
    expect(new Headers(call[1].headers).get('x-po-csrf')).toBe('1');
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    route,
    expect.objectContaining({ method: 'POST', body: JSON.stringify(confirm) }),
  );
});
it('disconnects only the specified admission', async () => {
  const remaining = { ...grant, devices: grant.devices.slice(1) };
  const fetch = answers(Response.json({ ok: true }), Response.json(remaining));
  const change = { action: 'disconnect', deviceAdmissionId: 'first' } as const;
  expect(await changeRelayGrant(change)).toEqual({ status: 'confirmed', grant: remaining });
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    route,
    expect.objectContaining({ method: 'POST', body: JSON.stringify(change) }),
  );
});
it('requires acknowledgement and a stopped host, never retries a lost stop', async () => {
  const stopped = { ...grant, enabled: false, devices: [] };
  const fetch = answers(
    Response.json({ ok: true }),
    Response.json(grant),
    Response.json({ ok: true }),
    Response.json(stopped),
  );
  const stop = { action: 'stop' } as const;
  expect(await changeRelayGrant(stop)).toEqual({ status: 'uncertain' });
  expect(await changeRelayGrant(stop)).toEqual({ status: 'confirmed', grant: stopped });
  fetch.mockRejectedValueOnce(new Error('offline'));
  expect(await changeRelayGrant(stop)).toEqual({ status: 'uncertain' });
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(fetch).toHaveBeenLastCalledWith(route, expect.objectContaining({ method: 'POST', body: '{"action":"stop"}' }));
});
it('only confirms the exact reviewed scope after the epoch advances', async () => {
  const next = { ...grant, grantEpoch: '2' };
  answers(
    Response.json(grant),
    Response.json({ ok: true }),
    Response.json(next),
    Response.json(grant),
    Response.json({ ok: true }),
    Response.json({ ...next, scope: { ...scope, start: true } }),
  );
  expect(await changeRelayGrant(confirm)).toEqual({ status: 'confirmed', grant: next });
  expect(await changeRelayGrant(confirm)).toEqual({ status: 'uncertain' });
});
it('reads host identity and rejects ambiguous selection data', async () => {
  const workspace = { workspaceId: 'launch', name: 'Launch', sessions: [{ sessionId: '1', title: 'Session' }] };
  const review = { account: 'subject', team: 'org', computer: 'host', workspaces: [workspace] };
  answers(
    Response.json({ ...grant, review }),
    Response.json({ ...grant, review: { ...review, workspaces: [workspace, workspace] } }),
  );
  expect((await readRelayGrant())?.review).toEqual(review);
  expect(await readRelayGrant()).toBeUndefined();
});
