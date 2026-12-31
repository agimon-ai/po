import type { CallToolResult } from '@modelcontextprotocol/server';
import { Schema as S } from 'effect';
/**
 * ListWorkflowsTool
 *
 * MCP tool for discovering workflow definition files with filtering,
 * tag facets, and stable pagination metadata.
 */
import { Effect } from 'effect';

import { workflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowToolError } from '../../dataTypes/WorkflowToolError';
import { workflowToolJson } from '../../schemas/workflowSchema';
import { ListWorkflowsInputSchema, type ListWorkflowsToolInput } from '../../schemas/workflowTools';
import { listWorkflows } from '../workflowDiscovery';
import type { Tool, ToolDefinition } from '../workflowEngine/type';
import { runWorkflowBoundary } from '../workflowInvocation';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

const TOOL_DESCRIPTION =
  'List workflow definitions with text and tag filters, aggregated tag counts, and pagination metadata.';
const ERROR_MESSAGE = 'Failed to list workflows.';
const ERROR_CODE = 'LIST_WORKFLOWS_TOOL_FAILED';
const DEFAULT_DIRECTORY = '.';
const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;

export class ListWorkflowsTool implements Tool<ListWorkflowsToolInput> {
  constructor(readonly runtime: WorkflowRuntimeContext) {}

  static readonly TOOL_NAME = 'list_workflows';

  getInputSchema() {
    return ListWorkflowsInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ListWorkflowsTool.TOOL_NAME,
      description: TOOL_DESCRIPTION,
      inputSchema: workflowToolJson(ListWorkflowsInputSchema),
    };
  }

  async execute(input: ListWorkflowsToolInput = {}): Promise<CallToolResult> {
    try {
      const validated = S.decodeUnknownSync(ListWorkflowsInputSchema)(input);
      const runList = () =>
        listWorkflows(this.runtime, validated.directory ?? DEFAULT_DIRECTORY, {
          filter: validated.filter,
          page: validated.page ?? DEFAULT_PAGE,
          pageSize: validated.pageSize ?? DEFAULT_PAGE_SIZE,
          tags: validated.tags,
          // The default listing includes the host's library folders; a named directory lists only itself.
          ...(validated.directory === undefined ? { library: this.runtime.library } : {}),
        });
      const result = this.runtime.invocation
        ? await runWorkflowBoundary(
            this.runtime.invocation,
            'list_workflows',
            Effect.tryPromise({ try: runList, catch: workflowBoundaryFailure }),
          )
        : await runList();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      const toolError = new WorkflowToolError({
        message: ERROR_MESSAGE,
        code: ERROR_CODE,
        context: { directory: input.directory ?? DEFAULT_DIRECTORY },
        cause: error,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                code: toolError.code,
                context: toolError.context,
                message: toolError.message,
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
  }
}
