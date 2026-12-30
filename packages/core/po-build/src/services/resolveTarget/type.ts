import type { ExtensionEntry, ExtensionNotice } from '../../types/extensionGraph';

/** The hosts an entry can be generated for. */
export type BuildTarget = 'server' | 'web' | 'native' | 'mcp';

/** The hosts that draw presentation from the `(frontend)` side. */
export type FrontendTarget = Extract<BuildTarget, 'web' | 'native'>;

/** One file and the host contribution array it belongs in. */
export interface ResolvedContribution {
  /** The winning file for this logical contribution on this host. */
  readonly entry: ExtensionEntry;
  /** The host contribution array this belongs in. */
  readonly field: string;
}

/** Everything one host needs generated, plus anything skipped on the way. */
export interface TargetResolution {
  readonly target: BuildTarget;
  readonly contributions: readonly ResolvedContribution[];
  /** Escape-hatch files whose raw contributions are merged in wholesale. */
  readonly escapeHatches: readonly ExtensionEntry[];
  /**
   * Scope constructors, outermost first.
   *
   * Each one runs before the contributions beneath it and its value joins
   * their mount context, so the order is the nesting order and nothing else.
   */
  readonly roots: readonly ExtensionEntry[];
  /** Service contracts each level provides, one per `contract/` file. Server only. */
  readonly contracts: readonly ExtensionEntry[];
  readonly models: readonly ExtensionEntry[];
  readonly notices: readonly ExtensionNotice[];
}
