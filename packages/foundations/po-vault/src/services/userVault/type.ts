import type { VaultUserIdentity } from '../../types/vaultLayers';
import type { VaultAccountRequest, VaultMemberOperation } from '../accountVault/type';
import type { Vault } from '../vault/type';

/** Sends one member-vault operation to the person's cloud partition. A grant acts for someone else. */
export type VaultMemberCall = (
  operation: VaultMemberOperation,
  input: VaultAccountRequest,
  grant?: unknown,
) => Promise<unknown>;

export interface UserVaultOptions {
  /** The host's signed-in person, whose user layer is mirrored locally; undefined when signed out. */
  self(): VaultUserIdentity | undefined;
  /** Reaches the cloud member partition: the host owner's own, or the grant subject's with a grant. */
  call: VaultMemberCall;
  /** A live, unexpired `po/grant/v1` grant from this person to this host, or undefined (reads fail closed). */
  grantFor(user: VaultUserIdentity): unknown;
  /** The host's device vault, holding the logged-in person's read-through copy only. */
  mirror(): Vault | undefined;
  /** False while signed out or disconnected from the account network. */
  connected(): boolean;
  /** Told when the local copy could not be refreshed; the remote answer still stands. */
  onMirrorError(error: unknown): void;
}

/** What a signed-in host binds as `po/vault-member`: everything but the local copy. */
export type VaultMemberTransport = Omit<UserVaultOptions, 'mirror' | 'onMirrorError'>;
