import { Result, Schema, SchemaIssue } from 'effect';

import { type PoMcpProjectionSource, PoMcpProjectionSourceSchema } from './mcpProjection';

/** Environment variable carrying the neutral MCP session wire document. */
export const PO_MCP_SESSION_ENV_VAR = 'PO_MCP_SESSION';

const allowlistNames = Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(Schema.NonEmptyString))));
export const PoMcpSessionAllowlistSchema = Schema.Struct({
  servers: allowlistNames,
  proxy: allowlistNames,
});
export type PoMcpSessionAllowlist = typeof PoMcpSessionAllowlistSchema.Type;

export interface PoMcpSessionConfig {
  enabled?: boolean;
  repoRoot: string;
  stagingDirectory: string;
  generatedConfigPath?: string;
  pluginConfigPaths?: string[];
  sources?: readonly PoMcpProjectionSource[];
  allowlist?: PoMcpSessionAllowlist;
}

export const PoMcpSessionConfigSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  repoRoot: Schema.NonEmptyString,
  stagingDirectory: Schema.NonEmptyString,
  generatedConfigPath: Schema.optional(Schema.NonEmptyString),
  pluginConfigPaths: Schema.optional(Schema.mutable(Schema.Array(Schema.NonEmptyString))),
  sources: Schema.optional(Schema.Array(PoMcpProjectionSourceSchema)),
  allowlist: Schema.optional(PoMcpSessionAllowlistSchema),
});

const decodeSession = Schema.decodeUnknownResult(PoMcpSessionConfigSchema, { onExcessProperty: 'error' });

/** Serializes one validated session document for a child process boundary. */
export function serializePoMcpSessionConfig(config: PoMcpSessionConfig): string {
  const result = decodeSession(config);
  if (Result.isFailure(result)) {
    const [issue] = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
    throw new Error(
      `Invalid Po MCP session config at /${issue?.path?.map((part) => (typeof part === 'object' ? part.key : part)).join('/') ?? ''}: ${issue?.message ?? result.failure.message}`,
    );
  }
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
  return Result.getOrUndefined(decodeSession(parsed));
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
