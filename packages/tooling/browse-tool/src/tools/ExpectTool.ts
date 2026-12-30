/**
 * ExpectTool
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
import type { Path } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import { type ExtensionPageFs, ExtensionPageProxy } from '../services/ExtensionPageProxy.js';
import type { ExtensionTaskQueue } from '../services/ExtensionTaskQueue.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

/** Supported assertion types */
export type AssertionType =
  | 'toBeVisible'
  | 'toBeHidden'
  | 'toBeEnabled'
  | 'toBeDisabled'
  | 'toBeChecked'
  | 'toBeEditable'
  | 'toBeFocused'
  | 'toBeEmpty'
  | 'toHaveText'
  | 'toContainText'
  | 'toHaveValue'
  | 'toHaveAttribute'
  | 'toHaveClass'
  | 'toHaveCount'
  | 'toHaveCSS'
  | 'toHaveId'
  | 'toHaveTitle'
  | 'toHaveURL';

export interface ExpectToolInput extends PageTargetInput {
  /** CSS selector for the element to assert on (not required for page-level assertions like toHaveTitle, toHaveURL) */
  selector?: string;
  /** Type of assertion to perform */
  assertion: AssertionType;
  /** Expected value for assertions that require one (e.g., toHaveText, toHaveValue) */
  expected?: string | number | RegExp;
  /** Attribute name for toHaveAttribute assertion */
  attributeName?: string;
  /** Whether to negate the assertion (not.toBeVisible, etc.) */
  not?: boolean;
  /** Timeout in milliseconds for the assertion (default: 5000) */
  timeout?: number;
}

type ExpectationMethod = (...args: unknown[]) => Promise<unknown>;
type ExpectationMethods = Record<string, ExpectationMethod>;

export const ExpectToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  selector: z
    .string()
    .optional()
    .describe(
      'CSS selector for the element to assert on (not required for page-level assertions like toHaveTitle, toHaveURL)',
    ),
  assertion: z
    .enum([
      'toBeVisible',
      'toBeHidden',
      'toBeEnabled',
      'toBeDisabled',
      'toBeChecked',
      'toBeEditable',
      'toBeFocused',
      'toBeEmpty',
      'toHaveText',
      'toContainText',
      'toHaveValue',
      'toHaveAttribute',
      'toHaveClass',
      'toHaveCount',
      'toHaveCSS',
      'toHaveId',
      'toHaveTitle',
      'toHaveURL',
    ])
    .describe('Type of assertion to perform'),
  expected: z
    .union([z.string(), z.number()])
    .optional()
    .describe('Expected value for assertions that require one (e.g., toHaveText, toHaveValue)'),
  attributeName: z.string().optional().describe('Attribute name for toHaveAttribute or toHaveCSS assertion'),
  not: z.boolean().optional().describe('Whether to negate the assertion (not.toBeVisible, etc.)'),
  timeout: z.number().optional().describe('Timeout in milliseconds for the assertion (default: 5000)'),
});

export class ExpectTool extends BaseTool<ExpectToolInput> {
  static readonly TOOL_NAME = 'browser_expect';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly extensionTaskQueue: ExtensionTaskQueue,
    private readonly paths: Pick<Path.Path, 'dirname'>,
    private readonly fs: ExtensionPageFs,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ExpectToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ExpectTool.TOOL_NAME,
      description:
        'Performs Playwright expect() assertions on page elements. Supports various assertion types like toBeVisible, toHaveText, toHaveValue, toBeEnabled, etc.',
      inputSchema: z.toJSONSchema(ExpectToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ExpectToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      const pageEntry = this.resolvePageEntry(input.pageId);
      const page =
        pageEntry.mode === 'extension'
          ? (() => {
              // Built per call so concurrent agents cannot retarget each other.
              const extensionPageProxy = new ExtensionPageProxy(this.extensionTaskQueue, this.paths, this.fs);
              extensionPageProxy.setTarget(pageEntry.id, pageEntry.browserId);
              return extensionPageProxy;
            })()
          : this.resolvePage(input.pageId);
      const { selector, assertion, expected, attributeName, not: negate, timeout = 5000 } = input;

      // Page-level assertions that don't require a selector
      const pageLevelAssertions = ['toHaveTitle', 'toHaveURL'];

      // Element-level assertions require a selector
      if (!pageLevelAssertions.includes(assertion) && !selector) {
        return this.error(`Selector is required for assertion type: ${assertion}`);
      }

      const { expect } = await import('../stubs/playwright-test.js');
      try {
        if (pageLevelAssertions.includes(assertion)) {
          // Page-level assertion
          const expectation = (negate ? expect(page).not : expect(page)) as unknown as ExpectationMethods;

          if (assertion === 'toHaveTitle') {
            await expectation.toHaveTitle(expected as string | RegExp, { timeout });
          } else if (assertion === 'toHaveURL') {
            await expectation.toHaveURL(expected as string | RegExp, { timeout });
          }
        } else {
          // Element-level assertion
          const locator = page.locator(selector as string);
          const expectation = (negate ? expect(locator).not : expect(locator)) as unknown as ExpectationMethods;

          switch (assertion) {
            case 'toBeVisible':
              await expectation.toBeVisible({ timeout });
              break;
            case 'toBeHidden':
              await expectation.toBeHidden({ timeout });
              break;
            case 'toBeEnabled':
              await expectation.toBeEnabled({ timeout });
              break;
            case 'toBeDisabled':
              await expectation.toBeDisabled({ timeout });
              break;
            case 'toBeChecked':
              await expectation.toBeChecked({ timeout });
              break;
            case 'toBeEditable':
              await expectation.toBeEditable({ timeout });
              break;
            case 'toBeFocused':
              await expectation.toBeFocused({ timeout });
              break;
            case 'toBeEmpty':
              await expectation.toBeEmpty({ timeout });
              break;
            case 'toHaveText':
              await expectation.toHaveText(expected as string | RegExp, { timeout });
              break;
            case 'toContainText':
              await expectation.toContainText(expected as string | RegExp, { timeout });
              break;
            case 'toHaveValue':
              await expectation.toHaveValue(expected as string | RegExp, { timeout });
              break;
            case 'toHaveAttribute':
              if (!attributeName) {
                return this.error('attributeName is required for toHaveAttribute assertion');
              }
              await expectation.toHaveAttribute(attributeName, expected as string | RegExp, { timeout });
              break;
            case 'toHaveClass':
              await expectation.toHaveClass(expected as string | RegExp, { timeout });
              break;
            case 'toHaveCount':
              await expectation.toHaveCount(expected as number, { timeout });
              break;
            case 'toHaveCSS':
              if (!attributeName) {
                return this.error('attributeName (CSS property name) is required for toHaveCSS assertion');
              }
              await expectation.toHaveCSS(attributeName, expected as string | RegExp, { timeout });
              break;
            case 'toHaveId':
              await expectation.toHaveId(expected as string | RegExp, { timeout });
              break;
            default:
              return this.error(`Unsupported assertion type: ${assertion}`);
          }
        }

        return this.successJson({
          success: true,
          assertion: negate ? `not.${assertion}` : assertion,
          selector: selector ?? null,
          passed: true,
        });
      } catch (error) {
        // Assertion failed - this is expected behavior, not an error
        const errorMessage = error instanceof Error ? error.message : 'Assertion failed';
        return this.successJson({
          success: true,
          assertion: negate ? `not.${assertion}` : assertion,
          selector: selector ?? null,
          passed: false,
          failureMessage: errorMessage,
        });
      }
    });
  }
}
