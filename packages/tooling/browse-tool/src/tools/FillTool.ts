/**
 * FillTool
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
import { hasInputTemplate } from '../services/SensitiveInputPolicy.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';
import { resolveLocatorCandidates } from './ResolveLocatorTool.js';

export interface FillToolInput extends ElementSelector, PageTargetInput {
  /** The text value to fill into the input */
  value: string;
  /** Whether to bypass actionability checks (default: false) */
  force?: boolean;
  /** Timeout in milliseconds */
  timeout?: number;
}

export const FillToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  value: z.string().describe('The text value to fill into the input'),
  force: z.boolean().optional().default(false).describe('Bypass actionability checks'),
  timeout: z.number().optional().default(DEFAULT_ACTION_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class FillTool extends BaseTool<FillToolInput> {
  static readonly TOOL_NAME = 'browser_fill';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return FillToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: FillTool.TOOL_NAME,
      description:
        'Fills an input field with text, clearing any existing content first. Use for form inputs, textareas, and contenteditable elements. In a profile-bound session, {{ secrets.NAME }} and {{ env.NAME }} (also legacy ${secret.NAME} and ${env.NAME}) resolve host-side for an authorized frame origin and the value is never returned.',
      inputSchema: z.toJSONSchema(FillToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: FillToolInput): Promise<CallToolResult> {
    if (hasInputTemplate(input.value)) {
      const { value, ...args } = input;
      return this.executeSensitiveInput({
        toolName: FillTool.TOOL_NAME,
        pageId: input.pageId,
        args,
        valueKey: 'value',
        template: value,
        timeout: input.timeout ?? DEFAULT_ACTION_TIMEOUT_MS,
        locate: (page) => this.elementLocator.locate(page, this.buildSelector(input)),
        input: (handle, resolved) => handle.fill(resolved, { force: input.force, timeout: input.timeout }),
      });
    }
    return this.executeWithMode(
      FillTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const selector = this.buildSelector(input);

        try {
          const locator = await this.elementLocator.locate(page, selector);
          await locator.fill(input.value, { force: input.force, timeout: input.timeout });
          return this.success(`Filled element with: "${input.value}"`);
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

  private buildSelector(input: FillToolInput): ElementSelector {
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
