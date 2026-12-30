import { PO_CLOUD_HOST_ID } from '@agimon-ai/po-core/web';
import { expect, it, vi } from 'vitest';

import {
  ACCOUNT_JOURNEY_ENABLED,
  relaySnapshot,
  stopBeforeSwitch,
  switchVerifiedTeam,
} from '../../src/web/components/accountRelay';
import { inventoryLocation } from '../../src/web/features/session/SessionInventory';
import { qualifyHostId } from '../../src/web/lib/hostIdentity';

const source = {
  signedIn: true,
  verified: true,
  issuer: 'https://example.test',
  subject: 'user',
  email: 'a@example.test',
  org: 'one',
  orgs: [
    { org: 'one', name: 'First' },
    { org: 'two', name: 'Second' },
  ],
};
const state = { linked: true, origin: source.issuer, org: source.org, subject: source.subject, host: 'computer' };
const selection = [{ workspaceId: 'work', sessionIds: ['a', 'b'] }];
const grant = {
  enabled: true,
  link: 'binding',
  scope: { workspaces: selection },
  review: {
    account: 'user',
    team: 'one',
    computer: 'computer',
    workspaces: [{ workspaceId: 'work', sessions: [{ sessionId: 'a', title: 'One' }] }],
  },
};
it('does not dispatch a production stop before security validation', async () => {
  expect(ACCOUNT_JOURNEY_ENABLED).toBe(false);
  await expect(stopBeforeSwitch()).rejects.toThrow();
});
it('uses only an acknowledged grant for the verified computer, subject, issuer and team', () => {
  expect(relaySnapshot({ ...source, verified: false }, state, grant)).toBeUndefined();
  expect(relaySnapshot(source, state, grant)).toMatchObject({ access: 'on', count: 2, selection });
  expect(relaySnapshot(source, state, { ...grant, enabled: false })).toMatchObject({
    access: 'off',
    count: 0,
    selection: [],
  });
  expect(relaySnapshot(source, { linked: false }, { enabled: false })).toMatchObject({ access: 'unlinked' });
  expect(relaySnapshot(source)?.access).toBe('unknown');
  for (const patch of [{ origin: 'https://other.test' }, { org: 'two' }, { subject: 'other' }, { host: 'another' }])
    expect(relaySnapshot(source, { ...state, ...patch }, grant)).toMatchObject({ access: 'unknown', count: 0 });
  expect(relaySnapshot(source, state, { ...grant, scope: undefined })?.access).toBe('unknown');
});
it('does not confuse a similarly named Cloud or direct session with a local selection', () => {
  expect(inventoryLocation('a', 'work', selection)?.remote).toBe('Your phone');
  expect(inventoryLocation('a', 'other', selection)?.remote).toBe('Off');
  expect(inventoryLocation('a', 'work', undefined)?.remote).toBe('Unknown');
  expect(inventoryLocation(qualifyHostId(PO_CLOUD_HOST_ID, 'a'), 'work', selection)).toEqual({
    host: 'Cloud',
    remote: 'Cloud sign-in',
  });
  expect(
    inventoryLocation(qualifyHostId('76543210-abcd-4321-abcd-765432109876', 'a'), 'work', selection),
  ).toBeUndefined();
});
it('does not switch after a revoked membership, changed user or stale prompt', async () => {
  const switchTeam = vi.fn(async (org: string) => ({ ...source, org }));
  for (const patch of [
    { verified: false },
    { orgs: [] },
    { subject: 'someone' },
    { issuer: 'https://other.test' },
    { org: 'two' },
  ]) {
    await expect(
      switchVerifiedTeam({ switchTeam, status: async () => ({ ...source, ...patch }) }, source, 'two', () => true),
    ).rejects.toThrow();
  }
  const bridge = { switchTeam, status: async () => source };
  await expect(
    switchVerifiedTeam(bridge, source, 'two', vi.fn().mockReturnValueOnce(true).mockReturnValue(false)),
  ).rejects.toThrow();
  expect(switchTeam).not.toHaveBeenCalled();
  await switchVerifiedTeam(bridge, source, 'two', () => true);
  expect(switchTeam).toHaveBeenCalledWith('two');
  await expect(
    switchVerifiedTeam({ ...bridge, switchTeam: async () => source }, source, 'two', () => true),
  ).rejects.toThrow();
});
