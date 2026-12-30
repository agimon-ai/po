import type {
  ProfileBrowserBinding,
  ProfileSettings,
  ProfileIntegrationBinding,
  ProfileSecretReference,
  ProfileVaultSecretReference,
} from '@agimon-ai/po-config/profiles';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import type { Effect } from 'effect';

import type { ProfileEnrichmentReason } from '../profileEnrichment';
import type { ProfileOverlayOptions } from '../profileOverlay/type';

export interface ProfileRuntimeSnapshot {
  readonly browser?: ProfileBrowserBinding;
  readonly browserSignal?: AbortSignal;
  readonly extensions?: Readonly<Record<string, unknown>>;
  readonly profileName?: string;
  /** Selected identity snapshot. Secret delivery rechecks the source's current aliases. */
  readonly integration?: ProfileIntegrationBinding;
  /** The profile's declared nonsecret env, never the host process environment. */
  readonly env?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, ProfileVaultSecretReference>>;
  /** Detached, frozen preset, domains, objectives and wake of the selected profile. */
  readonly settings?: Readonly<ProfileSettings>;
  /** Deterministic SHA-256 hex digest of the selected profile's effective playbook text. */
  readonly playbookHash?: string;
  readonly credentialOrigins?: readonly string[];
  readonly generation: number;
  readonly signal: AbortSignal;
}

/** A provider connection belongs to exactly one selection generation. */
export interface ProfileSecretResolver {
  authorizeEnrichedSecrets?(
    secrets: Readonly<Record<string, ProfileSecretReference>>,
    browser: ProfileBrowserBinding | undefined,
    signal: AbortSignal,
  ): Promise<void>;
  resolveSecret(reference: ProfileSecretReference, signal: AbortSignal): Promise<string>;
  dispose(): void | Promise<void>;
}

/** Initialize SDK clients, never call runtime.resolveSecret from inside this factory. */
export type ProfileProviderFactory = (
  binding: ProfileIntegrationBinding,
  context: { readonly profileName: string; readonly signal: AbortSignal; readonly generation: number },
) => Promise<ProfileSecretResolver>;

export interface ProfileSecretRequest {
  /** Exact invocation signal supplied by the host browser adapter, never model arguments. */
  readonly operationSignal?: AbortSignal;
  /** Trusted actual target-frame origin supplied by the bound browser, never tool arguments. */
  readonly origin: string;
  readonly signal?: AbortSignal;
}

export interface ProfileInputSecretRequest {
  /** Trusted surface and actual target identity from its host boundary, never model arguments. */
  readonly surface: string;
  readonly target: string;
  readonly signal?: AbortSignal;
}

/** Pre-captured profile fields passed to `ProfileRuntime.select` to avoid re-reading live sources after async awaits. */
export interface ProfileRuntimeSelectCapture {
  /** Host-only grants for the verified personal profile winner. */
  readonly browserGrants?: readonly string[];
  readonly binding?: ProfileIntegrationBinding;
  readonly env?: Readonly<Record<string, string>>;
  readonly settings?: Readonly<ProfileSettings>;
  readonly secrets?: Readonly<Record<string, ProfileVaultSecretReference>>;
  readonly playbookHash?: string;
}

export type ProfileBrowserResources = Readonly<
  Record<string, { readonly mode: 'extension'; readonly profileName: string }>
>;

/**
 * Minimal verified tenancy fact for the currently applied profile snapshot,
 * structurally matching po-network's VerifiedObjectiveProfileTenancy.
 * Never inferred from profile name prefixes and never carries persona prose or secrets.
 */
export type VerifiedAppliedProfileTenancy =
  | {
      readonly scope: 'personal';
      readonly profileName: string;
      readonly principalIssuer?: string;
      readonly principalSubject?: string;
    }
  | {
      readonly scope: 'org-seat';
      readonly profileName: string;
      readonly orgProfileId: string;
      readonly org?: string;
      readonly version: number;
      readonly workspaceId: string;
      readonly sessionId: string;
      readonly seatId?: string;
    };
