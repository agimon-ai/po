/**
 * NewPageTool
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
import { BaseTool } from './BaseTool.js';

export interface NewPageToolInput {
  /** Browser ID to create the page in (optional - uses default browser if not specified) */
  browserId?: string;
  /** Optional URL to navigate to after creation */
  url?: string;
  /** Whether to set as current page for the browser (default: true) */
  setAsCurrent?: boolean;
}

export const NewPageToolInputSchema = z.object({
  browserId: z
    .string()
    .optional()
    .describe('Browser ID to create the page in (optional - uses default browser if not specified)'),
  url: z.string().optional().describe('Optional URL to navigate to after creation'),
  setAsCurrent: z
    .boolean()
    .optional()
    .default(true)
    .describe('Whether to set as current page for the browser (default: true)'),
});

export class NewPageTool extends BaseTool<NewPageToolInput> {
  static readonly TOOL_NAME = 'browser_new_page';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return NewPageToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: NewPageTool.TOOL_NAME,
      description:
        'Creates a new page (tab) in a browser instance. Uses the default browser if browserId is not specified, launching one if needed.',
      inputSchema: z.toJSONSchema(NewPageToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: NewPageToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const browserInstance = input.browserId
        ? this.browserService.getBrowser(input.browserId)
        : await this.browserService.getOrCreateDefaultBrowser();

      if (!browserInstance) {
        return this.error(`Browser "${input.browserId}" not found`);
      }

      const browserId = browserInstance.id;
      const setAsCurrent = input.setAsCurrent !== false;

      if (browserInstance.mode === 'extension' || browserInstance.mode === 'vm') {
        const opened = await this.browserService.openExtensionPage(browserId, input.url, setAsCurrent);
        return this.successJson({
          ...opened,
          browserId,
          isActive: browserInstance.currentPageId === opened.pageId,
        });
      }

      const { pageId, page } = await this.browserService.newPage(browserId);

      if (input.url) {
        try {
          await page.goto(input.url);
          await this.pageRegistry.updateMetadata(pageId);
        } catch (navError) {
          await page.close();
          throw navError;
        }
      }

      if (setAsCurrent) {
        this.browserService.setCurrentPage(browserId, pageId);
      }

      const pageEntry = this.pageRegistry.get(pageId);

      return this.successJson({
        pageId,
        url: pageEntry?.url ?? page.url(),
        title: pageEntry?.title ?? '',
        browserId,
        isActive: setAsCurrent,
      });
    });
  }
}
