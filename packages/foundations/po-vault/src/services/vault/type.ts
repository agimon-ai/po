import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { VaultEntrySummary, VaultPendingRemoval, VaultRemovalAction } from '../../types/vaultSettings';
import type { RunExit } from '../leaseRenewal';

export type VaultValue = null | boolean | number | string | VaultValue[] | { [key: string]: VaultValue };

export interface VaultRecord {
  readonly value: VaultValue;
  /** Starts at 1 and goes up by one on every write. */
  readonly revision: number;
  /** Milliseconds since the epoch. */
  readonly updatedAt: number;
}

export interface VaultStatus {
  /** False only when no account is configured, not when the account is unreachable. */
  readonly accountConfigured?: boolean;
  /**
   * Where the data-encryption key lives; `undefined` until the vault has loaded it. `account` is a
   * signed-in account's vault that can currently be reached.
   */
  readonly backend: 'keyring' | 'file' | 'account' | undefined;
}

export interface VaultLease {
  readonly signal: AbortSignal;
  beginRedemption(expectRevision: number): Promise<void>;
  commit(value: VaultValue, expectRevision: number | null): Promise<VaultRecord>;
  remove(expectRevision: number): Promise<void>;
}

export interface VaultPutOptions {
  /** A number must match the stored revision, `null` means the entry must not exist, omitted means last write wins. */
  readonly expectRevision?: number | null;
}

export interface VaultDeleteOptions {
  readonly expectRevision?: number;
}

/**
 * Po's only secret store.
 *
 * Every entry is encrypted at rest. Errors carry a code and a generic message, never a key,
 * a value or an upstream cause.
 */
export interface Vault {
  readonly holderId?: string;
  /** Bound to this physical entry. Never substitute a process-local lock for a missing lease. */
  withLease?<T>(
    namespace: string,
    key: string,
    op: (lease: VaultLease) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  get(namespace: string, key: string): Promise<VaultRecord | undefined>;
  /** `expectRevision`: number = must match, null = must not exist, omitted = last write wins. Atomic. */
  put(namespace: string, key: string, value: VaultValue, options?: VaultPutOptions): Promise<VaultRecord>;
  delete(namespace: string, key: string, options?: VaultDeleteOptions): Promise<void>;
  /** Every entry's name and history, sorted by namespace then key, never a value. */
  list(): Promise<VaultEntrySummary[]>;
  /** Cross-process lease; may span network calls. The op's signal aborts if the lease is lost. */
  withLock<T>(
    namespace: string,
    key: string,
    op: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  status(): VaultStatus;
}

export type VaultErrorCode =
  | 'unavailable'
  | 'invalid'
  | 'conflict'
  | 'locked'
  | 'corrupt'
  | 'expired'
  | 'revoked'
  | 'denied'
  | 'unsupported'
  | 'unreachable'
  | 'uncertain';

/** The slice of the OS keyring the vault uses, one service with an account per vault. */
export interface VaultKeyring {
  getPassword(account: string): Promise<string | null>;
  setPassword(account: string, password: string): Promise<void>;
}

/** The key-file operations, Node only; the edge build throws `unavailable` from each. */
export interface VaultKeyFiles {
  readKeyFile(directory: string): Promise<Uint8Array | undefined>;
  createKeyFile(directory: string, key: Uint8Array): Promise<void>;
  removeKeyFile(directory: string): Promise<void>;
}

export interface CreateVaultOptions {
  readonly database: ScopedPoDbNamespace;
  readonly runExit: RunExit;
  /** `<po home>/vault`: holds `key.bin` when no keyring takes the key. */
  readonly directory: string;
  /** Loads the OS keyring lazily; `null` when this host has none. */
  readonly keyring: () => Promise<VaultKeyring | null>;
  readonly keyFiles: VaultKeyFiles;
  readonly onNotice: (message: string) => void;
  /** Tests shorten the lease timings and pin the clock. */
  readonly now?: () => number;
  readonly leaseTtlMs?: number;
  readonly leaseRenewMs?: number;
  readonly leaseWaitMs?: number;
}

/** The root's handle: `close` stops lease renewal timers and nothing else. */
export interface VaultHandle extends Vault {
  readonly removals: {
    list(): Promise<(VaultEntrySummary & { pendingRemoval?: VaultPendingRemoval })[]>;
    schedule(namespace: string, key: string, revision: number): Promise<VaultPendingRemoval>;
    finish(action: Omit<VaultRemovalAction, 'environmentId'>, undo: boolean): Promise<void>;
  };
  close(): void;
}
