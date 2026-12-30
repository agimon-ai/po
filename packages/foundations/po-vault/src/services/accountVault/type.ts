import type { VAULT_ACCOUNT_OPERATIONS, VAULT_MEMBER_OPERATIONS } from '../../constants/vault';
import type { VaultEntrySummary } from '../../types/vaultSettings';
import type { VaultErrorCode, VaultRecord, VaultValue } from '../vault/type';

/** The account vault's network operations, one per `Vault` method that leaves the host. */
export type VaultAccountOperation = (typeof VAULT_ACCOUNT_OPERATIONS)[number];

/** The member's private vault network operations, one per `Vault` method that leaves the host. */
export type VaultMemberOperation = (typeof VAULT_MEMBER_OPERATIONS)[number];

/** One operation's input. `list` sends `{}`; `put` sends a value; omitted `expectRevision` means last write wins. */
export interface VaultAccountRequest {
  version?: number;
  holderId?: string;
  fence?: string;
  action?: 'probe' | 'acquire' | 'renew' | 'release' | 'redeem' | 'commit' | 'remove';
  namespace?: string;
  key?: string;
  value?: VaultValue;
  expectRevision?: number | null;
}

/** The account's answer. A failure carries only a code, as every vault error does. */
export type VaultAccountAnswer =
  | {
      ok: true;
      version?: number;
      lease?: VaultAccountLease | null;
      missing?: boolean;
      record?: VaultRecord;
      entries?: VaultEntrySummary[];
    }
  | { ok: false; code: VaultErrorCode };

/** Sends one operation to the account. Throws or answers `undefined` when the account can't be reached. */
export type VaultAccountCall = (operation: VaultAccountOperation, input: VaultAccountRequest) => Promise<unknown>;

/** Server-issued fence bound to the authenticated caller and one physical entry. */
export interface VaultAccountFence {
  readonly holderId: string;
  readonly fence: string;
}

export interface VaultAccountLease extends VaultAccountFence {
  readonly expiresAt: number;
}

export type VaultAccountLeaseRequest = { version: number } & (
  | { action: 'probe' }
  | ({ namespace: string; key: string } & (
      | { action: 'acquire'; holderId: string }
      | ({ action: 'redeem' | 'remove'; expectRevision: number } & VaultAccountFence)
      | ({ action: 'commit' } & VaultAccountCommit)
      | ({ action: 'renew' | 'release' } & VaultAccountFence)
    ))
);

export type VaultAccountLeaseAnswer = VaultAccountAnswer;

export interface VaultAccountLeaseCall {
  (operation: 'vault.lease', input: VaultAccountLeaseRequest): Promise<VaultAccountLeaseAnswer>;
}

export interface VaultAccountCommit extends VaultAccountFence {
  namespace: string;
  key: string;
  expectRevision: number | null;
  value: VaultValue;
}
