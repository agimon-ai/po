import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type Container, LogRetentionServiceTag } from '../container/index.js';
import type { LogRetentionService } from '../services/LogRetentionService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export const ClearLogsToolInputSchema = z.object({});

type ClearLogsToolInput = z.infer<typeof ClearLogsToolInputSchema>;

export class ClearLogsTool implements Tool<ClearLogsToolInput> {
  static readonly TOOL_NAME = 'clear_logs';

  private retentionService: LogRetentionService;

  constructor(container: Container) {
    this.retentionService = container.get(LogRetentionServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ClearLogsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ClearLogsTool.TOOL_NAME,
      description: 'Clear all stored log entries from the database. Useful for resetting state in development.',
      inputSchema: z.toJSONSchema(ClearLogsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(_rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const deletedCount = await this.retentionService.clearAllLogs();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { success: true, message: 'All logs have been cleared', deletedEntries: deletedCount },
              null,
              2,
            ),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error clearing logs: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
