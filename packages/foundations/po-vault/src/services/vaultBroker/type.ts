import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';

import type { VaultLayerRef, VaultLayerSelector, VaultUserIdentity } from '../../types/vaultLayers';
import type { Vault, VaultDeleteOptions, VaultPutOptions, VaultRecord, VaultStatus, VaultValue } from '../vault/type';
import type { ChainStore } from './lookup';

/**
 * Who and where a session reads as. `profile` is the environment (historic name); `agentProfile` is the
 * applied agent profile. Any change between the start and end of one operation is a `conflict`.
 */
export interface VaultSessionIdentity {
  readonly profile: { readonly id: string; readonly key?: string };
  readonly generation: number;
  readonly workspaceId?: string;
  /** Present when a profile is selected. Unverified fails closed instead of being skipped. */
  readonly agentProfile?: { readonly key: string; readonly verified: boolean };
  /** The proven person who started the session; absent when unproven. */
  readonly user?: VaultUserIdentity;
}

/** The applied agent profile as the vault sees it: a stable key and whether it is verified yet. */
export interface VaultSessionProfile {
  current(): { readonly key: string; readonly verified: boolean } | undefined;
  subscribe(listener: () => void): () => void;
}

/** One read of a session's chain, and a check that its identity has not changed since. */
export type SessionChain = () => Promise<{ stores: ChainStore[]; check: () => Promise<void> }>;

export interface VaultBrokerOptions {
  /**
   * The user-layer resolver while this host can reach user vaults, or undefined (no user layers are read).
   * The resolver answers undefined for a person it cannot reach, and that person's reads fail closed.
   */
  readonly userVault?: () => ((user: VaultUserIdentity) => Vault | undefined) | undefined;
}

export interface McpEntries {
  get(key: string): Promise<VaultRecord | undefined>;
  /** Read only this environment, so rollback never copies an inherited credential. */
  getOwn(key: string): Promise<VaultRecord | undefined>;
  put(key: string, value: VaultValue, options?: VaultPutOptions): Promise<VaultRecord>;
  delete(key: string, options?: VaultDeleteOptions): Promise<void>;
}

export interface McpTarget {
  readonly key: string;
  readonly environmentId: string;
  readonly generation: number;
  readonly holder: 'device' | 'account';
  readonly holderId: string;
}

/** Valid only during withLease. Commit must atomically check holder, live fence and revision. */
export interface McpLease {
  readonly signal: AbortSignal;
  commit(value: VaultValue, expectRevision: number): Promise<VaultRecord>;
}

/** Only identity metadata for the sign-in that would replace a removed override. */
export interface McpFallback {
  environmentId: string;
  generation: number;
  holder: 'device' | 'account';
  holderId: string;
  revision: number;
  issuer: string;
  verifiedIdentity?: { issuer: string; subject: string };
}

/** Bound to the resolved record, never rerouted through the layered vault. */
export interface McpHolder extends McpTarget {
  readonly record: VaultRecord;
  withLease<T>(operation: (lease: McpLease) => Promise<T>, signal?: AbortSignal): Promise<T>;
  previewFallback(url: string): Promise<McpFallback | undefined>;
  remove(expectRevision: number, review?: { url: string; fallback?: McpFallback }): Promise<void>;
}

/** Session-local scratch space. Only publish replaces the selected target, by CAS. */
export interface McpLogin extends McpTarget {
  readonly expectRevision: number | null;
  readonly staging: McpEntries;
  publish(value: VaultValue): Promise<VaultRecord>;
  cancel(): void;
}

export interface McpVault {
  registerPreviewServers?(read: () => readonly { name: string; key: string; url: string }[]): () => void;
  readonly secrets: McpEntries;
  readonly privateConnections: McpEntries;
  status(): VaultStatus;
  resolve(key: string): Promise<McpHolder | undefined>;
  stageLogin(key: string): Promise<McpLogin>;
}

export interface VaultCredential {
  readonly sourceId: string;
  readonly holderId: string;
  readonly holder: 'device' | 'account';
  readonly revision: number;
  use<T>(authorize: () => Promise<void>, dispatch: (value: VaultValue) => T | Promise<T>): Promise<T>;
  /** Trusted environment adapter only. Never forward this handle to a plugin. */
  refresh(
    authorize: () => Promise<void>,
    redeem: (value: VaultValue, signal: AbortSignal) => Promise<VaultValue>,
    signal?: AbortSignal,
  ): Promise<number>;
}

