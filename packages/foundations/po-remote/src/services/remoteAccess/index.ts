import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import type { AuthPairingIdentity } from '@agimon-ai/po-core';
import { SEALED_HTTP_REPLAY_WINDOW, SEALED_KEY_PARAM } from '@agimon-ai/po-web-security';
import {
  createHostHandshake,
  resolveWebSecurityCrypto,
  type HostHandshake,
  type SealedChannel,
  type WebSecurityCryptoInput,
} from '@agimon-ai/po-web-security/node';
import { Effect, Result } from 'effect';
import { Base64, Base64Url, Hex } from 'effect/encoding';

import { TRUSTED_DEVICE_LIMIT } from '../../constants/remote';
import {
  COMMITMENT_CAPABILITY_PARAM,
  PAIRING_BASE32,
  BUNDLE_MINIMUM_REVISION_PARAM,
  BUNDLE_SIGNING_KEY_PARAM,
  PAIRING_PAGE_ROUTE,
  PAIRING_REQUEST_TTL_MS,
  REMOTE_PAIRING_REQUEST_TYPE,
  REMOTE_STATE_TYPE,
  COOKIE_CEILING_SECONDS,
} from '../../constants/remoteContract';
import { type DeviceTrust, type DeviceTrustKind } from '../../types/remote';
import type { NativePushRegistration, LiveActivityRegistration, RemoteChannelScope } from '../../types/remoteContract';
import type {
  BundlePairingTrust,
  PairingStatus,
  RemoteAccessSettings,
  RemoteAccessStateView,
  RemoteAccessStatus,
  RemoteAccessTransport,
  TunnelConfig,
  TunnelLauncher,
  TunnelAvailability,
  TunnelFailure,
  TunnelStartResult,
} from '../../types/remoteContract';
import { createDeviceAuth, type DeviceAuth, type EnrolledDevice } from '../deviceAuth';
import { cookieMaxAgeSeconds } from '../deviceSessions';
import {
  createDeviceChallenges,
  deviceAuthChallenge,
  deviceStepUpChallenge,
  type DeviceChallenges,
  isDeviceNonce,
  isOpaqueId,
  verifyAuthentication,
  verifyRegistration,
  verifyStepUp,
} from '../deviceTrust';
import {
  parseLiveActivityRegistration,
  parseNativePushRegistration,
  sameNativePushRegistration,
} from '../nativePushRegistration';
import { comparisonCode } from '../pairingCommitment';
import { createPairingFlow, type PairingFlow } from '../pairingFlow';
import { parseRemoteAccessSettings, serializeRemoteAccessSettings } from '../remoteAccessSettings';
import type { RemoteAccessStoreAsync } from '../remoteAccessStore';
import { nativePushEnrollmentRemoved } from '../remoteAccessStore/remoteAccessRecords';
import { sha256 } from '../remoteBytes';
import { type OriginPolicy, tunnelOriginPolicy } from '../remoteGuardPolicy';
import { type RemoteRunEffect, type RemoteTimer, standaloneRunEffect, standaloneTimer } from '../remoteJobs';
import { createWebAuthn, type PasskeySupport, type WebAuthn } from '../webauthn';
import type { StepUpAction, StoredCredential } from '../webauthnPolicy';

const TOKEN_BYTES = 32;
const TRUSTED_DEVICE_ID_BYTES = 16;
const PAIRING_TRUST: DeviceTrust = { kind: 'pairing' };
const PASSKEY_TRUST: DeviceTrust = { kind: 'passkey' };
/** Pairing QR fragment field naming the LAN certificate: base64url SHA-256 of its DER. Absent on a tunnel. */
const TLS_CERTIFICATE_PARAM = 'p';
/** Pairing QR fragment fields naming the private relay: its host route and the join capability. Fragment only, never sent to a server. */
const RELAY_ROUTE_PARAM = 'relay';
const RELAY_CAPABILITY_PARAM = 'cap';
/** Pairing QR fragment fields for Tailcat: the secret address and a client key allowed only while the code lives. */
const TAILCAT_ADDRESS_PARAM = 'tc';
const TAILCAT_KEY_PARAM = 'tk';
const SWEEP_INTERVAL_MS = 5 * 60_000;
/** Time for the response that changed the allowlist to leave through the Tailcat child about to be restarted. */
const TAILCAT_RESTART_GRACE_MS = 250;
const MS_PER_MINUTE = 60_000;
const TAILCAT_NODE_KEY = /^nodekey:[0-9a-f]{64}$/u;
/** Same-owner peer hosts allowed on the Tailcat listener at once; a full list admits no new peer. */
const MAX_TAILCAT_PEERS = 64;

/** The tunnel listener, bound by the host so this file never imports an HTTP server. */
export interface TunnelListener {
  port: number;
  /** `time-limit` lets the relay tell Po Cloud why it went, so a phone can say so instead of just Offline. */
  close: (reason?: 'time-limit') => Promise<void>;
  /**
   * Set only by the opt-in private-network listener. It is never a public origin: nothing that publishes
   * an address (federation, shares, passkeys, the tunnel intent) ever sees it.
   */
  lan?: { origin: string; certificateSha256: string };
  /**
   * Set only by the opt-in private relay. The origin is the hosted Cloud's, shared by every host, so it is
   * never a public origin of this computer: device signatures still bind this host's own channel key.
   */
  relay?: { origin: string; pairingRoute: string; capability: string };
  /**
   * Set only on a Tailcat tunnel. The origin is a fixed placeholder that device signatures bind; the secret
   * `tc...` address arrives from the launcher and is never a public origin.
   */
  tailcat?: { origin: string };
}

/**
 * A Tailcat client key: `privateKey` is the C API identity bundle the phone loads (`TailcatKit.Identity(json:)`),
 * `nodeKey` the entry for the host's allowlist. The bundle's pre-shared key only matters when an identity serves,
 * so a random one satisfies the format; dialing uses the PSK inside the `tc...` address.
 */
export function tailcatClientKey(hostCrypto: PoHostCryptoService): { privateKey: string; nodeKey: string } {
  if (!hostCrypto.generateKeyPairSync) throw new Error('Tailcat requires X25519 key generation.');
  const { privateKey, publicKey } = hostCrypto.generateKeyPairSync('x25519');
  // RFC 8410 X25519 SPKI and PKCS#8 have fixed DER headers followed by the 32 raw key bytes.
  const rawKey = (pem: string, prefix: string): string => {
    const der = Result.getOrThrow(Base64.decode(pem.replace(/-----[^-]+-----|\s/gu, '')));
    if (der.length !== prefix.length / 2 + 32 || Hex.encode(der.subarray(0, -32)) !== prefix)
      throw new Error('Invalid Tailcat X25519 key.');
    return Hex.encode(der.subarray(-32));
  };
  const nodeKey = 'nodekey:' + rawKey(publicKey, '302a300506032b656e032100');
  return {
    privateKey: JSON.stringify({
      private_key: `privkey:${rawKey(privateKey, '302e020100300506032b656e04220420')}`,
      public_key: nodeKey,
      preshared_key: `psk:${Hex.encode(crypto.getRandomValues(new Uint8Array(32)))}`,
    }),
    nodeKey,
  };
}

