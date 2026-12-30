import { coerceArgs, formatZodError } from '@agimon-ai/foundation-validator';
import { Server } from '@modelcontextprotocol/server';
import { Layer } from 'effect';
import { z } from 'zod';

import { type Container, createContainer, type LogSinkHost, LogSinkHostTag } from '../container/index.js';
import { createStandaloneTelemetry, type NodeTelemetryHandle, type NodeTelemetryHost } from '../telemetry/node.js';
import { AnalyzeAgentIssuesTool } from '../tools/AnalyzeAgentIssuesTool.js';
import { GetLogStatsTool } from '../tools/GetLogStatsTool.js';
import { GetServicesTool } from '../tools/GetServicesTool.js';
import { GetTraceTimelineTool } from '../tools/GetTraceTimelineTool.js';
import { SearchLogsTool } from '../tools/SearchLogsTool.js';
import type { Tool } from '../types/index.js';

const SERVICE_NAME = '@agimon-ai/po-logsink';
const ownedCloses = new WeakMap<Server, () => Promise<void>>();

export function closeOwnedServer(server: Server): Promise<void> | undefined {
  return ownedCloses.get(server)?.();
}

export interface CreateServerOptions {
  telemetryHost?: NodeTelemetryHost;
  host?: LogSinkHost;
  workspaceRoot?: string;
  logger?: { warn(message: string): void };
}

export function createServer(existingContainer?: Container, options?: CreateServerOptions): Server {
  const server = new Server({ name: 'po-logsink', version: '0.1.0' }, { capabilities: { tools: {} } });
  let telemetryPromise: Promise<NodeTelemetryHandle | undefined> | undefined;
  let closing: Promise<void> | undefined;
  const close = server.close.bind(server);
  const closeWithTelemetry = () =>
    (closing ??= (async () => {
      try {
        await close();
      } finally {
        await (await telemetryPromise)?.shutdown();
      }
    })());
  server.close = closeWithTelemetry;
  ownedCloses.set(server, closeWithTelemetry);

  async function runWithTelemetry<T>(
    spanName: string,
    attributes: Record<string, string | number | boolean>,
    callback: () => Promise<T>,
  ): Promise<T> {
    if (closing) return await callback();
    const workspaceRoot = options?.workspaceRoot ?? options?.telemetryHost?.cwd?.();
    const telemetry = await (telemetryPromise ??= createStandaloneTelemetry({
      serviceName: SERVICE_NAME,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      discoverEndpoint: false,
      ...(options?.telemetryHost ? { host: options.telemetryHost } : {}),
    }).catch((error: unknown) => {
      (options?.logger ?? console).warn(
        `[po-logsink server] Telemetry initialization failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }));
    if (!telemetry || closing) return await callback();
    return await telemetry.runInSpan(spanName, { attributes }, async () => {
      try {
        return await callback();
      } catch (error) {
        const failure = error instanceof Error ? error : new Error('MCP operation failed.', { cause: error });
        telemetry.logger.error(`${spanName}.failed`, { attributes, exception: failure });
        throw failure;
      }
    });
  }

  const container: Container =
    existingContainer ?? createContainer(options?.host ? Layer.succeed(LogSinkHostTag, options.host) : undefined);

  const tools: Tool[] = [
    new SearchLogsTool(container),
    new AnalyzeAgentIssuesTool(container),
    new GetTraceTimelineTool(container),
    new GetLogStatsTool(container),
    new GetServicesTool(container),
  ];
  const toolMap = new Map(tools.map((t) => [t.getDefinition().name, t]));

  server.setRequestHandler('tools/list', async () =>
    runWithTelemetry('mcp.server.list_tools', { 'mcp.service': SERVICE_NAME }, async () => ({
      tools: tools.map((tool) => {
        const definition = tool.getDefinition();
        if (definition.inputSchema.type !== 'object') {
          throw new Error(`Tool ${definition.name} must declare an object input schema`);
        }
        return { ...definition, inputSchema: { ...definition.inputSchema, type: 'object' as const } };
      }),
    })),
  );

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;
    return runWithTelemetry(
      'mcp.server.call_tool',
      { 'mcp.service': SERVICE_NAME, 'mcp.tool.name': name },
      async () => {
        const tool = toolMap.get(name);

        if (!tool) {
          return {
            content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
            isError: true,
          };
        }

        const coerced = coerceArgs(args ?? {}, tool.getInputSchema());

        try {
          return await tool.execute(coerced);
        } catch (error) {
          if (error instanceof z.ZodError) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatZodError(error, { schemaName: name, schema: tool.getInputSchema() }),
                },
              ],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: 'text' as const,
                text: `Error executing tool ${name}: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          };
        }
      },
    );
  });

  return server;
}
