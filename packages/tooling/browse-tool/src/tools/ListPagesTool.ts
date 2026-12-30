/**
 * ListPagesTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation to PageRegistry and SessionService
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
import { isOwnedByOtherAgent } from '../utils/ownerContext.js';
import { BaseTool } from './BaseTool.js';

export interface ListPagesToolInput {
  /** Browser ID to list pages for */
  browserId: string;
}

export const ListPagesToolInputSchema = z.object({
  browserId: z.string().describe('Browser ID to list pages for'),
});

export class ListPagesTool extends BaseTool<ListPagesToolInput> {
  static readonly TOOL_NAME = 'browser_list_pages';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ListPagesToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ListPagesTool.TOOL_NAME,
      description:
        'Lists all pages (tabs) in a browser. Returns page IDs, URLs, titles, and indicates which page is currently active.',
      inputSchema: z.toJSONSchema(ListPagesToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ListPagesToolInput): Promise<CallToolResult> {
    return this.toolExecutor.executeForBrowser(
      ListPagesTool.TOOL_NAME,
      input.browserId,
      input as unknown as Record<string, unknown>,
      async () => {
        const browser = this.browserService.getBrowser(input.browserId);
        if (!browser) {
          return this.error(`Browser "${input.browserId}" not found`);
        }

        // Show this agent's tabs plus unowned ones. Another agent's tabs are
        // hidden rather than refused, so listing stays useful on a shared browser.
        const pages = this.pageRegistry.findByBrowser(input.browserId).filter((entry) => !isOwnedByOtherAgent(entry));

        const pageList = await Promise.all(
          pages.map(async (entry) => {
            await this.pageRegistry.updateMetadata(entry.id);
            const updated = this.pageRegistry.get(entry.id);

            return {
              pageId: entry.id,
              url: updated?.url ?? entry.url,
              title: updated?.title ?? entry.title,
              isActive: entry.id === browser.currentPageId,
              browserId: entry.browserId,
              profileName: entry.profileName,
              createdAt: entry.createdAt.toISOString(),
            };
          }),
        );

        return this.successJson({
          browserId: input.browserId,
          currentPageId: browser.currentPageId,
          pageCount: pageList.length,
          pages: pageList,
        });
      },
    );
  }
}
