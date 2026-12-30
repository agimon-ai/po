/** Browser-facing contract for one session's host-managed MCP clients. */
export type SessionMcpScope = 'restricted' | 'session';
export type SessionMcpRouting = 'conversation' | 'single_session';
export interface SessionMcpTool {
  name: string;
  label: string;
  description: string;
}

export interface SessionMcpSkill {
  name: string;
  description: string;
  uri: string;
}

export interface SessionMcpUnavailableCapability {
  kind: 'tool' | 'skill' | 'codemode' | 'namespace';
  name: string;
  reason: string;
}

export interface SessionMcpServerSummary {
  serverId: string;
  bindingRevision: number;
  audience: string;
  mcpUrl: string;
  mcpAppUrl: string;
}

export interface SessionMcpServer {
  serverId: string;
  workspaceId: string;
  targetSessionId: string;
  bindingRevision: number;
  createdAt: number;
  updatedAt: number;
  targetStatus: 'live' | 'unavailable';
  targetSessionName?: string;
  audience?: string;
  mcpUrl?: string;
  mcpAppUrl?: string;
  clients: SessionMcpClient[];
}

export interface SessionMcpServerMovePreview {
  serverId: string;
  bindingRevision: number;
  impactToken: string;
  mcpUrl?: string;
  mcpAppUrl?: string;
  source: {
    sessionId: string;
    name: string;
    live: boolean;
    revision?: number;
  };
  destination: {
    sessionId: string;
    name: string;
    live: boolean;
    revision: number;
  };
  affectedClients: SessionMcpClient[];
  busy: boolean;
  changes: {
    access: string;
    workingContext: string;
    approvals: string;
    oauthReauthRequired: boolean;
  };
}

export interface SessionMcpConfig {
  mcpUrl: string;
  mcpAppUrl: string;
  audience: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tools: SessionMcpTool[];
  skills: SessionMcpSkill[];
  servers?: SessionMcpServerSummary[];
  unavailable?: SessionMcpUnavailableCapability[];
}

export interface SessionMcpClient {
  clientId: string;
  name: string;
  redirectUri: string;
  tokenEndpointAuthMethod: 'client_secret_post' | 'api_key' | 'url_token';
  createdAt: number;
  scope: SessionMcpScope;
  routing: SessionMcpRouting;
  tools: string[];
  skills: string[];
  audience: string;
  /** Remote tool names on this connection are `${toolPrefix}_${name}`. Absent on legacy, unprefixed connections. */
  toolPrefix?: string;
  /** Durable server identity when attached to a stable MCP server. */
  serverId?: string;
  /** Binding revision of the durable server when attached. */
  bindingRevision?: number;
}

export interface CreatedSessionMcpClient extends SessionMcpClient {
  /** One-time credential material. Signed URL clients receive both connection URLs. */
  clientSecret?: string;
  connectionUrl?: string;
  mcpAppConnectionUrl?: string;
}

export type CreateSessionMcpClientInput =
  | {
      redirectUri: string;
      name?: string;
      scope: 'session';
      routing: SessionMcpRouting;
      toolPrefix?: string;
      serverId?: string;
    }
  | {
      authMethod: 'api_key' | 'url_token';
      name?: string;
      scope: 'session';
      routing: SessionMcpRouting;
      toolPrefix?: string;
      serverId?: string;
    };

// The host's activity snapshot as the browser reads it, mirrored from po-core's Session MCP contract:
// web plugin code may import only its own types, not that server-side entry.
export type SessionMcpCallStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

/** Host-only activity data. Never part of the remote agent's conversation or tool context. */
export interface SessionMcpCall {
  sequence: number;
  id: string;
  toolName: string;
  clientName: string;
  startedAt: number;
  finishedAt?: number;
  status: SessionMcpCallStatus;
  input: string;
  output?: string;
}

export interface SessionMcpAvailableTool {
  name: string;
  label: string;
  description: string;
  inputSchema: object;
  connections: string[];
}

export interface SessionMcpConnectionGrant {
  clientId: string;
  name: string;
  routing: SessionMcpRouting;
  scope: SessionMcpScope;
  toolPrefix?: string;
  serverId?: string;
  revoked?: boolean;
  tools: SessionMcpAvailableTool[];
  skills: SessionMcpSkill[];
}

export interface SessionMcpActivitySnapshot {
  enabled: boolean;
  available: boolean;
  mode?: 'conversation_child' | 'direct_session';
  /** Internal names. Remote names are `${toolPrefix}_${name}` when toolPrefix is set. */
  tools: SessionMcpAvailableTool[];
  skills?: SessionMcpSkill[];
  toolPrefix?: string;
  boundClient?: {
    clientId: string;
    name: string;
    toolPrefix?: string;
  };
  exportCatalog?: {
    available: boolean;
    tools: SessionMcpAvailableTool[];
    skills: SessionMcpSkill[];
  };
  connections?: SessionMcpConnectionGrant[];
  calls: SessionMcpCall[];
  total: number;
  nextBefore?: number;
}