/** Trusted backend view. No namespace, environment or raw vault access. */
export interface PluginStorage {
  get(key: string): Promise<VaultRecord | undefined>;
  put(key: string, value: VaultValue, options?: VaultPutOptions): Promise<VaultRecord>;
  delete(key: string, options?: VaultDeleteOptions): Promise<void>;
  /** Local locks read only local entries. Refresh must CAS a pending marker before network redemption, then CAS the successor. */
  withLock<T>(
    key: string,
    op: (signal: AbortSignal, locked: Pick<PluginStorage, 'get' | 'put' | 'delete'>) => Promise<T>,
    signal?: AbortSignal,
    mode?: 'local' | 'refresh',
  ): Promise<T>;
  /** Host-wide serialization for shared files. Does not expose an entry. */
  withSharedLock<T>(key: string, op: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** One named layer of a plugin's namespace. `mask` hides the key from every lower layer. */
export interface PluginLayerStorage extends PluginStorage {
  readonly layer: VaultLayerSelector;
  mask(key: string): Promise<void>;
  list(): Promise<string[]>;
}

/**
 * The verified plugin's own namespace across the layers its scope reaches: session code reaches profile,
 * user, workspace and host; workspace code reaches workspace and host. Reads merge per key, highest first.
 */
export interface PluginVault {
  get(key: string, signal?: AbortSignal): Promise<VaultRecord | undefined>;
  list(signal?: AbortSignal): Promise<{ key: string; layer: VaultLayerRef }[]>;
  /** The layers this scope reaches now, highest first. */
  layers(signal?: AbortSignal): Promise<readonly VaultLayerRef[]>;
  layer(selector: VaultLayerSelector): PluginLayerStorage;
}

export interface PluginBinding {
  readonly targetId: string;
  readonly signal: AbortSignal;
  authorize(sourceId: string, key: string, holderId: string): Promise<void>;
}

export interface VaultBroker {
  pluginStorage(namespace: string, bind: () => Promise<PluginBinding>): PluginStorage;
  /** The live chain of a session bound with a session id; throws `unavailable` when none is live. */
  pluginChain(sessionId: string): SessionChain;
  /** The host-layer store, for workspace-scope chains. Never forward it to a plugin. */
  hostVault(): Vault;
  /** Capture the selected record before sign-in or disconnect. Never edit an inherited record. */
  stageCredential(
    request: { targetId: string; namespace: string; key: string },
    authorize: () => Promise<void>,
  ): Promise<{
    readonly holderId: string;
    readonly holder: 'device' | 'account';
    readonly revision: number | null;
    publish(value: VaultValue): Promise<number>;
    remove(): Promise<void>;
    cancel(): void;
  }>;
  /** Host only. Authorization must bind this exact source and be rechecked before dispatch. */
  credential(request: { targetId: string; namespace: string; key: string }): Promise<VaultCredential | undefined>;
  verifyUnused(executor: ScopedPoDbTransaction, id: string): Promise<boolean>;
  session(
    current: () => Promise<VaultSessionIdentity>,
    assertActive: () => void,
    /** Registers the session's chain for plugin vault projections until `dispose`. */
    sessionId?: string,
  ): {
    chain: SessionChain;
    dispose(): void;
    previewAccounts?(
      target: string,
      generation: number,
    ): Promise<{ name: string; change: 'same' | 'different' | 'added' | 'removed' | 'unknown'; inherited: boolean }[]>;
    mcp: McpVault;
    profile: Pick<Vault, 'get'>;
  };
}

export interface VaultEnvironmentProfile {
  readonly id: string;
  readonly key: string;
  readonly label: string;
}
export interface VaultEnvironmentSelection {
  readonly profile: VaultEnvironmentProfile;
  readonly generation: number;
}
export interface VaultEnvironments {
  listEnvironments(signal?: AbortSignal): Promise<readonly VaultEnvironmentProfile[]>;
  validate(id: string): Promise<void>;
  current(sessionId?: string, signal?: AbortSignal): Promise<VaultEnvironmentSelection>;
  subscribe(listener: () => void): () => void;
}
export interface PluginEnvironmentVault extends PluginStorage {
  pluginStorage(environmentId: string): Promise<PluginStorage>;
  listEnvironments(signal?: AbortSignal): Promise<readonly VaultEnvironmentProfile[]>;
  current(signal?: AbortSignal): Promise<VaultEnvironmentSelection>;
  subscribe(listener: () => void): () => void;
}
