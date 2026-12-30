import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { extractMcpParameterSummaries, sanitizeMcpIdentifier } from '@agimon-ai/po-session/mcpOutbound';
import { Effect } from 'effect';

import type { PoMcpResolvedToolSelection } from '../../schemas/mcpToolResolver';
import type { McpCatalogToolInput } from '../../types/mcpCatalog';
/** One downstream tool, with the name Pi will know it by. */
export interface CatalogTool {
  /** Name registered with Pi, prefixed by server. */
  piName: string;
  /** Name the downstream server knows. */
  toolName: string;
  serverName: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpCatalogToolInput['annotations'];
  outputSchema?: McpCatalogToolInput['outputSchema'];
  _meta?: Record<string, unknown>;
}

function metadataRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Standard fields take precedence, including explicitly invalid fields (fail closed). */
export function normalizeMcpAppMetadata(meta?: Record<string, unknown>): {
  resourceUri?: string;
  protocol?: 'mcp' | 'openai';
  modelVisible: boolean;
  appVisible: boolean;
} {
  const ui = metadataRecord(meta?.ui);
  const standardUri = ui && 'resourceUri' in ui ? ui.resourceUri : meta?.['ui/resourceUri'];
  const legacyUri = meta?.['openai/outputTemplate'];
  const standard = standardUri !== undefined;
  const candidate = standard ? standardUri : legacyUri;
  const resourceUri =
    typeof candidate === 'string' &&
    candidate.startsWith('ui://') &&
    candidate.length <= 8192 &&
    !Array.from(candidate).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
      ? candidate
      : undefined;
  const visibility = ui?.visibility;
  const validVisibility =
    Array.isArray(visibility) && visibility.every((value) => value === 'model' || value === 'app');
  const legacy =
    legacyUri !== undefined ||
    meta?.['openai/widgetAccessible'] !== undefined ||
    meta?.['openai/visibility'] !== undefined;
  const modelVisible =
    visibility === undefined
      ? standard || meta?.['openai/visibility'] !== 'private'
      : validVisibility && visibility.includes('model');
  const appVisible =
    visibility === undefined
      ? standard || !legacy
        ? true
        : meta?.['openai/widgetAccessible'] === true
      : validVisibility && visibility.includes('app');
  return {
    ...(resourceUri === undefined ? {} : { resourceUri, protocol: standard ? ('mcp' as const) : ('openai' as const) }),
    modelVisible,
    appVisible,
  };
}

export function isModelVisibleMcpTool(tool: Pick<CatalogTool, '_meta'>): boolean {
  return normalizeMcpAppMetadata(tool._meta).modelVisible;
}

/** Execution projections carry normalized visibility; discovery retains the untouched metadata. */
export function mcpToolExecutionMetadata(tool: Pick<CatalogTool, '_meta'>): Record<string, unknown> | undefined {
  if (tool._meta === undefined) return undefined;
  const normalized = normalizeMcpAppMetadata(tool._meta);
  return {
    ...tool._meta,
    ui: {
      ...metadataRecord(tool._meta.ui),
      visibility: [...(normalized.modelVisible ? ['model'] : []), ...(normalized.appVisible ? ['app'] : [])],
    },
  };
}

export function isAppVisibleMcpTool(tool: Pick<CatalogTool, '_meta'>): boolean {
  return normalizeMcpAppMetadata(tool._meta).appVisible;
}

const ALL_SERVERS_SELECTOR = '*';
const SELECTOR_SEPARATOR = '/';

/**
 * Pi's tool name for a downstream tool.
 *
 * Always prefixed, matching what `pi-mcp-adapter` produced by default. Tool names
 * are a contract with agent frontmatter selectors, transcripts, and user habit, so
 * they stay stable across the swap rather than following mcp-proxy's internal
 * scheme, which prefixes only on a clash.
 */
export function toPiToolName(serverName: string, toolName: string): string {
  return `${serverName.replace(/[^a-zA-Z0-9]/g, '_')}_${toolName}`;
}

