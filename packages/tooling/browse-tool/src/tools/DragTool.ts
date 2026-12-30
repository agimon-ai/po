/**
 * DragTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation for element location
 * - JSON Schema validation for inputs
 * - Session-based page resolution with optional pageId override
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

export interface DragToolInput extends PageTargetInput {
  /** Source element selector options */
  source: ElementSelector;
  /** Target element selector options or coordinates */
  target: ElementSelector | { x: number; y: number };
  /** Whether to bypass actionability checks */
  force?: boolean;
  /** Timeout in milliseconds */
  timeout?: number;
}

const TargetSchema = ElementSelectorSchema.extend({
  x: z.number().optional().describe('X coordinate'),
  y: z.number().optional().describe('Y coordinate'),
});

export const DragToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  source: ElementSelectorSchema.describe('Source element selector'),
  target: TargetSchema.describe('Target element selector or coordinates'),
  force: z.boolean().optional().default(false).describe('Bypass actionability checks'),
  timeout: z.number().optional().default(DEFAULT_ACTION_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class DragTool extends BaseTool<DragToolInput> {
  static readonly TOOL_NAME = 'browser_drag';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return DragToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: DragTool.TOOL_NAME,
      description: 'Drags an element to a target location or element.',
      inputSchema: z.toJSONSchema(DragToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: DragToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      DragTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const sourceLocator = await this.elementLocator.locate(page, input.source);

        if ('x' in input.target && 'y' in input.target) {
          await sourceLocator.dragTo(page.locator('body'), {
            targetPosition: { x: input.target.x, y: input.target.y },
            force: input.force,
            timeout: input.timeout,
          });
        } else {
          const targetLocator = await this.elementLocator.locate(page, input.target as ElementSelector);
          await sourceLocator.dragTo(targetLocator, {
            force: input.force,
            timeout: input.timeout,
          });
        }

        return this.success('Dragged element successfully');
      },
    );
  }
}
