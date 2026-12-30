import { expect, it, vi } from 'vitest';

import { manageAccountRelay } from '../../src/builders/server/accountRelayManagement';
import { createPrivateRelayGrant } from '../../src/builders/server/privateRelayGrant';

const link = 'a'.repeat(64);
const scope = {
  view: true,
  send: false,
  start: false,
  reviewApprovals: false,
  workspaces: [{ workspaceId: 'w', sessionIds: ['s'] }],
};
const confirm = { action: 'confirm', link, grantEpoch: '0', scope };
async function setup() {
  const grant = await createPrivateRelayGrant(
    { saveGrant: async () => {} },
    () => link,
    () => ({ origin: 'https://cloud.test', org: 'org', subject: 'owner', host: 'mac' }),
  );
  const enable = vi.fn(async () => grant.attach('1', () => true));
  const disable = vi.fn(async () => {});
  const persist = vi.fn(async () => {});
  const identity = { account: 'owner', team: 'org', computer: 'mac' };
  const verifiedReview = vi.fn((): typeof identity | undefined => identity);
  const inventory = vi.fn(() => ({
    workspaces: [{ id: 'w', name: 'Project', root: '/secret' }],
    dormant: [
      { sessionId: 's', workspaceId: 'w', name: 'Old' },
      { sessionId: 'saved', workspaceId: 'w', name: 'Saved' },
    ],
    live: [{ id: 's', workspaceId: 'w', name: 'Current' }],
  }));
  const request = (body?: object) =>
    manageAccountRelay(
      new Request(
        'https://host.test/api/remote/relay/grant',
        body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {},
      ),
      {
        grant,
        onNotice: vi.fn(),
        enable,
        disable,
        persist,
        verifiedReview,
        inventory,
      },
    );
  return { request, grant, enable, disable, persist, verifiedReview, inventory };
}
it('reviews an exact selection and refuses replay or stale workspace membership', async () => {
  const { request, enable, persist } = await setup();
  expect(await (await request()).json()).toMatchObject({ reviewRequired: true, enabled: false, devices: [] });
  expect(
    (await request({ ...confirm, scope: { ...scope, workspaces: [{ workspaceId: 'w', sessionIds: ['moved'] }] } }))
      .status,
  ).toBe(409);
  expect(enable).not.toHaveBeenCalled();
  expect(await (await request(confirm)).json()).toMatchObject({ enabled: true, scope });
  expect((await request(confirm)).status).toBe(409);
  expect(enable).toHaveBeenCalledOnce();
  expect(persist).toHaveBeenCalledOnce();
});
it.each(['offline', 'exception', 'storage'])('withdraws the reviewed epoch on %s', async (failure) => {
  const { request, grant, enable, persist, disable } = await setup();
  if (failure === 'offline') enable.mockResolvedValueOnce(false);
  if (failure === 'exception') enable.mockRejectedValueOnce(new Error('unavailable'));
  if (failure === 'storage') persist.mockRejectedValueOnce(new Error('storage'));
  expect((await request(confirm)).status).toBe(502);
  expect(grant.snapshot()).toMatchObject({ enabled: false, reviewRequired: true });
  expect(grant.intent()).toBeUndefined();
  expect(await grant.attach('1', () => true)).toBe(false);
  expect(disable).toHaveBeenCalledOnce();
});
it('a late launch failure cannot withdraw a replacement review', async () => {
  const { request, grant, enable, disable } = await setup();
  enable.mockImplementationOnce(async () => {
    await grant.confirm(link, grant.snapshot().grantEpoch, { ...scope, send: true });
    return false;
  });
  expect((await request(confirm)).status).toBe(409);
  expect(grant.snapshot()).toMatchObject({ enabled: true, scope: { send: true } });
  expect(disable).not.toHaveBeenCalled();
});
it('disconnects one admission without stopping the other, then stops both', async () => {
  const { request, grant, disable } = await setup();
  expect((await request(confirm)).status).toBe(200);
  const { grantEpoch } = grant.snapshot();
  const phone = {
    issuer: 'https://cloud.test',
    subject: 'owner',
    hostId: 'mac',
    org: 'org',
    protocolVersion: 1,
    linkBinding: link,
    grantEpoch,
    enrollmentGeneration: '1',
    deviceAdmissionId: 'phone',
  } as const;
  const tablet = { ...phone, deviceAdmissionId: 'tablet' };
  expect(grant.admit(phone)).toBe(true);
  expect(grant.admit(tablet)).toBe(true);
  const response = await request({ action: 'disconnect', deviceAdmissionId: 'phone' });
  expect(await response.json()).toMatchObject({ enabled: true, devices: [{ deviceAdmissionId: 'tablet' }] });
  expect(grant.scope(phone)).toBeUndefined();
  expect(grant.scope(tablet)).toEqual(scope);
  expect(disable).not.toHaveBeenCalled();
  expect(await (await request({ action: 'stop' })).json()).toMatchObject({ enabled: false, devices: [] });
  expect(grant.scope(tablet)).toBeUndefined();
  expect(disable).toHaveBeenCalledOnce();
});

it('reviews only current membership and checks it again when confirming', async () => {
  const { request, inventory, enable } = await setup();
  const response = await request();
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toHaveProperty('review', {
    account: 'owner',
    team: 'org',
    computer: 'mac',
    workspaces: [
      {
        workspaceId: 'w',
        name: 'Project',
        sessions: [
          { sessionId: 's', title: 'Current' },
          { sessionId: 'saved', title: 'Saved' },
        ],
      },
    ],
  });
  const moved = inventory();
  moved.live[0]!.workspaceId = 'removed';
  inventory.mockReturnValue(moved);
  expect((await request(confirm)).status).toBe(409);
  expect(enable).not.toHaveBeenCalled();
});
it('withholds review and blocks confirmation without current inventory or verified identity but still stops', async () => {
  const { request, verifiedReview, inventory, disable, enable } = await setup();
  inventory.mockImplementation(() => {
    throw new Error('unavailable');
  });
  expect(await (await request()).json()).not.toHaveProperty('review');
  expect((await request(confirm)).status).toBe(409);
  inventory.mockClear();
  verifiedReview.mockReturnValue(undefined);
  expect(await (await request()).json()).not.toHaveProperty('review');
  expect((await request(confirm)).status).toBe(409);
  expect(inventory).not.toHaveBeenCalled();
  expect(enable).not.toHaveBeenCalled();
  expect((await request({ action: 'stop' })).status).toBe(200);
  expect(disable).toHaveBeenCalledOnce();
});
