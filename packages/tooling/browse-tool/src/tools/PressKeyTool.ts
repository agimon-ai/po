/**
 * PressKeyTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution with optional pageId override
 * - JSON Schema validation for inputs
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

export interface PressKeyToolInput extends PageTargetInput {
  /** Key or key combination to press (e.g., 'Enter', 'Control+a', 'Meta+Shift+t') */
  key: string;
  /** Optional element to focus before pressing key */
  element?: ElementSelector;
  /** Delay in milliseconds between keydown and keyup */
  delay?: number;
  /** Timeout in milliseconds */
  timeout?: number;
}

export const PressKeyToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  key: z.string().describe('Key or key combination (e.g., "Enter", "Tab", "Control+a", "Meta+Shift+t", "ArrowDown")'),
  element: ElementSelectorSchema.optional().describe('Optional element to focus before pressing key'),
  delay: z.number().optional().describe('Delay between keydown and keyup in ms'),
  timeout: z.number().optional().default(DEFAULT_ACTION_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class PressKeyTool extends BaseTool<PressKeyToolInput> {
  static readonly TOOL_NAME = 'browser_press_key';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return PressKeyToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: PressKeyTool.TOOL_NAME,
      description: 'Presses a keyboard key or key combination. Supports modifier keys like Control, Shift, Alt, Meta.',
      inputSchema: z.toJSONSchema(PressKeyToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: PressKeyToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      PressKeyTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);

        if (input.element) {
          const locator = await this.elementLocator.locate(page, input.element);
          await locator.press(input.key, { delay: input.delay, timeout: input.timeout });
        } else {
          await page.keyboard.press(input.key, { delay: input.delay });
        }

        return this.success(`Pressed key: "${input.key}"`);
      },
    );
  }
}
