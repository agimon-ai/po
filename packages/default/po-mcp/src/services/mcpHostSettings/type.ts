/** A server the settings page removed from a config file. */
export interface McpServerRemoval {
  readonly scope: 'host' | 'repository';
  readonly name: string;
  /** The repository whose `.mcp.json` lost the server; absent for the person's own config. */
  readonly repositoryRoot?: string;
}

/** Po-wide MCP preferences, shared by the hub settings API and every live session in this server. */
export interface McpHostSettings {
  /** Whether destructive MCP tools run without asking, as last read or saved. False until loaded. */
  autoApprove(): boolean;
  /** Reads the settings file once per path; later calls return the cached value. */
  load(filePath: string): Promise<boolean>;
  /** Saves the flag, keeping any other keys in the file, then tells every listener. */
  setAutoApprove(filePath: string, enabled: boolean): Promise<void>;
  onChange(listener: () => void): () => void;
  /** Tells live sessions a saved server is gone, so they drop its tools without waiting for a reload. */
  serverRemoved(removal: McpServerRemoval): void;
  onServerRemoved(listener: (removal: McpServerRemoval) => void): () => void;
}
