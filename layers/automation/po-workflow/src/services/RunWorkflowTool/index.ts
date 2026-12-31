import type { CallToolResult } from '@modelcontextprotocol/server';
import { Schema as S } from 'effect';
/**
 * RunWorkflowTool
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Service delegation for business logic
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Implement Tool interface from ../types
 * - Use TOOL_NAME constant with snake_case
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 * - Delegate complex logic to services
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 * - Missing input validation
 */
import { Effect, Layer } from 'effect';

import { workflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { workflowToolJson } from '../../schemas/workflowSchema';
import { RunWorkflowInputSchema, type RunWorkflowToolInput } from '../../schemas/workflowTools';
import { ListWorkflowsTool } from '../ListWorkflowsTool';
import { RecoverWorkflowTool } from '../RecoverWorkflowTool';
import { type RunWorkflowInput, RunWorkflowService, WORKFLOW_WAITING_TEXT } from '../RunWorkflowService';
import type { Tool, ToolDefinition } from '../workflowEngine/type';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { RecoverWorkflow, RunWorkflow, WorkflowRuntimeEnv, WorkflowTools } from '../workflowLayers';

const SUCCESS_EXIT_CODE = 0;
const SKIPPED_EXIT_CODE = 2;
const DEFAULT_SUCCESS_MESSAGE = 'Workflow completed successfully.';

/**
 * MCP tool wrapper around `RunWorkflowService`.
 */
export class RunWorkflowTool implements Tool<RunWorkflowToolInput> {
  static readonly TOOL_NAME = 'run_workflow';

  constructor(
    private service: RunWorkflowService,
    private readonly invocation?: WorkflowInvocation,
  ) {}

  getInputSchema() {
    return RunWorkflowInputSchema;
  }

  /**
   * Return the MCP tool definition and input schema.
   */
  getDefinition(): ToolDefinition {
    return {
      name: RunWorkflowTool.TOOL_NAME,
      description:
        'Run a GitHub Actions workflow file locally. Parses the workflow YAML and executes run steps on the host machine, respecting job dependencies, matrix strategies, environment variables, and workflow_dispatch inputs.',
      inputSchema: workflowToolJson(RunWorkflowInputSchema),
    };
  }

  /**
   * Execute a workflow run and convert the result into MCP tool content.
   */
  async execute(input: RunWorkflowToolInput): Promise<CallToolResult> {
    try {
      const validated = S.decodeUnknownSync(RunWorkflowInputSchema)(input);
      const serviceInput: RunWorkflowInput = {
        runner: validated.runner,
        command: validated.command,
        choice: validated.choice,
        profile: validated.profile,
        assignments: validated.assignments,
        workflowPath: validated.workflowPath,
        job: validated.job,
        inputs: validated.inputs,
        env: validated.env,
        secretFile: validated.secretFile,
        dryRun: validated.dryRun,
        continueOnError: validated.continueOnError,
        prompt: validated.prompt,
        name: validated.name,
        workspace: validated.workspace,
      };

      const result = this.invocation
        ? await runWorkflowBoundary(
            this.invocation,
            'run_workflow',
            Effect.tryPromise({ try: () => this.service.run(serviceInput), catch: workflowBoundaryFailure }),
          )
        : await this.service.run(serviceInput);

      if (result.waiting) return { content: [{ type: 'text', text: `${WORKFLOW_WAITING_TEXT}\n\n${result.output}` }] };
      if (result.exitCode !== SUCCESS_EXIT_CODE && result.exitCode !== SKIPPED_EXIT_CODE) {
        return {
          content: [
            {
              type: 'text',
              text: `Workflow failed (exit code ${result.exitCode}):\n\n${result.output}`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: result.output || DEFAULT_SUCCESS_MESSAGE,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}

export const makeWorkflowToolsLayer = (options?: { readonly ownerSessionId?: () => string | undefined }) =>
  Layer.effect(
    WorkflowTools,
    Effect.gen(function* () {
      const runtime = yield* WorkflowRuntimeEnv;
      return {
        run: new RunWorkflowTool(yield* RunWorkflow, runtime.invocation),
        list: new ListWorkflowsTool(runtime),
        recover: new RecoverWorkflowTool(yield* RecoverWorkflow, options?.ownerSessionId, runtime.invocation),
      };
    }),
  );

export const WorkflowToolsLayer = makeWorkflowToolsLayer();
