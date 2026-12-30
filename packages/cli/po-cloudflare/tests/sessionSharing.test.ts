import { describe, expect, it } from 'vitest';

import {
  migrateSessionSharing,
  namedShare,
  ownsSessionVoice,
  replaceSessionSharing,
  sharingAccess,
  type SessionSharing,
} from '../src/composition/sessionSharing';

const owner = { issuer: 'https://identity.test', subject: 'alice', org: 'one', incarnation: 2 };
const bob = { ...owner, subject: 'bob', incarnation: 4 };
const record: SessionSharing = {
  owner,
  grants: [
    { ...bob, level: 'view' },
    { ...owner, subject: 'pat', level: 'interact' },
  ],
};
const level = (share: SessionSharing, member = owner, id = 'session') =>
  sharingAccess(share, member).level({ kind: 'member', ...member }, id);

describe('authoritative Cloud session shares', () => {
  it('migrates only a verified starter, never a visitor or directory visibility', () => {
    for (const starter of [
      undefined,
      {},
      { ...owner, org: undefined },
      { ...owner, incarnation: undefined },
      { ...owner, incarnation: 0 },
    ])
      expect(migrateSessionSharing(starter, undefined)).toBeUndefined();
    const migrated = migrateSessionSharing({ ...owner, visibility: 'team', interact: ['bob'] }, undefined)!;
    expect(level(migrated)).toBe('own');
    expect(level(migrated, bob)).toBe('none');
    expect(level(migrated, { ...owner, incarnation: 3 })).toBe('none');
    expect(migrateSessionSharing({ ...owner, incarnation: 3 }, record)).toBeUndefined();
  });
  it('preserves scoped explicit shares across eviction and repeated initialization, including parent-derived checks', () => {
    const restored = migrateSessionSharing(owner, structuredClone(record))!;
    expect(migrateSessionSharing(owner, restored)).toEqual(record);
    expect(level(restored, bob)).toBe('view');
    expect(level(restored, bob, 'child')).toBe('view');
    expect(level(restored, { ...owner, subject: 'pat' }, 'child')).toBe('interact');
    for (const other of [
      { ...bob, issuer: 'https://else.test' },
      { ...bob, org: 'two' },
      { ...bob, incarnation: 5 },
    ])
      expect(level(restored, other)).toBe('none');
    const access = sharingAccess(restored, bob);
    const caller = {
      principal: { issuer: bob.issuer, subject: bob.subject },
      org: bob.org,
      device: { keyId: 'device' },
    };
    expect(access.remoteActor(caller).kind).toBe('member');
    const delegated = { ...caller, via: { callingHostId: 'peer', grantId: 'grant' } };
    expect(access.remoteActor(delegated).kind).toBe('refused');
    expect(access.level(access.remoteActor(delegated, 'verified-chat'), 'session')).toBe('view');
    expect(
      access.remoteActor({ ...caller, principal: { ...caller.principal, issuer: 'https://else.test' } }).kind,
    ).toBe('refused');
  });
  it('drops ambiguous grants without promoting an unrelated valid viewer', () => {
    const restored = migrateSessionSharing(owner, {
      owner,
      grants: [
        ...record.grants,
        { ...bob, incarnation: 5, level: 'interact' },
        { ...bob, subject: 'mallory', org: 'two', level: 'interact' },
      ],
    })!;
    expect(level(restored, bob)).toBe('none');
    expect(namedShare(restored)).toEqual({ visibility: 'private', view: [], interact: ['pat'] });
  });
  it('requires an explicit fresh grant on rejoin and refuses partial or team writes', async () => {
    const member = async (subject: string) => (subject === 'bob' ? 5 : undefined);
    const share = { visibility: 'private', view: [], interact: ['bob'] };
    expect(await replaceSessionSharing(owner, { ...share, visibility: 'team' }, member)).toBeUndefined();
    expect(await replaceSessionSharing(owner, { ...share, view: ['unknown'] }, member)).toBeUndefined();
    const next = (await replaceSessionSharing(owner, share, member))!;
    expect(level(next, bob)).toBe('none');
    expect(level(next, { ...bob, incarnation: 5 })).toBe('interact');
    const revoked = (await replaceSessionSharing(owner, { ...share, interact: [] }, member))!;
    expect(level(revoked, { ...bob, incarnation: 5 })).toBe('none');
  });
});

it('denies Voice to viewers, interact grants and stale owners', () => {
  for (const member of [owner, bob, { ...owner, subject: 'pat' }]) {
    const access = { level: level(record, member), current: () => true };
    expect(ownsSessionVoice(access)).toBe(member === owner);
    expect(ownsSessionVoice({ ...access, current: () => false })).toBe(false);
  }
});
