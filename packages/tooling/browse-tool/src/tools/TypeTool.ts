/**
 * TypeTool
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

export interface TypeToolInput extends ElementSelector, PageTargetInput {
  /** The text to type character by character */
  text: string;
  /** Delay between key presses in milliseconds */
  delay?: number;
  /** Timeout in milliseconds */
  timeout?: number;
}

export const TypeToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  text: z.string().describe('The text to type character by character'),
  delay: z.number().optional().default(0).describe('Delay between key presses in ms'),
  timeout: z.number().optional().default(DEFAULT_ACTION_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class TypeTool extends BaseTool<TypeToolInput> {
  static readonly TOOL_NAME = 'browser_type';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return TypeToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: TypeTool.TOOL_NAME,
      description:
        'Types text into an element character by character, simulating real keyboard input. Does not clear existing content. Use browser_fill for replacing content. In a profile-bound session, {{ secrets.NAME }} and {{ env.NAME }} (also legacy ${secret.NAME} and ${env.NAME}) resolve host-side for an authorized frame origin and the typed text is never returned.',
      inputSchema: z.toJSONSchema(TypeToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: TypeToolInput): Promise<CallToolResult> {
    if (hasInputTemplate(input.text)) {
      const { text, ...args } = input;
      const timeout = input.timeout ?? DEFAULT_ACTION_TIMEOUT_MS;
      return this.executeSensitiveInput({
        toolName: TypeTool.TOOL_NAME,
        pageId: input.pageId,
        args,
        valueKey: 'text',
        template: text,
        timeout,
        locate: (page) => this.elementLocator.locate(page, this.buildSelector(input)),
        input: async (handle, resolved) => {
          await handle.focus();
          await handle.type(resolved, { delay: input.delay, timeout });
        },
      });
    }
    return this.executeWithMode(
      TypeTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const locator = await this.elementLocator.locate(page, this.buildSelector(input));
        await locator.pressSequentially(input.text, { delay: input.delay, timeout: input.timeout });
        return this.success(`Typed: "${input.text}"`);
      },
    );
  }

  /** `text` is the string to type here, so it cannot double as a visible-text locator. */
  private buildSelector(input: TypeToolInput): ElementSelector {
    return {
      uid: input.uid,
      role: input.role,
      name: input.name,
      label: input.label,
      placeholder: input.placeholder,
      testId: input.testId,
      exact: input.exact,
      selector: input.selector,
      xpath: input.xpath,
      frame: input.frame,
    };
  }
}
