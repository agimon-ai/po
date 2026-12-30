/**
 * CloseBrowserTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation to BrowserService
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with snake_case
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool } from './BaseTool.js';

export interface CloseBrowserToolInput {
  /** Browser ID to close */
  browserId: string;
}

export const CloseBrowserToolInputSchema = z.object({
  browserId: z.string().describe('The browser ID to close (returned by browser_launch)'),
});

export class CloseBrowserTool extends BaseTool<CloseBrowserToolInput> {
  static readonly TOOL_NAME = 'browser_close';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return CloseBrowserToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: CloseBrowserTool.TOOL_NAME,
      description:
        'Closes a browser instance by its ID. Terminates the browser process, cleans up all associated pages, and releases resources. Works for all modes: playwright, extension, vm (Docker), and stealth.',
      inputSchema: z.toJSONSchema(CloseBrowserToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: CloseBrowserToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const browser = this.browserService.getBrowser(input.browserId);
      if (!browser) {
        return this.error(`Browser "${input.browserId}" not found`);
      }

      const pageCount = browser.pageIds.size;
      const mode = browser.mode ?? 'playwright';

      await this.browserService.closeBrowser(input.browserId);

      return this.successJson({
        closedBrowserId: input.browserId,
        mode,
        pagesRemoved: pageCount,
        message: `Browser "${input.browserId}" closed successfully`,
      });
    });
  }
}
