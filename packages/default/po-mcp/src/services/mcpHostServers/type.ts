import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { McpAdminVault } from '../mcpSecrets';
import type { McpSecretWrite } from '../mcpSecrets/type';
import type { McpConfiguredServer, McpServerAddition, McpServerConfigResult } from '../mcpServerConfig/type';

export interface McpHostServersOptions {
  readonly path: import('effect').Path.Path;
  /** The host filesystem, read on each call so one bound after mount is still found. */
  readonly fs: () => FileSystem | undefined;
  /** The Po vault, read on each call. Without one, an add that carries secrets is refused. */
  readonly vault: () => McpAdminVault | undefined;
}

/** Secrets an add stores in the vault before the config, under the scope the config will read them from. */
export interface McpHostServerSecrets {
  readonly scope: string;
  readonly environmentId?: string;
  readonly writes: readonly McpSecretWrite[];
}

/** The person's own MCP server list, kept in one JSON config file on the host filesystem. */
export interface McpHostServers {
  /** The servers the file names. A file that cannot be read is a refusal or a throw, never an empty list. */
  list(filePath: string, fileLabel: string): Promise<McpServerConfigResult<McpConfiguredServer[]>>;
  /** Adds one validated server, refusing rather than replacing an existing name. A failed write undoes the secrets. */
  add(
    filePath: string,
    fileLabel: string,
    addition: McpServerAddition,
    secrets?: McpHostServerSecrets,
  ): Promise<McpServerConfigResult<undefined>>;
  /** Removes one entry, or edits it in place when an addition is given, if its revision still matches. */
  mutate(
    filePath: string,
    fileLabel: string,
    name: string,
    revision: string,
    addition?: McpServerAddition,
  ): Promise<McpServerConfigResult<'present' | 'none' | 'possible'>>;
}
