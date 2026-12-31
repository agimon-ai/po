import type { CallToolResult } from '@modelcontextprotocol/server';
import { Schema as S } from 'effect';
/**
 * RecoverWorkflowTool
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Service delegation for business logic
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Implement Tool interface from ../types
 * - Use TOOL_NAME constant with snake_case (e.g., 'file_read')
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 * - Delegate complex logic to services
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 * - Missing input validation
 */
import { Effect } from 'effect';

import { workflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { workflowToolJson } from '../../schemas/workflowSchema';
import { RecoverWorkflowInputSchema, type RecoverWorkflowToolInput } from '../../schemas/workflowTools';
import { RecoverWorkflowService } from '../RecoverWorkflowService';
import type { Tool, ToolDefinition } from '../workflowEngine/type';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';

const TOOL_DESCRIPTION = 'Recover a failed workflow run from the local workflow registry.';
const ERROR_MESSAGE_PREFIX = 'Failed to recover workflow.';

export class RecoverWorkflowTool implements Tool<RecoverWorkflowToolInput> {
  static readonly TOOL_NAME = 'recover_workflow';

  constructor(
    private service: RecoverWorkflowService,
    private readonly ownerSessionId?: () => string | undefined,
    private readonly invocation?: WorkflowInvocation,
  ) {}

  getInputSchema() {
    return RecoverWorkflowInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: RecoverWorkflowTool.TOOL_NAME,
      description: TOOL_DESCRIPTION,
      inputSchema: workflowToolJson(RecoverWorkflowInputSchema),
    };
  }

  async execute(input: RecoverWorkflowToolInput): Promise<CallToolResult> {
    try {
      const validated = S.decodeUnknownSync(RecoverWorkflowInputSchema)(input);
      const ownerSessionId = this.ownerSessionId?.()?.trim();
      const runRecover = () =>
        ownerSessionId ? this.service.recoverForSession(validated, ownerSessionId) : this.service.recover(validated);
      const result = this.invocation
        ? await runWorkflowBoundary(
            this.invocation,
            'recover_workflow',
            Effect.tryPromise({ try: runRecover, catch: workflowBoundaryFailure }),
          )
        : await runRecover();

      return {
        content: [
          {
            type: 'text',
            text: result.output || `Workflow recovery finished with exit code ${result.exitCode}.`,
          },
        ],
        // A run that parked again waits for the person; it has not failed.
        isError: result.exitCode === 0 || result.waiting ? undefined : true,
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `${ERROR_MESSAGE_PREFIX} ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
