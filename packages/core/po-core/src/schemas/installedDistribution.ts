import type { PoMcpProjection } from './mcpProjection';

/** Installed CLI release and its catalog. */
export interface PoInstalledDistribution {
  readonly version: string;
  readonly catalogPackages: readonly string[];
  /**
   * How to run this installed release's server in a native sandbox. Present only for an installed
   * `node_modules/@agimon-ai/po-cli` payload, never for a source checkout or the bundled desktop runtime.
   */
  readonly runtime?: {
    readonly nodePath: string;
    readonly serverEntry: string;
    /** The installed payload root the server and its dependencies load from. */
    readonly installRoot: string;
    /** The hub's own web port, which a sandbox must never bind. */
    readonly hubPort: number;
  };
}

/** The host-owned sync view a repository-scoped package API may inspect. */
export interface PoRepositorySyncView {
  fresh: boolean;
  reasons: string[];
  /** True while a background sync that may prepare what `reasons` names is running. */
  syncing?: boolean;
  mcpProjection?: PoMcpProjection;
}
