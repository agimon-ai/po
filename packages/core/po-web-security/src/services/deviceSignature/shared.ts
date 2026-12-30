import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import type { WebSecurityCryptoService } from '../hostBindings';

/** Both verifiers require a P-256 SPKI and a canonical 64-byte P1363 wire signature. */
export function deviceProof(spki: string, signature: string, crypto: WebSecurityCryptoService) {
  if (typeof spki !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/u.test(spki)) return undefined;
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(signature)) return undefined;
  const raw = Result.getOrThrow(Base64Url.decode(signature));
  if (raw.length !== 64 || Base64Url.encode(raw) !== signature) return undefined;
  const key = crypto.createPublicKey({ key: Result.getOrThrow(Base64Url.decode(spki)), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return undefined;
  if (Base64Url.encode(key.export({ type: 'spki', format: 'der' })) !== spki) return undefined;
  return { key, raw };
}
