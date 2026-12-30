import { generateKeyPairSync, sign } from 'node:crypto';

import { expect, it } from 'vitest';

import { verifyDeviceSignature as verifyNode } from '../../src/services/deviceSignature';
import { verifyDeviceSignature } from '../../src/services/deviceSignature/index.edge';
import { attestationBytes } from '../../src/types/bundleManifest';
import { NodeTestWebSecurityCryptoLive } from './support/nodeCryptoBinding';

it.each([verifyNode, verifyDeviceSignature])('%s enforces P1363 wire format and rejects malformed proofs', (check) => {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const signature = sign('sha256', attestationBytes('po/identity-mint/v1', ['issuer', 'person']), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const der = sign('sha256', attestationBytes('po/identity-mint/v1', ['issuer', 'person']), key.privateKey);
  expect(
    check(
      publicKey,
      'po/identity-mint/v1',
      ['issuer', 'person'],
      der.toString('base64url'),
      NodeTestWebSecurityCryptoLive,
    ),
  ).toBe(false);
  expect(check(publicKey, 'po/identity-mint/v1', ['issuer', 'person'], signature, NodeTestWebSecurityCryptoLive)).toBe(
    true,
  );
  expect(check(publicKey, 'po/device-auth/v1', ['issuer', 'person'], signature, NodeTestWebSecurityCryptoLive)).toBe(
    false,
  );
  expect(check(publicKey, 'po/identity-mint/v1', ['issuer', 'other'], signature, NodeTestWebSecurityCryptoLive)).toBe(
    false,
  );
  expect(check(publicKey, 'po/identity-mint/v1', ['issuer', 'person'], 'short', NodeTestWebSecurityCryptoLive)).toBe(
    false,
  );
  expect(check('invalid', 'po/identity-mint/v1', [], signature, NodeTestWebSecurityCryptoLive)).toBe(false);
  const wrongCurve = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64url');
  expect(check(wrongCurve, 'po/identity-mint/v1', [], signature, NodeTestWebSecurityCryptoLive)).toBe(false);
  expect(() => check(publicKey, 'invalid', [], signature, NodeTestWebSecurityCryptoLive)).toThrow(
    'invalid attestation tag',
  );
});

it('checks the same Web Crypto P1363 signature through native P1363 and edge DER verification', async () => {
  const tag = 'po/identity-mint/v1';
  const fields = ['issuer', 'person'];
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey));
  const raw = Buffer.from(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.privateKey,
      new Uint8Array(attestationBytes(tag, fields)),
    ),
  );
  const publicKey = spki.toString('base64url');
  const signature = raw.toString('base64url');
  const altered = Buffer.from(raw);
  altered[0] ^= 1;
  const trailing = Buffer.concat([spki, Buffer.of(0)]).toString('base64url');
  for (const verify of [verifyNode, verifyDeviceSignature]) {
    expect(verify(publicKey, tag, fields, signature, NodeTestWebSecurityCryptoLive)).toBe(true);
    expect(verify(publicKey, tag, fields, altered.toString('base64url'), NodeTestWebSecurityCryptoLive)).toBe(false);
    expect(verify(trailing, tag, fields, signature, NodeTestWebSecurityCryptoLive)).toBe(false);
    expect(verify(publicKey, tag, fields, signature.slice(0, -1) + 'B', NodeTestWebSecurityCryptoLive)).toBe(false);
  }
});
