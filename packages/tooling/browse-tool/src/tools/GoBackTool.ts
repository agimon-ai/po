/**
 * GoBackTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution with optional pageId override
 * - JSON Schema validation for inputs
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { DEFAULT_TOOL_TIMEOUT_MS } from '../constants/timeouts.js';
import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface GoBackToolInput extends PageTargetInput {
  /** Wait until condition: 'load', 'domcontentloaded', 'networkidle', or 'commit' */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  /** Timeout in milliseconds */
  timeout?: number;
}

export const GoBackToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle', 'commit'])
    .optional()
    .default('load')
    .describe('Wait until condition'),
  timeout: z.number().optional().default(DEFAULT_TOOL_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class GoBackTool extends BaseTool<GoBackToolInput> {
  static readonly TOOL_NAME = 'browser_go_back';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return GoBackToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: GoBackTool.TOOL_NAME,
      description: 'Navigates the browser back in history.',
      inputSchema: z.toJSONSchema(GoBackToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: GoBackToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      GoBackTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const response = await page.goBack({
          waitUntil: input.waitUntil,
          timeout: input.timeout,
        });

        if (response === null) {
          return this.success('No previous page in history');
        }

        const status = response.status();
        return this.success(`Navigated back (status: ${status})`);
      },
    );
  }
}