export interface RemoteAccessOptions {
  readonly hostCrypto: PoHostCryptoService;
  readonly webSecurityCrypto?: WebSecurityCryptoInput;
  bootId?: string;
  timer?: RemoteTimer;
  runEffect?: RemoteRunEffect;
  store: RemoteAccessStoreAsync;
  launchTunnel: TunnelLauncher;
  /** Binds a fresh loopback listener for the tunnel to point at; `tunnel` is the setting this start uses. */
  bindListener: (mode?: 'relay', tunnel?: TunnelConfig) => Promise<TunnelListener>;
  /** Current signed publication authenticated through the physical pairing display. */
  bundleTrust?: () => { publicKey: string; revision: number } | undefined;
  /**
   * Signs `po/host-channel-key/v1` fields with the same bundle signer the QR pins, so a reconnecting
   * phone can trust a fresh tunnel key. Undefined while no shell is published.
   */
  attestHost?: (fields: readonly string[]) => string | undefined;
  /** Removes ephemeral state owned by a paired device when its authorization ends. */
  onDeviceDropped?: (deviceId: string) => void;
  onNotice?: (message: string) => void;
  /** Frames only the local cockpit may see, such as an approval prompt. */
  broadcastLocal?: (frame: object) => void;
  /** Frames both local and remote pages see. */
  broadcastAll?: (frame: object) => void;
  /** Required for activity enrollment. Checks both session existence and authoritative device access. */
  liveActivityReaches?: (notificationId: string, sessionId: string) => boolean;
  /** Deletes the saved Tailcat server key, so the next start answers on a new address. */
  forgetTailcatAddress?: () => Promise<void>;
  /** The listener this instance binds when nothing is live yet. Defaults to `tunnel`. */
  transport?: RemoteAccessTransport;
  /** The host's last binary check, read synchronously so `state()` stays synchronous. */
  availability?: () => TunnelAvailability | undefined;
  now?: () => number;
}

export interface RemoteAccess {
  state(selfDeviceId?: string, forLocalCaller?: boolean): RemoteAccessStateView;
  settings(): RemoteAccessSettings;
  updateSettings(patch: Partial<RemoteAccessSettings>): Promise<RemoteAccessSettings>;
  tunnelPort(): number | undefined;
  /** The public origin the tunnel currently answers on, while one is up. */
  publicOrigin(): string | undefined;
  /** The private-network origin of the opt-in LAN listener, while it is up. Never a public origin. */
  lanOrigin(): string | undefined;
  /** Changes whenever the public origin is established or torn down. */
  publicOriginRevision(): number;
  tunnelPolicy(): OriginPolicy | undefined;
  /** An absolute deadline, preserved even when settings later disable or lengthen auto-close. */
  enable(closesAt?: number, mode?: 'relay'): Promise<{ ok: true } | { ok: false; error: string }>;
  disable(): Promise<void>;
  /** Retires a leaked Tailcat address: forgets the server key and, if Tailcat is on, restarts it on a new one. */
  rotateTailcatAddress(): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Mints the QR credential, separate manual code, and URL. Undefined while unavailable. */
  mintPairing():
    | ({
        code: string;
        manualCode: string;
        pairUrl: string;
        expiresAt: string;
        invitationGeneration: number;
        transport: RemoteAccessTransport;
      } & BundlePairingTrust)
    | undefined;
  bundleTrust(): BundlePairingTrust | undefined;
  claim(input: {
    code: string;
    userAgent: string | undefined;
    edgeIp: string | undefined;
    sourceAddress: string | undefined;
    accountRequired?: boolean;
    clientCommitment?: string;
  }): ReturnType<PairingFlow['claim']> & { approvalExpiresAt?: string; approvalRemainingMs?: number };
  pairingProofFailed(id: string, unavailable: boolean): void;
  resolveApproval(ref: string): string | undefined;
  consumeEnrollmentGrant(session: string, pairingId: string, pairedAt: number): string | undefined;
  federationResult(id: string, bound: boolean): void;
  confirmDevice(session: string, expected: unknown): boolean;
  pairingStatus(requestId: string): PairingStatus | undefined;
  /** Called only with the account resolved from the issuer's proof, never caller fields. */
  bindPairingAccount(requestId: string, account: AuthPairingIdentity): boolean;
  approve(requestId: string): ReturnType<PairingFlow['approve']>;
  deny(requestId: string): ReturnType<PairingFlow['deny']>;
  /** Turns an approved request into a session, exactly once. */
  redeem(requestId: string): (EnrolledDevice & { maxAgeSeconds: number }) | undefined;
  authorize(token: string | undefined, touch?: boolean): string | undefined;
  /** The account this live pairing names. Undefined never means a previously named member became the owner. */
  accountOf(deviceId: string): AuthPairingIdentity | undefined;
  /** Liveness check for a server-authenticated device identity, without extending expiry. */
  isDeviceAuthorized(deviceId: string): boolean;
  /** Bumps idle last-seen on valid authenticated WS application traffic; respects absolute expiry. */
  touch(deviceId: string): boolean;
  /** Mints a session for a device that proved a registered passkey. */
  sessionForPasskey(label: string, account?: AuthPairingIdentity): EnrolledDevice & { maxAgeSeconds: number };
  passkeys(): {
    support: () => PasskeySupport;
    list: () => readonly StoredCredential[];
    beginRegistration: WebAuthn['beginRegistration'];
    finishRegistration: WebAuthn['finishRegistration'];
    beginAuthentication: WebAuthn['beginAuthentication'];
    finishAuthentication: WebAuthn['finishAuthentication'];
    beginStepUp: WebAuthn['beginStepUp'];
    finishStepUp: WebAuthn['finishStepUp'];
    forget: (id: string) => Promise<boolean>;
  };
  /** Registers a native device from a sealed, QR-approved pairing session, exactly once. */
  registerTrustedDevice(
    sessionDeviceId: string,
    body: unknown,
  ): Promise<
    | { ok: true; trustedDeviceId: string; reconnectRequired?: true; pairingId?: string; pairedAt?: number }
    | { ok: false; reason: 'forbidden' | 'invalid' | 'full' | 'unavailable' | 'persistence' }
  >;
  /** Server derives durable ownership from a live device-key session. Undefined body clears self. */
  setNativePushRegistration(
    sessionDeviceId: string,
    body: unknown,
  ): Promise<{ ok: true; notificationId: string } | { ok: false; reason: 'forbidden' | 'invalid' | 'persistence' }>;
  listNativePushRegistrations(): Array<{ notificationId: string; registration: NativePushRegistration }>;
  /** Compare-and-clear protects a newly rotated token from a stale provider failure. */
  clearNativePushRegistration(notificationId: string, expectedRegistration: NativePushRegistration): Promise<boolean>;
  setLiveActivityRegistration(
    sessionDeviceId: string,
    body: unknown,
  ): Promise<
    | { ok: true; notificationId: string; registration: LiveActivityRegistration }
    | { ok: false; reason: 'forbidden' | 'invalid' | 'persistence' }
  >;
  listLiveActivityRegistrations(options?: {
    includeExpired?: boolean;
  }): Array<{ notificationId: string; registration: LiveActivityRegistration }>;
  clearLiveActivityRegistration(notificationId: string, activityId: string, expectedToken: string): Promise<boolean>;
  /** Public reconnect challenge with the same shape for known and unknown ids. */
  beginDeviceAuth(input: {
    trustedDeviceId: unknown;
    nonce: unknown;
  }):
    | { ok: true; challengeId: string; challenge: string; hostPublicKey: string; attestation: string }
    | { ok: false; reason: 'invalid' | 'unavailable' };
  /** Verifies a device sign-in, opens all three channels at once, and mints a session. */
  finishDeviceAuth(body: unknown): Promise<(EnrolledDevice & { maxAgeSeconds: number }) | undefined>;
  beginDeviceStepUp(
    sessionDeviceId: string,
    action: StepUpAction,
  ): { ceremonyId: string; challenge: string; kind: 'device-key' } | undefined;
  finishDeviceStepUp(sessionDeviceId: string, action: StepUpAction, ceremonyId: unknown, signature: unknown): boolean;
  /** Removes the stored device and ends every live session, channel, and socket it holds. */
  revokeTrustedDevice(id: string): Promise<boolean>;
  /**
   * Allows a same-owner peer host's tailcat client key on this Tailcat listener and answers this host's tailcat
   * address, or undefined when Tailcat is not serving. The caller has already verified the peer's host proof.
   */
  admitTailcatPeer(hostId: string, nodeKey: string): string | undefined;
  /** Drops every peer key whose host is not listed, so a host leaving the roster stops knocking. */
  retainTailcatPeers(hostIds: ReadonlySet<string>): void;
  trustKind(deviceId: string): DeviceTrustKind | undefined;
  /** The trusted device a session signed back in as with its device key. Undefined for a first pairing. */
  trustedDeviceOf(deviceId: string): string | undefined;
  /**
   * Whether this action needs a fresh gesture that has not been supplied. Always true for a device-key
   * session; otherwise only where passkeys are supported.
   */
  stepUpRequired(action: StepUpAction, deviceId?: string): boolean;
  /** The host's ephemeral public key for this tunnel, delivered after QR pairing or passkey sign-in. */
  channelPublicKey(): string | undefined;
  /** Completes one purpose-bound sealed channel against a fresh device key. */
  openChannel(deviceId: string, scope: RemoteChannelScope, clientPublicKey: string): boolean;
  channelFor(deviceId: string, scope: RemoteChannelScope): SealedChannel | undefined;
  revokeDevice(id: string): Promise<boolean>;
  isDeviceConnected(deviceId: string): boolean;
  /** Registers a remote socket against its device so revocation closes it immediately. */
  trackSocket(deviceId: string, close: (code: number, reason: string) => void): () => void;
  close(): Promise<void>;
}

