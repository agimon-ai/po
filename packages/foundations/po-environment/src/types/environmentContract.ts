import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { Effect } from 'effect';

export const PO_ENVIRONMENT_SERVICE = 'po/environment';

/** A named target such as development or production. `id` keys secrets; `key` is the fixed name YAML uses. */
export interface EnvironmentProfile {
  id: string;
  key: string;
  label: string;
}

export interface EnvironmentSnapshot {
  /** Goes up on every catalog or default change; Settings sends it back to detect stale writes. */
  revision: number;
  /** The profile every session without its own override uses. */
  default: EnvironmentProfile;
  profiles: readonly EnvironmentProfile[];
  /** Profiles a person deleted, kept so dependent packages can remove what they stored for them. */
  deleted: readonly EnvironmentProfile[];
}

/** The profile one session works against right now. */
export interface EffectiveEnvironment {
  profile: EnvironmentProfile;
  source: 'default' | 'session';
  /**
   * Monotonic fencing token. It increases whenever this session's effective profile may have changed
   * (including switching A -> B -> A) and never repeats, so operations bound to one
   * [profile.id, generation] can refuse at their next operation boundary once it moves.
   */
  generation: number;
}

/** Read-only. Changes come only from a person, through Settings or the session menu. */
export interface PoEnvironmentService {
  readonly settings?: EnvironmentSettingsStore;
  snapshot(signal?: AbortSignal): Promise<EnvironmentSnapshot>;
  /** Authoritative database read; re-read at operation boundaries rather than trusting a cached value. */
  resolve(sessionId: string, signal?: AbortSignal): Promise<EffectiveEnvironment>;
  /**
   * Invalidation hint called after a committed change in this process. Always confirm authoritative
   * state with `resolve`; other Po processes are only seen by `resolve`.
   */
  subscribe(listener: () => void): () => void;
}

/** What `environment.status()` returns to an agent. */
export interface EnvironmentStatus {
  sessionId: string;
  active: { key: string; label: string };
  source: 'default' | 'session';
  generation: number;
  default: { key: string; label: string };
  profiles: { key: string; label: string }[];
}

/** Private to the host catalog owner and its session roots. */
export const PO_ENVIRONMENT_CATALOG_CONTRACT = defineServiceContract<PoEnvironmentService>()('po/environment-catalog', {
  scope: 'host',
  description: 'Host environment catalog, preference and session selections.',
});

export type EnvironmentSetting = string | boolean | number;

export interface SettingDeclaration {
  readonly key: string;
  readonly type: 'string' | 'boolean' | 'number';
  readonly label: string;
}

export interface SettingAddress {
  readonly profileId: string;
  readonly caller: string;
  readonly key: string;
}

export interface SettingState {
  readonly value?: EnvironmentSetting;
  readonly revision: number;
}

export interface EnvironmentSettingsStore {
  list(): readonly (SettingDeclaration & { caller: string })[];
  declare(caller: string, declarations: readonly SettingDeclaration[]): () => void;
  read(address: SettingAddress): Promise<SettingState>;
  lookup(address: SettingAddress): Promise<SettingState & { sourceId: string }>;
  write(
    address: SettingAddress,
    expectedRevision: number,
    value: EnvironmentSetting | undefined,
    expectedCatalogRevision?: number,
  ): Promise<SettingState>;
}
export interface CredentialRequest {
  readonly namespace: string;
  readonly key: string;
  readonly purpose: string;
  readonly destination: string;
  readonly environmentId?: string;
  readonly expectedGeneration: number;
}

export interface SessionEnvironment {
  /** Authoritative read for operation-boundary checks; switching never pauses an active turn. */
  current(signal?: AbortSignal): Promise<EffectiveEnvironment>;
  /** Invalidation hint only; re-read `current()` before enforcing an environment boundary. */
  subscribe(listener: () => void): () => void;
  /** Read non-secret variables for a new command. Never cache or merge into the host process. */
  variables(): Effect.Effect<Readonly<Record<string, string>>, Error>;
  declareSettings(declarations: readonly SettingDeclaration[]): () => void;
  setting(key: string): Promise<EnvironmentSetting | undefined>;
  /** Only registered destination adapters may receive credentials. */
  useCredential(request: CredentialRequest): Promise<{ sourceId: string; dispatched: true }>;
}

export const PO_ENVIRONMENT_CONTRACT = defineServiceContract<SessionEnvironment>()(PO_ENVIRONMENT_SERVICE, {
  scope: 'session',
  description: 'Current session selection and caller-scoped settings and credential operations.',
});
