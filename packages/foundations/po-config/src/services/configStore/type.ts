import type { ConfigDiagnostic, ConfigLayerName, PoConfig } from '../../types/config';

/** The server scope a config store is mounted at. Global is a layer, never a scope. */
export type ConfigStoreLevel = 'host' | 'workspace' | 'session';

/** A value a config edit may write; `undefined` removes the key. */
export type ConfigEditValue = string | number | boolean | readonly string[];

export interface ConfigEdit {
  readonly keyPath: readonly string[];
  /** The value to write. Absent or `undefined` removes the key. */
  readonly value?: ConfigEditValue;
}

/**
 * A person's approval for one write to a layer the mount does not own, such as a session plugin changing the
 * host file after the owner approved it. `reference` names the approval so the write can be audited.
 */
export interface ConfigEditApproval {
  readonly layer: ConfigLayerName;
  readonly reference: string;
}

export interface ConfigEditRequest {
  readonly layer: ConfigLayerName;
  readonly edits: readonly ConfigEdit[];
  /** The layer file's hash the caller read; a different hash at write time throws `PoConfigConflictError`. */
  readonly expectedHash?: string;
  readonly approval?: ConfigEditApproval;
}

export type ConfigWriteRefusal =
  | 'read-only-host'
  | 'global-read-only'
  | 'layer-scope'
  | 'session-allowlist'
  | 'review-trust'
  | 'mount-scope'
  | 'invalid-value'
  | 'unavailable';

export type ConfigWriteResult =
  | { readonly applied: true; readonly layer: ConfigLayerName; readonly hash: string }
  | {
      readonly applied: false;
      readonly reason: ConfigWriteRefusal;
      readonly message: string;
      /** `global-read-only` only: the YAML the member can paste into Global settings, and the keys to remove. */
      readonly yaml?: string;
      readonly remove?: readonly string[];
    };

/** One key's value with where it came from. `byLayer` lists only layers that may declare the key and did. */
export interface ConfigResolution<T = unknown> {
  readonly value: T | undefined;
  readonly origin: ConfigLayerName | 'default';
  readonly byLayer: Partial<Record<ConfigLayerName, unknown>>;
}

export interface ConfigLayerInfo {
  readonly layer: ConfigLayerName;
  /** The file behind the layer; absent for the session journal and the global cache. */
  readonly path?: string;
  readonly exists: boolean;
  /** SHA-256 of the layer's bytes, or `''` when it has none. Pass it back as `expectedHash`. */
  readonly hash: string;
  readonly writable: boolean;
  readonly diagnostics: readonly ConfigDiagnostic[];
}

/** What changed, delivered to `subscribe` listeners and `changes()` after a write commits. */
export interface ConfigChange {
  readonly layer: ConfigLayerName;
  readonly keys: readonly string[];
}

export interface ConfigWriteOptions {
  readonly expectedHash?: string;
  readonly approval?: ConfigEditApproval;
}

/**
 * Hierarchical config at one server scope: `session > workspace > host > global > defaults`, trimmed to the layers
 * the scope can see. Every read goes to the current bytes, so a held reference never serves a stale value.
 */
export interface HierarchicalConfigService {
  readonly level: ConfigStoreLevel;
  /** The layers this store reads, lowest precedence first. */
  readonly layers: readonly ConfigLayerName[];
  effective(): Promise<PoConfig>;
  get<T = unknown>(keyPath: readonly string[]): Promise<ConfigResolution<T>>;
  inspect(): Promise<readonly ConfigLayerInfo[]>;
  /** Applies every edit to one layer atomically after policy and strict validation, or refuses without writing. */
  edit(request: ConfigEditRequest): Promise<ConfigWriteResult>;
  set(
    layer: ConfigLayerName,
    keyPath: readonly string[],
    value: ConfigEditValue,
    options?: ConfigWriteOptions,
  ): Promise<ConfigWriteResult>;
  unset(layer: ConfigLayerName, keyPath: readonly string[], options?: ConfigWriteOptions): Promise<ConfigWriteResult>;
  /** Calls `listener` after each committed write this scope hears about; returns the unsubscribe. */
  subscribe(listener: (change: ConfigChange) => void): () => void;
}

/** The issuer write-back port behind the `global` layer. */
export interface GlobalConfigWriter {
  write(edits: readonly ConfigEdit[]): Promise<{ readonly hash: string }>;
}
