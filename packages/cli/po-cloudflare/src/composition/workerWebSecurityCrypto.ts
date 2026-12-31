import {
  WebSecurityCrypto,
  type WebSecurityCryptoService,
  type WebSecurityPublicKey,
} from '@agimon-ai/po-web-security/deviceProof';
import { Layer } from 'effect';
import * as workerCrypto from 'virtual:po-worker-crypto';

/** Web-security crypto adapter isolated from the Durable Object platform graph so lightweight Workers stay small. */
export const workerWebSecurityCrypto: WebSecurityCryptoService = {
  convertEcdhKey(key, curve) {
    const point = workerCrypto.ECDH.convertKey(key, curve, undefined, undefined, 'uncompressed');
    return point instanceof Uint8Array ? point : undefined;
  },
  createCipheriv: (algorithm, key, iv) => workerCrypto.createCipheriv(algorithm, key, iv),
  createDecipheriv: (algorithm, key, iv) => workerCrypto.createDecipheriv(algorithm, key, iv),
  createECDH: (curve) => workerCrypto.createECDH(curve),
  createHash: (algorithm) => workerCrypto.createHash(algorithm),
  createPublicKey: (input) =>
    (typeof input === 'string'
      ? workerCrypto.createPublicKey(input)
      : workerCrypto.createPublicKey({
          key: workerCrypto.Buffer.from(input.key),
          format: input.format,
          type: input.type,
        })) as unknown as WebSecurityPublicKey,
  hkdfSync: (digest, secret, salt, info, keylen) => workerCrypto.hkdfSync(digest, secret, salt, info, keylen),
  signEnvelopeBytes: (privateKey, bytes) => {
    // Workerd requires encoded keys when signing with options.
    const pem = (
      privateKey as unknown as { export(options: { format: 'pem'; type: 'pkcs8' }): string | Uint8Array }
    ).export({ format: 'pem', type: 'pkcs8' });
    return workerCrypto
      .sign('sha256', bytes, {
        key: typeof pem === 'string' ? pem : workerCrypto.Buffer.from(pem),
        dsaEncoding: 'ieee-p1363',
      })
      .toString('base64url');
  },
  verify: (algorithm, data, key, signature) =>
    workerCrypto.verify(
      algorithm,
      data,
      ('dsaEncoding' in key ? key : key) as Parameters<typeof workerCrypto.verify>[2],
      signature,
    ),
};

export const WorkerWebSecurityCryptoLive = Layer.succeed(WebSecurityCrypto)(workerWebSecurityCrypto);
