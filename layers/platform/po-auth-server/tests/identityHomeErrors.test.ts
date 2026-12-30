import { describe, expect, it } from 'vitest';

import {
  GlobalTierRefusal,
  IdentityRefusal,
  RelayLinkRefusal,
  RosterRefusal,
} from '../src/dataTypes/identityHomeErrors';

describe('identityHomeErrors', () => {
  it('preserves Effect tagged error identity, fields, cause, and instanceof', () => {
    const cause = new Error('upstream');
    const relay = new RelayLinkRefusal({ status: 403, message: 'Denied', cause });
    expect(relay).toBeInstanceOf(Error);
    expect(relay).toBeInstanceOf(RelayLinkRefusal);
    expect(relay._tag).toBe('RelayLinkRefusal');
    expect(relay.name).toBe('RelayLinkRefusal');
    expect(relay.status).toBe(403);
    expect(relay.cause).toBe(cause);

    const tier = new GlobalTierRefusal({ status: 409, message: 'Changed' });
    expect(tier).toBeInstanceOf(GlobalTierRefusal);
    expect(tier._tag).toBe('GlobalTierRefusal');
    expect(tier.name).toBe('GlobalTierRefusal');

    const roster = new RosterRefusal({ status: 401, message: 'Proof required', cause });
    expect(roster).toBeInstanceOf(RosterRefusal);
    expect(roster._tag).toBe('RosterRefusal');
    expect(roster.cause).toBe(cause);

    const identity = new IdentityRefusal({ status: 401, message: 'Sign in required' });
    expect(identity).toBeInstanceOf(IdentityRefusal);
    expect(identity._tag).toBe('IdentityRefusal');
  });
});
