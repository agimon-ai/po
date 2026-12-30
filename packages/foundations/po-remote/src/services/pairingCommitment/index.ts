import { PAIRING_BASE32 } from '../../constants/remoteContract';

/** The platform hashes UTF-8 and returns unpadded base64url. */
export function clientCommitment(identityPublicKey: string, sha256: (message: string) => string): string {
  return sha256('po-pairing-commitment-v1\0' + identityPublicKey);
}
export function comparisonCode(
  hostPublicKey: string,
  requestId: string,
  commitment: string,
  sha256: (message: string) => string,
): string {
  const digest = sha256(['po-pairing-code-v1', hostPublicKey, requestId, commitment].join('\0'));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const prefix = [0, 1, 2, 3].reduce((value, index) => value * 64 + alphabet.indexOf(digest.charAt(index)), 0);
  return [19, 14, 9, 4].map((shift) => PAIRING_BASE32[(prefix >>> shift) & 31]).join('');
}
