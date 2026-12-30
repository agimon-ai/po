import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type Container, LogQueryServiceTag } from '../container/index.js';
import type { LogQueryService } from '../services/LogQueryService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export const GetLogStatsToolInputSchema = z.object({
  startTime: z.string().optional().describe('Start time for statistics (ISO 8601 format)'),
  endTime: z.string().optional().describe('End time for statistics (ISO 8601 format)'),
  groupBy: z
    .enum(['level', 'service', 'both', 'agent', 'workflow', 'job', 'signal'])
    .optional()
    .default('both')
    .describe('Dimension used to group statistics.'),
  signalType: z
    .enum(['log', 'span', 'all'])
    .optional()
    .default('log')
    .describe("Count log records by default, span records, or 'all' signals."),
});

type GetLogStatsToolInput = z.infer<typeof GetLogStatsToolInputSchema>;

export class GetLogStatsTool implements Tool<GetLogStatsToolInput> {
  static readonly TOOL_NAME = 'get_log_stats';

  private queryService: LogQueryService;

  constructor(container: Container) {
    this.queryService = container.get(LogQueryServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return GetLogStatsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: GetLogStatsTool.TOOL_NAME,
      description:
        'Get exact aggregate log statistics including counts by level, service, or both. Useful for dashboards and monitoring.',
      inputSchema: z.toJSONSchema(GetLogStatsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const input = GetLogStatsToolInputSchema.parse(rawInput);
      let timeRange: { start: Date; end: Date } | undefined;

      if (input.startTime || input.endTime) {
        timeRange = {
          start: input.startTime ? new Date(input.startTime) : new Date(0),
          end: input.endTime ? new Date(input.endTime) : new Date(),
        };
      }

      const statistics = await this.queryService.getStatistics(timeRange, input.groupBy, input.signalType);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                timeRange,
                groupBy: input.groupBy,
                signalType: input.signalType,
                totalEntries: statistics.reduce((sum, stat) => sum + stat.count, 0),
                statistics: statistics.map((stat) => ({
                  service: stat.service,
                  level: stat.level,
                  count: stat.count,
                  value: input.groupBy === 'level' ? stat.level : stat.service,
                })),
              },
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
            text: `Error getting log stats: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
