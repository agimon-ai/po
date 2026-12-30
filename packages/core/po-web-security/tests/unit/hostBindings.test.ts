import { generateKeyPairSync } from 'node:crypto';

import { Layer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { verifyDeviceSignature } from '../../src/services/deviceSignature';
import { verifyDeviceSignature as verifyDeviceSignatureEdge } from '../../src/services/deviceSignature/index.edge';
import { signEnvelope, verifyEnvelope } from '../../src/services/federationEnvelope';
import { WebSecurityCrypto, resolveWebSecurityCrypto } from '../../src/services/hostBindings';
import { NodeTestWebSecurityCryptoLive, nodeTestWebSecurityCrypto } from './support/nodeCryptoBinding';

describe('WebSecurityCrypto per-instance Effect DI', () => {
  it('throws loudly when WebSecurityCrypto is omitted, and resolves per-instance from an Effect layer', () => {
    expect(() => resolveWebSecurityCrypto(undefined)).toThrow('WebSecurityCrypto is required');
    expect(() => verifyDeviceSignature('spki', 'po/identity-mint/v1', ['a'], 'sig', undefined as never)).toThrow(
      'WebSecurityCrypto is required',
    );
    expect(() => verifyDeviceSignatureEdge('spki', 'po/identity-mint/v1', ['a'], 'sig', undefined as never)).toThrow(
      'WebSecurityCrypto is required',
    );
    expect(() =>
      verifyEnvelope(
        'spki',
        'po/request/v1',
        { tag: 'po/request/v1', payload: { issuedAt: 100, expiresAt: 1000 }, signature: 'sig' },
        500,
        undefined as never,
      ),
    ).toThrow('WebSecurityCrypto is required');

    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const now = 1_800_000_000_000;
    const envelope = signEnvelope(
      privateKey,
      'po/request/v1',
      { issuedAt: now, expiresAt: now + 60_000 },
      NodeTestWebSecurityCryptoLive,
    );
    expect(verifyEnvelope(spki, 'po/request/v1', envelope, now, NodeTestWebSecurityCryptoLive)).toBe(true);
  });

  it('isolates independent WebSecurityCrypto Effect layers without shared mutable state', () => {
    const verifyA = vi.fn(nodeTestWebSecurityCrypto.verify);
    const verifyB = vi.fn(nodeTestWebSecurityCrypto.verify);
    const layerA = Layer.succeed(WebSecurityCrypto)({ ...nodeTestWebSecurityCrypto, verify: verifyA });
    const layerB = Layer.succeed(WebSecurityCrypto)({ ...nodeTestWebSecurityCrypto, verify: verifyB });

    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const now = 1_800_000_000_000;
    const envelope = signEnvelope(privateKey, 'po/request/v1', { issuedAt: now, expiresAt: now + 60_000 }, layerA);

    expect(verifyEnvelope(spki, 'po/request/v1', envelope, now, layerA)).toBe(true);
    expect(verifyA).toHaveBeenCalledTimes(1);
    expect(verifyB).toHaveBeenCalledTimes(0);

    expect(verifyEnvelope(spki, 'po/request/v1', envelope, now, layerB)).toBe(true);
    expect(verifyA).toHaveBeenCalledTimes(1);
    expect(verifyB).toHaveBeenCalledTimes(1);
  });
});
