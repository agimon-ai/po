export type ToolSourceKind = 'core' | 'mcp' | 'extension';

export interface ToolEntry {
  name: string;
  description?: string;
  providerDescription?: string;
  parameters?: unknown;
  /** One-line snippet Pi keys by tool name in the system prompt. */
  promptSnippet?: string;
  promptGuidelines?: readonly string[];
  active: boolean;
}

export interface ToolSource {
  key: string;
  label: string;
  kind: ToolSourceKind;
  /** Server state for MCP sources, e.g. `disabled`; absent for core and extensions. */
  status?: string;
  /** The registering file for extension sources. */
  detail?: string;
  /**
   * Package name as its manifest spells it, scope included.
   *
   * `label` is shortened for reading. Attribution joins against `.po`
   * configuration, which names packages in full, so the unshortened name is
   * carried separately rather than recovered from the label.
   */
  packageName?: string;
  tools: readonly ToolEntry[];
}

export { type CountTokens, type ToolCost, tokensForTool } from '../toolCost';
