/**
 * SelectPageTool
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
 * - Missing input validation
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { assertPageOwnership } from '../utils/ownerContext.js';
import { BaseTool } from './BaseTool.js';

export interface SelectPageToolInput {
  /** Page ID to set as current */
  pageId: string;
}

export const SelectPageToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to set as current'),
});

export class SelectPageTool extends BaseTool<SelectPageToolInput> {
  static readonly TOOL_NAME = 'browser_select_page';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return SelectPageToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: SelectPageTool.TOOL_NAME,
      description:
        'Switches the active page for a browser. Updates the current page ID so subsequent operations use this page by default.',
      inputSchema: z.toJSONSchema(SelectPageToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: SelectPageToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.pageRegistry.get(input.pageId);
      if (!pageEntry) {
        return this.error(`Page "${input.pageId}" not found`);
      }
      assertPageOwnership(pageEntry, SelectPageTool.TOOL_NAME);

      const { browserId } = pageEntry;
      if (pageEntry.mode === 'extension' || pageEntry.mode === 'vm') {
        const result = await this.executeWithMode(
          SelectPageTool.TOOL_NAME,
          input.pageId,
          input as unknown as Record<string, unknown>,
          async () => this.error(`Page "${input.pageId}" is not in extension mode`),
        );

        if (result.isError) {
          return result;
        }
      }

      this.browserService.setCurrentPage(browserId, input.pageId);
      this.browserService.recordBrowserActivity(browserId, input.pageId);

      await this.pageRegistry.updateMetadata(input.pageId);
      const updated = this.pageRegistry.get(input.pageId);

      return this.successJson({
        browserId,
        pageId: input.pageId,
        url: updated?.url ?? pageEntry.url,
        title: updated?.title ?? pageEntry.title,
        message: `Page "${input.pageId}" is now the active page for browser "${browserId}"`,
      });
    });
  }
}
