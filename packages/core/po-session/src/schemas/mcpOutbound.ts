import type { McpReadResourceResult as ReadResourceResult, McpTool as Tool } from '@agimon-ai/po-contract/mcpTypes';
import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export const PO_MCP_SERVICE = 'po/mcp';

export type McpSessionApiKey = ({ value: string } | { environmentVariable: string }) &
  ({ mode: 'bearer' } | { mode: 'header'; name: string });

export interface PoMcpRegistrationInput {
  name: string;
  url: string;
  type?: 'http' | 'sse';
  apiKey?: McpSessionApiKey;
}

export interface McpSessionServerResult {
  name: string;
  status: string;
  tools: string[];
}

/** An identity-owned temporary connection. It survives the establishing call's completion. */
export interface PoMcpRegistration {
  readonly name: string;
  /** Detached live state. Retired registrations cannot observe a replacement. */
  snapshot(): McpSessionServerResult;
  /** Uses the session's validated, visible tool invocation path. */
  invoke(tool: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<PoHeadlessToolResult>;
  /** Idempotent cleanup, including after cancellation or provider withdrawal. */
  dispose(): Promise<void>;
}

/** Trusted session capability. The consumer owns permission and connection lifetime. */
export interface PoMcpService {
  /** Cancellation rolls back establishment only. Credentials are never persisted by this service. */
  register(input: PoMcpRegistrationInput, signal?: AbortSignal): Promise<PoMcpRegistration>;
}

export const PO_MCP_CONTRACT = defineServiceContract<PoMcpService>()(PO_MCP_SERVICE, {
  scope: 'session',
  description: 'Call MCP servers from a session under the consumer-owned permission and connection lifetime.',
});

export const PO_MCP_CONNECTIONS_SERVICE = 'po/mcp-connections';

export type PoMcpCredential = { kind: 'bearer'; token: string } | { kind: 'header'; name: string; value: string };

/** The upstream request a guard is asked to validate. Detached per call, so it is validation only. */
export interface PoMcpAuthorizationRequest {
  /** `after` runs once the upstream replied and before the result is released. */
  phase: 'before' | 'after';
  method: 'initialize' | 'tools/list' | 'tools/call' | 'resources/read';
  name?: string;
  arguments?: Readonly<Record<string, unknown>>;
}

export interface PoMcpConnectInput {
  /** The consuming plugin's package name. */
  owner: string;
  url: string;
  auth?: { credential: PoMcpCredential; saveAs?: string } | { credentialId: string };
  /** Upstream tools an App may request, each requiring confirmation. */
  appTools?: readonly string[];
  lifetime: AbortSignal;
  /**
   * Called before and after every upstream request, including establishing and App callbacks, with a detached
   * request descriptor. A rejection retires the connection and its App records, discards any result and is never
   * retried. Read once when connecting.
   */
  authorize?: (signal: AbortSignal, request: PoMcpAuthorizationRequest) => void | Promise<void>;
}

export interface PoMcpAppInvocation {
  toolCallId: string;
  toolName: string;
}

/** Private upstream client. Its tools never enter the session catalog. */
export interface PoMcpConnection {
  readonly id: string;
  listTools(signal?: AbortSignal): Promise<readonly Tool[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { invocation?: PoMcpAppInvocation; signal?: AbortSignal },
  ): Promise<PoHeadlessToolResult>;
  readAppResource(tool: string, signal?: AbortSignal): Promise<ReadResourceResult>;
  dispose(): Promise<void>;
}

export interface PoMcpConnectionsService {
  /** Fail-closed: a service without this capability ignores `authorize`, so callers must not rely on it. */
  readonly supportsAuthorization: true;
  connect(input: PoMcpConnectInput, signal?: AbortSignal): Promise<PoMcpConnection>;
  /** Deleting a connection does not delete its saved credential. */
  forgetCredential(owner: string, credentialId: string): Promise<void>;
}

export const PO_MCP_CONNECTIONS_CONTRACT = defineServiceContract<PoMcpConnectionsService>()(
  PO_MCP_CONNECTIONS_SERVICE,
  {
    scope: 'session',
    description: 'Open and manage the MCP server connections a session uses.',
  },
);

export const PO_MCP_INSPECTOR_SERVICE = 'po/mcp-inspector';

export type PoMcpServerSource = 'personal' | 'workspace' | 'org' | 'session';
export type PoMcpTransportKind = 'stdio' | 'http' | 'sse';
export type PoMcpServerState = 'connected' | 'connecting' | 'needs-auth' | 'failed' | 'degraded' | 'closed';
export type PoMcpDiagnosticCode =
  | 'AUTH_REQUIRED'
  | 'CONNECTION_REFUSED'
  | 'TIMEOUT'
  | 'PROTOCOL_ERROR'
  | 'DISABLED'
  | 'CATALOG_UNAVAILABLE'
  | 'REBUILDING';

export type PoMcpParameterType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null' | 'unknown';

export interface PoMcpParameterSummary {
  readonly name: string;
  readonly type: PoMcpParameterType;
  readonly required: boolean;
}

export interface PoMcpReExportLink {
  readonly outboundNodeId: string;
  readonly inboundNodeId: string;
}

export interface PoMcpOutboundToolSummary {
  readonly name: string;
  readonly piName: string;
  readonly inContext: boolean;
}

export interface PoMcpOutboundServerSummary {
  readonly name: string;
  readonly source: PoMcpServerSource;
  readonly transportKind?: PoMcpTransportKind;
  readonly state: PoMcpServerState;
  readonly disabled?: boolean;
  readonly diagnosticCode?: PoMcpDiagnosticCode;
  readonly tools: readonly PoMcpOutboundToolSummary[];
}

export interface PoMcpOutboundSnapshot {
  readonly revision: number;
  readonly ready: boolean;
  readonly servers: readonly PoMcpOutboundServerSummary[];
  readonly diagnostics?: readonly PoMcpDiagnosticCode[];
}

export interface BrainOutboundMcpToolDetail {
  readonly kind: 'outbound-mcp-tool';
  readonly nodeId: string;
  readonly revision: number;
  readonly serverName: string;
  readonly toolName: string;
  readonly piName: string;
  readonly source: PoMcpServerSource;
  readonly serverState: PoMcpServerState;
  readonly inContext: boolean;
  readonly diagnosticCode?: PoMcpDiagnosticCode;
  readonly parameters: readonly PoMcpParameterSummary[];
  readonly omittedParameterCount: number;
  readonly parametersTruncated: boolean;
}

export interface BrainInboundMcpToolDetail {
  readonly kind: 'inbound-mcp-tool';
  readonly nodeId: string;
  readonly revision: number;
  readonly source: string;
  readonly toolName: string;
  readonly active: boolean;
  readonly availability: 'available' | 'unavailable';
  readonly grantScopeNote: 'connection-dependent';
  readonly parameters: readonly PoMcpParameterSummary[];
  readonly omittedParameterCount: number;
  readonly parametersTruncated: boolean;
}

export interface BrainInboundMcpSkillDetail {
  readonly kind: 'inbound-mcp-skill';
  readonly nodeId: string;
  readonly revision: number;
  readonly source: string;
  readonly skillName: string;
  readonly active: boolean;
  readonly availability: 'available' | 'unavailable';
  readonly grantScopeNote: 'connection-dependent';
  readonly guidedToolIds: readonly string[];
  readonly hasBody: boolean;
}

export type BrainMcpNodeDetail = BrainOutboundMcpToolDetail | BrainInboundMcpToolDetail | BrainInboundMcpSkillDetail;

export type PoMcpOutboundToolDetailResult =
  | { readonly status: 'ok'; readonly detail: BrainOutboundMcpToolDetail }
  | { readonly status: 'stale' | 'not_found'; readonly currentRevision: number };

/** Read-only, secret-free inspection of outbound MCP servers and tools loaded into a session. */
export interface PoMcpInspectorService {
  readOutboundSnapshot(): PoMcpOutboundSnapshot;
  readOutboundToolDetail(serverName: string, toolName: string, revision: number): PoMcpOutboundToolDetailResult;
}

export const PO_MCP_INSPECTOR_CONTRACT = defineServiceContract<PoMcpInspectorService>()(PO_MCP_INSPECTOR_SERVICE, {
  scope: 'session',
  description: 'Inspect the outbound MCP servers and tools loaded into a session without secrets.',
});

const MCP_PARAM_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MCP_MAX_PARAMETERS = 64;
const MCP_CLOSED_PARAM_TYPES = new Set<PoMcpParameterType>([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
]);

/** Strip ASCII control chars (< 0x20, 0x7f) and bound display identifiers. */
export function sanitizeMcpIdentifier(value: string, maxLength = 128): string {
  let out = '';
  for (let i = 0; i < value.length && out.length < maxLength; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += value[i];
  }
  return out;
}

function normalizeMcpParameterType(raw: unknown): PoMcpParameterType {
  if (typeof raw === 'string' && MCP_CLOSED_PARAM_TYPES.has(raw as PoMcpParameterType)) {
    return raw as PoMcpParameterType;
  }
  if (Array.isArray(raw)) {
    const first = raw.find(
      (item) => typeof item === 'string' && item !== 'null' && MCP_CLOSED_PARAM_TYPES.has(item as PoMcpParameterType),
    );
    if (typeof first === 'string') return first as PoMcpParameterType;
  }
  return 'unknown';
}

/** Extract strictly bounded, prose-free parameter summaries from a JSON Schema object. */
export function extractMcpParameterSummaries(schema: unknown): {
  readonly parameters: readonly PoMcpParameterSummary[];
  readonly omittedParameterCount: number;
  readonly parametersTruncated: boolean;
} {
  if (!schema || typeof schema !== 'object') {
    return { parameters: [], omittedParameterCount: 0, parametersTruncated: false };
  }
  const record = schema as Record<string, unknown>;
  const props = record.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    return { parameters: [], omittedParameterCount: 0, parametersTruncated: false };
  }
  const requiredSet = new Set<string>(
    Array.isArray(record.required) ? record.required.filter((item): item is string => typeof item === 'string') : [],
  );
  const parameters: PoMcpParameterSummary[] = [];
  let omittedParameterCount = 0;
  let parametersTruncated = false;

  for (const [key, propSchema] of Object.entries(props as Record<string, unknown>)) {
    if (!MCP_PARAM_KEY_RE.test(key)) {
      omittedParameterCount++;
      continue;
    }
    if (parameters.length >= MCP_MAX_PARAMETERS) {
      parametersTruncated = true;
      continue;
    }
    const rawType =
      propSchema && typeof propSchema === 'object' ? (propSchema as Record<string, unknown>).type : undefined;
    parameters.push({
      name: key,
      type: normalizeMcpParameterType(rawType),
      required: requiredSet.has(key),
    });
  }

  return { parameters, omittedParameterCount, parametersTruncated };
}
