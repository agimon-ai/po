/**
 * MCP Server Setup
 *
 * DESIGN PATTERNS:
 * - Factory pattern for server creation from a set of tools
 * - Tool registry pattern for fast lookup
 * - Structured error handling with custom error classes
 *
 * CODING STANDARDS:
 * - Tools are passed in on server creation (usually `createBrowseRuntime().tools`)
 * - Proper error handling in all request handlers with custom error classes
 * - Errors include codes, recovery suggestions, and available tools list
 *
 * AVOID:
 * - Hardcoded tool lists (pass the runtime's tools)
 * - Missing error handling in handlers
 * - Generic error messages without recovery suggestions
 */

import { coerceArgs, formatZodError } from '@agimon-ai/foundation-validator';
import type { NodeTelemetryHost } from '@agimon-ai/po-logsink';
import { type CallToolResult, Server } from '@modelcontextprotocol/server';
import type { Attributes, AttributeValue, Span } from '@opentelemetry/api';
import type { Path } from 'effect';
import { z } from 'zod';

import { nodePaths, nodeTelemetryHost } from '../container/index.js';
import { ToolExecutionError, UnknownToolError } from '../dataTypes/serverErrors.js';
import { TelemetryService } from '../services/TelemetryService.js';
import type { Tool } from '../types/index.js';
import { toMcpListTool } from '../utils/mcpToolDefinition.js';

// ============================================================================
// Logger Interface
// ============================================================================

/** Logger interface for dependency injection */
export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  runInSpan?<T>(
    name: string,
    context: Record<string, unknown>,
    callback: (span: Span | undefined) => Promise<T> | T,
  ): Promise<T>;
}

function toAttributeValue(value: unknown): AttributeValue {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  return JSON.stringify(value);
}

function toAttributes(context?: Record<string, unknown>): Attributes | undefined {
  if (!context) {
    return undefined;
  }

  const attributes: Attributes = {};
  for (const [key, value] of Object.entries(context)) {
    if (value === undefined || value === null) {
      continue;
    }

    attributes[key] = toAttributeValue(value);
  }

  return Object.keys(attributes).length > 0 ? attributes : undefined;
}

const bindLoggers = new WeakMap<Server, (logger: Logger) => void>();
const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export function bindTransportLogger(server: Server, logger: Logger): Server {
  bindLoggers.get(server)?.(logger);
  return server;
}

export function createTelemetryLogger(
  paths: Pick<Path.Path, 'dirname' | 'join' | 'resolve'> = nodePaths(),
  host: NodeTelemetryHost = nodeTelemetryHost(),
): Logger & { shutdown(): Promise<void> } {
  const telemetry = new TelemetryService(
    {
      serviceName: 'browse-tool-mcp',
      own: true,
      env: host.env,
      diagnostics: console,
      host,
    },
    paths,
  );

  return {
    shutdown: () => telemetry.shutdown(),
    debug(message, context) {
      telemetry.log('debug', message, { attributes: toAttributes(context) });
    },
    info(message, context) {
      telemetry.log('info', message, { attributes: toAttributes(context) });
    },
    warn(message, context) {
      telemetry.log('warn', message, { attributes: toAttributes(context) });
    },
    error(message, context) {
      telemetry.log('error', message, { attributes: toAttributes(context) });
    },
    runInSpan(name, context, callback) {
      return telemetry.runInSpan(name, { attributes: toAttributes(context) }, callback);
    },
  };
}

// ============================================================================
// Server Configuration
// ============================================================================

/**
 * Configuration options for the MCP server.
 */
export interface ServerConfig {
  /** Tools to serve, keyed by name (for example `createBrowseRuntime().tools`) */
  tools: Readonly<Record<string, Tool>>;
  /** Optional logger for debugging and error tracking */
  logger?: Logger;
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Creates a structured error response following MCP conventions.
 * Includes error codes, recovery suggestions, and context metadata.
 * @param error - The error that occurred
 * @param toolName - Name of the tool that failed
 * @returns CallToolResult with isError flag and structured error content
 */
function createErrorResponse(error: unknown, toolName: string): CallToolResult {
  const message = error instanceof Error ? error.message : 'Unknown error occurred';
  const code = error instanceof Error && 'code' in error ? (error as { code: string }).code : 'TOOL_EXECUTION_ERROR';
  const recovery =
    error instanceof Error && 'recovery' in error
      ? (error as { recovery: string }).recovery
      : 'Check tool inputs and try again.';

  const errorResponse = {
    error: {
      code,
      message,
      toolName,
      recovery,
    },
  };

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(errorResponse, null, 2),
      },
    ],
    isError: true,
  };
}

// ============================================================================
// Server Factory
// ============================================================================

/**
 * Creates a new MCP server instance serving the given tools.
 * @param config - Optional server configuration
 * @returns Configured MCP Server instance
 */
export function createServer(config: ServerConfig): Server {
  let logger = config.logger ?? silentLogger;

  const server = new Server(
    {
      name: 'browse-tool',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  const tools = Object.values(config.tools);

  // Build tool map for fast lookup
  const toolMap = new Map<string, Tool>();
  for (const tool of tools) {
    const def = tool.getDefinition();
    toolMap.set(def.name, tool);
  }

  const initialized = () => logger.info('MCP server initialized', { toolCount: tools.length });
  if (config.logger) initialized();
  else
    bindLoggers.set(server, (transportLogger) => {
      logger = transportLogger;
      initialized();
    });

  // List all available tools
  server.setRequestHandler('tools/list', async () => {
    const execute = async () => {
      logger.debug('ListTools request received');
      return {
        tools: tools.map((tool) => toMcpListTool(tool.getDefinition())),
      };
    };

    return await (logger.runInSpan?.('mcp.server.list_tools', { 'mcp.service': 'browse-tool' }, execute) ?? execute());
  });

  // Execute tool by name
  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;

    const execute = async (): Promise<CallToolResult> => {
      logger.debug('Tool call received', { toolName: name, timestamp: new Date().toISOString() });

      const tool = toolMap.get(name);

      if (!tool) {
        const availableTools = Array.from(toolMap.keys());
        logger.warn('Unknown tool requested', { toolName: name, availableTools, timestamp: new Date().toISOString() });
        throw new UnknownToolError({ toolName: name, availableTools });
      }

      const coerced = coerceArgs(args ?? {}, tool.getInputSchema());

      try {
        // Validate with Zod before executing
        const parsed = tool.getInputSchema().parse(coerced);
        return await tool.execute(parsed as Record<string, unknown>);
      } catch (error) {
        if (error instanceof z.ZodError) {
          logger.warn('Tool input validation failed', { toolName: name, timestamp: new Date().toISOString() });
          return {
            content: [
              { type: 'text', text: formatZodError(error, { schemaName: name, schema: tool.getInputSchema() }) },
            ],
            isError: true,
          };
        }

        // Wrap in ToolExecutionError for consistent error handling
        const toolError =
          error instanceof ToolExecutionError
            ? error
            : new ToolExecutionError({
                toolName: name,
                detail: error instanceof Error ? error.message : String(error),
                cause: error,
              });

        logger.error('Tool execution failed', {
          toolName: name,
          error: toolError.message,
          code: toolError.code,
          timestamp: new Date().toISOString(),
        });
        return createErrorResponse(toolError, name);
      }
    };

    return await (logger.runInSpan?.(
      'mcp.server.call_tool',
      { 'mcp.service': 'browse-tool', 'mcp.tool.name': name },
      execute,
    ) ?? execute());
  });

  return server;
}
