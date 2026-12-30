import type { PoChildSessionMcpCatalog, PoChildSessionMcpTool } from '@agimon-ai/po-core/childSession';
import type { PoHeadlessExecutionContext, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ReadResourceResult } from '@modelcontextprotocol/server';
import type { Static, TSchema } from 'typebox';
import { Value } from 'typebox/value';

import { McpHeadlessToolParameters } from '../../schemas/mcpHeadlessTool';
import { isDestructiveMcpTool, mcpToolApproval, type McpApprovalState } from '../mcpApproval';
import { mcpToolExecutionMetadata, type CatalogTool } from '../mcpCatalog';
import { modelInputSchema } from '../mcpFileParams';
import type { McpSession } from '../mcpSession';

export const MCP_SESSION_TOOLS_SERVICE = 'po/mcp-session-tools';

/** This projection needs no caller-owned execution context for direct calls, and accepts an optional context (for example from code mode). */
export interface McpDirectTool extends PoHeadlessTool {
  execute(
    toolCallId: string,
    parameters: unknown,
    signal?: AbortSignal,
    onUpdate?: (result: PoHeadlessToolResult) => void,
    context?: PoHeadlessExecutionContext,
  ): Promise<PoHeadlessToolResult>;
}

/** Narrow cross-root access to the Pi session's existing upstream MCP runtime. */
export interface McpSessionToolsService {
  readonly generation: string;
  /** Who may skip approval for destructive tools in this session; absent where nothing is gated. */
  readonly approval: McpApprovalState | undefined;
  runtimeRevision(): number;
  readAppResource(server: string, tool: string, resourceUri: string, signal?: AbortSignal): Promise<ReadResourceResult>;
  snapshot(): readonly CatalogTool[];
  project(): readonly McpDirectTool[];
  refresh(): void;
  dispose(): void;
  resolveSelectors(selectors: readonly string[]): readonly string[];
  onChange(listener: () => void): () => void;
  invoke(name: string, parameters: Record<string, unknown>, signal?: AbortSignal): Promise<PoHeadlessToolResult>;
}

