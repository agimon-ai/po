import { attestationBytes } from '../../types/bundleManifest';
import {
  validTime,
  federationEnvelopeFields,
  FEDERATION_TAGS,
  type FederationTag,
  type FederationValidity,
  type SignedFederationEnvelope,
} from '../../types/federation';
import { verifyDeviceSignature } from '../deviceSignature';
import { type KeyObject, resolveWebSecurityCrypto, type WebSecurityCryptoInput } from '../hostBindings';

/** Signs P-256 attestation bytes. This is not a JWT issuer or an authorization decision. */
export function signEnvelope<T extends FederationValidity, Tag extends FederationTag>(
  privateKey: KeyObject,
  tag: Tag,
  payload: T,
  crypto: WebSecurityCryptoInput,
): SignedFederationEnvelope<T, Tag> {
  const service = resolveWebSecurityCrypto(crypto);
  if (!FEDERATION_TAGS.includes(tag)) throw new Error('Unknown federation tag');
  if (
    privateKey.type !== 'private' ||
    privateKey.asymmetricKeyType !== 'ec' ||
    privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new Error('Envelope signer must be a P-256 private key');
  }
  const signature = service.signEnvelopeBytes(privateKey, attestationBytes(tag, federationEnvelopeFields(payload)));
  return { tag, payload, signature };
}

/**
 * Fail-closed signature and freshness check. Callers must validate the contract shape,
 * bind the trusted key and expected tag, check all authorization scopes and durably admit nonces.
 * No roster, JWKS, lease or purge window is defined here.
 */
export function verifyEnvelope<T extends FederationValidity>(
  spki: string,
  expectedTag: FederationTag,
  envelope: SignedFederationEnvelope<T>,
  now: number,
  crypto: WebSecurityCryptoInput,
): boolean {
  const service = resolveWebSecurityCrypto(crypto);
  try {
    if (!FEDERATION_TAGS.includes(expectedTag) || envelope.tag !== expectedTag) return false;
    if (Object.keys(envelope).sort().join(',') !== 'payload,signature,tag') return false;
    if (!validTime(expectedTag, envelope.payload, now)) return false;
    return verifyDeviceSignature(
      spki,
      expectedTag,
      federationEnvelopeFields(envelope.payload),
      envelope.signature,
      service,
    );
  } catch {
    // Untrusted malformed JSON, key or signature is a failed proof, never an exception to admission.
    return false;
  }
}
