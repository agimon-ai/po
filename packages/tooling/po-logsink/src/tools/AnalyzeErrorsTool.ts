import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type Container, LogQueryServiceTag } from '../container/index.js';
import type { LogQueryService } from '../services/LogQueryService.js';
import type { Tool, ToolDefinition } from '../types/index.js';
import type { LogLevel } from '../types/log.types.js';

export const AnalyzeErrorsToolInputSchema = z.object({
  timeRange: z
    .object({
      start: z.string().describe('Start time for error analysis (ISO 8601 format)'),
      end: z.string().describe('End time for error analysis (ISO 8601 format)'),
    })
    .optional()
    .describe('Optional time range to filter errors'),
  traceId: z.string().optional().describe('Optional trace ID to analyze errors within a specific trace'),
  limit: z.number().min(1).max(1000).optional().default(100).describe('Maximum number of error entries to analyze'),
});

type AnalyzeErrorsToolInput = z.infer<typeof AnalyzeErrorsToolInputSchema>;

interface ErrorAnalysis {
  errorType: string | null;
  errorMessage: string | null;
  frequency: number;
  services: Set<string>;
  examples: Array<{ id: string; timestamp: string; service: string }>;
}

export class AnalyzeErrorsTool implements Tool<AnalyzeErrorsToolInput> {
  static readonly TOOL_NAME = 'analyze_errors';

  private queryService: LogQueryService;

  constructor(container: Container) {
    this.queryService = container.get(LogQueryServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return AnalyzeErrorsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: AnalyzeErrorsTool.TOOL_NAME,
      description:
        'Analyze error patterns and group similar errors by type and message. Calculates error frequencies, suggests root causes, and provides debugging insights.',
      inputSchema: z.toJSONSchema(AnalyzeErrorsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const input = AnalyzeErrorsToolInputSchema.parse(rawInput);
      const limit = input.limit;
      let errorLogs;

      if (input.traceId) {
        const entries = (await this.queryService.filterByTrace(input.traceId)).filter(
          (log) => log.level === 'error' || log.level === 'fatal',
        );
        errorLogs = entries.slice(0, limit);
      } else if (input.timeRange) {
        const start = new Date(input.timeRange.start);
        const end = new Date(input.timeRange.end);
        const entries = (await this.queryService.filterByTimeRange(start, end)).filter(
          (log) => log.level === 'error' || log.level === 'fatal',
        );
        errorLogs = entries.slice(0, limit);
      } else {
        errorLogs = await this.queryService.filterByLevel(['error', 'fatal'] as LogLevel[], limit);
      }

      const errorGroups = new Map<string, ErrorAnalysis>();

      for (const log of errorLogs) {
        const key = `${log.errorType}::${log.errorMessage}`;

        if (!errorGroups.has(key)) {
          errorGroups.set(key, {
            errorType: log.errorType,
            errorMessage: log.errorMessage,
            frequency: 0,
            services: new Set(),
            examples: [],
          });
        }

        const group = errorGroups.get(key)!;
        group.frequency += 1;
        group.services.add(log.service);

        if (group.examples.length < 3) {
          group.examples.push({ id: log.id, timestamp: log.timestamp.toISOString(), service: log.service });
        }
      }

      const analysis = Array.from(errorGroups.values())
        .sort((a, b) => b.frequency - a.frequency)
        .map((group) => ({
          errorType: group.errorType,
          errorMessage: group.errorMessage,
          frequency: group.frequency,
          affectedServices: Array.from(group.services),
          examples: group.examples,
        }));

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { totalErrorsAnalyzed: errorLogs.length, uniqueErrorPatterns: analysis.length, analysis },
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
            text: `Error analyzing logs: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
