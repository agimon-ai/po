import { expect, it, vi } from 'vitest';

import { environmentSwitchRecovery } from '../src/app/environmentSwitchRecovery';

vi.mock('expo-secure-store', () => {
  const data = new Map<string, string>();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, text: string) => data.set(key, text),
  };
});

it('recovers only for the original host, pairing, signer and person', () => {
  const host = {
    id: 'host',
    trustedDeviceId: 'device',
    signer: { publicKey: 'key', revision: 1 },
    person: { issuer: 'synthetic', subject: 'one' },
  };
  const storage = environmentSwitchRecovery(host).environmentSwitchRecovery!;
  storage.write('[{"requestId":"synthetic"}]');
  expect(environmentSwitchRecovery(host).environmentSwitchRecovery?.read()).toBe('[{"requestId":"synthetic"}]');
  for (const change of [
    { id: 'other' },
    { trustedDeviceId: 'other' },
    { signer: { ...host.signer, publicKey: 'other' } },
    { person: { ...host.person, subject: 'other' } },
  ]) {
    expect(environmentSwitchRecovery({ ...host, ...change }).environmentSwitchRecovery?.read()).toBeNull();
  }
  expect(() => storage.write('a'.repeat(8193))).toThrow();
  storage.write('[]');
  expect(storage.read()).toBeNull();
});