export interface ProfileRuntime {
  ensureEnriched?(options?: {
    readonly reason?: ProfileEnrichmentReason;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /** Authorized shared Chrome identities for the applied generation only. */
  readBrowserResources?(): ProfileBrowserResources;
  readSelection(): ProfileRuntimeSnapshot;
  /** Returns the current snapshot only when ready and applied (never during loading, invalidation, missing provider, or failure). */
  readApplied?(): ProfileRuntimeSnapshot | undefined;
  /** Optional verified tenancy facts for the applied profile snapshot (never inferred from profile name). */
  verifyAppliedTenancy?(
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ): Promise<VerifiedAppliedProfileTenancy | undefined>;
  /** Fires once per generation strictly when readiness is established via select() or late attachProvider(). */
  subscribe?(listener: (snapshot: ProfileRuntimeSnapshot) => void): () => void;
  /** Rejects if a configured integration has no initialized matching provider. */
  ready(): Promise<void>;
  /** One provider attachment per session. Returns an awaited cleanup/detach operation. */
  attachProvider(providerName: string, factory: ProfileProviderFactory): Promise<() => Promise<void>>;
  /** Browser-purpose aliases only, for the trusted target-frame origin. */
  resolveSecret(name: string, request: ProfileSecretRequest): Promise<string>;
  /** Host-only input-purpose alias, restricted to the surface's exact native app identity. */
  resolveInputSecret(name: string, request: ProfileInputSecretRequest): Promise<string>;
  /** Host-only: the binding's `browser.proxySecret`, which must carry the proxy purpose. */
  resolveProxySecret(signal?: AbortSignal): Promise<string>;
  /** Same name is a no-op unless `force`, which re-reads the profile's env and binding from disk. */
  select(
    profileName?: string,
    options?: { readonly force?: boolean; readonly capture?: ProfileRuntimeSelectCapture },
  ): Promise<void>;
  /** Synchronous fence used when the owning scope aborts, before asynchronous disposal. */
  invalidate(): void;
  dispose(): Promise<void>;
}

export interface ProfileRuntimeOptions {
  readonly enrichment?: ProfileOverlayOptions;
  parseBinding?: typeof import('@agimon-ai/po-config/profiles').parseProfileBinding;
  readonly runLog?: (effect: Effect.Effect<void>) => void;
  /** Hosted-only authority. It derives the profile and member from the exact live tool invocation. */
  readonly cloudCredentials?: import('../../types/cloudCredentials').CloudCredentials;
  readonly profileName?: string;
  /** Reads current value-free metadata. Selection pins identity; each grant refreshes and fences aliases. */
  readonly readBinding: (profileName: string) => ProfileIntegrationBinding | undefined;
  /** Reads the profile's declared nonsecret env. */
  readonly readEnv?: (profileName: string) => Readonly<Record<string, string>> | undefined;
  /** Reads the profile's preset, domains, objectives and wake. Copied into the snapshot, so later edits never reach it. */
  readonly readSettings?: (profileName: string) => Readonly<ProfileSettings> | undefined;
  /** Reads the deterministic SHA-256 hex digest of the profile's effective playbook text. */
  readonly readPlaybookHash?: (profileName: string) => string | undefined;
  readonly readSecrets?: (profileName: string) => Readonly<Record<string, ProfileVaultSecretReference>> | undefined;
  /** Injected vault reader. Returns only the configured entry's value; never exposed as a tool. */
  readonly readVault?: (namespace: string, key: string, signal: AbortSignal) => Promise<unknown>;
  /** Optional host-bound verifier for the currently applied profile snapshot's tenancy. */
  readonly verifyAppliedTenancy?: (
    snapshot: ProfileRuntimeSnapshot,
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ) => Promise<VerifiedAppliedProfileTenancy | undefined> | VerifiedAppliedProfileTenancy | undefined;
}
