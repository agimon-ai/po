import { NodeWebSecurityCryptoLive, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { expect, it } from 'vitest';

import { appleAcceptance } from './appleAcceptance';

it('Apple native identity verifies mock JWKS, retains encrypted revocation during outage, and retries after deletion', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const token = (audience: string) =>
    new SignJWT({ email: 'apple@example.com', email_verified: true, nonce: 'nonce' })
      .setProtectedHeader({ alg: 'RS256', kid: 'mock-apple' })
      .setIssuer('https://appleid.apple.com')
      .setSubject('apple-person')
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  const result = await appleAcceptance(
    { abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) },
    {
      jwks: { keys: [{ ...(await exportJWK(publicKey)), kid: 'mock-apple', alg: 'RS256' }] },
      token: await token('ai.po.app'),
      wrongAudience: await token('wrong'),
      exchanged: await token('ai.po.app'),
    },
    NodeWebSecurityCryptoLive,
  );
  expect(result).toEqual({
    missing: 400,
    wrongNonce: 401,
    wrongAudience: 401,
    accepted: 200,
    encrypted: true,
    reused: 401,
    deleted: 200,
    retained: 1,
    rowsGone: true,
    revocations: 1,
    pending: 0,
  });
});
