import type { PoMcpRemoteServer } from '../remoteMcp/type';

/** Where Po's home lives on the host that holds the saved files: the values its hub API was given when it wrote them. */
export interface SavedMcpStateLocation {
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

/** A saved entry no session can use here, with the reason, so nothing is dropped without being said. */
export interface SavedMcpSkip {
  readonly name: string;
  readonly reason: string;
}

/** What the settings page saved, in the shape a session consumes. */
export interface SavedMcpState {
  /** True only when the saved flag is a literal `true`. */
  readonly autoApproveDestructiveTools: boolean;
  /** The remote servers the person saved, sorted by name, headers as saved (`${vault:NAME}` references unresolved). */
  readonly servers: readonly PoMcpRemoteServer[];
  /** Saved entries a session cannot use, sorted by name. */
  readonly skipped: readonly SavedMcpSkip[];
  /** Changes whenever the servers or the flag a session reads change, and not otherwise. */
  readonly revision: string;
}
