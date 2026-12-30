/**
 * SelectTool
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

export interface SelectToolInput extends ElementSelector, PageTargetInput {
  /** Option value(s) to select */
  values?: string[];
  /** Option label(s) to select */
  labels?: string[];
  /** Option index(es) to select (0-based) */
  indexes?: number[];
  /** Timeout in milliseconds */
  timeout?: number;
}

export const SelectToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  values: z.array(z.string()).optional().describe('Option value(s) to select'),
  labels: z.array(z.string()).optional().describe('Option label(s) to select'),
  indexes: z.array(z.number()).optional().describe('Option index(es) to select'),
  timeout: z.number().optional().default(DEFAULT_ACTION_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class SelectTool extends BaseTool<SelectToolInput> {
  static readonly TOOL_NAME = 'browser_select';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return SelectToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: SelectTool.TOOL_NAME,
      description: 'Selects option(s) from a dropdown/select element. Can select by value, label, or index.',
      inputSchema: z.toJSONSchema(SelectToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: SelectToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      SelectTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const locator = await this.elementLocator.locate(page, input);

        let options: { value?: string; label?: string; index?: number }[] = [];

        if (input.values) {
          options = input.values.map((value) => ({ value }));
        } else if (input.labels) {
          options = input.labels.map((label) => ({ label }));
        } else if (input.indexes) {
          options = input.indexes.map((index) => ({ index }));
        }

        const selected = await locator.selectOption(options, { timeout: input.timeout });
        return this.success(`Selected ${selected.length} option(s): ${selected.join(', ')}`);
      },
    );
  }
}
