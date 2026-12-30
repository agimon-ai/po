export type TunnelKind = 'quick' | 'named' | 'tailscale' | 'tailcat';

/**
 * How the tunnel is established.
 *
 * `named` carries a hostname rather than discovering one, which is why it is
 * the mode that supports passkeys, a service worker, and durable pairing: all
 * three are bound to the origin, and a quick tunnel's hostname rotates on every
 * start. The token is referenced by path, never stored inline, because it is a
 * Cloudflare account credential and an inlined one ends up in a bug report.
 *
 * `tailscale` starts no process: the operator runs `tailscale serve` to proxy
 * the device's tailnet HTTPS name to Po's fixed loopback port, and Po only
 * binds that port and checks it end to end. `publish` opts this host in to
 * listing its tailnet name for linked computers; it is off by default.
 *
 * `tailcat` runs the bundled tailcat CLI: native devices dial a secret `tc...`
 * address over Tailscale's relays, admitted only by their own allowlisted key.
 * It is never a public origin and never published.
 */
export type NamedTunnel = { kind: 'named'; hostname: string; name?: string; tokenFile?: string; configFile?: string };

export type TailscaleTunnel = { kind: 'tailscale'; hostname: string; publish?: true };

export type TunnelConfig = { kind: 'quick' } | NamedTunnel | TailscaleTunnel | { kind: 'tailcat' };

/** What was last saved for each method that has fields, so switching away and back keeps them. */
export interface TunnelProfiles {
  named?: NamedTunnel;
  tailscale?: TailscaleTunnel;
}

/** Nullable numbers are not used: a disabled toggle keeps its value so flipping it back restores it. */
export interface RemoteAccessSettings {
  /** Close the tunnel on a timer. */
  autoCloseEnabled: boolean;
  autoCloseMinutes: number;
  /** Expire paired sessions on idle and on total age. */
  sessionExpiryEnabled: boolean;
  idleMinutes: number;
  absoluteHours: number;
  tunnel: TunnelConfig;
  /** Local callers only: never sent to a paired device, because it can hold file paths. */
  tunnelProfiles?: TunnelProfiles;
}

export interface BundlePairingTrust {
  publicKey: string;
  fingerprint: string;
  revision: number;
}

export type RemoteAccessStatus = 'off' | 'starting' | 'on' | 'failed';

export interface PairedDeviceView {
  trustKind?: import('./remote').DeviceTrustKind;
  id: string;
  label: string;
  userAgent: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. */
  lastSeenAt: string;
  /** True for the device making the request, so the UI can say "this device". */
  self: boolean;
}

export type TrustedDevicePlatform = 'ios' | 'android';

/** What local and remote callers see of a trusted device: no keys. */
export interface TrustedDeviceView {
  id: string;
  label: string;
  platform: TrustedDevicePlatform;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. */
  lastSeenAt: string;
  /** True when the calling session signed in with this device's key. */
  self: boolean;
}

export interface PairingRequestView {
  approvalRef?: string;
  transport?: RemoteAccessTransport;
  invitationGeneration?: number;
  approvalExpiresAt?: string;
  approvalRemainingMs?: number;
  commitmentBound?: boolean;
  comparisonCode?: string;
  account?: import('@agimon-ai/po-core').AuthPairingIdentity;
  accountProofStatus?: 'not_required' | 'pending' | 'proof_retrying' | 'verified' | 'proof_failed' | 'unavailable';
  id: string;
  userAgent: string;
  /**
   * The address Cloudflare's edge reported. Display only: any local process can
   * reach the tunnel listener directly and set this header to anything, so it
   * never gates a decision. The UI labels it "reported by the edge".
   */
  edgeIp: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. */
  expiresAt: string;
}

/** Which listener carries the connection: a tunnel child or Serve, the private network, or the Po Cloud relay. */
export type RemoteAccessTransport = 'tunnel' | 'lan' | 'relay';

/** Whether each tunnel binary was found at the last check. */
export interface TunnelAvailability {
  cloudflared: boolean;
  tailcat: boolean;
}

