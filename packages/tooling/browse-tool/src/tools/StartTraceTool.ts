/**
 * StartTraceTool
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
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import { assertPageCaptureAllowed, getRuntimeSuppressionId, markTracing } from '../services/SensitiveInputPolicy.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface StartTraceToolInput extends PageTargetInput {
  /** Name for the trace (used in trace filename) */
  name?: string;
  /** Whether to capture screenshots during tracing (default: true) */
  screenshots?: boolean;
  /** Whether to capture snapshots during tracing (default: true) */
  snapshots?: boolean;
  /** Whether to include source files in the trace (default: false) */
  sources?: boolean;
}

export const StartTraceToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  name: z.string().optional().describe('Name for the trace (used in trace filename)'),
  screenshots: z.boolean().optional().describe('Whether to capture screenshots during tracing (default: true)'),
  snapshots: z.boolean().optional().describe('Whether to capture snapshots during tracing (default: true)'),
  sources: z.boolean().optional().describe('Whether to include source files in the trace (default: false)'),
});

export class StartTraceTool extends BaseTool<StartTraceToolInput> {
  static readonly TOOL_NAME = 'browser_start_trace';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return StartTraceToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: StartTraceTool.TOOL_NAME,
      description:
        'Starts Playwright performance tracing with configurable options for screenshots, snapshots, and sources. Use browser_stop_trace to stop and save the trace.',
      inputSchema: z.toJSONSchema(StartTraceToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: StartTraceToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      const context = pageEntry.context;

      if (!context) {
        return this.error(`Page "${input.pageId}" is in extension mode and cannot start tracing`);
      }

      assertPageCaptureAllowed(pageEntry.id, getRuntimeSuppressionId(this.pageRegistry), pageEntry.page ?? pageEntry);
      const { name, screenshots = true, snapshots = true, sources = false } = input;

      await context.tracing.start({
        name,
        screenshots,
        snapshots,
        sources,
      });
      markTracing(context, true);

      return this.successJson({
        success: true,
        message: 'Tracing started',
        pageId: pageEntry.id,
        options: {
          name: name ?? null,
          screenshots,
          snapshots,
          sources,
        },
      });
    });
  }
}
