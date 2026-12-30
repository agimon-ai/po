import { attestationBytes } from '../../types/bundleManifest';
import { resolveWebSecurityCrypto, type WebSecurityCryptoInput } from '../hostBindings';
import { deviceProof } from './shared';

/** workerd's Node verifier consumes DER ECDSA signatures. The wire contract stays P1363. */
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
    const integer = (part: Uint8Array) => {
      let offset = 0;
      while (offset < part.length - 1 && part[offset] === 0) offset += 1;
      const value = part.subarray(offset);
      const positive = value[0] & 0x80 ? [0, ...value] : value;
      return [2, positive.length, ...positive];
    };
    const pair = [...integer(raw.subarray(0, 32)), ...integer(raw.subarray(32))];
    return service.verify('sha256', message, key, new Uint8Array([0x30, pair.length, ...pair]));
  } catch {
    return false; // An invalid untrusted key or signature is a failed proof.
  }
}
