import { Context, Effect, Layer } from 'effect';

export const WEB_SECURITY_CRYPTO_SERVICE = 'po/web-security-crypto';

export interface WebSecurityJwk {
  readonly kty?: string;
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
}

export interface WebSecurityKeyObject {
  readonly type: string;
  readonly asymmetricKeyType?: string;
  readonly asymmetricKeyDetails?: { readonly namedCurve?: string };
}

export interface WebSecurityPublicKey extends WebSecurityKeyObject {
  export(options: { readonly type: 'spki'; readonly format: 'der' }): Uint8Array;
  export(options: { readonly type: 'spki'; readonly format: 'pem' }): string | Uint8Array;
  export(options: { readonly format: 'jwk' }): WebSecurityJwk;
}

export interface WebSecurityCipher {
  update(data: Uint8Array): Uint8Array;
  final(): Uint8Array;
  getAuthTag(): Uint8Array;
}

export interface WebSecurityDecipher {
  setAuthTag(tag: Uint8Array): unknown;
  update(data: Uint8Array): Uint8Array;
  final(): Uint8Array;
}

export interface WebSecurityEcdh {
  generateKeys(): unknown;
  getPublicKey(): Uint8Array;
  computeSecret(otherPublicKey: Uint8Array): Uint8Array;
}

export interface WebSecurityHash {
  update(data: string | Uint8Array): WebSecurityHash;
  digest(encoding: 'base64url'): string;
}

export interface WebSecurityCryptoService {
  readonly convertEcdhKey: (key: Uint8Array, curve: string) => Uint8Array | undefined;
  readonly createCipheriv: (algorithm: 'aes-256-gcm', key: Uint8Array, iv: Uint8Array) => WebSecurityCipher;
  readonly createDecipheriv: (algorithm: 'aes-256-gcm', key: Uint8Array, iv: Uint8Array) => WebSecurityDecipher;
  readonly createECDH: (curve: string) => WebSecurityEcdh;
  readonly createHash: (algorithm: 'sha256') => WebSecurityHash;
  readonly createPublicKey: (
    input: string | { readonly key: Uint8Array; readonly format: 'der'; readonly type: 'spki' },
  ) => WebSecurityPublicKey;
  readonly hkdfSync: (
    digest: string,
    secret: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    keylen: number,
  ) => ArrayBuffer | Uint8Array;
  readonly signEnvelopeBytes: (privateKey: WebSecurityKeyObject, bytes: Uint8Array) => string;
  readonly verify: (
    algorithm: 'sha256',
    data: Uint8Array,
    key: WebSecurityKeyObject | { readonly key: string | Uint8Array; readonly dsaEncoding: 'ieee-p1363' },
    signature: Uint8Array,
  ) => boolean;
}

export class WebSecurityCrypto extends Context.Service<WebSecurityCrypto, WebSecurityCryptoService>()(
  WEB_SECURITY_CRYPTO_SERVICE,
) {}

export type KeyObject = WebSecurityKeyObject;

export type WebSecurityCryptoInput = WebSecurityCryptoService | Layer.Layer<WebSecurityCrypto>;

function isWebSecurityCryptoLayer(input: WebSecurityCryptoInput): input is Layer.Layer<WebSecurityCrypto> {
  return Layer.isLayer(input);
}

/** Resolves `WebSecurityCrypto` per-instance from an explicit service or Effect Layer without global state. */
export function resolveWebSecurityCrypto(input: WebSecurityCryptoInput | undefined): WebSecurityCryptoService {
  if (!input) {
    throw new Error('WebSecurityCrypto is required. Provide a WebSecurityCryptoService or Layer<WebSecurityCrypto>.');
  }
  if (isWebSecurityCryptoLayer(input)) {
    return Effect.runSync(Effect.provide(WebSecurityCrypto, input));
  }
  return input;
}
