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

export interface SessionMcpAvailableSkill {
  name: string;
  description: string;
  uri: string;
}

export interface SessionMcpConnectionGrant {
  clientId: string;
  name: string;
  routing: 'conversation' | 'single_session';
  scope: 'restricted' | 'session';
  toolPrefix?: string;
  serverId?: string;
  revoked?: boolean;
  tools: SessionMcpAvailableTool[];
  skills: SessionMcpAvailableSkill[];
}

export interface SessionMcpActivitySnapshot {
  enabled: boolean;
  available: boolean;
  mode?: 'conversation_child' | 'direct_session';
  /** Internal names. Remote names are `${toolPrefix}_${name}` when toolPrefix is set. */
  tools: SessionMcpAvailableTool[];
  skills?: SessionMcpAvailableSkill[];
  toolPrefix?: string;
  boundClient?: {
    clientId: string;
    name: string;
    toolPrefix?: string;
  };
  exportCatalog?: {
    available: boolean;
    tools: SessionMcpAvailableTool[];
    skills: SessionMcpAvailableSkill[];
  };
  connections?: SessionMcpConnectionGrant[];
  calls: SessionMcpCall[];
  total: number;
  nextBefore?: number;
}

/** Internal lifecycle event. Authentication credentials and transport metadata are deliberately absent. */
export interface SessionMcpInvocation {
  id: string;
  parentSessionId: string;
  sessionId?: string;
  clientId: string;
  conversationDigest?: string;
  toolName: string;
  startedAt: number;
  finishedAt?: number;
  status: SessionMcpCallStatus;
  input: unknown;
  output?: unknown;
}
