/** One URL MCP server a host hands the session, with header credentials already unsealed. */
export interface PoMcpRemoteServer {
  readonly name: string;
  readonly url: string;
  /** Static header or bearer credentials. Never OAuth. */
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Host seam for sessions without a filesystem config (the edge). The host binds it under
 * `po/mcp-remote-servers` only when remote MCP is enabled; without it the session has no MCP tools.
 */
export interface PoMcpRemoteServersService {
  loadApprovedStdio?(sessionId: string, signal: AbortSignal): Promise<readonly ApprovedStdioServer[]>;
  /** The servers this session may reach, read at mount and again after every `onChange`. */
  load(signal: AbortSignal): Promise<readonly PoMcpRemoteServer[]>;
  /**
   * Whether the person saved "run destructive tools without asking" where this host keeps MCP settings, read at
   * mount and again after every `onChange`. Only a literal `true` lifts the prompt: a rejection, a throw or any
   * other answer keeps asking. Absent means the host keeps no such setting, so destructive tools always ask.
   */
  loadAutoApprove?(signal: AbortSignal): Promise<boolean>;
  /**
   * Tells the session its saved servers or approval changed. The session asks again at once, drops its
   * connection, then reconnects with `load` and re-reads `loadAutoApprove`. Returns the disposer the session
   * calls when it ends. Absent means the session reads both once, at mount.
   */
  onChange?(listener: () => void): () => void;
  /** Hosts refused with their subdomains, such as the host's own zone. */
  readonly blockedHosts: readonly string[];
  /** The underlying fetch beneath the policy. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

export interface RemoteMcpFailure {
  readonly name: string;
  readonly message: string;
}

/** Host-issued capability for one pinned supervisor operation. Never populated from project config. */
export interface ApprovedStdioServer {
  readonly name: string;
  readonly sessionId: string;
  readonly authority: string;
  readonly actor: string;
  readonly orgId: string;
  readonly incarnation: number;
  readonly workspaceRevision: string;
  readonly approvedOperation: string;
  readonly trustClass: 'trusted-session';
  /** Revalidate this exact operation and owner against live host authority. */
  verify(signal: AbortSignal): Promise<boolean>;
  /** Host must enforce the binding atomically on open/write and bound stdout before buffering each line. */
  open(
    signal: AbortSignal,
    stdout: (line: string) => void,
    exited: () => void,
  ): Promise<{
    write(frame: string): Promise<void>;
    close(): Promise<void>;
  }>;
}
