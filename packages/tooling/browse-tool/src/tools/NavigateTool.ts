/**
 * NavigateTool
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

export interface NavigateToolInput extends PageTargetInput {
  /** URL to navigate to */
  url: string;
  /** Wait until condition: 'load', 'domcontentloaded', 'networkidle', or 'commit' */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  /** Timeout in milliseconds */
  timeout?: number;
  /** Referer header value */
  referer?: string;
}

export const NavigateToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  url: z.string().describe('URL to navigate to'),
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle', 'commit'])
    .optional()
    .default('load')
    .describe('Wait until condition'),
  timeout: z.number().optional().default(DEFAULT_TOOL_TIMEOUT_MS).describe('Timeout in milliseconds'),
  referer: z.string().optional().describe('Referer header value'),
});

export class NavigateTool extends BaseTool<NavigateToolInput> {
  static readonly TOOL_NAME = 'browser_navigate';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return NavigateToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: NavigateTool.TOOL_NAME,
      description: 'Navigates the browser to a specified URL.',
      inputSchema: z.toJSONSchema(NavigateToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: NavigateToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      NavigateTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const response = await page.goto(input.url, {
          waitUntil: input.waitUntil,
          timeout: input.timeout,
          referer: input.referer,
        });

        const status = response?.status() ?? 'unknown';
        return this.success(`Navigated to ${input.url} (status: ${status})`);
      },
    );
  }
}
