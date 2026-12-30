import crypto from 'node:crypto';

import { Layer } from 'effect';

import {
  WebSecurityCrypto,
  type WebSecurityCryptoService,
  type WebSecurityPublicKey,
} from '../../../src/services/hostBindings';

export const nodeTestWebSecurityCrypto: WebSecurityCryptoService = {
  convertEcdhKey(key, curve) {
    const point = crypto.ECDH.convertKey(key, curve, undefined, undefined, 'uncompressed');
    return point instanceof Uint8Array ? point : undefined;
  },
  createCipheriv: (algorithm, key, iv) => crypto.createCipheriv(algorithm, key, iv),
  createDecipheriv: (algorithm, key, iv) => crypto.createDecipheriv(algorithm, key, iv),
  createECDH: (curve) => crypto.createECDH(curve),
  createHash: (algorithm) => crypto.createHash(algorithm),
  createPublicKey: (input) =>
    (typeof input === 'string'
      ? crypto.createPublicKey(input)
      : crypto.createPublicKey({
          key: Buffer.from(input.key),
          format: input.format,
          type: input.type,
        })) as unknown as WebSecurityPublicKey,
  hkdfSync: (digest, secret, salt, info, keylen) => crypto.hkdfSync(digest, secret, salt, info, keylen),
  signEnvelopeBytes: (privateKey, bytes) =>
    crypto
      .sign('sha256', bytes, {
        key: privateKey as unknown as crypto.KeyObject,
        dsaEncoding: 'ieee-p1363',
      })
      .toString('base64url'),
  verify: (algorithm, data, key, signature) =>
    crypto.verify(
      algorithm,
      data,
      ('dsaEncoding' in key ? key : (key as unknown as crypto.KeyObject)) as Parameters<typeof crypto.verify>[2],
      signature,
    ),
};

export const NodeTestWebSecurityCryptoLive = Layer.succeed(WebSecurityCrypto)(nodeTestWebSecurityCrypto);
