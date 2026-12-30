import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type Container, LogQueryServiceTag } from '../container/index.js';
import type { LogQueryService } from '../services/LogQueryService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export const AnalyzeAgentIssuesToolInputSchema = z.object({
  sessionId: z.string().optional().describe('Agent session id to scope the analysis to one agent launch'),
  workflowRunId: z.string().optional().describe('Workflow run id to scope to all jobs of one workflow run'),
  workflowName: z.string().optional().describe('Workflow name to scope to all runs of a workflow type'),
  jobName: z.string().optional().describe('Workflow job name to scope to a single job'),
  jobId: z.string().optional().describe('Workflow job execution id to scope by'),
  agentName: z.string().optional().describe('Agent identity to scope by'),
  workflowRunKey: z.string().optional().describe('Workflow run key to scope by'),
  workflowWorkspace: z.string().optional().describe('Workflow workspace to scope by'),
  stepName: z.string().optional().describe('Workflow step name to scope by'),
  phase: z.string().optional().describe('Workflow phase to scope by'),
  service: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe('Agent/service name(s) to scope by (e.g. claude-code, codex)'),
  startTime: z.string().optional().describe('Start time for the analysis window (ISO 8601 format)'),
  endTime: z.string().optional().describe('End time for the analysis window (ISO 8601 format)'),
  limit: z.number().min(1).max(1000).optional().default(100).describe('Maximum number of issue samples to return'),
  scanLimit: z
    .number()
    .min(1)
    .max(100000)
    .optional()
    .default(50000)
    .describe('Maximum matching log records to scan; the response reports when this truncates the window'),
});

type AnalyzeAgentIssuesToolInput = z.infer<typeof AnalyzeAgentIssuesToolInputSchema>;

/**
 * Surfaces agent-run problems for harness review: tool failures, API
 * errors/refusals, retries exhausted, rejected tools, and error logs. Unlike
 * analyze_errors (which only sees error-severity logs), this understands Claude
 * Code event semantics, including warning-level returned tool errors and
 * INFO-level tool_result events with success=false.
 */
export class AnalyzeAgentIssuesTool implements Tool<AnalyzeAgentIssuesToolInput> {
  static readonly TOOL_NAME = 'analyze_agent_issues';

  private queryService: LogQueryService;

  constructor(container: Container) {
    this.queryService = container.get(LogQueryServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return AnalyzeAgentIssuesToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: AnalyzeAgentIssuesTool.TOOL_NAME,
      description:
        'Detect and aggregate agent-run problems (failed tool calls, API errors, refusals, retries exhausted, rejected tools, error logs) for reviewing agent performance and improving the repo harness. Filter by session id, workflow run id, workflow name, job name, or agent/service. Returns counts by category/tool/error-type plus sample issues with the tool, input, and error context needed to diagnose them.',
      inputSchema: z.toJSONSchema(AnalyzeAgentIssuesToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const input = AnalyzeAgentIssuesToolInputSchema.parse(rawInput);

      const report = await this.queryService.analyzeAgentIssues(
        {
          sessionId: input.sessionId,
          workflowRunId: input.workflowRunId,
          workflowName: input.workflowName,
          jobName: input.jobName,
          jobId: input.jobId,
          agentName: input.agentName,
          workflowRunKey: input.workflowRunKey,
          workflowWorkspace: input.workflowWorkspace,
          stepName: input.stepName,
          phase: input.phase,
          service: input.service,
          startTime: input.startTime ? new Date(input.startTime) : undefined,
          endTime: input.endTime ? new Date(input.endTime) : undefined,
        },
        { sampleLimit: input.limit, scanLimit: input.scanLimit },
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...report,
                issues: report.issues.map((issue) => ({
                  ...issue,
                  timestamp: issue.timestamp.toISOString(),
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
            text: `Error analyzing agent issues: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
