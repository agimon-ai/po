import { expect, it, vi } from 'vitest';

vi.mock('expo-modules-core', () => ({
  requireNativeModule: () => {
    throw new Error("Cannot find native module 'PoDeviceKey'");
  },
}));

// Story renderers and other non-native hosts import screens that reach this module; only a key call may fail.
it('imports without the native module and fails only when a key is used', async () => {
  const deviceKey = await import('../modules/po-device-key');
  await expect(deviceKey.getPublicKey('issuer-1')).rejects.toThrow('PoDeviceKey');
});
