/**
 * ReloadTool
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

export interface ReloadToolInput extends PageTargetInput {
  /** Wait until condition: 'load', 'domcontentloaded', 'networkidle', or 'commit' */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  /** Timeout in milliseconds */
  timeout?: number;
}

export const ReloadToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle', 'commit'])
    .optional()
    .default('load')
    .describe('Wait until condition'),
  timeout: z.number().optional().default(DEFAULT_TOOL_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class ReloadTool extends BaseTool<ReloadToolInput> {
  static readonly TOOL_NAME = 'browser_reload';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ReloadToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ReloadTool.TOOL_NAME,
      description: 'Reloads the current page.',
      inputSchema: z.toJSONSchema(ReloadToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ReloadToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      ReloadTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const response = await page.reload({
          waitUntil: input.waitUntil,
          timeout: input.timeout,
        });

        const status = response?.status() ?? 'unknown';
        return this.success(`Page reloaded (status: ${status})`);
      },
    );
  }
}
