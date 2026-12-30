import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type Container, LogQueryServiceTag } from '../container/index.js';
import type { LogQueryService } from '../services/LogQueryService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export const GetServicesToolInputSchema = z.object({});

type GetServicesToolInput = z.infer<typeof GetServicesToolInputSchema>;

export class GetServicesTool implements Tool<GetServicesToolInput> {
  static readonly TOOL_NAME = 'get_services';

  private queryService: LogQueryService;

  constructor(container: Container) {
    this.queryService = container.get(LogQueryServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return GetServicesToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: GetServicesTool.TOOL_NAME,
      description: 'List all active services that have sent logs. Returns service names sorted alphabetically.',
      inputSchema: z.toJSONSchema(GetServicesToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(_rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const services = await this.queryService.getActiveServices();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: services.length, services: services.sort() }, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error getting services: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
