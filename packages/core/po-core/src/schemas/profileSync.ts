/** Safe external sync provider identifier: lowercase alphanumeric and dashes, starting with a letter. */
export const PROFILE_SYNC_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;

const FORBIDDEN_PROVIDER_IDS = new Set(['__proto__', 'constructor', 'prototype']);

/** True when a provider id is a safe, canonical external sync provider identifier. */
export function isValidProfileSyncProviderId(id: string): boolean {
  return PROFILE_SYNC_PROVIDER_ID_PATTERN.test(id) && !FORBIDDEN_PROVIDER_IDS.has(id);
}

/** Non-secret external link for one provider stored in profile.yaml. */
export interface ProfileSyncExternalLink {
  readonly externalId: string;
  readonly organizationId?: string;
  readonly url?: string;
  readonly linkedAt: string;
}

/** Non-secret display identity fields exposed to external sync providers. */
export interface ProfileSyncIdentity {
  readonly name?: string;
  readonly icon?: string;
  readonly role?: string;
  readonly contact?: string;
}

/**
 * Strictly redacted profile view passed to a ProfileSyncProvider.
 * Contains only id, name, roles, display identity, domain names, digest, and
 * this provider's own external link. Never carries env, secrets, integration
 * bindings, persona text, or another provider's links.
 */
export interface ProfileSyncInputProfile {
  readonly id: string;
  readonly name: string;
  readonly roles: readonly string[];
  readonly identity?: ProfileSyncIdentity;
  readonly domains: readonly string[];
  readonly digest: string;
  readonly external?: ProfileSyncExternalLink;
}

/** Volatile per-profile sync state persisted under <po home>/profile-sync/<provider>.json. */
export interface ProfileSyncStateEntry {
  readonly remoteRevision?: string;
  readonly contentDigest: string;
  readonly syncedAt: string;
  readonly externalId?: string;
}

/** Volatile per-provider sync state file structure. */
export interface ProfileSyncState {
  readonly version: 1;
  readonly provider: string;
  readonly updatedAt: string;
  readonly profiles: Readonly<Record<string, ProfileSyncStateEntry>>;
}

/** Input passed to ProfileSyncProvider.plan(). */
export interface ProfileSyncPlanInput {
  readonly profiles: readonly ProfileSyncInputProfile[];
  readonly state?: ProfileSyncState;
  readonly dryRun: boolean;
  readonly signal?: AbortSignal;
}

/** Execution context supplied to ProfileSyncProvider.apply(). */
export interface ProfileSyncContext {
  readonly providerId: string;
  readonly dryRun: boolean;
  readonly poHome: string;
  readonly repoRoot?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export type ProfileSyncActionKind = 'create' | 'update' | 'link' | 'suspend' | 'unchanged' | 'drift' | 'conflict';

export interface ProfileSyncPlanAction {
  readonly kind: ProfileSyncActionKind;
  readonly profileId: string;
  readonly profileName?: string;
  readonly externalId?: string;
  readonly reason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ProfileSyncPlan {
  readonly providerId: string;
  readonly actions: readonly ProfileSyncPlanAction[];
  readonly summary?: string;
  /** Opaque provider-owned payload returned to apply(plan, ctx). */
  readonly data?: unknown;
}

/** Link update returned by a provider for Po core to validate and write to profile.yaml. */
export interface ProfileSyncLinkUpdate {
  readonly profileId: string;
  /** Link written under external[provider.id], or null to remove it. */
  readonly link: ProfileSyncExternalLink | null;
  /** Optional volatile sync state entry written to <po home>/profile-sync/<provider>.json. */
  readonly state?: ProfileSyncStateEntry;
}

export interface ProfileSyncApplyResult {
  readonly created: number;
  readonly updated: number;
  readonly linked: number;
  readonly suspended: number;
  readonly drift: number;
  readonly conflicts: number;
  readonly failures: readonly string[];
  readonly linkUpdates?: readonly ProfileSyncLinkUpdate[];
  readonly stateUpdates?: Readonly<Record<string, ProfileSyncStateEntry>>;
}

export interface ProfileSyncProviderCapabilities {
  readonly push: boolean;
  readonly pull: boolean;
  readonly import: boolean;
}

/** Open plugin contract implemented by external profile sync providers. */
export interface ProfileSyncProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: ProfileSyncProviderCapabilities;
  plan(input: ProfileSyncPlanInput): Promise<ProfileSyncPlan> | ProfileSyncPlan;
  apply(plan: ProfileSyncPlan, ctx: ProfileSyncContext): Promise<ProfileSyncApplyResult>;
}

/** Per-provider summary of an external profile sync run. */
export interface ExternalSyncProviderReport {
  readonly providerId: string;
  readonly displayName?: string;
  readonly status: 'ok' | 'partial' | 'failed' | 'dry-run';
  readonly created: number;
  readonly updated: number;
  readonly linked: number;
  readonly suspended: number;
  readonly drift: number;
  readonly conflicts: number;
  readonly failures: readonly string[];
}
