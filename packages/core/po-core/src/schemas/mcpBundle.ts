import type { PoMcpPluginDefinition } from './mcpFacet';
import type { PoServerBundleOwner } from './serverBundle';

export interface PoMcpBundleEntry {
  readonly packageName: string;
  readonly entry: string;
  readonly module: string;
  readonly sha256: string;
  readonly owners: readonly PoServerBundleOwner[];
  /** Package-owned component keys generated from frontend tool declarations. */
  readonly widgets?: readonly string[];
}

/** The parts of an MCP declaration a live session host reads. */
export type McpPluginDeclaration = Omit<PoMcpBundleEntry, 'sha256'> & { readonly sha256?: string };

export interface LoadedMcpPlugin {
  readonly declaration: McpPluginDeclaration;
  readonly plugin: PoMcpPluginDefinition;
}
