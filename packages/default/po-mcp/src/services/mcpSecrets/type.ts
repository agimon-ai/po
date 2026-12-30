import type { McpSecretTarget } from '@agimon-ai/po-mcp-proxy';
import type { McpVault } from '@agimon-ai/po-vault';

/** Where a stored secret may be sent: one URL origin, or one command with its exact arguments. */
export type McpSecretBinding = { origin: string } | { command: string; argsDigest: string };

/** The `mcp.secret` vault value. */
export interface McpStoredSecret {
  value: string;
  boundTo: McpSecretBinding;
}

/** A recorded miss: the reference the connection needed, without its abort signal. */
export type McpSecretMiss = Omit<McpSecretTarget, 'signal'>;

export interface McpSecretResolverOptions {
  /** Read on each call, so a vault bound after start is still used. */
  vault: () => McpVault | undefined;
  /** The credential scope of a configured server, or undefined for a server with none. */
  scopeOf: (serverName: string) => string | undefined;
  onResolved?: (serverName: string, key: string, fingerprint: string) => void;
  onMissing?: (miss: McpSecretMiss) => void;
}

/** One secret an add-server request keeps in the vault. */
export interface McpSecretWrite {
  name: string;
  value: string;
  boundTo: McpSecretBinding;
}
