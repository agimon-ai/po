import { type Static, Type } from 'typebox';
import { Check, Errors } from 'typebox/value';

import { type PoMcpProjectionSource, PoMcpProjectionSourceSchema } from './mcpProjection';

/** Environment variable carrying the neutral MCP session wire document. */
export const PO_MCP_SESSION_ENV_VAR = 'PO_MCP_SESSION';

export const PoMcpSessionAllowlistSchema = Type.Object(
  {
    servers: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    proxy: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  { additionalProperties: false },
);
export type PoMcpSessionAllowlist = Static<typeof PoMcpSessionAllowlistSchema>;

export interface PoMcpSessionConfig {
  enabled?: boolean;
  repoRoot: string;
  stagingDirectory: string;
  generatedConfigPath?: string;
  pluginConfigPaths?: string[];
  sources?: readonly PoMcpProjectionSource[];
  allowlist?: PoMcpSessionAllowlist;
}

export const PoMcpSessionConfigSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    repoRoot: Type.String({ minLength: 1 }),
    stagingDirectory: Type.String({ minLength: 1 }),
    generatedConfigPath: Type.Optional(Type.String({ minLength: 1 })),
    pluginConfigPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    sources: Type.Optional(Type.Array(PoMcpProjectionSourceSchema)),
    allowlist: Type.Optional(PoMcpSessionAllowlistSchema),
  },
  { additionalProperties: false },
);

function sessionConfigError(value: unknown): Error {
  const [first] = Errors(PoMcpSessionConfigSchema, value);
  return new Error(`Invalid Po MCP session config${first ? ` at ${first.instancePath || '/'}: ${first.message}` : ''}`);
}

/** Serializes one validated session document for a child process boundary. */
export function serializePoMcpSessionConfig(config: PoMcpSessionConfig): string {
  if (!Check(PoMcpSessionConfigSchema, config)) throw sessionConfigError(config);
  return JSON.stringify(config);
}

/** Parses a session wire document. Invalid input resolves to the fail-closed absence state. */
export function parsePoMcpSessionConfig(value: string): PoMcpSessionConfig | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  return Check(PoMcpSessionConfigSchema, parsed) ? parsed : undefined;
}

/** Reads a session document without adding feature-specific fallback policy. */
export function readPoMcpSessionConfig(
  environment: Readonly<Record<string, string | undefined>>,
): PoMcpSessionConfig | undefined {
  const value = environment[PO_MCP_SESSION_ENV_VAR];
  return value === undefined ? undefined : parsePoMcpSessionConfig(value);
}

/** Builds the environment fragment inherited by an MCP-enabled child process. */
export function poMcpSessionEnvironment(config: PoMcpSessionConfig): Record<string, string> {
  return { [PO_MCP_SESSION_ENV_VAR]: serializePoMcpSessionConfig(config) };
}
