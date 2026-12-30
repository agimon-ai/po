/**
 * ToolExecutor
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Strategy pattern for mode-aware execution
 * - Constructor injection; createBrowseRuntime wires the instances
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on execution routing)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { SpanStatusCode } from '@opentelemetry/api';

import { browseLog } from '../utils/logger.js';
import { isOwnedByOtherAgent } from '../utils/ownerContext.js';
import type { IBrowserService } from './BrowserService.js';
import type { ExtensionToolDelegator } from './ExtensionToolDelegator.js';
import type { IPageRegistry } from './PageRegistry.js';
import { getRuntimeSuppressionId, isPageCaptureSuppressed } from './SensitiveInputPolicy.js';
import type { ITelemetryService } from './TelemetryService.js';

/** Tools whose output can show a value typed by sensitive input. */
const CAPTURE_TOOLS = Object.freeze(['browser_screenshot', 'browser_snapshot', 'browser_pdf']);
const CAPTURE_SUPPRESSED = 'Capture is suppressed on a page that received sensitive input';

export interface ToolExecutionOptions {
  /**
   * Allows a Playwright screenshot executor to run on a capture-suppressed page so it can apply
   * native masking or fail closed. Never applies to extension mode or other capture tools.
   */
  allowMaskedPlaywrightScreenshot?: boolean;
}

export interface ToolExecutionContext {
  /** True when the page was capture-suppressed when execution began. */
  readonly captureSuppressedAtStart: boolean;
}
function getResultError(result: CallToolResult): string | undefined {
  if (!result.isError) {
    return undefined;
  }

  const firstContent = result.content[0];
  if (firstContent?.type === 'text' && typeof firstContent.text === 'string') {
    return firstContent.text;
  }

  return 'Unknown tool execution error';
}

/**
 * Service for mode-aware tool execution.
 * Routes tool calls to either Playwright or Chrome extension based on page mode.
 */
export class ToolExecutor {
  constructor(
    private pageRegistry: IPageRegistry,
    private browserService: IBrowserService,
    private delegator: ExtensionToolDelegator,
    private telemetry: ITelemetryService,
  ) {}

  private formatPageNotFoundMessage(pageId: string): string {
    // Only pages the caller may use: listing another session's pages would leak their URLs.
    const pages = (this.pageRegistry.list() ?? []).filter((page) => !isOwnedByOtherAgent(page));
    if (pages.length === 0) {
      return `Page "${pageId}" not found. No pages are currently registered. Launch or select a browser page, then retry with the returned pageId.`;
    }

    const pageHints = pages
      .slice(0, 5)
      .map((page) => `${page.id} (${page.url || 'about:blank'}, browser ${page.browserId})`)
      .join('; ');
    const suffix = pages.length > 5 ? `; and ${pages.length - 5} more` : '';

    return `Page "${pageId}" not found. Available pages: ${pageHints}${suffix}. Use browser_list_pages to refresh page IDs, then retry with a current pageId.`;
  }

  private formatBrowserNotFoundMessage(browserId: string): string {
    const browsers = this.browserService.listBrowsers() ?? [];
    if (browsers.length === 0) {
      return `Browser "${browserId}" not found. No browsers are currently registered. Launch a browser, then retry with the returned browserId.`;
    }

    const browserHints = browsers
      .slice(0, 5)
      .map((browser) => `${browser.id} (${browser.mode}, pages ${browser.pageIds.size})`)
      .join('; ');
    const suffix = browsers.length > 5 ? `; and ${browsers.length - 5} more` : '';

    return `Browser "${browserId}" not found. Available browsers: ${browserHints}${suffix}. Use browser_list_pages to refresh browser IDs, then retry with a current browserId.`;
  }

