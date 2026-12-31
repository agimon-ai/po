import crypto from 'node:crypto';

import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import {
  WebSecurityCrypto,
  type WebSecurityCryptoService,
  type WebSecurityPublicKey,
} from '@agimon-ai/po-web-security/node';
import { Layer } from 'effect';

const publicKeyEncoding = { type: 'spki', format: 'pem' } as const;
const tagLength = 16;

export const nodeHostCrypto: PoHostCryptoService = {
  randomBytes: crypto.randomBytes,
  timingSafeEqual: crypto.timingSafeEqual,
  isP256Spki(der: Uint8Array) {
    try {
      // Named P-256 SPKI with a compressed or uncompressed point.
      if (der.byteLength !== 59 && der.byteLength !== 91) return false;
      const key = crypto.createPublicKey({ key: Buffer.from(der), format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return false;
      const canonical = key.export({ format: 'der', type: 'spki' });
      return canonical.byteLength === der.byteLength && crypto.timingSafeEqual(canonical, der);
    } catch {
      return false;
    }
  },
  sha256Sync: (data) => crypto.createHash('sha256').update(data).digest(),
  hmacSha256Sync: (key, data) => crypto.createHmac('sha256', key).update(data).digest(),
  hkdfSync: (...args) => new Uint8Array(crypto.hkdfSync(...args)),
  cipheriv(operation, key, iv, data, aad) {
    if (operation === 'encrypt') {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagLength });
      if (aad) cipher.setAAD(aad);
      return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: tagLength });
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(-tagLength));
    return Buffer.concat([decipher.update(data.subarray(0, -tagLength)), decipher.final()]);
  },
  ecdh(curve, privateKey) {
    const exchange = crypto.createECDH(curve);
    if (privateKey) exchange.setPrivateKey(privateKey);
    else exchange.generateKeys();
    return { publicKey: exchange.getPublicKey(), computeSecret: (peer) => exchange.computeSecret(peer) };
  },
  signSync: (algorithm, data, key, dsaEncoding) => crypto.sign(algorithm, data, { key, dsaEncoding }),
  verifySync: (algorithm, data, key, signature, dsaEncoding) =>
    crypto.verify(algorithm, data, { key, dsaEncoding }, signature),
  generateKeyPairSync(algorithm) {
    const pair =
      algorithm === 'prime256v1'
        ? crypto.generateKeyPairSync('ec', { namedCurve: algorithm })
        : algorithm === 'ed25519'
          ? crypto.generateKeyPairSync('ed25519')
          : crypto.generateKeyPairSync('x25519');
    return {
      publicKey: pair.publicKey.export(publicKeyEncoding),
      privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
  },
  parseX509(certificate) {
    const parsed = new crypto.X509Certificate(certificate);
    const { subject, issuer, publicKey, validFrom, validTo, fingerprint256, raw } = parsed;
    return {
      subject,
      issuer,
      publicKey: publicKey.export(publicKeyEncoding),
      validFrom,
      validTo,
      fingerprint256,
      raw,
      checkPrivateKey(privateKey) {
        const keyInput =
          typeof privateKey === 'string'
            ? privateKey
            : Buffer.from(privateKey.buffer, privateKey.byteOffset, privateKey.byteLength);
        return parsed.checkPrivateKey(crypto.createPrivateKey(keyInput));
      },
      checkIP: (ip) => parsed.checkIP(ip),
    };
  },
};

export const nodeWebSecurityCrypto: WebSecurityCryptoService = {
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

export const NodeWebSecurityCryptoLive = Layer.succeed(WebSecurityCrypto)(nodeWebSecurityCrypto);
