import type { CallToolResult } from '@modelcontextprotocol/server';
/**
 * WaitForTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution with optional pageId override
 * - JSON Schema validation for inputs
 * - Supports multiple wait conditions: element, text, timeout, load state
 */
import { Effect } from 'effect';
import { z } from 'zod';

import { DEFAULT_TOOL_TIMEOUT_MS } from '../constants/timeouts.js';
import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface WaitForToolInput extends PageTargetInput {
  /** Type of wait condition */
  type?: 'element' | 'text' | 'timeout' | 'loadState';
  /** CSS selector for element wait */
  selector?: string;
  /** Text to wait for (exact match or regex pattern) */
  text?: string;
  /** Duration in milliseconds for timeout wait */
  duration?: number;
  /** Load state to wait for */
  state?: 'load' | 'domcontentloaded' | 'networkidle';
  /** Element state for element wait */
  elementState?: 'attached' | 'detached' | 'visible' | 'hidden';
  /** Timeout in milliseconds */
  timeout?: number;
}

export const WaitForToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  type: z.enum(['element', 'text', 'timeout', 'loadState']).optional().describe('Type of wait condition'),
  selector: z.string().optional().describe('CSS selector for element wait'),
  text: z.string().optional().describe('Text to wait for (supports regex patterns)'),
  duration: z.number().optional().describe('Duration in milliseconds for timeout wait'),
  state: z.enum(['load', 'domcontentloaded', 'networkidle']).optional().describe('Load state to wait for'),
  elementState: z
    .enum(['attached', 'detached', 'visible', 'hidden'])
    .optional()
    .default('visible')
    .describe('Element state to wait for'),
  timeout: z.number().optional().default(DEFAULT_TOOL_TIMEOUT_MS).describe('Timeout in milliseconds'),
});

export class WaitForTool extends BaseTool<WaitForToolInput> {
  static readonly TOOL_NAME = 'browser_wait_for';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return WaitForToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: WaitForTool.TOOL_NAME,
      description:
        'Waits for a condition to be met: element visibility, text appearance, timeout duration, or page load state.',
      inputSchema: z.toJSONSchema(WaitForToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: WaitForToolInput): Promise<CallToolResult> {
    const waitType =
      input.type ??
      (input.text
        ? 'text'
        : input.selector
          ? 'element'
          : input.duration !== undefined
            ? 'timeout'
            : input.state
              ? 'loadState'
              : undefined);

    if (!waitType) {
      return this.error('Unable to infer wait type. Provide "type" or one of selector, text, duration, or state.');
    }

    if (waitType === 'element' && !input.selector) {
      return this.error('selector is required for element wait');
    }

    if (waitType === 'text' && !input.text) {
      return this.error('text is required for text wait');
    }

    // Handle simple timeout wait directly - no need to delegate to extension
    if (waitType === 'timeout') {
      const duration = input.duration ?? 1000;
      await Effect.runPromise(Effect.sleep(duration));
      return this.success(`Waited for ${duration}ms`);
    }

    return this.executeWithMode(
      WaitForTool.TOOL_NAME,
      input.pageId,
      { ...input, type: waitType } as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);

        switch (waitType) {
          case 'element': {
            if (!input.selector) {
              throw new Error('selector is required for element wait');
            }
            const locator = page.locator(input.selector);
            await locator.waitFor({
              state: input.elementState ?? 'visible',
              timeout: input.timeout,
            });
            return this.success(`Element "${input.selector}" is ${input.elementState ?? 'visible'}`);
          }

          case 'text': {
            if (!input.text) {
              throw new Error('text is required for text wait');
            }
            const textLocator = page.getByText(input.text);
            await textLocator.waitFor({
              state: 'visible',
              timeout: input.timeout,
            });
            return this.success(`Text "${input.text}" appeared on page`);
          }

          case 'loadState': {
            const state = input.state ?? 'load';
            await page.waitForLoadState(state, { timeout: input.timeout });
            return this.success(`Page reached "${state}" state`);
          }

          default:
            throw new Error(`Unknown wait type: ${JSON.stringify(waitType)}`);
        }
      },
    );
  }
}