  /**
   * Execute a tool with mode-aware routing.
   * If the page is in extension mode, delegates to the extension.
   * Otherwise, executes the provided Playwright function.
   *
   * @param toolName - The name of the tool being executed
   * @param pageId - The page ID to operate on
   * @param args - Additional arguments for the tool
   * @param playwrightExecutor - Function to execute for Playwright mode
   * @returns The tool execution result
   */
  async execute(
    toolName: string,
    pageId: string,
    args: Record<string, unknown>,
    playwrightExecutor: (context: ToolExecutionContext) => Promise<CallToolResult>,
    options?: ToolExecutionOptions,
  ): Promise<CallToolResult> {
    const runtimeId = getRuntimeSuppressionId(this.pageRegistry);
    return this.telemetry.runInSpan(
      'browse_tool.tool_executor.page',
      {
        attributes: {
          'browse_tool.tool.name': toolName,
          'browse_tool.page.id': pageId,
        },
      },
      async (span) => {
        const pageEntry = this.pageRegistry.get(pageId);

        if (!pageEntry) {
          const message = this.formatPageNotFoundMessage(pageId);
          span?.setStatus({ code: SpanStatusCode.ERROR, message });
          return {
            content: [{ type: 'text', text: message }],
            isError: true,
          };
        }

        // Both modes pass through here; the extension path never reaches a tool's own resolvePage check.
        // Another session's page answers exactly like a missing one, so its existence does not leak.
        if (isOwnedByOtherAgent(pageEntry)) {
          const message = this.formatPageNotFoundMessage(pageId);
          span?.setStatus({ code: SpanStatusCode.ERROR, message });
          return { content: [{ type: 'text', text: message }], isError: true };
        }

        const isCaptureTool = CAPTURE_TOOLS.includes(toolName);
        const pageToken = pageEntry.page ?? pageEntry;
        const suppressedAtStart = isCaptureTool && isPageCaptureSuppressed(pageId, runtimeId, pageToken);
        const canRunMaskedScreenshot =
          toolName === 'browser_screenshot' &&
          pageEntry.mode !== 'extension' &&
          pageEntry.page !== undefined &&
          options?.allowMaskedPlaywrightScreenshot === true;
        if (isCaptureTool && suppressedAtStart && !canRunMaskedScreenshot) {
          span?.setStatus({ code: SpanStatusCode.ERROR, message: CAPTURE_SUPPRESSED });
          return { content: [{ type: 'text', text: CAPTURE_SUPPRESSED }], isError: true };
        }

        span?.setAttributes({
          'browse_tool.browser.id': pageEntry.browserId,
          'browse_tool.execution.mode': pageEntry.mode,
        });

        const result =
          pageEntry.mode === 'extension'
            ? await this.delegator.executeTool(toolName, { ...args, pageId, browserId: pageEntry.browserId })
            : await playwrightExecutor({ captureSuppressedAtStart: suppressedAtStart });

        const suppressedAtEnd = isCaptureTool && isPageCaptureSuppressed(pageId, runtimeId, pageToken);
        if (isCaptureTool && suppressedAtEnd && !(canRunMaskedScreenshot && suppressedAtStart)) {
          span?.setStatus({ code: SpanStatusCode.ERROR, message: CAPTURE_SUPPRESSED });
          return { content: [{ type: 'text', text: CAPTURE_SUPPRESSED }], isError: true };
        }

        if (pageEntry.mode !== 'extension') {
          try {
            await this.pageRegistry.updateMetadata(pageId);
            span?.setAttribute('browse_tool.page.metadata_refreshed', true);
          } catch (error) {
            // Navigation can leave stale metadata without invalidating the tool result. Keep page details private.
            span?.setAttribute('browse_tool.page.metadata_refreshed', false);
            span?.setAttribute('browse_tool.page.metadata_error', error instanceof Error ? error.name : typeof error);
          }
        }
        const errorText = getResultError(result);
        if (errorText) {
          span?.setStatus({ code: SpanStatusCode.ERROR, message: errorText });
        } else if (pageEntry.mode === 'extension') {
          try {
            await this.browserService.ensureExtensionRecordingActive(pageEntry.browserId, pageId);
          } catch (error) {
            browseLog.warn(
              `[ToolExecutor] Failed to start extension recording for browser "${pageEntry.browserId}" on page "${pageId}":`,
              error,
            );
          }
        }

        return result;
      },
    );
  }

  /**
   * Check if a page is in extension mode.
   * @param pageId - The page ID to check
   * @returns True if the page is in extension mode
   */
  isExtensionMode(pageId: string): boolean {
    const pageEntry = this.pageRegistry.get(pageId);
    return pageEntry?.mode === 'extension';
  }

  /**
   * Execute a browser-level tool with mode-aware routing.
   * If the browser is in extension mode, delegates to the extension.
   * Otherwise, executes the provided Playwright function.
   *
   * @param toolName - The name of the tool being executed
   * @param browserId - The browser ID to operate on
   * @param args - Additional arguments for the tool
   * @param playwrightExecutor - Function to execute for Playwright mode
   * @returns The tool execution result
   */
  async executeForBrowser(
    toolName: string,
    browserId: string,
    args: Record<string, unknown>,
    playwrightExecutor: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> {
    return this.telemetry.runInSpan(
      'browse_tool.tool_executor.browser',
      {
        attributes: {
          'browse_tool.tool.name': toolName,
          'browse_tool.browser.id': browserId,
        },
      },
      async (span) => {
        const browser = this.browserService.getBrowser(browserId);

        if (!browser) {
          const message = this.formatBrowserNotFoundMessage(browserId);
          span?.setStatus({ code: SpanStatusCode.ERROR, message });
          return {
            content: [{ type: 'text', text: message }],
            isError: true,
          };
        }

        span?.setAttributes({
          'browse_tool.execution.mode': browser.mode,
        });

        const result =
          browser.mode === 'extension' || browser.mode === 'vm'
            ? await this.delegator.executeTool(toolName, { browserId, ...args })
            : await playwrightExecutor();

        const errorText = getResultError(result);
        if (errorText) {
          span?.setStatus({ code: SpanStatusCode.ERROR, message: errorText });
        }

        return result;
      },
    );
  }

  /**
   * Check if a browser is in extension mode.
   * @param browserId - The browser ID to check
   * @returns True if the browser is in extension mode
   */
  isBrowserExtensionMode(browserId: string): boolean {
    const browser = this.browserService.getBrowser(browserId);
    return browser?.mode === 'extension' || browser?.mode === 'vm';
  }
}
