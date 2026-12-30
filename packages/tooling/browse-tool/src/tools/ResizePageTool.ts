/**
 * ResizePageTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with browser_ prefix
 * - Return CallToolResult with content array
 * - Handle errors with safeExecute wrapper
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
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface ResizePageToolInput extends PageTargetInput {
  /** Viewport width in pixels */
  width: number;
  /** Viewport height in pixels */
  height: number;
  /** Device scale factor (default: 1) */
  deviceScaleFactor?: number;
  /** Whether the meta viewport tag is taken into account (default: false) */
  isMobile?: boolean;
  /** Whether the page is in landscape mode (default: false) */
  hasTouch?: boolean;
}

export const ResizePageToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  width: z.number().min(1).describe('Viewport width in pixels'),
  height: z.number().min(1).describe('Viewport height in pixels'),
  deviceScaleFactor: z.number().min(1).max(3).optional().describe('Device scale factor (default: 1)'),
  isMobile: z.boolean().optional().describe('Whether the meta viewport tag is taken into account'),
  hasTouch: z.boolean().optional().describe('Whether the viewport supports touch events'),
});

export class ResizePageTool extends BaseTool<ResizePageToolInput> {
  static readonly TOOL_NAME = 'browser_resize_page';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ResizePageToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ResizePageTool.TOOL_NAME,
      description: 'Resizes the viewport of a page to specified width and height dimensions.',
      inputSchema: z.toJSONSchema(ResizePageToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ResizePageToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      ResizePageTool.TOOL_NAME,
      input.pageId,
      { width: input.width, height: input.height },
      async () => {
        const page = this.resolvePage(input.pageId);

        if (typeof page.setViewportSize !== 'function') {
          return this.error(`Page "${input.pageId}" does not support viewport resizing in the current browser mode`);
        }

        await page.setViewportSize({
          width: input.width,
          height: input.height,
        });

        // Get the actual viewport size after setting
        const viewportSize = typeof page.viewportSize === 'function' ? page.viewportSize() : undefined;

        return this.successJson({
          success: true,
          viewport: {
            width: viewportSize?.width ?? input.width,
            height: viewportSize?.height ?? input.height,
          },
        });
      },
    );
  }
}
