/**
 * HoverTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation for element location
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

export interface HoverToolInput extends ElementSelector, PageTargetInput {
  /** Position offset within the element */
  position?: { x: number; y: number };
  /** Modifier keys to hold during hover */
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  /** Whether to bypass actionability checks */
  force?: boolean;
  /** Timeout in milliseconds */
  timeout?: number;
}

export const HoverToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  position: z.object({ x: z.number(), y: z.number() }).optional().describe('Position offset within element'),
  modifiers: z
    .array(z.enum(['Alt', 'Control', 'Meta', 'Shift']))
    .optional()
    .describe('Modifier keys to hold'),
  force: z.boolean().optional().default(false).describe('Bypass actionability checks'),
  timeout: z.number().optional().default(DEFAULT_ACTION_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class HoverTool extends BaseTool<HoverToolInput> {
  static readonly TOOL_NAME = 'browser_hover';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return HoverToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: HoverTool.TOOL_NAME,
      description: 'Hovers over an element to trigger hover states, tooltips, or dropdown menus.',
      inputSchema: z.toJSONSchema(HoverToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: HoverToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      HoverTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const locator = await this.elementLocator.locate(page, input);
        await locator.hover({
          position: input.position,
          modifiers: input.modifiers,
          force: input.force,
          timeout: input.timeout,
        });
        return this.success('Hovered over element successfully');
      },
    );
  }
}
