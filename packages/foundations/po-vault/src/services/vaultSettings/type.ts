import type { VaultLayerOptions, VaultLayerScopeRequest } from '../../types/vaultSettings';
import type { Vault, VaultHandle } from '../vault/type';
import type { ChainStore } from '../vaultBroker/lookup';

/** What the settings page can reach on this host. A host with neither answers 503. */
export interface VaultSettingsSources {
  readonly validate?: (id: string) => Promise<void>;
  /** Hosted partition and current management authority. Computers omit it. */
  readonly cloud?: { owner: 'member' | 'org'; canManage: boolean; isOwner?: boolean };
  /** This device's own vault; absent on a host that keeps every secret in the account. */
  readonly device?: Vault & Partial<Pick<VaultHandle, 'removals'>>;
  /** The signed-in account's shared entries; absent when not signed in. */
  readonly account?: Vault;
  /** The chain a layer view reads, highest first. The user layer is only ever the signed-in owner's. */
  readonly layers?: (scope: VaultLayerScopeRequest) => Promise<ChainStore[]>;
  /** The choices each layer picker level offers on this host. */
  readonly layerOptions?: () => Promise<VaultLayerOptions>;
}

/** The host root's value: this device's vault while po/db serves it, and whichever account vault is bound right now. */
export interface VaultSettingsRoot {
  readonly device: () => VaultHandle | undefined;
  readonly validate: (id: string) => Promise<void>;
  readonly account: () => Vault | undefined;
  readonly layers: (scope: VaultLayerScopeRequest) => Promise<ChainStore[]>;
  readonly layerOptions: () => Promise<VaultLayerOptions>;
}
