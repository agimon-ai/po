import { Base64Url } from 'effect/encoding';

import type { BundleProfile, SignedBundleManifest } from '../../types/bundleManifest';
import { resolveWebSecurityCrypto, type WebSecurityCryptoInput } from '../hostBindings';

export interface BundleSigner {
  /** Base64url SPKI for an independently trusted verifier to pin. */
  publicKey(): string;
  /**
   * Hashes and signs once per asset directory and profile. Undefined when the bundle is empty. Throws
   * when the assets do not match the profile.
   */
  sign(assetsDir: string, profile?: BundleProfile): SignedBundleManifest | undefined;
  /** Invalidates and immediately rebuilds one cached manifest. */
  refresh(assetsDir: string, profile?: BundleProfile): SignedBundleManifest | undefined;
  /** Invalidates one cached directory under every profile, or every cached directory when omitted. */
  invalidate(assetsDir?: string): void;
  /**
   * Base64url IEEE P1363 signature over `attestationBytes(tag, fields)` with the bundle key. Throws on a
   * malformed tag.
   */
  attest(tag: string, fields: readonly string[]): string;
}

/** Re-derives the public key from a stored private key. */
export function publicKeyOf(privateKeyPem: string, crypto: WebSecurityCryptoInput): string {
  const service = resolveWebSecurityCrypto(crypto);
  return Base64Url.encode(service.createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' }));
}
