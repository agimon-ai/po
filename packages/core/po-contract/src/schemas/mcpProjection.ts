import { Type } from 'typebox';
import { Check, Errors } from 'typebox/value';

/** Schema revision of the neutral MCP projection shared across Po packages. */
export const PO_MCP_PROJECTION_VERSION = 1 as const;

/** The portable MCP document revision represented by `agent-plugin-v1`. */
export const AGENT_PLUGIN_MCP_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json' as const;

/** Service name for the immutable MCP projection of one Pi session. */
export const PO_MCP_PROJECTION_SERVICE = 'po/mcp-projection';
/** Session-local provider for MCP resources selected by domain. */
export const PO_MCP_PROJECTION_RESOLVER_SERVICE = 'po/mcp-projection-resolver';

export const PoMcpProjectionAllowlistSchema = Type.Object(
  {
    servers: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    proxy: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  { additionalProperties: false },
);

/**
 * The person's own MCP config in their Po home, loaded into every repository's sessions.
 * A repository entry with the same name wins over it.
 */
export const PO_USER_MCP_CONFIG_FILE = 'mcp.json';

export const PoMcpNativeProjectionSourceSchema = Type.Object(
  {
    sourceId: Type.String({ minLength: 1 }),
    owner: Type.Union([Type.Literal('user'), Type.Literal('repository'), Type.Literal('plugin')]),
    format: Type.Literal('native'),
    configPath: Type.String({ minLength: 1 }),
    contentDigest: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export const PoMcpAgentPluginProjectionSourceSchema = Type.Object(
  {
    sourceId: Type.String({ minLength: 1 }),
    owner: Type.Literal('plugin'),
    format: Type.Literal('agent-plugin-v1'),
    configPath: Type.String({ minLength: 1 }),
    contentDigest: Type.String({ minLength: 1 }),
    pluginId: Type.String({ minLength: 1 }),
    pluginRoot: Type.String({ minLength: 1 }),
    pluginDataDirectory: Type.String({ minLength: 1 }),
    mcpSchemaUrl: Type.Literal(AGENT_PLUGIN_MCP_SCHEMA_URL),
  },
  { additionalProperties: false },
);

/** One native Po layer or one portable Agent Plugin MCP document. */
export const PoMcpProjectionSourceSchema = Type.Union([
  PoMcpNativeProjectionSourceSchema,
  PoMcpAgentPluginProjectionSourceSchema,
]);

export const PoMcpProjectionSchema = Type.Object(
  {
    version: Type.Literal(PO_MCP_PROJECTION_VERSION),
    enabled: Type.Boolean(),
    /** Content identity supplied by the projection producer. */
    fingerprint: Type.String({ minLength: 1 }),
    repoRoot: Type.String({ minLength: 1 }),
    stagingDirectory: Type.String({ minLength: 1 }),
    generatedConfigPath: Type.Optional(Type.String({ minLength: 1 })),
    sources: Type.Array(PoMcpProjectionSourceSchema),
    allowlist: Type.Optional(PoMcpProjectionAllowlistSchema),
  },
  { additionalProperties: false },
);

type DeepReadonly<TValue> = TValue extends (...args: never[]) => unknown
  ? TValue
  : TValue extends readonly (infer TItem)[]
    ? readonly DeepReadonly<TItem>[]
    : TValue extends object
      ? { readonly [TKey in keyof TValue]: DeepReadonly<TValue[TKey]> }
      : TValue;

export interface PoMcpProjectionAllowlist {
  readonly servers?: readonly string[];
  readonly proxy?: readonly string[];
}

export interface PoMcpNativeProjectionSource {
  readonly sourceId: string;
  readonly owner: 'user' | 'repository' | 'plugin';
  readonly format: 'native';
  readonly configPath: string;
  readonly contentDigest: string;
}

export interface PoMcpAgentPluginProjectionSource {
  readonly sourceId: string;
  readonly owner: 'plugin';
  readonly format: 'agent-plugin-v1';
  readonly configPath: string;
  readonly contentDigest: string;
  readonly pluginId: string;
  readonly pluginRoot: string;
  readonly pluginDataDirectory: string;
  readonly mcpSchemaUrl: typeof AGENT_PLUGIN_MCP_SCHEMA_URL;
}

export type PoMcpProjectionSource = PoMcpNativeProjectionSource | PoMcpAgentPluginProjectionSource;
export type PoMcpProjectionSourceFormat = PoMcpProjectionSource['format'];

export interface PoMcpProjection {
  readonly version: typeof PO_MCP_PROJECTION_VERSION;
  readonly enabled: boolean;
  readonly fingerprint: string;
  readonly repoRoot: string;
  readonly stagingDirectory: string;
  readonly generatedConfigPath?: string;
  readonly sources: readonly PoMcpProjectionSource[];
  readonly allowlist?: PoMcpProjectionAllowlist;
}

export interface PoMcpProjectionService {
  readonly sessionId: string;
  readonly generation: string;
  getSnapshot(): PoMcpProjection;
}

export interface PoMcpProjectionResolverService {
  /** `plugins` are catalog plugins turned on for this session only, loaded as if standalone. */
  resolve(
    domains: readonly string[],
    plugins?: readonly string[],
  ): Promise<{ projection: PoMcpProjection; cleanup(): Promise<void> }>;
}

export interface PoMcpProjectionServiceInput {
  readonly sessionId: string;
  readonly generation: string;
  readonly projection: PoMcpProjection;
}

export interface DisabledPoMcpProjectionInput {
  readonly repoRoot: string;
  readonly stagingDirectory: string;
}

function deepFreeze<TValue>(value: TValue): DeepReadonly<TValue> {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value as DeepReadonly<TValue>;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value) as DeepReadonly<TValue>;
}

function projectionError(value: unknown): Error {
  const [first] = Errors(PoMcpProjectionSchema, value);
  return new Error(`Invalid Po MCP projection${first ? ` at ${first.instancePath || '/'}: ${first.message}` : ''}`);
}

/** Runtime guard used when a projection crosses a JSON persistence boundary. */
export function isPoMcpProjection(value: unknown): value is PoMcpProjection {
  return Check(PoMcpProjectionSchema, value);
}

/**
 * Builds the explicit fail-closed state used when a Po session has no MCP
 * projection. The root and staging path remain visible for diagnostics, while
 * the empty source list prevents an MCP consumer from falling back to cwd.
 */
export function createDisabledPoMcpProjection({
  repoRoot,
  stagingDirectory,
}: DisabledPoMcpProjectionInput): PoMcpProjection {
  return deepFreeze({
    version: PO_MCP_PROJECTION_VERSION,
    enabled: false,
    // Staging is per-process mutable state and must not change content identity
    // when a synced projection is rebased into a private run directory.
    fingerprint: JSON.stringify({ version: PO_MCP_PROJECTION_VERSION, enabled: false, repoRoot }),
    repoRoot,
    stagingDirectory,
    sources: [],
  });
}

/** Creates a generation-bound, immutable service value. */
export function createPoMcpProjectionService({
  sessionId,
  generation,
  projection,
}: PoMcpProjectionServiceInput): PoMcpProjectionService {
  if (!sessionId) throw new Error('Po MCP projection service requires a session id');
  if (!generation) throw new Error('Po MCP projection service requires a generation');
  if (!isPoMcpProjection(projection)) throw projectionError(projection);

  const snapshot = deepFreeze(structuredClone(projection)) as PoMcpProjection;
  return Object.freeze({
    sessionId,
    generation,
    getSnapshot: () => snapshot,
  });
}
