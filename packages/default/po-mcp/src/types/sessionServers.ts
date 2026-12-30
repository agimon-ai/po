import type { McpSessionApiKey, McpSessionServerResult } from '@agimon-ai/po-session/mcpOutbound';

export type { McpSessionApiKey, McpSessionServerResult } from '@agimon-ai/po-session/mcpOutbound';

export interface McpSessionServerRegistration {
  name: string;
  url: string;
  type?: 'http' | 'sse';
  apiKey: McpSessionApiKey;
}

/** Trusted session capability. The caller owns consent, run binding, and dev-finish cleanup. */
export interface PoMcpSessionServersService {
  /** Connect immediately with memory-only credentials. Existing names are never replaced. */
  register(input: McpSessionServerRegistration, signal?: AbortSignal): Promise<McpSessionServerResult>;
  /** Remove only a registration owned by this service, including its connection and credentials. */
  deregister(name: string): Promise<void>;
}
