import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { verifyDeviceSignature } from '../../../core/po-web-security/src/services/deviceSignature';
import { attestationBytes } from '../../../core/po-web-security/src/types/bundleManifest';
import { deleteKey, generateKey, getPublicKey, sign } from '../modules/po-device-key';

const native = vi.hoisted(() => ({
  generateKey: vi.fn(),
  getPublicKey: vi.fn(),
  sign: vi.fn(),
  deleteKey: vi.fn(),
}));
vi.mock('expo-modules-core', () => ({
  requireNativeModule: (name: string) => {
    expect(name).toBe('PoDeviceKey');
    return native;
  },
}));

beforeEach(() => vi.resetAllMocks());

describe('non-exportable device key wrapper', () => {
  it.each(['hardware', 'software'] as const)(
    'preserves %s assurance and explicit biometric policy',
    async (assurance) => {
      const result = { publicKey: 'spki', assurance };
      native.generateKey.mockResolvedValue(result);
      native.getPublicKey.mockResolvedValue(result);
      expect(await generateKey('issuer-1', { requireBiometrics: true })).toEqual(result);
      expect(native.generateKey).toHaveBeenCalledWith('issuer-1', { requireBiometrics: true });
      expect(await getPublicKey('issuer-1')).toEqual(result);
      await deleteKey('issuer-1');
      expect(native.deleteKey).toHaveBeenCalledWith('issuer-1');
    },
  );

  it('converts native DER signatures to signatures accepted by verifyDeviceSignature', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const fields = ['issuer', 'challenge', 'device'];
    const tag = 'po/device-auth/v1';
    const bytes = attestationBytes(tag, fields);
    native.sign.mockImplementation(async (_alias: string, message: string) =>
      cryptoSign('sha256', Buffer.from(message, 'base64'), pair.privateKey).toString('base64'),
    );
    // Exercise randomized ECDSA integer padding on both coordinates.
    for (let index = 0; index < 32; index++) {
      const signature = await sign('issuer-1', bytes);
      expect(signature).toHaveLength(86);
      expect(verifyDeviceSignature(publicKey, tag, fields, signature, NodeWebSecurityCryptoLive)).toBe(true);
      expect(verifyDeviceSignature(publicKey, tag, ['changed'], signature, NodeWebSecurityCryptoLive)).toBe(false);
    }
    expect(native.sign).toHaveBeenCalledWith('issuer-1', Buffer.from(bytes).toString('base64'));
  });

  it('supports keys without biometric policy only when explicitly requested', async () => {
    await generateKey('issuer', { requireBiometrics: false });
    expect(native.generateKey).toHaveBeenCalledWith('issuer', { requireBiometrics: false });
  });

  it('rejects unsafe aliases without crossing the bridge', async () => {
    for (const alias of ['', '../key', 'x'.repeat(129)]) {
      await expect(generateKey(alias, { requireBiometrics: true })).rejects.toThrow('Invalid device key alias');
      await expect(getPublicKey(alias)).rejects.toThrow('Invalid device key alias');
      await expect(sign(alias, new Uint8Array())).rejects.toThrow('Invalid device key alias');
      await expect(deleteKey(alias)).rejects.toThrow('Invalid device key alias');
    }
    expect(native.generateKey).not.toHaveBeenCalled();
    expect(native.sign).not.toHaveBeenCalled();
  });

  it('propagates cancellation, unavailable hardware and missing keys without software retry', async () => {
    native.generateKey.mockRejectedValue(new Error('Hardware unavailable'));
    native.sign.mockRejectedValue(new Error('Cancelled'));
    native.getPublicKey.mockRejectedValue(new Error('Key not found'));
    await expect(generateKey('issuer', { requireBiometrics: true })).rejects.toThrow('Hardware unavailable');
    await expect(sign('issuer', new Uint8Array())).rejects.toThrow('Cancelled');
    await expect(getPublicKey('issuer')).rejects.toThrow('Key not found');
    expect(native.generateKey).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'MAA=', 'MAYCAQACAQA=', 'MAMCAQA='])('rejects malformed native DER %j', async (der) => {
    native.sign.mockResolvedValue(der);
    await expect(sign('issuer', new Uint8Array())).rejects.toThrow('Invalid P-256 signature');
  });
});
