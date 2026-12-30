import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
// Exposing omp/custom tools to Claude Code as MCP tools, and routing
// tool results back to the owning query context.
// Ported from pi-claude-bridge verbatim.
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { Context, Tool } from '@earendil-works/pi-ai';
import { CallToolRequestSchema, ListToolsRequestSchema, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { Deferred, Effect } from 'effect';

import type { McpResult } from './extract-tool-results.js';
import type { QueryContext } from './query-state.js';
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from './skills.js';

export interface ResolvedMcpTools {
  mcpTools: Tool[];
  customToolNameToSdk: Map<string, string>;
  customToolNameToPi: Map<string, string>;
}

export function resolveMcpTools(context: Context, excludeToolName?: string): ResolvedMcpTools {
  const mcpTools: Tool[] = [];
  const customToolNameToSdk = new Map<string, string>();
  const customToolNameToPi = new Map<string, string>();

  if (!context.tools) return { mcpTools, customToolNameToSdk, customToolNameToPi };

  // omp's own MCP tool flattening already prefixes external MCP tools as
  // `mcp__<server>_<tool>`. Re-wrapping that verbatim as an inner tool name of
  // our own `custom-tools` MCP server would double the `mcp__` prefix on the
  // wire (`mcp__custom-tools__mcp__<server>_<tool>`), so strip one layer here.
  for (const tool of context.tools) {
    if (tool.name === excludeToolName) continue;
    const wireName = tool.name.startsWith('mcp__') ? tool.name.slice('mcp__'.length) : tool.name;
    const sdkName = `${MCP_TOOL_PREFIX}${wireName}`;
    mcpTools.push(tool);
    customToolNameToSdk.set(tool.name, sdkName);
    customToolNameToSdk.set(tool.name.toLowerCase(), sdkName);
    customToolNameToPi.set(sdkName, tool.name);
    customToolNameToPi.set(sdkName.toLowerCase(), tool.name);
  }

  return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

export function contextForToolResults(
  results: McpResult[],
  contexts: Iterable<QueryContext>,
  owner: { modelId: string; sessionId: string | undefined; messages: Context['messages'] },
): QueryContext | undefined {
  for (const result of results) {
    const id = result.toolCallId;
    if (!id) continue;
    for (const queryCtx of contexts) {
      // Tool IDs can occur in copied transcripts. Only a live query owned by
      // this session/model may consume them; sessionless callers need the
      // actual assistant message produced by the query, not a copied record.
      if (
        !queryCtx.activeQuery ||
        queryCtx.released ||
        queryCtx.modelId !== owner.modelId ||
        queryCtx.sessionId !== owner.sessionId ||
        (owner.sessionId === undefined && (!queryCtx.turnOutput || !owner.messages.includes(queryCtx.turnOutput)))
      ) {
        continue;
      }
      if (
        queryCtx.pendingToolCalls.has(id) ||
        queryCtx.pendingResults.has(id) ||
        queryCtx.turnToolCallIds.includes(id)
      ) {
        return queryCtx;
      }
    }
  }
  return undefined;
}

export function buildMcpServers(
  tools: Tool[],
  queryCtx: QueryContext,
): Record<string, McpSdkServerConfigWithInstance> | undefined {
  if (!tools.length) return undefined;
  const mcpTools = tools.map((tool) => ({
    name: tool.name.startsWith('mcp__') ? tool.name.slice('mcp__'.length) : tool.name,
    description: tool.description,
    inputSchema: {},
    handler: async (_args: unknown, extra: unknown) =>
      waitForTool(queryCtx, tool.name, (extra as { signal?: AbortSignal })?.signal),
  }));
  const server = createSdkMcpServer({
    name: MCP_SERVER_NAME,
    version: '1.0.0',
    tools: mcpTools,
  });
  // Advertise the original JSON Schema without a lossy Zod round trip.
  server.instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool, index) => ({
      name: mcpTools[index].name,
      description: tool.description,
      // MCP requires an object root, including schemas expressed only as unions.
      inputSchema: { type: 'object' as const, ...tool.parameters },
    })),
  }));
  // Pi validates and executes the streamed call. MCP only waits for that result.
  // Validating here too can skip the handler and let Claude continue while Pi is
  // still running the tool, dropping its response and misaligning subsequent ids.
  // Keep tools/list schemas intact; retain protocol/name validation at this boundary.
  server.instance.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const tool = mcpTools.find((entry) => entry.name === request.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    return tool.handler(request.params.arguments, extra);
  });
  return { [MCP_SERVER_NAME]: server };
}

export async function waitForTool(queryCtx: QueryContext, toolName: string, signal?: AbortSignal): Promise<McpResult> {
  const failure = (text: string): McpResult => ({ isError: true, content: [{ type: 'text', text }] });
  if (queryCtx.released) return failure('Query ended');
  // The pinned SDK dispatches positionally. Same-name reordering is not detectable.
  const id = queryCtx.turnToolCallIds[queryCtx.nextHandlerIdx];
  if (!id) throw new Error(`MCP call ${toolName} has no matching Pi tool call`);
  queryCtx.nextHandlerIdx++;
  const expected = queryCtx.toolNames.get(id);
  const queued = queryCtx.pendingResults.get(id);
  queryCtx.pendingResults.delete(id);
  if (queued && queued === queryCtx.queuedReminder) {
    queryCtx.queuedReminder = undefined;
    if (signal?.aborted || (expected && expected !== toolName)) {
      queryCtx.fail?.(new Error('Claude tool result context delivery failed'));
      return failure('Operation aborted');
    }
  }
  if (queryCtx.settledCalls.has(id) || queryCtx.pendingToolCalls.has(id)) return failure('Duplicate tool call');
  if (signal?.aborted || (expected && expected !== toolName) || queued) {
    queryCtx.settledCalls.add(id);
    if (signal?.aborted) return failure('Operation aborted');
    if (expected && expected !== toolName) return failure('Tool name mismatch');
    const guard = queued && queryCtx.queuedGuards.get(queued);
    if (guard) {
      try {
        const commit = await guard();
        if (queryCtx.released || signal?.aborted) throw new Error('Operation aborted');
        commit();
      } catch (error) {
        queryCtx.fail?.(error);
        return failure('Operation aborted');
      }
    }
    return queued!;
  }
  const waiter = Deferred.makeUnsafe<McpResult>();
  const resolve = (result: McpResult) => {
    signal?.removeEventListener('abort', cancel);
    queryCtx.pendingToolCalls.delete(id);
    queryCtx.settledCalls.add(id);
    Effect.runSync(Deferred.succeed(waiter, result));
  };
  const cancel = () => resolve(failure('Operation aborted'));
  queryCtx.pendingToolCalls.set(id, { toolName: toolName, resolve });
  signal?.addEventListener('abort', cancel, { once: true });
  return Effect.runPromise(Deferred.await(waiter));
}
