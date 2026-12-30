/**
 * StopTraceTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution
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
import type { Path } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import { markTracing } from '../services/SensitiveInputPolicy.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface StopTraceToolInput extends PageTargetInput {
  /** Path where the trace file should be saved (required) */
  path: string;
}

export const StopTraceToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  path: z
    .string()
    .describe(
      'Absolute path where the trace file should be saved (e.g., "/workspace/project/traces/trace.zip"). Must end with .zip extension.',
    ),
});

export class StopTraceTool extends BaseTool<StopTraceToolInput> {
  static readonly TOOL_NAME = 'browser_stop_trace';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly paths: Pick<Path.Path, 'isAbsolute'>,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return StopTraceToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: StopTraceTool.TOOL_NAME,
      description:
        'Stops Playwright performance tracing and saves the trace file to a specified path. The trace can be viewed using Playwright Trace Viewer.',
      inputSchema: z.toJSONSchema(StopTraceToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: StopTraceToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      const context = pageEntry.context;

      if (!context) {
        return this.error(`Page "${input.pageId}" is in extension mode and cannot stop tracing`);
      }

      const tracePath = input.path;

      if (!this.paths.isAbsolute(tracePath)) {
        return this.error('Trace path must be an absolute path (e.g., /workspace/project/traces/trace.zip)');
      }

      // Validate path ends with .zip
      if (!tracePath.endsWith('.zip')) {
        return this.error('Trace path must end with .zip extension');
      }

      await context.tracing.stop({ path: tracePath });
      markTracing(context, false);

      return this.successJson({
        success: true,
        message: 'Tracing stopped and saved',
        pageId: pageEntry.id,
        tracePath,
        viewCommand: `npx playwright show-trace ${tracePath}`,
      });
    });
  }
}
