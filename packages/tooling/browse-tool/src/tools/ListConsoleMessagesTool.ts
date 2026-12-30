/**
 * ListConsoleMessagesTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation to PageMonitorService
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with browser_ prefix
 * - Return CallToolResult with content array
 * - Handle errors with safeExecute wrapper
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageMonitorService } from '../services/PageMonitorService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export const CONSOLE_MESSAGE_TYPES = [
  'log',
  'info',
  'warning',
  'error',
  'debug',
  'trace',
  'dir',
  'dirxml',
  'table',
  'count',
  'assert',
] as const;

export type ConsoleMessageType = (typeof CONSOLE_MESSAGE_TYPES)[number];

export interface ListConsoleMessagesToolInput extends PageTargetInput {
  /** Filter by message type (log, info, warning, error, debug, etc.) */
  type?: ConsoleMessageType;
  /** Maximum number of messages to return */
  limit?: number;
}

export const ListConsoleMessagesToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  type: z
    .enum(CONSOLE_MESSAGE_TYPES)
    .optional()
    .describe('Filter by one supported console type. Omit this field to return all console messages.'),
  limit: z.number().min(1).optional().describe('Maximum number of messages to return'),
});

export class ListConsoleMessagesTool extends BaseTool<ListConsoleMessagesToolInput> {
  static readonly TOOL_NAME = 'browser_list_console_messages';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly pageMonitor: IPageMonitorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ListConsoleMessagesToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ListConsoleMessagesTool.TOOL_NAME,
      description:
        'Lists console messages captured during page automation. Omit type to return all messages. Requires monitoring to be started first.',
      inputSchema: z.toJSONSchema(ListConsoleMessagesToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ListConsoleMessagesToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      return this.executeWithMode(
        ListConsoleMessagesTool.TOOL_NAME,
        pageEntry.id,
        input as unknown as Record<string, unknown>,
        async () => {
          let messages = this.pageMonitor.getConsoleMessages(pageEntry.id, input.type);

          if (input.limit) {
            messages = messages.slice(0, input.limit);
          }

          return this.successJson({
            pageId: pageEntry.id,
            messageCount: messages.length,
            messages: messages.map((m) => ({
              id: m.id,
              type: m.type,
              text: m.text,
              location: m.location,
              timestamp: m.timestamp.toISOString(),
            })),
          });
        },
      );
    });
  }
}
