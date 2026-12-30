import type { PoHostCryptoService } from '@agimon-ai/po-contract';

export type PeerHashCrypto = Pick<PoHostCryptoService, 'sha256Sync'>;
export type PeerTransportCrypto = Pick<PoHostCryptoService, 'sha256Sync' | 'hmacSha256Sync' | 'timingSafeEqual'>;

const encoder = new TextEncoder();

function encodeHex(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index++) {
    out += bytes[index]!.toString(16).padStart(2, '0');
  }
  return out;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index++) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export function sha256(value: string, encoding: 'hex' | 'base64url', hostCrypto: PeerHashCrypto): string {
  if (!hostCrypto.sha256Sync) {
    throw new Error('Peer transport requires synchronous SHA-256 on HostCrypto.');
  }
  const digest = hostCrypto.sha256Sync(encoder.encode(value));
  return encoding === 'hex' ? encodeHex(digest) : encodeBase64Url(digest);
}

export function signPeerPayload(
  secret: string,
  payload: string,
  hostCrypto: Pick<PoHostCryptoService, 'hmacSha256Sync'>,
): string {
  if (!hostCrypto.hmacSha256Sync) {
    throw new Error('Peer transport requires synchronous HMAC-SHA256 on HostCrypto.');
  }
  return encodeBase64Url(hostCrypto.hmacSha256Sync(encoder.encode(secret), encoder.encode(payload)));
}

export function equalSignatures(
  actual: Uint8Array,
  expected: Uint8Array,
  hostCrypto: Pick<PoHostCryptoService, 'timingSafeEqual'>,
): boolean {
  return actual.byteLength === expected.byteLength && hostCrypto.timingSafeEqual(actual, expected);
}
