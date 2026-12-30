import * as SecureStore from 'expo-secure-store';

import type { HostRecord } from '../services/deviceTrust';

// Plugins cannot supply a keychain key. A replacement pairing or account cannot
// inherit outstanding request IDs, even if the local host slot is reused.
export function environmentSwitchRecovery(host: Pick<HostRecord, 'id' | 'trustedDeviceId' | 'signer' | 'person'>) {
  if (typeof host.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(host.id) || !host.trustedDeviceId) return {};
  const key = 'po.environment.switch.v1.' + host.id;
  const scope = JSON.stringify([
    host.trustedDeviceId,
    host.signer.publicKey,
    host.person?.issuer,
    host.person?.subject,
  ]);
  const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  return {
    environmentSwitchRecovery: {
      read() {
        const saved = SecureStore.getItem(key, options);
        return saved?.startsWith(scope + '\n') ? saved.slice(scope.length + 1) : null;
      },
      write(value: string) {
        if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid switch recovery data.');
        SecureStore.setItem(key, value === '[]' ? '' : scope + '\n' + value, options);
      },
    },
  };
}