const MAX_DESCRIPTORS = 1024;

function prepareDescriptor(server: string, tool: string) {
  const piName = toPiToolName(server, tool);
  return Object.freeze({
    piName,
    selector: server + SELECTOR_SEPARATOR + tool,
    inspector: Object.freeze({ name: sanitizeMcpIdentifier(tool), piName: sanitizeMcpIdentifier(piName) }),
  });
}

function toCatalogTool(describe: typeof prepareDescriptor, serverName: string, tool: McpCatalogToolInput): CatalogTool {
  return {
    piName: describe(serverName, tool.name).piName,
    toolName: tool.name,
    serverName,
    ...(tool.description ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
    ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
  };
}

function resolveToolSelectors(
  describe: typeof prepareDescriptor,
  tools: readonly CatalogTool[],
  selectors: readonly string[],
): readonly PoMcpResolvedToolSelection[] {
  let allServers = false;
  const selectedServers = new Set<string>();
  const selectedTools = new Map<string, Set<string>>();
  for (const selection of selectors) {
    const item = selection.trim().replace(/\/+$/u, '');
    if (!item) continue;
    if (item === ALL_SERVERS_SELECTOR) {
      allServers = true;
      continue;
    }
    const separator = item.indexOf(SELECTOR_SEPARATOR);
    if (separator === -1) {
      selectedServers.add(item);
      continue;
    }
    const server = item.slice(0, separator);
    const tool = item.slice(separator + 1);
    if (!server) continue;
    if (!tool) {
      selectedServers.add(server);
      continue;
    }
    const names = selectedTools.get(server) ?? new Set<string>();
    names.add(tool);
    selectedTools.set(server, names);
  }

  const resolved: PoMcpResolvedToolSelection[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!isModelVisibleMcpTool(tool)) continue;
    const wholeServer = allServers || selectedServers.has(tool.serverName);
    if (!wholeServer && !selectedTools.get(tool.serverName)?.has(tool.toolName)) continue;
    if (seen.has(tool.piName)) continue;
    seen.add(tool.piName);
    resolved.push({ name: tool.piName, selector: describe(tool.serverName, tool.toolName).selector });
  }
  return resolved;
}

// Remote sessions match exact Pi or server names, not catalog selector syntax.
function resolveRemoteSelectors(
  tools: readonly Pick<CatalogTool, 'piName' | 'serverName'>[],
  selectors: readonly string[],
) {
  const names = new Set(selectors);
  return tools.filter((tool) => names.has(tool.piName) || names.has(tool.serverName)).map((tool) => tool.piName);
}
export function createMcpEngine() {
  // Only identifiers determine these projections. Never retain a supplied tool,
  // schema, metadata, selection or session binding in the workspace.
  const descriptors = new Map<string, ReturnType<typeof prepareDescriptor>>();
  const describe: typeof prepareDescriptor = (server, tool) => {
    const key = JSON.stringify([server, tool]);
    const cached = descriptors.get(key);
    if (cached) return cached;
    const descriptor = prepareDescriptor(server, tool);
    if (descriptors.size >= MAX_DESCRIPTORS) {
      const oldest = descriptors.keys().next();
      if (!oldest.done) descriptors.delete(oldest.value);
    }
    descriptors.set(key, descriptor);
    return descriptor;
  };
  return Object.freeze({
    describe,
    toCatalogTool: toCatalogTool.bind(undefined, describe),
    resolveToolSelectors: resolveToolSelectors.bind(undefined, describe),
    resolveRemoteSelectors,
    extractMcpParameterSummaries,
  });
}
export type McpEngine = ReturnType<typeof createMcpEngine>;
export const WorkspaceEngine = defineServiceContract<McpEngine>()('po/mcp-engine', {
  scope: 'workspace',
  description: 'Normalize MCP tool descriptors and schemas and match selectors against supplied tools.',
});
export const makeWorkspaceEngine = Effect.sync(createMcpEngine);
