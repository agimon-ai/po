import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { McpHostSettings } from '../mcpHostSettings/type';
import type { McpAdminVault } from '../mcpSecrets';

export interface McpHostHubApiOptions {
  readonly path: import('effect').Path.Path;
  /** The host filesystem, read on each request so one bound after mount is still found. */
  readonly fs: () => FileSystem | undefined;
  /** The Po vault, read on each request, so a binding that arrives after mount is still used. */
  readonly vault: () => McpAdminVault | undefined;
  /** Po-wide MCP preferences, shared with the root that built this API. */
  readonly settings: McpHostSettings;
}
