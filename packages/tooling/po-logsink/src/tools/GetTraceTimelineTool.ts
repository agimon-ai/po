import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type Container, LogQueryServiceTag } from '../container/index.js';
import type { LogQueryService } from '../services/LogQueryService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export const GetTraceTimelineToolInputSchema = z.object({
  traceId: z.string().describe('OTEL trace ID (32 hex characters)'),
});

type GetTraceTimelineToolInput = z.infer<typeof GetTraceTimelineToolInputSchema>;

export class GetTraceTimelineTool implements Tool<GetTraceTimelineToolInput> {
  static readonly TOOL_NAME = 'get_trace_timeline';

  private queryService: LogQueryService;

  constructor(container: Container) {
    this.queryService = container.get(LogQueryServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return GetTraceTimelineToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: GetTraceTimelineTool.TOOL_NAME,
      description:
        'Reconstruct the chronological timeline of a distributed trace. Returns all spans in order with timing, service hops, and log messages.',
      inputSchema: z.toJSONSchema(GetTraceTimelineToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const input = GetTraceTimelineToolInputSchema.parse(rawInput);
      const timeline = await this.queryService.getTraceTimeline(input.traceId);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                traceId: input.traceId,
                count: timeline.length,
                timeline: timeline.map((entry) => ({
                  timestamp: entry.timestamp.toISOString(),
                  service: entry.service,
                  spanId: entry.spanId,
                  parentSpanId: entry.parentSpanId,
                  level: entry.level,
                  message: entry.message,
                  duration: entry.duration,
                  signalType: entry.signalType,
                  errorType: entry.errorType,
                  errorMessage: entry.errorMessage,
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
            text: `Error getting trace timeline: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
