import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { createDeviceAuth } from '../../../src/services/deviceAuth';
import { DEFAULT_REMOTE_SETTINGS } from '../../../src/services/remoteAccessSettings';
import { hostCrypto } from '../hostCrypto';

const PAIRING = { kind: 'pairing' } as const;

describe('device auth', () => {
  it('stores only token digests, updates last seen, and revokes by opaque id', () => {
    let time = 1000;
    const notice = vi.fn();
    const onDrop = vi.fn();
    const auth = createDeviceAuth({
      hostCrypto,
      settings: () => DEFAULT_REMOTE_SETTINGS,
      now: () => time,
      onNotice: notice,
      onDrop,
    });
    const account = { issuer: 'https://identity.test', subject: 'teammate', org: 'team' };
    const enrolled = auth.enrol({ userAgent: 'iPhone Safari/17', trust: PAIRING, account });
    account.subject = 'changed-after-enrollment';
    expect(enrolled.record.account).toEqual({ ...account, subject: 'teammate' });
    expect(enrolled.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(enrolled.record.tokenHash).toBe(createHash('sha256').update(enrolled.token).digest('hex'));
    expect(enrolled.record.label).toBe('iPhone · Safari');
    expect(auth.verify(undefined)).toBeUndefined();
    expect(auth.verify('')).toBeUndefined();
    expect(auth.verify('wrong')).toBeUndefined();
    time = 2000;
    expect(auth.verify(enrolled.token)?.lastSeenAt).toBe(2000);
    expect(auth.verify(enrolled.token)?.account?.subject).toBe('teammate');
    expect(auth.list()).toHaveLength(1);
    expect(auth.revoke('missing')).toBe(false);
    expect(auth.revoke(enrolled.record.id)).toBe(true);
    expect(auth.verify(enrolled.token)).toBeUndefined();
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ id: enrolled.record.id }), 'revoked');
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('revoked iPhone'));
    expect(auth.revokeAll()).toBe(0);
  });

  it('honors settings changes on verify, sweep, and reschedule', () => {
    let time = 1000;
    let settings = DEFAULT_REMOTE_SETTINGS;
    const onDrop = vi.fn();
    const auth = createDeviceAuth({ hostCrypto, settings: () => settings, now: () => time, onDrop });
    const first = auth.enrol({ userAgent: undefined, trust: PAIRING });
    expect(auth.verify(first.token)).toMatchObject({ id: first.record.id });
    settings = { ...settings, sessionExpiryEnabled: true, idleMinutes: 1 };
    time = 61_000;
    expect(auth.verify(first.token)).toBeUndefined();
    expect(auth.list()).toEqual([]);
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ id: first.record.id }), 'expired');
    const second = auth.enrol({ userAgent: 'Laptop', trust: PAIRING });
    time = 122_000;
    expect(auth.sweep()).toBe(1);
    expect(auth.verify(second.token)).toBeUndefined();
    const third = auth.enrol({ userAgent: 'Phone', trust: PAIRING });
    settings = { ...settings, idleMinutes: 0 };
    auth.reschedule();
    expect(auth.list()).toEqual([]);
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ id: third.record.id }), 'expired');
  });

  it('revokes all devices and reports the count', () => {
    const notice = vi.fn();
    const onDrop = vi.fn();
    const auth = createDeviceAuth({ hostCrypto, settings: () => DEFAULT_REMOTE_SETTINGS, onNotice: notice, onDrop });
    auth.enrol({ userAgent: 'Phone', trust: PAIRING });
    auth.enrol({ userAgent: 'Laptop', trust: PAIRING });
    expect(auth.revokeAll()).toBe(2);
    expect(auth.list()).toEqual([]);
    expect(onDrop).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalledWith('revoked 2 paired device(s)');
  });

  it('changes trust in place and revokes exactly the sessions a predicate selects', () => {
    const onDrop = vi.fn();
    const auth = createDeviceAuth({ hostCrypto, settings: () => DEFAULT_REMOTE_SETTINGS, onDrop });
    const phone = auth.enrol({ userAgent: 'Phone', trust: PAIRING });
    const laptop = auth.enrol({ userAgent: 'Laptop', trust: { kind: 'passkey' } });
    expect(auth.trustOf(phone.record.id)).toEqual(PAIRING);
    expect(auth.setTrust('missing', PAIRING)).toBe(false);
    expect(auth.setTrust(phone.record.id, { kind: 'device-key', trustedDeviceId: 'trusted-1' })).toBe(true);
    expect(auth.trustOf(phone.record.id)).toEqual({ kind: 'device-key', trustedDeviceId: 'trusted-1' });
    expect(auth.verify(phone.token)?.trust).toEqual({ kind: 'device-key', trustedDeviceId: 'trusted-1' });
    const second = auth.enrol({ userAgent: 'Phone', trust: { kind: 'device-key', trustedDeviceId: 'trusted-1' } });
    const other = auth.enrol({ userAgent: 'Tablet', trust: { kind: 'device-key', trustedDeviceId: 'trusted-2' } });
    const revoked = auth.revokeWhere(
      (record) => record.trust.kind === 'device-key' && record.trust.trustedDeviceId === 'trusted-1',
    );
    expect(revoked).toBe(2);
    expect(auth.verify(phone.token)).toBeUndefined();
    expect(auth.verify(second.token)).toBeUndefined();
    expect(auth.verify(other.token)?.id).toBe(other.record.id);
    expect(auth.verify(laptop.token)?.id).toBe(laptop.record.id);
    expect(onDrop).toHaveBeenCalledTimes(2);
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ id: phone.record.id }), 'revoked');
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ id: second.record.id }), 'revoked');
    expect(auth.revokeWhere(() => false)).toBe(0);
    expect(auth.trustOf(phone.record.id)).toBeUndefined();
  });

  it('touches idle lastSeenAt on active sessions without extending past absolute expiry', () => {
    let clock = 1_000_000;
    const onDrop = vi.fn();
    const auth = createDeviceAuth({
      hostCrypto,
      now: () => clock,
      settings: () => ({
        ...DEFAULT_REMOTE_SETTINGS,
        sessionExpiryEnabled: true,
        idleMinutes: 10,
        absoluteHours: 1,
      }),
      onDrop,
    });
    const enrolled = auth.enrol({ userAgent: 'Phone', trust: PAIRING });
    // Advance 9 minutes (still within 10m idle), touch refreshes idle deadline.
    clock += 9 * 60_000;
    expect(auth.touch(enrolled.record.id)).toBe(true);
    // Advance another 9 minutes (18m total, < 1h absolute, < 10m since last touch).
    clock += 9 * 60_000;
    expect(auth.touch(enrolled.record.id)).toBe(true);
    // Advance past 1h absolute expiry: touch must refuse and drop the session.
    clock += 45 * 60_000;
    expect(auth.touch(enrolled.record.id)).toBe(false);
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ id: enrolled.record.id }), 'expired');
    expect(auth.list()).toEqual([]);
  });
});