export function createMcpSessionToolsService(
  session: McpSession,
  generation: string,
  assertAvailable: () => void = () => undefined,
  approval?: McpApprovalState,
): McpSessionToolsService {
  let disposed = false;
  const listeners = new Set<() => void>();
  const retained = new Map<string, { fingerprint: string; tool: McpDirectTool; retire(): void }>();
  const snapshot = () => {
    try {
      if (disposed) return [];
      assertAvailable();
      return session.activeToolDefinitions();
    } catch {
      // An inactive or stale parent lends no declarations.
      return [];
    }
  };
  let projection:
    | { generation: number; definitions: readonly CatalogTool[]; tools: readonly McpDirectTool[] }
    | undefined;
  const project = (): readonly McpDirectTool[] => {
    const definitions = snapshot();
    // Recheck access on every snapshot. Live catalog updates replace definitions.
    if (
      projection &&
      projection.generation === session.toolGeneration &&
      definitions.length === projection.definitions.length &&
      definitions.every((tool, i) => tool === projection?.definitions[i])
    )
      return projection.tools;
    const names = new Set(definitions.map((tool) => tool.piName));
    for (const [name, entry] of retained) {
      if (names.has(name)) continue;
      entry.retire();
      retained.delete(name);
    }
    const tools = definitions.map((definition) => {
      const fingerprint = JSON.stringify([session.toolGeneration, definition]);
      const previous = retained.get(definition.piName);
      if (previous?.fingerprint === fingerprint) return previous.tool;
      previous?.retire();
      let retired = false;
      const invoke = session.bindToolInvocation(definition);
      const tool: McpDirectTool = {
        name: definition.piName,
        label: `${definition.serverName}: ${definition.toolName}`,
        description: definition.description ?? `${definition.toolName} on the ${definition.serverName} MCP server.`,
        ...(definition.annotations === undefined ? {} : { annotations: definition.annotations }),
        ...(approval !== undefined && isDestructiveMcpTool(definition.annotations)
          ? { approval: mcpToolApproval(definition, approval) }
          : {}),
        ...(definition._meta === undefined ? {} : { _meta: mcpToolExecutionMetadata(definition) }),
        ...(definition.outputSchema === undefined ? {} : { outputSchema: definition.outputSchema }),
        // File parameters are validated as the `{path}` objects the model sends.
        parameters: modelInputSchema(definition) as TSchema,
        async execute(_toolCallId, parameters, signal, _onUpdate, _context) {
          assertAvailable();
          if (retired) throw new Error(`MCP tool ${definition.piName} is no longer available.`);
          signal?.throwIfAborted();
          const arguments_ = approval ? approval.unwrap(parameters ?? {}) : (parameters ?? {});
          if (!Value.Check(tool.parameters, arguments_))
            throw new Error(`Invalid arguments for MCP tool ${definition.piName}.`);
          const result = await invoke(arguments_ as Record<string, unknown>, signal);
          signal?.throwIfAborted();
          return result;
        },
      };
      retained.set(definition.piName, {
        fingerprint,
        tool,
        retire: () => {
          retired = true;
        },
      });
      return tool;
    });
    projection = { generation: session.toolGeneration, definitions: [...definitions], tools: Object.freeze(tools) };
    return projection.tools;
  };
  const refresh = () => {
    projection = undefined;
    project();
    for (const listener of listeners) listener();
  };
  // Retirement must happen even if a borrower temporarily has no change listener.
  const stopSession = session.onChange(refresh);
  return Object.freeze({
    generation,
    approval,
    runtimeRevision: () => session.toolGeneration,
    readAppResource: async (server: string, tool: string, resourceUri: string, signal?: AbortSignal) => {
      assertAvailable();
      if (disposed) throw new Error('The MCP session is no longer available.');
      const result = await session.readAppResource(server, tool, resourceUri, signal);
      assertAvailable();
      if (disposed) throw new Error('The MCP session is no longer available.');
      return result;
    },
    snapshot,
    project,
    refresh,
    dispose: () => {
      disposed = true;
      stopSession();
      refresh();
      listeners.clear();
    },
    resolveSelectors: (selectors: readonly string[]) => {
      const active = new Set(snapshot().map((tool) => tool.piName));
      return session
        .resolveToolSelectors(selectors)
        .map((tool) => tool.name)
        .filter((name) => active.has(name));
    },
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    invoke: async (name: string, parameters: Record<string, unknown>, signal?: AbortSignal) => {
      assertAvailable();
      project();
      const tool = retained.get(name)?.tool;
      if (!tool) throw new Error(`MCP tool ${name} is not available in this session.`);
      return tool.execute(crypto.randomUUID(), parameters, signal);
    },
  });
}

/** Borrow an existing MCP runtime; a child never starts or disposes its own upstream connections. */
export function createMcpChildTool(
  invoke: (parameters: Static<typeof McpHeadlessToolParameters>, signal?: AbortSignal) => Promise<PoHeadlessToolResult>,
  catalog?: PoChildSessionMcpCatalog,
): PoChildSessionMcpTool {
  return {
    name: 'mcp',
    ...(catalog === undefined ? {} : { catalog }),
    description: 'Call a tool exposed by a connected MCP server.',
    parameters: McpHeadlessToolParameters,
    async execute(_toolCallId, parameters, signal) {
      signal?.throwIfAborted();
      if (!Value.Check(McpHeadlessToolParameters, parameters)) throw new Error('Invalid MCP tool arguments.');
      const result = await invoke(parameters, signal);
      signal?.throwIfAborted();
      return result;
    },
  };
}

/** The session's upstream MCP tool projection, read by the MCP facet's `session_mcp` tools. */
export const MCP_SESSION_TOOLS_CONTRACT = defineServiceContract<McpSessionToolsService>()('po/mcp-session-tools', {
  scope: 'session',
  description: "The session's projected upstream MCP tools, with change notifications for MCP facet consumers.",
});
