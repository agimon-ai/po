import type { HostTeam } from '@agimon-ai/po-core/packageApi';
import type { HubTrustState } from '@agimon-ai/po-federation';
import { describe, expect, it } from 'vitest';

import { createDefaultHubFederation } from '../../../src/services/hubFederation';
import { hostCrypto } from '../hostCrypto';

const ISSUER = 'https://team.example';
const OWNER = { issuer: ISSUER, subject: 'owner' };

function pin(subject: string, device: string, source: 'qr' | 'approval' = 'qr') {
  return {
    person: { issuer: ISSUER, subject },
    deviceKeyId: `key-${device}`,
    publicKey: 'unused',
    revocationEpoch: 0,
    source,
    pairingId: device,
  };
}

/** A claimed host and the team its sign-in server lists. Nothing here opens the federation database. */
function host(team: HostTeam | 'loading' | undefined, state: Partial<HubTrustState> = {}) {
  const stored = {
    hostId: 'host',
    publicKey: 'host-key',
    owner: OWNER,
    ownerNetworkId: 'team',
    issuers: [],
    usedProofs: [],
    pins: [pin('owner', 'owner-phone'), pin('ann', 'ann-phone'), pin('zed', 'zed-phone')],
    ...state,
  } as unknown as HubTrustState;
  return createDefaultHubFederation({
    hostCrypto,
    publicKey: () => 'host-key',
    store: { read: () => stored, save: () => true },
    team: (owner: { issuer: string }) =>
      team !== 'loading' && team && owner.issuer !== team.issuer ? undefined : team,
  } as never);
}

function team(members: Record<string, string>): HostTeam {
  return { issuer: ISSUER, org: 'team', size: Object.keys(members).length, role: (subject) => members[subject] };
}

describe('who a paired device is on a team host', () => {
  it('stamps nothing on a personal host, so account-free pairing works as before', () => {
    // No sign-in server here, or an owner who signed in somewhere else.
    expect(host(undefined).callerAccess('anything')).toBeUndefined();
    expect(
      host({ ...team({ owner: 'owner', ann: 'member' }), issuer: 'https://elsewhere' }).callerAccess('x'),
    ).toBeUndefined();
    // An unclaimed host has no team.
    expect(
      host(team({ owner: 'owner', ann: 'member' }), { owner: undefined }).callerAccess('ann-phone'),
    ).toBeUndefined();
    // The owner alone is not a team yet: their own devices and unbound pairings are the host's.
    const alone = host(team({ owner: 'owner' }));
    expect(alone.callerAccess('unbound')).toBeUndefined();
    expect(alone.callerAccess('owner-phone')).toBeUndefined();
    expect(alone.team()).toBeUndefined();
  });

  it("never hands the host back to someone else's account once the team is gone", () => {
    // Ann was removed and the owner is alone again. Her device is still paired and still bound to her.
    expect(host(team({ owner: 'owner' })).callerAccess('ann-phone')).toBe('refused');
  });

  it('names the owner and each teammate by the account their device enrolled with', () => {
    const federation = host(team({ owner: 'owner', ann: 'admin' }));
    expect(federation.callerAccess('owner-phone')).toEqual({
      access: 'owner',
      caller: { principal: OWNER, org: 'team', device: { keyId: 'key-owner-phone' } },
    });
    // A team admin is a teammate on the host: the role is not the owner's capability.
    expect(federation.callerAccess('ann-phone')).toEqual({
      access: 'member',
      caller: { principal: { issuer: ISSUER, subject: 'ann' }, org: 'team', device: { keyId: 'key-ann-phone' } },
    });
    expect(federation.team()).toMatchObject({ org: 'team', size: 2 });
  });

  it('refuses a device bound to nobody, to someone off the team, or while the team cannot be named', () => {
    const federation = host(team({ owner: 'owner', ann: 'member' }));
    expect(federation.callerAccess('unbound')).toBe('refused');
    expect(federation.callerAccess('zed-phone')).toBe('refused');
    expect(host('loading').callerAccess('owner-phone')).toBe('refused');
  });

  it('gives the owner capability only to the owner device enrolled at this computer', () => {
    const federation = host(team({ owner: 'owner', ann: 'member' }), {
      pins: [pin('owner', 'approved-laptop', 'approval'), pin('ann', 'ann-phone')],
    } as never);
    expect(federation.callerAccess('approved-laptop')).toMatchObject({ access: 'member' });
    // A proof for the owner arriving through a teammate's device is still that device, and is passed on whole.
    const proven = {
      principal: OWNER,
      org: 'team',
      device: { keyId: 'key-else' },
      via: { callingHostId: 'other-host', grantId: 'grant' },
    };
    expect(federation.callerAccess('ann-phone', proven)).toEqual({ access: 'member', caller: proven });
  });
});