it.each(['verify', 'touch', 'timer', 'sweep'])(
  'expires enrollment at exactly 60s despite activity and disabled expiry: %s',
  (path) => {
    let now = 1000;
    let fire = () => {};
    const drop = vi.fn();
    const auth = createDeviceAuth({
      hostCrypto,
      now: () => now,
      settings: () => ({ ...DEFAULT_REMOTE_SETTINGS, sessionExpiryEnabled: false }),
      onDrop: drop,
      timer: (run, delay) => {
        expect(delay).toBe(61000 - now);
        fire = run;
        return () => {};
      },
    });
    const { record, token } = auth.enrol({ trust: PAIRING, userAgent: 'Phone' });
    auth.setTrust(record.id, {
      kind: 'pairing-enrollment',
      commitment: 'commitment',
      pairingId: record.id,
      pairedAt: now,
      expiresAt: 61000,
    });
    now = 60999;
    expect(auth.touch(record.id)).toBe(true);
    expect(auth.verify(token)).toBeDefined();
    now = 61000;
    if (path === 'verify') expect(auth.verify(token)).toBeUndefined();
    if (path === 'touch') expect(auth.touch(record.id)).toBe(false);
    if (path === 'timer') fire();
    if (path === 'sweep') expect(auth.sweep()).toBe(1);
    expect(auth.list()).toEqual([]);
    expect(drop).toHaveBeenCalledOnce();
  },
);