export interface RemoteAccessStateView {
  status: RemoteAccessStatus;
  /** The listener this instance uses. Fixed by host configuration, so it is known before turning on. */
  transport: RemoteAccessTransport;
  /** Present once the tunnel reports its hostname. */
  publicUrl?: string;
  /** ISO 8601, present while the tunnel is up. */
  startedAt?: string;
  /** ISO 8601, absent when auto-close is switched off. */
  closesAt?: string;
  /** Why the tunnel failed, once it has. */
  error?: string;
  /** The typed cause behind `error`, when a tunnel launch reported one. */
  failure?: TunnelFailure;
  /** Absent until the host has checked, and for listeners that need no binary. */
  available?: TunnelAvailability;
  /** ISO 8601, when auto-close last turned this off. Cleared when it is turned on again. */
  closedAtLimit?: string;
  /** The method actually running, without file paths. Can differ from `settings.tunnel` until a restart. */
  runningTunnel?: TunnelConfig;
  /** True while on when the saved method, or any of its fields, differs from the one running. */
  restartRequired?: boolean;
  invitationGeneration?: number;
  invitationState?: 'none' | 'active' | 'claimed' | 'replaced' | 'expired' | 'invalidated';
  correlations?: PairingCorrelation[];
  devices: PairedDeviceView[];
  /** Populated for local callers only; a paired phone must not see approval prompts. */
  pending: PairingRequestView[];
  /** Shown to local and remote callers, so a paired device can revoke a lost one. */
  trustedDevices: TrustedDeviceView[];
  settings: RemoteAccessSettings;
}

export type PairingStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';

export type TunnelFailure = 'not_installed' | 'spawn_failed' | 'timeout' | 'self_test_failed' | 'exited';

export interface TunnelStartInput {
  /** The loopback port the tunnel should publish. */
  port: number;
  config: TunnelConfig;
  /** Arms the exact public origin before the launcher probes through it. */
  acceptOrigin?: (origin: string) => void;

  /** Cancels startup and asks the launcher to stop any process it has spawned. */
  signal?: AbortSignal;
  /** Tailcat only: the `nodekey:` client keys admitted. Empty admits nobody, never everyone. */
  allow?: readonly string[];
}

export type TunnelStartResult =
  | { ok: true; publicOrigin: string; stop: () => Promise<void> }
  | { ok: false; failure: TunnelFailure; message: string };

/**
 * Starting a tunnel, as a port rather than a concrete process.
 *
 * Declared here so a test can inject a fake without pulling in the cloudflared
 * adapter, and so `WebServerOptions` can name the seam without reaching across
 * a layer to do it.
 */
export type TunnelLauncher = (input: TunnelStartInput) => Promise<TunnelStartResult>;

/**
 * A registered dev proxy upstream. `name` is what the developer types into their build
 * configuration as `base: '/devproxy/<name>/'`, so it is a readable label, not a generated id.
 */
export interface DevProxyTarget {
  name: string;
  port: number;
  createdAt: number;
}

export type RemoteChannelScope = 'session' | 'protocol' | 'http';

/** `locale` is the device's chosen language, so push text can be rendered in it. */
export type NativePushRegistration =
  | { platform: 'ios'; token: string; hostRef?: string; locale?: string; environment: 'development' | 'production' }
  | { platform: 'android'; token: string; hostRef?: string; locale?: string };

/** Bounded widget presentation only. Session name, status and counts come from the host. */
export interface LiveActivityPresentation {
  nameFallback?: string;
  initials: string;
  avatar?: string;
  labels: Record<'working' | 'question' | 'approval' | 'finished' | 'stale' | 'unavailable', string>;
  approvalLabel: string;
  /** `tint` fills the initials face when there is no avatar. */
  themes: Record<
    'light' | 'dark',
    { hi: string; dim: string; panel: string; green: string; magenta: string; tint: string }
  >;
  spacing: number;
}

export interface LiveActivityRegistration {
  platform: 'ios';
  activityId: string;
  sessionId: string;
  token: string;
  environment: 'development' | 'production';
  /** Epoch milliseconds. Rotation may not extend the original activity lifetime. */
  startedAt: number;
  expiresAt: number;
  presentation: LiveActivityPresentation;
}

export interface PairingCorrelation {
  approvalRef: string;
  stage: 'approved' | 'redeemed' | 'key_registered' | 'phone_confirmed';
  federationStatus: 'not_requested' | 'bound' | 'binding_failed';
}
