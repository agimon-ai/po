import type { FederationPrincipal } from '@agimon-ai/po-core';

import type { LiveActivityRegistration, NativePushRegistration } from '../types/remoteContract';
import type { TrustedDevicePlatform } from './remoteContract';

/**
 * How a live session earned its cookie. Only a `pairing` session approved by QR may register a native
 * device, and a `device-key` session always needs a biometric step-up signature for gated actions.
 */
export type DeviceTrustKind = 'pairing-enrollment' | 'pairing' | 'passkey' | 'device-key';

export type DeviceTrust =
  | { kind: 'pairing-enrollment'; commitment: string; expiresAt: number; pairingId: string; pairedAt: number }
  | { kind: 'pairing' }
  | { kind: 'passkey' }
  | { kind: 'device-key'; trustedDeviceId: string };

/** A registered native device on disk. Private keys never leave the phone. */
export interface TrustedDeviceRecord {
  id: string;
  /** Base64url P-256 SPKI that signs silent reconnects. */
  identityPublicKey: string;
  /** Base64url P-256 SPKI unlocked only by biometrics; signs step-up. */
  stepUpPublicKey: string;
  label: string;
  platform: TrustedDevicePlatform;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds, bumped on every successful device sign-in. */
  lastSeenAt: number;
  /** Durable push routing metadata, never included in device views. */
  nativePush?: NativePushRegistration;
  liveActivity?: LiveActivityRegistration;
  liveActivityEnrollment?: FederationPrincipal & { generation: number };
  /** Owner enrollment at registration time. Missing legacy bindings mean generation 1. */
  nativePushEnrollment?: FederationPrincipal & { generation: number };
  /** Account association is independent of the two host-scoped pairing keys. */
  person?: FederationPrincipal;
  accountDeviceKeyId?: string;
  /** The device's Tailcat client key (`nodekey:` hex), allowed on this host's Tailcat listener until revoked. */
  tailcatNodeKey?: string;
}
