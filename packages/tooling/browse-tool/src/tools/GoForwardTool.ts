/**
 * GoForwardTool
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

export interface GoForwardToolInput extends PageTargetInput {
  /** Wait until condition: 'load', 'domcontentloaded', 'networkidle', or 'commit' */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  /** Timeout in milliseconds */
  timeout?: number;
}

export const GoForwardToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle', 'commit'])
    .optional()
    .default('load')
    .describe('Wait until condition'),
  timeout: z.number().optional().default(DEFAULT_TOOL_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class GoForwardTool extends BaseTool<GoForwardToolInput> {
  static readonly TOOL_NAME = 'browser_go_forward';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return GoForwardToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: GoForwardTool.TOOL_NAME,
      description: 'Navigates the browser forward in history.',
      inputSchema: z.toJSONSchema(GoForwardToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: GoForwardToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      GoForwardTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const response = await page.goForward({
          waitUntil: input.waitUntil,
          timeout: input.timeout,
        });

        if (response === null) {
          return this.success('No next page in history');
        }

        const status = response.status();
        return this.success(`Navigated forward (status: ${status})`);
      },
    );
  }
}
