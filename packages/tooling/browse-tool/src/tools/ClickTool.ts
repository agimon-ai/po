/**
 * ClickTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation for element location
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with snake_case
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 * - Delegate element location to ElementLocatorService
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 * - Missing input validation
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { DEFAULT_ACTION_TIMEOUT_MS } from '../constants/timeouts.js';
import type { IBrowserService } from '../services/BrowserService.js';
import {
  type ElementSelector,
  ElementSelectorSchema,
  type IElementLocatorService,
} from '../services/ElementLocatorService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';
import { resolveLocatorCandidates } from './ResolveLocatorTool.js';

export interface ClickToolInput extends ElementSelector, PageTargetInput {
  /** Number of clicks (default: 1) */
  clickCount?: number;
  /** Mouse button to use */
  button?: 'left' | 'middle' | 'right';
  /** Modifier keys to hold during click */
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  /** Time to wait between mousedown and mouseup in ms */
  delay?: number;
  /** Position offset within the element */
  position?: { x: number; y: number };
  /** Timeout in milliseconds */
  timeout?: number;
}

export const ClickToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  clickCount: z.number().optional().default(1).describe('Number of clicks (default: 1, use 2 for double-click)'),
  button: z.enum(['left', 'middle', 'right']).optional().default('left').describe('Mouse button to use'),
  modifiers: z
    .array(z.enum(['Alt', 'Control', 'Meta', 'Shift']))
    .optional()
    .describe('Modifier keys to hold during click'),
  delay: z.number().optional().describe('Time to wait between mousedown and mouseup in ms'),
  position: z.object({ x: z.number(), y: z.number() }).optional().describe('Position offset within the element'),
  timeout: z
    .number()
    .optional()
    .default(DEFAULT_ACTION_TIMEOUT_MS)
    .describe(`Timeout in milliseconds (default: ${DEFAULT_ACTION_TIMEOUT_MS})`),
});

export class ClickTool extends BaseTool<ClickToolInput> {
  static readonly TOOL_NAME = 'browser_click';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ClickToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ClickTool.TOOL_NAME,
      description:
        'Clicks on an element on the page. Supports CSS selector, XPath, text content, or accessibility snapshot UID for element identification.',
      inputSchema: z.toJSONSchema(ClickToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ClickToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      ClickTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const selector = this.buildSelector(input);

        try {
          const locator = await this.elementLocator.locate(page, selector);

          await locator.click({
            clickCount: input.clickCount,
            button: input.button,
            modifiers: input.modifiers,
            delay: input.delay,
            position: input.position,
            timeout: input.timeout,
          });

          return this.success('Clicked element successfully');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes('Element not found')) {
            throw error;
          }

          const candidates = await resolveLocatorCandidates(page, selector, 5);
          return this.error(
            JSON.stringify(
              {
                error: message,
                pageId: input.pageId,
                selector,
                ...candidates,
              },
              null,
              2,
            ),
          );
        }
      },
    );
  }

  private buildSelector(input: ClickToolInput): ElementSelector {
    return {
      uid: input.uid,
      role: input.role,
      name: input.name,
      label: input.label,
      placeholder: input.placeholder,
      testId: input.testId,
      text: input.text,
      exact: input.exact,
      selector: input.selector,
      xpath: input.xpath,
      frame: input.frame,
    };
  }
}
