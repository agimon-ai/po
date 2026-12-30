import { attestationBytes } from '../../types/bundleManifest';
import { resolveWebSecurityCrypto, type WebSecurityCryptoInput } from '../hostBindings';
import { deviceProof } from './shared';

/**
 * Verifies a tagged device signature with the injected `WebSecurityCrypto` service. The key must be an EC `prime256v1` SPKI and the
 * signature a base64url IEEE P1363 ECDSA SHA-256 signature over `attestationBytes(tag, fields)`.
 * False for any malformed key or signature and for a mismatch; throws only on a malformed tag or missing crypto service.
 */
export function verifyDeviceSignature(
  spki: string,
  tag: string,
  fields: readonly string[],
  signature: string,
  crypto: WebSecurityCryptoInput,
): boolean {
  const message = attestationBytes(tag, fields);
  const service = resolveWebSecurityCrypto(crypto);
  try {
    const proof = deviceProof(spki, signature, service);
    if (!proof) return false;
    const { key, raw } = proof;
    return service.verify(
      'sha256',
      message,
      { key: key.export({ format: 'pem', type: 'spki' }), dsaEncoding: 'ieee-p1363' },
      raw,
    );
  } catch {
    return false;
  }
}