function bundlePairingTrust(
  hostCrypto: PoHostCryptoService,
  value: { publicKey: string; revision: number } | undefined,
): BundlePairingTrust | undefined {
  if (value === undefined) return undefined;
  return {
    ...value,
    fingerprint: Hex.encode(sha256(hostCrypto, Result.getOrThrow(Base64Url.decode(value.publicKey)))),
  };
}

/** What a screen needs to name the running method, without the token or config file it was started with. */
function withoutFiles(tunnel: TunnelConfig): TunnelConfig {
  return tunnel.kind === 'named' ? { kind: 'named', hostname: tunnel.hostname } : tunnel;
}

function withoutProfiles(settings: RemoteAccessSettings): RemoteAccessSettings {
  const { tunnelProfiles: _profiles, ...rest } = settings;
  return rest;
}

// Shared across both transports and remounts within this daemon.
let daemonBootId: string | undefined;
let approvalSequence = 0;
export function createRemoteAccess(options: RemoteAccessOptions): RemoteAccess {
  const { hostCrypto } = options;
  const notice = options.onNotice ?? ((): void => {});
  const now = options.now ?? ((): number => Date.now());
  const broadcastLocal = options.broadcastLocal ?? ((): void => {});
  const broadcastAll = options.broadcastAll ?? ((): void => {});

  let settings = options.store.settings();
  let status: RemoteAccessStatus = 'off';
  let startupGeneration = 0;
  let listener: TunnelListener | undefined;
  let stopTunnel: (() => Promise<void>) | undefined;
  let tunnelStartup: { controller: AbortController; outcome: Promise<TunnelStartResult> } | undefined;
  let publicOrigin: string | undefined;
  let lan: TunnelListener['lan'];
  let relay: TunnelListener['relay'];
  let tailcat: { origin: string; address: string; config: TunnelConfig } | undefined;
  /** The whole tunnel config this run started with, file paths included, so any later edit reads as unapplied. */
  let runningConfig: TunnelConfig | undefined;
  /** The `tk` client key, allowed on the Tailcat listener only until the pairing code it rode with expires. */
  let tailcatPairingKey: { privateKey: string; nodeKey: string; expiresAt: number } | undefined;
  let tailcatPairingTimer: (() => void) | undefined;
  /** The allowlist the running Tailcat child was started with. */
  let tailcatAllow = '';
  let tailcatRestart: Promise<void> = Promise.resolve();
  /** Peer host id to its client key. In memory only: a restart forgets them until each peer swaps again. */
  const tailcatPeers = new Map<string, string>();
  let publicOriginRevision = 0;
  let policy: OriginPolicy | undefined;
  let startedAt: number | undefined;
  let closesAt: number | undefined;
  let failure: string | undefined;
  let failureKind: TunnelFailure | undefined;
  /** When auto-close last ended this connection, so the owner sees why it is off. */
  let closedAtLimit: number | undefined;
  let autoCloseTimer: (() => void) | undefined;
  /** One handshake per tunnel; its public half goes in every QR while the tunnel lives. */
  let handshake: HostHandshake | undefined;
  const channels = new Map<string, SealedChannel>();
  const deviceChallenges: DeviceChallenges = createDeviceChallenges({ now });
  const sockets = new Map<string, Set<(code: number, reason: string) => void>>();

  /** What every device signature binds to: the configured LAN origin, or the tunnel's. Never a request header. */
  const signedOrigin = (): string | undefined => lan?.origin ?? relay?.origin ?? tailcat?.origin ?? publicOrigin;
  /** Never empty by accident: no trusted key and no live pairing key yields an empty list, which the launcher turns into `--allow=none`. */
  const tailcatAllowList = (): string[] =>
    [
      ...new Set([
        ...options.store.trustedDevices().flatMap((record) => record.tailcatNodeKey ?? []),
        ...(tailcatPairingKey !== undefined && tailcatPairingKey.expiresAt > now() ? [tailcatPairingKey.nodeKey] : []),
        ...tailcatPeers.values(),
      ]),
    ].sort();
  const channelKey = (deviceId: string, scope: RemoteChannelScope): string => `${deviceId}:${scope}`;
  const dropDeviceAccess = (deviceId: string, reason: 'revoked' | 'expired'): void => {
    options.onDeviceDropped?.(deviceId);
    for (const scope of ['session', 'protocol', 'http'] as const) channels.delete(channelKey(deviceId, scope));
    const held = sockets.get(deviceId);
    sockets.delete(deviceId);
    for (const close of held ?? []) {
      try {
        close(1008, `device ${reason}`);
      } catch {
        // The socket is already gone.
      }
    }
  };

  const timer = options.timer ?? standaloneTimer;
  const runEffect = options.runEffect ?? standaloneRunEffect;
  const devices: DeviceAuth = createDeviceAuth({
    hostCrypto,
    timer,
    settings: () => settings,
    now,
    onNotice: notice,
    onDrop: (record, reason) => dropDeviceAccess(record.id, reason),
  });

  const webauthn: WebAuthn = createWebAuthn({
    publicOrigin: () => publicOrigin,
    credentials: () => options.store.credentials(),
    saveCredential: (credential) => options.store.saveCredential(credential),
    removeCredential: (id) => options.store.removeCredential(id),
    accountForCaller: (caller) =>
      caller.startsWith('device:')
        ? devices.list().find((record) => record.id === caller.slice('device:'.length))?.account
        : undefined,
    now,
    onNotice: notice,
  });

  const transportOf = (): RemoteAccessTransport => (lan ? 'lan' : relay ? 'relay' : (options.transport ?? 'tunnel'));
  const bootId = options.bootId ?? (daemonBootId ??= Hex.encode(crypto.getRandomValues(new Uint8Array(8))));
  let invitationState: NonNullable<RemoteAccessStateView['invitationState']> = 'none';
  let invitationExpiry = 0;
  let cancelInvitation: (() => void) | undefined;
  const notifyLocal = () => broadcastLocal({ type: REMOTE_PAIRING_REQUEST_TYPE, state: view(undefined, true) });
  const pairing: PairingFlow = createPairingFlow({
    approvalRef: () => {
      const entropy = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => PAIRING_BASE32[byte & 31]).join(
        '',
      );
      return ['pair', transportOf(), bootId.slice(0, 16), entropy, ++approvalSequence].join('_');
    },
    randomToken: () => Base64Url.encode(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))),
    randomManualCode: () => {
      // Reject the incomplete upper interval to keep every eight-digit code equiprobable.
      const range = 100_000_000;
      const sample = new Uint32Array(1);
      do crypto.getRandomValues(sample);
      while (sample[0] >= Math.floor(2 ** 32 / range) * range);
      return (sample[0] % range).toString().padStart(8, '0');
    },
    digest: (token) => Hex.encode(sha256(hostCrypto, token)),
    now,
    onNotice: notice,
  });

  const stopSweeper = timer(
    () => {
      devices.sweep();
      pairing.sweep();
    },
    SWEEP_INTERVAL_MS,
    true,
  );

  function publish(): void {
    broadcastAll({ type: REMOTE_STATE_TYPE, state: view(undefined, false) });
  }

  function view(selfDeviceId: string | undefined, forLocalCaller: boolean): RemoteAccessStateView {
    const selfTrust = selfDeviceId === undefined ? undefined : devices.trustOf(selfDeviceId);
    const selfTrustedDeviceId = selfTrust?.kind === 'device-key' ? selfTrust.trustedDeviceId : undefined;
    const transport = transportOf();
    const available = transport === 'tunnel' ? options.availability?.() : undefined;
    const running = transport === 'tunnel' && status !== 'off' && status !== 'failed' ? runningConfig : undefined;
    return {
      status,
      transport,
      ...(publicOrigin === undefined ? {} : { publicUrl: publicOrigin }),
      ...(startedAt === undefined ? {} : { startedAt: new Date(startedAt).toISOString() }),
      ...(closesAt === undefined ? {} : { closesAt: new Date(closesAt).toISOString() }),
      ...(failure === undefined ? {} : { error: failure }),
      ...(failure === undefined || failureKind === undefined ? {} : { failure: failureKind }),
      ...(available === undefined ? {} : { available: { ...available } }),
      ...(closedAtLimit === undefined || status !== 'off'
        ? {}
        : { closedAtLimit: new Date(closedAtLimit).toISOString() }),
      ...(running === undefined
        ? {}
        : {
            runningTunnel: withoutFiles(running),
            restartRequired: JSON.stringify(running) !== JSON.stringify(settings.tunnel),
          }),
      invitationGeneration: pairing.generation(),
      invitationState: invitationState === 'active' && now() >= invitationExpiry ? 'expired' : invitationState,
      ...(forLocalCaller ? { correlations: pairing.correlations() } : {}),
      devices: devices.list().map((record) => ({
        id: record.id,
        trustKind: record.trust.kind,
        label: record.label,
        userAgent: record.userAgent,
        createdAt: new Date(record.createdAt).toISOString(),
        lastSeenAt: new Date(record.lastSeenAt).toISOString(),
        self: record.id === selfDeviceId,
      })),
      // A paired phone must never see the approval queue: a device that can
      // approve devices makes its own access permanent, which is exactly what
      // host confirmation exists to prevent.
      pending: forLocalCaller
        ? pairing.pending().map((request) => ({
            id: request.approvalRef,
            approvalRef: request.approvalRef,
            transport,
            invitationGeneration: request.invitationGeneration,
            accountProofStatus: request.accountProofStatus,
            ...(request.account ? { account: { ...request.account } } : {}),
            commitmentBound: !!request.commitment,
            ...(request.commitment && handshake
              ? {
                  comparisonCode: comparisonCode(handshake.publicKey, request.id, request.commitment, (message) =>
                    Base64Url.encode(sha256(hostCrypto, message)),
                  ),
                }
              : {}),
            approvalExpiresAt: new Date(request.createdAt + PAIRING_REQUEST_TTL_MS).toISOString(),
            approvalRemainingMs: Math.max(0, request.createdAt + PAIRING_REQUEST_TTL_MS - now()),
            userAgent: request.userAgent,
            edgeIp: request.edgeIp,
            createdAt: new Date(request.createdAt).toISOString(),
            expiresAt: new Date(request.createdAt + PAIRING_REQUEST_TTL_MS).toISOString(),
          }))
        : [],
      trustedDevices: options.store.trustedDevices().map((record) => ({
        id: record.id,
        label: record.label,
        platform: record.platform,
        createdAt: new Date(record.createdAt).toISOString(),
        lastSeenAt: new Date(record.lastSeenAt).toISOString(),
        self: selfTrustedDeviceId !== undefined && record.id === selfTrustedDeviceId,
      })),
      // Remembered profiles can name token and config files, which a paired device has no business reading.
      settings: forLocalCaller ? settings : withoutProfiles(settings),
    };
  }

  function armAutoClose(): void {
    autoCloseTimer?.();
    autoCloseTimer = undefined;
    if (status !== 'on' && status !== 'starting') return;
    if (settings.autoCloseEnabled) {
      const at = now() + settings.autoCloseMinutes * MS_PER_MINUTE;
      closesAt = closesAt === undefined ? at : Math.min(closesAt, at);
    }
    if (closesAt === undefined) return;
    autoCloseTimer = timer(
      () => {
        notice('remote access reached its time limit; closing');
        closedAtLimit = now();
        void disable();
      },
      Math.max(0, closesAt - now()),
    );
  }

  /**
   * Restarts the Tailcat child when its allowlist changed, one restart at a time. Tailcat reads `--allow` only at
   * start, so this is how an approval lands and how a revoked key stops knocking. A failed restart turns the
   * connection off rather than leave a stale allowlist running.
   */
  function syncTailcat(): void {
    tailcatRestart = tailcatRestart.then(async () => {
      if (tailcatAllowList().join(',') === tailcatAllow) return;
      // A phone registering or revoking over Tailcat is waiting on this very child for its answer.
      // Revoked sessions and channels are already closed, so the old key knocking a moment longer opens nothing.
      await runEffect(
        Effect.callback<void>((resume) => {
          const cancel = timer(() => resume(Effect.void), TAILCAT_RESTART_GRACE_MS);
          return Effect.sync(() => cancel());
        }),
      );
      const generation = startupGeneration;
      const running = tailcat;
      const bound = listener;
      if (running === undefined || bound === undefined || status !== 'on') return;
      const allow = tailcatAllowList();
      if (allow.join(',') === tailcatAllow) return;
      const previous = stopTunnel;
      stopTunnel = undefined;
      await previous?.().catch(() => undefined);
      if (generation !== startupGeneration) return;
      const controller = new AbortController();
      const launching = options.launchTunnel({
        port: bound.port,
        config: running.config,
        allow,
        signal: controller.signal,
      });
      const startup = { controller, outcome: launching };
      tunnelStartup = startup;
      const outcome = await launching;
      // Teardown took the startup over, and stops it itself.
      if (tunnelStartup !== startup) return;
      tunnelStartup = undefined;
      if (!outcome.ok) {
        await teardown();
        status = 'failed';
        failure = outcome.message;
        failureKind = outcome.failure;
        notice(`remote access failed: Tailcat could not restart. ${outcome.message}`);
        publish();
        return;
      }
      stopTunnel = outcome.stop;
      tailcatAllow = allow.join(',');
      tailcat = { ...running, address: outcome.publicOrigin };
      notice(`Tailcat restarted with ${String(allow.length)} allowed device key(s)`);
    });
  }

  /**
   * The `tk` private key for a code expiring at `expiresAt`. A live key is reused and its window extended, so
   * minting a fresh QR does not restart the child; only a new or dropped key does.
   */
  function livePairingKey(expiresAt: number): string {
    if (tailcatPairingKey === undefined || tailcatPairingKey.expiresAt <= now()) {
      tailcatPairingKey = { ...tailcatClientKey(hostCrypto), expiresAt };
    } else {
      tailcatPairingKey.expiresAt = expiresAt;
    }
    tailcatPairingTimer?.();
    tailcatPairingTimer = timer(
      () => {
        dropTailcatPairingKey();
        syncTailcat();
      },
      Math.max(0, expiresAt - now()),
    );
    syncTailcat();
    return tailcatPairingKey.privateKey;
  }

  function dropTailcatPairingKey(): void {
    tailcatPairingTimer?.();
    tailcatPairingTimer = undefined;
    tailcatPairingKey = undefined;
  }
  /** Everything teardown has to do, in the order it has to happen. */
  async function teardown(): Promise<void> {
    startupGeneration += 1;
    autoCloseTimer?.();
    autoCloseTimer = undefined;
    closesAt = undefined;
    // Sockets first. An upgraded socket has left the HTTP server's connection
    // tracking, so closing the listener does not touch it: without this a
    // paired phone keeps driving the agent after remote access is switched off.
    for (const held of sockets.values()) {
      for (const close of held) {
        try {
          close(1008, 'remote access revoked');
        } catch {
          // The socket is already gone, which is the outcome we wanted.
        }
      }
    }
    sockets.clear();
    const starting = tunnelStartup;
    tunnelStartup = undefined;
    starting?.controller.abort();
    // A launcher may settle long after abort. Revoke its listener immediately,
    // rather than leaving public routes exposed while waiting for that outcome.
    const closingListener = listener
      ?.close(closedAtLimit === undefined ? undefined : 'time-limit')
      .catch(() => undefined);
    listener = undefined;
    const startingOutcome = await starting?.outcome.catch(() => undefined);
    if (startingOutcome?.ok === true) await startingOutcome.stop().catch(() => undefined);
    await stopTunnel?.().catch(() => undefined);
    stopTunnel = undefined;
    await closingListener;
    if (publicOrigin !== undefined) publicOriginRevision += 1;
    publicOrigin = undefined;
    lan = undefined;
    relay = undefined;
    tailcat = undefined;
    runningConfig = undefined;
    tailcatAllow = '';
    dropTailcatPairingKey();
    policy = undefined;
    startedAt = undefined;
    cancelInvitation?.();
    pairing.clear();
    if (invitationState !== 'none') {
      invitationState = 'invalidated';
      notifyLocal();
    }
    webauthn.clearChallenges();
    // Challenges are bound to this tunnel's key. Trusted devices stay on disk, like passkeys.
    deviceChallenges.clear();
    handshake = undefined;
    channels.clear();
    // Sessions go; passkeys and any other durable credential do not, so
    // switching back on does not mean enrolling every device again.
    devices.revokeAll();
  }

  async function disable(): Promise<void> {
    if (status === 'off') return;
    await teardown();
    status = 'off';
    failure = undefined;
    failureKind = undefined;
    notice('remote access off');
    publish();
  }

  const access: RemoteAccess = {
    state: (selfDeviceId, forLocalCaller = false) => view(selfDeviceId, forLocalCaller),
    settings: () => settings,
    publicOrigin: () => publicOrigin,
    lanOrigin: () => lan?.origin,
    publicOriginRevision: () => publicOriginRevision,

    async updateSettings(patch) {
      // Through the parser rather than spread straight in, so a value out of
      // range is clamped now instead of silently differing until the next load.
      const parsed = parseRemoteAccessSettings(
        serializeRemoteAccessSettings({
          ...settings,
          ...patch,
          // By kind, so a save that edited one method never overwrites what another editor saved for the other.
          tunnelProfiles: { ...settings.tunnelProfiles, ...patch.tunnelProfiles },
        }) as Record<string, unknown>,
      );
      for (const warning of parsed.warnings) notice(`remote access settings: ${warning}`);
      settings = parsed.settings;
      await options.store.save(settings);
      // Settings may shorten an existing deadline, but never remove or extend it.
      devices.reschedule();
      armAutoClose();
      publish();
      return settings;
    },

    tunnelPort: () => (relay === undefined ? listener?.port : undefined),
    tunnelPolicy: () => policy,

    async enable(deadline, mode) {
      if (status === 'on' || status === 'starting') {
        if (mode === 'relay' && !relay) return { ok: false, error: 'Turn off the current connection first.' };
        return { ok: true };
      }
      if (
        deadline !== undefined &&
        (!Number.isFinite(deadline) || !Number.isFinite(new Date(deadline).getTime()) || deadline <= now())
      )
        return { ok: false, error: 'The tunnel deadline is invalid or expired.' };
      const generation = ++startupGeneration;
      const tunnelConfig = settings.tunnel;
      runningConfig = tunnelConfig;
      closesAt = deadline;
      status = 'starting';
      failure = undefined;
      failureKind = undefined;
      closedAtLimit = undefined;
      armAutoClose();
      publish();

      let bound: TunnelListener;
      try {
        bound = await options.bindListener(mode, tunnelConfig);
        if (mode === 'relay' && !bound.relay) {
          await bound.close();
          throw new Error('Po Cloud relay is not configured.');
        }
      } catch (error) {
        if (generation !== startupGeneration) return { ok: false, error: 'Tunnel startup was cancelled.' };
        autoCloseTimer?.();
        autoCloseTimer = undefined;
        closesAt = undefined;
        status = 'failed';
        failure = `The tunnel listener could not bind: ${error instanceof Error ? error.message : String(error)}`;
        publish();
        return { ok: false, error: failure };
      }
      if (generation !== startupGeneration) {
        await bound.close();
        return { ok: false, error: 'Tunnel startup was cancelled.' };
      }
      listener = bound;
      if (closesAt !== undefined && closesAt <= now()) {
        await disable();
        return { ok: false, error: 'The tunnel deadline expired during startup.' };
      }
      if (bound.lan !== undefined) {
        // The private-network listener starts no tunnel and publishes no origin: it is the whole exposure.
        lan = bound.lan;
        policy = tunnelOriginPolicy(lan.origin);
        handshake = createHostHandshake(resolveWebSecurityCrypto(options.webSecurityCrypto));
        startedAt = now();
        status = 'on';
        armAutoClose();
        notice(`remote access on for the local network at ${lan.origin}`);
        publish();
        return { ok: true };
      }
      if (bound.relay !== undefined) {
        // The outbound relay starts no tunnel and binds no socket: the host dials out and the broker carries bytes.
        relay = bound.relay;
        policy = tunnelOriginPolicy(relay.origin);
        handshake = createHostHandshake(resolveWebSecurityCrypto(options.webSecurityCrypto));
        startedAt = now();
        status = 'on';
        armAutoClose();
        notice('remote access on through the private relay');
        publish();
        return { ok: true };
      }
      const controller = new AbortController();
      const tailcatAllowed = bound.tailcat === undefined ? undefined : tailcatAllowList();
      const launching = options.launchTunnel({
        port: bound.port,
        config: tunnelConfig,
        signal: controller.signal,
        ...(tailcatAllowed === undefined ? {} : { allow: tailcatAllowed }),
        acceptOrigin: (origin) => {
          if (generation === startupGeneration) policy = tunnelOriginPolicy(origin);
        },
      });
      const startup = { controller, outcome: launching };
      tunnelStartup = startup;
      const outcome = await launching;
      if (tunnelStartup !== startup || controller.signal.aborted) {
        return { ok: false, error: 'Tunnel startup was cancelled.' };
      }
      tunnelStartup = undefined;
      if (!outcome.ok) {
        await teardown();
        status = 'failed';
        failure = outcome.message;
        failureKind = outcome.failure;
        notice(`remote access failed: ${outcome.message}`);
        publish();
        return { ok: false, error: outcome.message };
      }
      stopTunnel = outcome.stop;
      if (closesAt !== undefined && closesAt <= now()) {
        await disable();
        return { ok: false, error: 'The tunnel deadline expired during startup.' };
      }
      // A fresh key pair per tunnel: the QR is the only place its public half
      // travels, so it must not outlive the code that carried it.
      handshake = createHostHandshake(resolveWebSecurityCrypto(options.webSecurityCrypto));
      if (bound.tailcat !== undefined && tailcatAllowed !== undefined) {
        // The launcher's origin is the secret address: it is kept apart and never published or logged.
        tailcat = { origin: bound.tailcat.origin, address: outcome.publicOrigin, config: tunnelConfig };
        tailcatAllow = tailcatAllowed.join(',');
        policy = tunnelOriginPolicy(bound.tailcat.origin);
        startedAt = now();
        status = 'on';
        armAutoClose();
        notice('remote access on through Tailcat');
        publish();
        return { ok: true };
      }
      if (publicOrigin !== outcome.publicOrigin) publicOriginRevision += 1;
      publicOrigin = outcome.publicOrigin;
      policy = tunnelOriginPolicy(outcome.publicOrigin);
      startedAt = now();
      status = 'on';
      armAutoClose();
      notice(`remote access on at ${outcome.publicOrigin}`);
      publish();
      return { ok: true };
    },

    disable,

    async rotateTailcatAddress() {
      if (options.forgetTailcatAddress === undefined) return { ok: false, error: 'Tailcat is unavailable.' };
      const wasOn = tailcat !== undefined;
      // Off first, so the old address stops answering before its key is gone. Every device scans again.
      if (wasOn) await disable();
      await options.forgetTailcatAddress();
      notice('Tailcat address rotated');
      return wasOn ? await access.enable() : { ok: true };
    },

    mintPairing() {
      const origin = signedOrigin();
      if (status !== 'on' || origin === undefined || handshake === undefined) return undefined;
      const trust = bundlePairingTrust(hostCrypto, options.bundleTrust?.());
      if (trust === undefined) return undefined;
      cancelInvitation?.();
      if (invitationState === 'active' && now() < invitationExpiry) {
        invitationState = 'replaced';
        notifyLocal();
      }
      const { code, manualCode, expiresAt } = pairing.mintCode();
      invitationExpiry = expiresAt;
      invitationState = 'active';
      const invitationGeneration = pairing.generation();
      cancelInvitation = timer(() => {
        if (pairing.generation() === invitationGeneration && invitationState === 'active') {
          invitationState = 'expired';
          notifyLocal();
        }
      }, expiresAt - now());
      notifyLocal();
      // The token, channel key, signer key, and publication floor ride in the fragment,
      // so the relay never observes the values used to authenticate either channel.
      const fragment = new URLSearchParams({
        c: code,
        [COMMITMENT_CAPABILITY_PARAM]: '1',
        [SEALED_KEY_PARAM]: handshake.publicKey,
        [BUNDLE_SIGNING_KEY_PARAM]: trust.publicKey,
        [BUNDLE_MINIMUM_REVISION_PARAM]: String(trust.revision),
        ...(lan === undefined ? {} : { [TLS_CERTIFICATE_PARAM]: lan.certificateSha256 }),
        ...(relay === undefined
          ? {}
          : { [RELAY_ROUTE_PARAM]: relay.pairingRoute, [RELAY_CAPABILITY_PARAM]: relay.capability }),
        ...(tailcat === undefined
          ? {}
          : { [TAILCAT_ADDRESS_PARAM]: tailcat.address, [TAILCAT_KEY_PARAM]: livePairingKey(expiresAt) }),
      });
      return {
        code,
        manualCode,
        invitationGeneration,
        transport: transportOf(),
        pairUrl: `${origin}${PAIRING_PAGE_ROUTE}#${fragment.toString()}`,
        expiresAt: new Date(expiresAt).toISOString(),
        ...trust,
      };
    },

    bundleTrust: () => bundlePairingTrust(hostCrypto, options.bundleTrust?.()),

    claim(input) {
      const outcome = pairing.claim(input);
      if (outcome.ok) {
        cancelInvitation?.();
        invitationState = 'claimed';
        notifyLocal();
        const deadline = pairing.find(outcome.requestId)!.createdAt + PAIRING_REQUEST_TTL_MS;
        return {
          ...outcome,
          approvalExpiresAt: new Date(deadline).toISOString(),
          approvalRemainingMs: Math.max(0, deadline - now()),
        };
      }
      return outcome;
    },

    pairingProofFailed(id, unavailable) {
      if (pairing.proofFailed(id, unavailable)) notifyLocal();
    },
    resolveApproval: (ref) => pairing.byRef(ref)?.id,
    consumeEnrollmentGrant(session, pairingId, pairedAt) {
      devices.sweep();
      const trust = devices.trustOf(session);
      if (trust?.kind !== 'device-key') return undefined;
      const request = pairing.byDevice(trust.trustedDeviceId);
      if (
        !request?.grant ||
        request.trustedDeviceId !== trust.trustedDeviceId ||
        request.pairingId !== pairingId ||
        request.grant.pairedAt !== pairedAt ||
        request.grant.expiresAt <= now()
      )
        return undefined;
      delete request.grant;
      return trust.trustedDeviceId;
    },
    federationResult(id, bound) {
      const request = pairing.byDevice(id);
      if (request?.correlation && request.correlation.federationStatus !== 'bound') {
        request.correlation.federationStatus = bound ? 'bound' : 'binding_failed';
        notifyLocal();
      }
    },
    confirmDevice(session, expected) {
      devices.sweep();
      const trust = devices.trustOf(session);
      if (trust?.kind !== 'device-key' || (expected !== undefined && trust.trustedDeviceId !== expected)) return false;
      const request = pairing.byDevice(trust.trustedDeviceId);
      if (request?.correlation) {
        request.correlation.stage = 'phone_confirmed';
        notifyLocal();
      }
      return true;
    },
    pairingStatus: (requestId) => pairing.status(requestId),

    bindPairingAccount(requestId, account) {
      const bound = pairing.bindAccount(requestId, account);
      if (bound) broadcastLocal({ type: REMOTE_PAIRING_REQUEST_TYPE, state: view(undefined, true) });
      return bound;
    },

    approve(requestId) {
      const outcome = pairing.approve(requestId);
      if (outcome === 'approved') broadcastLocal({ type: REMOTE_PAIRING_REQUEST_TYPE, state: view(undefined, true) });
      return outcome;
    },

    deny(requestId) {
      if (pairing.status(requestId) === 'expired') return 'settled';
      const outcome = pairing.deny(requestId);
      if (outcome === 'denied') broadcastLocal({ type: REMOTE_PAIRING_REQUEST_TYPE, state: view(undefined, true) });
      return outcome;
    },

    redeem(requestId) {
      const approved = pairing.consume(requestId);
      if (approved === undefined) return undefined;
      const enrolled = devices.enrol({
        userAgent: approved.userAgent,
        trust: PAIRING_TRUST,
        account: approved.account,
      });
      const request = pairing.find(requestId)!;
      request.pairingId = enrolled.record.id;
      if (request.commitment) {
        const pairedAt = enrolled.record.createdAt;
        const trust: DeviceTrust = {
          kind: 'pairing-enrollment',
          pairingId: enrolled.record.id,
          pairedAt,
          commitment: request.commitment,
          expiresAt: pairedAt + 60_000,
        };
        devices.setTrust(enrolled.record.id, trust);
        enrolled.record.trust = trust;
      }
      notifyLocal();
      publish();
      return {
        ...enrolled,
        maxAgeSeconds: request.commitment ? 60 : cookieMaxAgeSeconds(settings, COOKIE_CEILING_SECONDS),
      };
    },

    authorize: (token, touch) => devices.verify(token, touch)?.id,
    accountOf(deviceId) {
      devices.sweep();
      const account = devices.list().find((record) => record.id === deviceId)?.account;
      return account && { ...account };
    },
    isDeviceAuthorized(deviceId) {
      devices.sweep();
      return listener !== undefined && devices.list().some((record) => record.id === deviceId);
    },
    touch(deviceId) {
      return listener !== undefined && devices.touch(deviceId);
    },

    sessionForPasskey(label, account) {
      const enrolled = devices.enrol({ userAgent: label, trust: PASSKEY_TRUST, account });
      publish();
      return { ...enrolled, maxAgeSeconds: cookieMaxAgeSeconds(settings, COOKIE_CEILING_SECONDS) };
    },

    passkeys: () => ({
      support: () => webauthn.support(),
      list: () => options.store.credentials(),
      // Wrapped rather than passed by reference: an unbound method carries
      // whatever `this` the caller happens to have.
      beginRegistration: async (caller, label) => await webauthn.beginRegistration(caller, label),
      finishRegistration: async (ceremonyId, caller, response, label) =>
        await webauthn.finishRegistration(ceremonyId, caller, response, label),
      beginAuthentication: async (caller) => await webauthn.beginAuthentication(caller),
      finishAuthentication: async (ceremonyId, caller, response) =>
        await webauthn.finishAuthentication(ceremonyId, caller, response),
      beginStepUp: async (caller, action) => await webauthn.beginStepUp(caller, action),
      finishStepUp: async (ceremonyId, caller, action, response) =>
        await webauthn.finishStepUp(ceremonyId, caller, action, response),
      forget: async (id) => {
        const forgotten = await options.store.removeCredential(id);
        if (forgotten) publish();
        return forgotten;
      },
    }),

    async registerTrustedDevice(sessionDeviceId, body) {
      const origin = signedOrigin();
      if (origin === undefined || handshake === undefined) return { ok: false, reason: 'unavailable' };
      devices.sweep();
      const trust = devices.trustOf(sessionDeviceId);
      const verdict = verifyRegistration({
        hostCrypto,
        webSecurityCrypto: resolveWebSecurityCrypto(options.webSecurityCrypto),
        origin,
        hostPublicKey: handshake.publicKey,
        sessionDeviceId,
        trust,
        body,
      });
      if (!verdict.ok && trust?.kind === 'pairing-enrollment') {
        devices.revoke(sessionDeviceId);
        publish();
        return { ok: false, reason: 'forbidden' };
      }
      if (!verdict.ok) return { ok: false, reason: verdict.reason === 'not-pairing' ? 'forbidden' : 'invalid' };
      // Over Tailcat a device without its own key could never come back once the pairing key is dropped.
      if (tailcat !== undefined && verdict.tailcatNodeKey === undefined) return { ok: false, reason: 'invalid' };
      if (options.store.trustedDevices().length >= TRUSTED_DEVICE_LIMIT) return { ok: false, reason: 'full' };
      const at = now();
      const trustedDeviceId = Base64Url.encode(crypto.getRandomValues(new Uint8Array(TRUSTED_DEVICE_ID_BYTES)));
      const saved = await options.store.saveTrustedDevice({
        id: trustedDeviceId,
        identityPublicKey: verdict.identityPublicKey,
        stepUpPublicKey: verdict.stepUpPublicKey,
        label: verdict.label,
        platform: verdict.platform,
        ...(verdict.tailcatNodeKey === undefined ? {} : { tailcatNodeKey: verdict.tailcatNodeKey }),
        createdAt: at,
        lastSeenAt: at,
      });
      if (!saved) return { ok: false, reason: 'persistence' };
      if (tailcat !== undefined) {
        // The device's own key replaces the pairing key in one restart.
        dropTailcatPairingKey();
        syncTailcat();
      }
      const request = pairing.byDevice(sessionDeviceId);
      if (request?.correlation) {
        request.trustedDeviceId = trustedDeviceId;
        request.correlation.stage = 'key_registered';
      }
      if (trust?.kind === 'pairing-enrollment') {
        if (request) request.grant = { pairedAt: trust.pairedAt, expiresAt: at + 120_000 };
        // Remove routing synchronously. Only the in-flight handler retains its response sealer.
        devices.revoke(sessionDeviceId);
        notifyLocal();
        publish();
        return {
          ok: true,
          trustedDeviceId,
          reconnectRequired: true,
          pairingId: trust.pairingId,
          pairedAt: trust.pairedAt,
        };
      }
      notifyLocal();
      // The pairing session becomes a device-key session, so it cannot register a second time and
      // every gated action from it now needs the biometric key.
      devices.setTrust(sessionDeviceId, { kind: 'device-key', trustedDeviceId });
      notice(`trusted ${verdict.label} (${trustedDeviceId})`);
      publish();
      return { ok: true, trustedDeviceId };
    },

    async setNativePushRegistration(sessionDeviceId, body) {
      devices.sweep();
      const trust = devices.trustOf(sessionDeviceId);
      if (status !== 'on' || trust?.kind !== 'device-key') return { ok: false, reason: 'forbidden' };
      const record = options.store.trustedDevices().find((held) => held.id === trust.trustedDeviceId);
      if (record === undefined) return { ok: false, reason: 'forbidden' };
      const registration = body === undefined ? undefined : parseNativePushRegistration(body, record.platform);
      if (body !== undefined && registration === undefined) return { ok: false, reason: 'invalid' };
      const hub = options.store.hubTrust?.read();
      const binding = hub?.owner && { ...hub.owner, generation: hub.enrollmentGeneration ?? 1 };
      if (hub && nativePushEnrollmentRemoved({ ...record, nativePushEnrollment: binding }, hub))
        return { ok: false, reason: 'forbidden' };
      const { nativePush: _previous, nativePushEnrollment: _binding, ...base } = record;
      if (
        !(await options.store.saveTrustedDevice({
          ...base,
          ...(registration === undefined ? {} : { nativePush: registration, nativePushEnrollment: binding }),
        }))
      )
        return { ok: false, reason: 'persistence' };
      return { ok: true, notificationId: record.id };
    },

    listNativePushRegistrations() {
      return options.store.trustedDevices().flatMap((record) => {
        const hub = options.store.hubTrust?.read();
        if (hub && nativePushEnrollmentRemoved(record, hub)) return [];
        const registration = parseNativePushRegistration(record.nativePush, record.platform);
        return registration === undefined ? [] : [{ notificationId: record.id, registration }];
      });
    },

    async clearNativePushRegistration(notificationId, expectedRegistration) {
      const record = options.store.trustedDevices().find((held) => held.id === notificationId);
      if (record?.nativePush === undefined || !sameNativePushRegistration(record.nativePush, expectedRegistration))
        return false;
      const { nativePush: _previous, ...next } = record;
      return await options.store.saveTrustedDevice(next);
    },

    async setLiveActivityRegistration(sessionDeviceId, body) {
      devices.sweep();
      const trust = devices.trustOf(sessionDeviceId);
      if (status !== 'on' || trust?.kind !== 'device-key') return { ok: false, reason: 'forbidden' };
      const record = options.store.trustedDevices().find((held) => held.id === trust.trustedDeviceId);
      if (!record || record.platform !== 'ios') return { ok: false, reason: 'forbidden' };
      const registration = parseLiveActivityRegistration(body);
      if (
        !registration ||
        registration.startedAt > now() ||
        registration.expiresAt <= now() ||
        (record.liveActivity?.activityId === registration.activityId &&
          record.liveActivity.startedAt !== registration.startedAt)
      )
        return { ok: false, reason: 'invalid' };
      if (!options.liveActivityReaches?.(record.id, registration.sessionId)) return { ok: false, reason: 'forbidden' };
      const hub = options.store.hubTrust?.read();
      const binding = hub?.owner && { ...hub.owner, generation: hub.enrollmentGeneration ?? 1 };
      if (hub && nativePushEnrollmentRemoved({ ...record, nativePushEnrollment: binding }, hub))
        return { ok: false, reason: 'forbidden' };
      if (
        !(await options.store.saveTrustedDevice({
          ...record,
          liveActivity: registration,
          liveActivityEnrollment: binding,
        }))
      )
        return { ok: false, reason: 'persistence' };
      return { ok: true, notificationId: record.id, registration };
    },

    listLiveActivityRegistrations(listOptions) {
      return options.store.trustedDevices().flatMap((record) => {
        const registration = parseLiveActivityRegistration(record.liveActivity);
        const hub = options.store.hubTrust?.read();
        if (record.platform !== 'ios' || !registration) return [];
        if (
          (!listOptions?.includeExpired && registration.expiresAt <= now()) ||
          registration.startedAt > now() ||
          (hub && nativePushEnrollmentRemoved({ ...record, nativePushEnrollment: record.liveActivityEnrollment }, hub))
        ) {
          const { liveActivity: _activity, liveActivityEnrollment: _binding, ...base } = record;
          void options.store.saveTrustedDevice(base);
          return [];
        }
        return [{ notificationId: record.id, registration }];
      });
    },

    async clearLiveActivityRegistration(notificationId, activityId, expectedToken) {
      const record = options.store.trustedDevices().find((held) => held.id === notificationId);
      if (
        !record?.liveActivity ||
        record.liveActivity.activityId !== activityId ||
        record.liveActivity.token !== expectedToken
      )
        return false;
      const { liveActivity: _activity, liveActivityEnrollment: _binding, ...base } = record;
      return await options.store.saveTrustedDevice(base);
    },

    beginDeviceAuth(input) {
      if (!isOpaqueId(input.trustedDeviceId) || !isDeviceNonce(input.nonce)) return { ok: false, reason: 'invalid' };
      const origin = signedOrigin();
      if (status !== 'on' || origin === undefined || handshake === undefined || options.attestHost === undefined)
        return { ok: false, reason: 'unavailable' };
      const attest = options.attestHost;
      const begun = deviceAuthChallenge({
        challenges: deviceChallenges,
        trustedDeviceId: input.trustedDeviceId,
        nonce: input.nonce,
        origin,
        hostPublicKey: handshake.publicKey,
        attest: (fields) => attest(fields),
      });
      return begun === undefined ? { ok: false, reason: 'unavailable' } : { ok: true, ...begun };
    },

    async finishDeviceAuth(body) {
      const origin = signedOrigin();
      if (status !== 'on' || origin === undefined || handshake === undefined) return undefined;
      const verdict = verifyAuthentication({
        webSecurityCrypto: resolveWebSecurityCrypto(options.webSecurityCrypto),
        challenges: deviceChallenges,
        origin,
        hostPublicKey: handshake.publicKey,
        find: (id) => options.store.trustedDevices().find((record) => record.id === id),
        body,
      });
      if (!verdict.ok) return undefined;
      const enrolled = devices.enrol({
        userAgent: verdict.record.label,
        trust: { kind: 'device-key', trustedDeviceId: verdict.record.id },
      });
      // All three channels open together or the session goes: a relay holding the cookie must never
      // be able to add a channel of its own.
      const opened: [RemoteChannelScope, SealedChannel | undefined][] = [
        ['session', handshake.accept(verdict.channels.session)],
        ['protocol', handshake.accept(verdict.channels.protocol)],
        ['http', handshake.accept(verdict.channels.http, { replayWindow: SEALED_HTTP_REPLAY_WINDOW })],
      ];
      if (opened.some(([, channel]) => channel === undefined)) {
        devices.revoke(enrolled.record.id);
        return undefined;
      }
      for (const [scope, channel] of opened) {
        if (channel !== undefined) channels.set(channelKey(enrolled.record.id, scope), channel);
      }
      if (!(await options.store.saveTrustedDevice({ ...verdict.record, lastSeenAt: now() }))) {
        devices.revoke(enrolled.record.id);
        return undefined;
      }
      const request = pairing.byDevice(verdict.record.id);
      if (request?.correlation) {
        request.correlation.stage = 'phone_confirmed';
        notifyLocal();
      }
      // Supersede prior sessions for this same trusted device only after the replacement commits.
      devices.revokeWhere(
        (record) =>
          record.id !== enrolled.record.id &&
          record.trust.kind === 'device-key' &&
          record.trust.trustedDeviceId === verdict.record.id,
      );
      publish();
      return { ...enrolled, maxAgeSeconds: cookieMaxAgeSeconds(settings, COOKIE_CEILING_SECONDS) };
    },

    beginDeviceStepUp(sessionDeviceId, action) {
      if (handshake === undefined || devices.trustOf(sessionDeviceId)?.kind !== 'device-key') return undefined;
      return deviceStepUpChallenge({
        challenges: deviceChallenges,
        sessionDeviceId,
        action,
        hostPublicKey: handshake.publicKey,
      });
    },

    finishDeviceStepUp(sessionDeviceId, action, ceremonyId, signature) {
      const trust = devices.trustOf(sessionDeviceId);
      const origin = signedOrigin();
      if (trust?.kind !== 'device-key' || origin === undefined) return false;
      const record = options.store.trustedDevices().find((held) => held.id === trust.trustedDeviceId);
      if (record === undefined) return false;
      return verifyStepUp({
        webSecurityCrypto: resolveWebSecurityCrypto(options.webSecurityCrypto),
        challenges: deviceChallenges,
        origin,
        hostPublicKey: handshake?.publicKey,
        sessionDeviceId,
        action,
        ceremonyId,
        signature,
        stepUpPublicKey: record.stepUpPublicKey,
      });
    },

    async revokeTrustedDevice(id) {
      const heldBy = (record: { trust: DeviceTrust }): boolean =>
        record.trust.kind === 'device-key' && record.trust.trustedDeviceId === id;
      const removed = await options.store.removeTrustedDevice(id);
      // Another transport may have removed the shared key while this request waited.
      if (!removed && options.store.trustedDevices().some((record) => record.id === id)) return false;
      const endedIds = new Set(
        devices
          .list()
          .filter(heldBy)
          .map((record) => record.id),
      );
      // The drop path deletes channels and closes sockets with 1008, exactly as a session revoke does.
      const ended = devices.revokeWhere(heldBy);
      deviceChallenges.dropWhere(
        (challenge) =>
          (challenge.purpose.kind === 'auth' && challenge.purpose.trustedDeviceId === id) ||
          (challenge.purpose.kind === 'step-up' && endedIds.has(challenge.purpose.sessionDeviceId)),
      );
      if (!removed && ended === 0) return false;
      syncTailcat();
      notice(`revoked trusted device ${id}`);
      publish();
      return true;
    },

    admitTailcatPeer(hostId, nodeKey) {
      const running = tailcat;
      if (running === undefined || status !== 'on' || !TAILCAT_NODE_KEY.test(nodeKey)) return undefined;
      if (!tailcatPeers.has(hostId) && tailcatPeers.size >= MAX_TAILCAT_PEERS) return undefined;
      tailcatPeers.set(hostId, nodeKey);
      syncTailcat();
      return running.address;
    },

    retainTailcatPeers(hostIds) {
      let changed = false;
      for (const hostId of tailcatPeers.keys()) {
        if (hostIds.has(hostId)) continue;
        tailcatPeers.delete(hostId);
        changed = true;
      }
      if (changed) syncTailcat();
    },

    trustKind: (deviceId) => devices.trustOf(deviceId)?.kind,
    trustedDeviceOf: (deviceId) => {
      const trust = devices.trustOf(deviceId);
      return trust?.kind === 'device-key' ? trust.trustedDeviceId : undefined;
    },

    // A device-key session always steps up with its biometric key, on every tunnel. Otherwise this is
    // only meaningful where passkeys are: a quick tunnel has no stable rpID, so there is nothing to
    // step up with and the session cookie is all there is.
    stepUpRequired: (_action, deviceId) =>
      (deviceId !== undefined && devices.trustOf(deviceId)?.kind === 'device-key') || webauthn.support().supported,

    channelPublicKey: () => handshake?.publicKey,

    openChannel(deviceId, scope, clientPublicKey) {
      devices.sweep();
      const trust = devices.trustOf(deviceId);
      if (!trust || trust.kind === 'device-key' || (trust.kind === 'pairing-enrollment' && scope !== 'http'))
        return false;
      const channel = handshake?.accept(
        clientPublicKey,
        scope === 'http' ? { replayWindow: SEALED_HTTP_REPLAY_WINDOW } : undefined,
      );
      if (channel === undefined) return false;
      channels.set(channelKey(deviceId, scope), channel);
      return true;
    },

    channelFor: (deviceId, scope) => channels.get(channelKey(deviceId, scope)),

    async revokeDevice(id) {
      // Explicit revocation removes routing; transport shutdown only drops ephemeral sessions.
      const trust = devices.trustOf(id);
      if (trust?.kind === 'device-key') {
        const held = options.store.trustedDevices().find((row) => row.id === trust.trustedDeviceId);
        if (held?.liveActivity) {
          const { liveActivity: _activity, liveActivityEnrollment: _binding, ...base } = held;
          if (!(await options.store.saveTrustedDevice(base))) return false;
        }
      }
      const revoked = devices.revoke(id);
      if (revoked) publish();
      return revoked;
    },

    isDeviceConnected: (deviceId) => (sockets.get(deviceId)?.size ?? 0) > 0,

    trackSocket(deviceId, close) {
      const held = sockets.get(deviceId) ?? new Set();
      held.add(close);
      sockets.set(deviceId, held);
      return () => {
        held.delete(close);
        if (held.size === 0) sockets.delete(deviceId);
      };
    },

    async close() {
      stopSweeper();
      await teardown();
      status = 'off';
    },
  };
  return access;
}
