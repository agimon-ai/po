import type { Path } from 'effect';
import { Hex } from 'effect/encoding';

export interface EnvironmentPartitionCrypto {
  sha256Hex(data: Uint8Array): string;
}

const MAX_HEX_BYTES = 96;
const textEncoder = new TextEncoder();

let boundEnvironmentPartitionCrypto: EnvironmentPartitionCrypto | undefined;

/** Bind synchronous SHA-256 hashing from the host crypto service. */
export function bindEnvironmentPartitionCrypto(crypto: EnvironmentPartitionCrypto): void {
  boundEnvironmentPartitionCrypto = crypto;
}

/**
 * Returns a canonical, collision-free, case-insensitive-FS-safe directory segment
 * derived from a stable environmentId (never a display label).
 */
export function environmentPartitionSegment(
  environmentId: string,
  crypto: EnvironmentPartitionCrypto | undefined = boundEnvironmentPartitionCrypto,
): string {
  if (typeof environmentId !== 'string' || !environmentId.trim()) {
    throw new Error('Environment ID must be a non-empty string');
  }
  const bytes = textEncoder.encode(environmentId);
  if (bytes.length > MAX_HEX_BYTES) {
    if (!crypto) {
      throw new Error('environmentPartitionSegment requires HostCrypto to be bound from composition.');
    }
    return `env-sha256-${crypto.sha256Hex(bytes)}`;
  }
  return `env-${Hex.encode(bytes)}`;
}

/**
 * Appends the environment partition segment below an already-canonicalized profiles directory.
 */
export function partitionProfilesDirectory(
  profilesDirectory: string,
  environmentId: string,
  paths: Pick<Path.Path, 'join'>,
  crypto?: EnvironmentPartitionCrypto,
): string {
  return paths.join(profilesDirectory, 'environments', environmentPartitionSegment(environmentId, crypto));
}
