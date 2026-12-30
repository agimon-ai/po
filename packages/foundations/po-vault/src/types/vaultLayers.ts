/** Who owns a vault layer. Agent profile first, then the person, the workspace and this host. */
export type VaultLayerOwner = 'profile' | 'user' | 'workspace' | 'host';

/** Which environment of an owner: the session's current environment or Default. */
export type VaultLayerEnvironment = 'current' | 'default';

/** An abstract layer address. Plugins and settings use this, never raw ids. */
export interface VaultLayerSelector {
  readonly owner: VaultLayerOwner;
  readonly environment: VaultLayerEnvironment;
}

/** A selector with its place in the chain: 1 is highest, 8 is host Default. */
export interface VaultLayerRef extends VaultLayerSelector {
  readonly rank: number;
}

/** The person a user layer belongs to, as proven by the session starter's identity. */
export interface VaultUserIdentity {
  readonly issuer: string;
  readonly subject: string;
}

/** Everything that decides which layers a session reads. Any change mid-operation is a conflict. */
export interface VaultChainScope {
  /** Host-local environment id ('default' for Default) and its stable key. */
  readonly environment: { readonly id: string; readonly key: string };
  /** The applied agent profile's stable key, when one is verified. */
  readonly profile?: string;
  /** The proven person who started the session. */
  readonly user?: VaultUserIdentity;
  /** The session's workspace id. */
  readonly workspace?: string;
}

/** One resolved layer: its rank and the physical segment its entries live under. */
export interface VaultChainLayer extends VaultLayerRef {
  /** Pass to `vaultAddress` as the environment id: 'default' means bare namespaces. */
  readonly segment: string;
}

/** What a physical namespace says about its layer. */
export interface VaultLayerSource {
  readonly owner: VaultLayerOwner;
  /** First 32 hex chars of the owner digest; absent for host layers. */
  readonly ownerDigest?: string;
  /** Host env id for host, profile and workspace layers; env key for user layers; 'default' for Default. */
  readonly environment: string;
  readonly namespace: string;
}
