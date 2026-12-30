/**
 * ClosePageTool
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
import { closePageWithinDeadline } from '../utils/closePage.js';
import { assertPageOwnership } from '../utils/ownerContext.js';
import { BaseTool } from './BaseTool.js';

/** A page that will not close within this is dropped instead of hanging the call. */
const PAGE_CLOSE_TIMEOUT_MS = 5_000;
export interface ClosePageToolInput {
  /** Page ID to close */
  pageId: string;
}

export const ClosePageToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to close'),
});

export class ClosePageTool extends BaseTool<ClosePageToolInput> {
  static readonly TOOL_NAME = 'browser_close_page';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ClosePageToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ClosePageTool.TOOL_NAME,
      description:
        'Closes a page (tab) by its ID. Removes the page from the session and registry. If closed page was current, another page becomes current.',
      inputSchema: z.toJSONSchema(ClosePageToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ClosePageToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.pageRegistry.get(input.pageId);
      if (!pageEntry) {
        return this.error(`Page "${input.pageId}" not found`);
      }
      assertPageOwnership(pageEntry, ClosePageTool.TOOL_NAME);

      const { browserId, profileName, mode } = pageEntry;
      const browser = this.browserService.getBrowser(browserId);
      if (!browser) {
        return this.error(`Browser "${browserId}" not found`);
      }

      const wasCurrentPage = browser.currentPageId === input.pageId;
      const isLastPage = browser.pageIds.size === 1;

      if (mode === 'extension' || mode === 'vm') {
        const outcome = await this.browserService.closeExtensionPage(input.pageId);

        return this.successJson({
          closedPageId: input.pageId,
          browserId,
          wasCurrentPage,
          newCurrentPageId: browser.currentPageId,
          browserKeptOpen: !outcome.browserClosed,
          message: outcome.browserClosed
            ? `Page "${input.pageId}" closed. Browser "${browserId}" was also closed because no tabs remained.`
            : `Page "${input.pageId}" closed successfully`,
        });
      }

      if (!pageEntry.page) {
        return this.error(`Page "${input.pageId}" is in extension mode and cannot be closed via Playwright`);
      }
      await closePageWithinDeadline(pageEntry, this.pageRegistry, PAGE_CLOSE_TIMEOUT_MS);

      const updatedBrowser = this.browserService.getBrowser(browserId);
      const newCurrentPageId = updatedBrowser?.currentPageId ?? null;

      // Playwright emits 'close' before close() resolves, so BrowserService has
      // already started handling the last page. Joining that run reports what
      // actually happened instead of guessing, and never saves state twice.
      const outcome = isLastPage
        ? await this.browserService.handleLastPageClosed(browserId)
        : { profileStateSaved: false, browserClosed: false };

      return this.successJson({
        closedPageId: input.pageId,
        browserId,
        wasCurrentPage,
        newCurrentPageId,
        browserKeptOpen: !outcome.browserClosed,
        profileStateSaved: outcome.profileStateSaved,
        message:
          isLastPage && !outcome.browserClosed && profileName
            ? `Page "${input.pageId}" closed. Browser kept open for profile "${profileName}" reuse.`
            : outcome.browserClosed
              ? `Page "${input.pageId}" closed. Browser "${browserId}" was also closed because no pages remained.`
              : `Page "${input.pageId}" closed successfully`,
      });
    });
  }
}
