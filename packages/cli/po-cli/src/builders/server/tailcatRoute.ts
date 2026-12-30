import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';

const CURVE = 'prime256v1';
const INFO = 'po/tailcat-route/v1';
const RAW_POINT = /^[A-Za-z0-9_-]{87}$/u;
const ADDRESS = /^tc[A-Za-z0-9_-]{20,512}$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** A peer's tailcat address, sealed to the requester's one-use exchange key. */
export interface SealedTailcatRoute {
  key: string;
  iv: string;
  data: string;
}

function routeKey(secret: Uint8Array, exchangeKey: string): Uint8Array {
  if (!cliHost.hostCrypto.hkdfSync) throw new Error('HKDF is unavailable.');
  return cliHost.hostCrypto.hkdfSync('sha256', secret, encoder.encode(exchangeKey), encoder.encode(INFO), 32);
}

/**
 * One exchange key per swap: the requester signs its public half into the request, so only it can open the answer
 * and an answer for one request never opens another. Nothing between the hosts, a TLS-terminating tunnel included,
 * learns the address.
 */
export function tailcatExchangeKey(): { publicKey: string; open(sealed: unknown): string | undefined } {
  if (!cliHost.hostCrypto.ecdh || !cliHost.hostCrypto.cipheriv) {
    throw new Error('Tailcat route cryptography is unavailable.');
  }
  const ecdh = cliHost.hostCrypto.ecdh(CURVE);
  const publicKey = Base64Url.encode(ecdh.publicKey);
  return {
    publicKey,
    open(sealed) {
      try {
        const value = sealed as Partial<SealedTailcatRoute> | null;
        if (typeof value?.key !== 'string' || !RAW_POINT.test(value.key)) return undefined;
        if (typeof value.iv !== 'string' || typeof value.data !== 'string') return undefined;
        const data = Result.getOrThrow(Base64Url.decode(value.data));
        if (data.byteLength < 16) return undefined;
        const peerKey = Result.getOrThrow(Base64Url.decode(value.key));
        const iv = Result.getOrThrow(Base64Url.decode(value.iv));
        if (!cliHost.hostCrypto.cipheriv) throw new Error('Tailcat route cryptography is unavailable.');
        const plaintext = cliHost.hostCrypto.cipheriv(
          'decrypt',
          routeKey(ecdh.computeSecret(peerKey), publicKey),
          iv,
          data,
          encoder.encode(publicKey),
        );
        const address = decoder.decode(plaintext);
        return ADDRESS.test(address) ? address : undefined;
      } catch {
        // A forged, truncated or foreign answer opens nothing; the caller keeps using https.
        return undefined;
      }
    },
  };
}

/** Seals `address` to the requester's exchange key, or undefined when that key is not a P-256 point. */
export function sealTailcatRoute(exchangeKey: string, address: string): SealedTailcatRoute | undefined {
  if (!RAW_POINT.test(exchangeKey)) return undefined;
  if (!cliHost.hostCrypto.ecdh || !cliHost.hostCrypto.cipheriv) {
    throw new Error('Tailcat route cryptography is unavailable.');
  }
  const ecdh = cliHost.hostCrypto.ecdh(CURVE);
  const key = Base64Url.encode(ecdh.publicKey);
  let secret: Uint8Array;
  try {
    secret = ecdh.computeSecret(Result.getOrThrow(Base64Url.decode(exchangeKey)));
  } catch {
    // Not a point on the curve: there is nobody to seal to.
    return undefined;
  }
  const iv = cliHost.hostCrypto.randomBytes(12);
  const data = cliHost.hostCrypto.cipheriv(
    'encrypt',
    routeKey(secret, exchangeKey),
    iv,
    encoder.encode(address),
    encoder.encode(exchangeKey),
  );
  return { key, iv: Base64Url.encode(iv), data: Base64Url.encode(data) };
}
