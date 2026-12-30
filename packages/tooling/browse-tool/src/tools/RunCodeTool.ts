import type { CallToolResult } from '@modelcontextprotocol/server';
/**
 * RunCodeTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution with optional pageId override
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with snake_case
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 */
import { Effect } from 'effect';
import type { Path } from 'effect';
import { z } from 'zod';

import { DEFAULT_RUN_CODE_TIMEOUT_MS, MAX_TOOL_OUTPUT_CHARS } from '../constants/timeouts.js';
import type { IBrowserService } from '../services/BrowserService.js';
import type { ICodeSnippetService, SavedCodeSnippet } from '../services/CodeSnippetService.js';
import { type ExtensionPageFs, ExtensionPageProxy } from '../services/ExtensionPageProxy.js';
import type { ExtensionTaskQueue } from '../services/ExtensionTaskQueue.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface RunCodeToolInput extends PageTargetInput {
  /** JavaScript code string containing a function body or async function that receives { page, context, browser } */
  code?: string;
  /** Saved snippet path to execute instead of inline code */
  snippetPath?: string;
  /** Optional save target for inline code */
  saveAs?: {
    name: string;
    description: string;
  };
  /** Execution budget in milliseconds (default 45000) */
  timeoutMs?: number;
}

export const RunCodeToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  code: z
    .string()
    .optional()
    .describe(
      'JavaScript code to execute. Accepts a function body with page/context/browser in scope or an async function receiving { page, context, browser }. Example body: "await page.goto(\'https://example.com\'); return await page.title();". Example function: "async ({ page }) => await page.title()".',
    ),
  snippetPath: z
    .string()
    .optional()
    .describe(
      'Relative snippet path inside the configured snippets directory. When provided, executes the saved snippet instead of inline code.',
    ),
  saveAs: z
    .object({
      name: z
        .string()
        .describe('Human-readable snippet name. The filename is generated from a sanitized version of this value.'),
      description: z.string().describe('Short description shown by browser_list_snippets.'),
    })
    .optional()
    .describe('Optional snippet metadata used to save the inline code into the configured snippets directory.'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(`Execution budget in milliseconds. Defaults to ${DEFAULT_RUN_CODE_TIMEOUT_MS}.`),
});

/**
 * Tool for running arbitrary Playwright code snippets.
 * Accepts a JavaScript function that receives the page object and can perform any Playwright operation.
 */
export class RunCodeTool extends BaseTool<RunCodeToolInput> {
  static readonly TOOL_NAME = 'browser_run_code';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly extensionTaskQueue: ExtensionTaskQueue,
    private readonly snippetService: ICodeSnippetService,
    private readonly paths: Pick<Path.Path, 'dirname'>,
    private readonly fs: ExtensionPageFs,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return RunCodeToolInputSchema;
  }

  /**
   * Returns the tool definition including name, description, and input schema.
   * @returns The tool definition for MCP registration.
   */
  getDefinition(): ToolDefinition {
    return {
      name: RunCodeTool.TOOL_NAME,
      description:
        'Runs a Playwright code snippet. The code can be a function body with page/context/browser in scope, or an async function receiving { page, context, browser }. Return a value to include it in the response.',
      inputSchema: z.toJSONSchema(RunCodeToolInputSchema, { reused: 'inline' }),
    };
  }

  private isFunctionExpressionCandidate(code: string): boolean {
    const trimmed = code.trim();
    return (
      /^(?:async\s*)?(?:\(\s*)?(?:\{\s*)?(?:page|context|browser)\b[\s\S]*=>/.test(trimmed) ||
      /^(?:async\s+)?function\s*\(/.test(trimmed)
    );
  }

  private async executeInlineCode(
    code: string,
    runtime: { page: unknown; context: unknown; browser: unknown },
  ): Promise<unknown> {
    if (this.isFunctionExpressionCandidate(code)) {
      let maybeRunner: unknown;
      try {
        // oxlint-disable-next-line typescript/no-implied-eval -- This tool intentionally executes caller-provided automation code.
        maybeRunner = (new Function(`return (${code}\n);`) as () => unknown)();
      } catch {
        maybeRunner = undefined;
      }

      if (typeof maybeRunner === 'function') {
        return await (maybeRunner as (context: typeof runtime) => unknown)(runtime);
      }
    }

    // oxlint-disable-next-line typescript/no-implied-eval -- This tool intentionally executes caller-provided automation code.
    const runner = new Function('page', 'context', 'browser', `return (async () => { ${code} })();`) as (
      page: typeof runtime.page,
      context: typeof runtime.context,
      browser: typeof runtime.browser,
    ) => Promise<unknown>;
    return await runner(runtime.page, runtime.context, runtime.browser);
  }

  private getSnippetCode(code: string): string {
    if (!this.isFunctionExpressionCandidate(code)) {
      return code;
    }

    return `return await (${code}\n)({ page, context, browser });`;
  }

  /**
   * Executes the provided Playwright code snippet.
   * @param input - The input parameters including sessionId and code.
   * @returns A CallToolResult with the execution result or error.
   */
  async execute(input: RunCodeToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () => {
      if (!input.code && !input.snippetPath) {
        return this.error('Either "code" or "snippetPath" is required');
      }
      if (input.saveAs && !input.code) {
        return this.error('"saveAs" requires inline "code"');
      }

      const pageEntry = this.resolvePageEntry(input.pageId);
      const { page, context, browser } = pageEntry;
      // Built per call: user code can await for a long time, and a shared proxy
      // would let a concurrent agent's retarget redirect it mid-run.
      const extensionPageProxy =
        pageEntry.mode === 'extension'
          ? new ExtensionPageProxy(this.extensionTaskQueue, this.paths, this.fs)
          : undefined;
      extensionPageProxy?.setTarget(pageEntry.id, pageEntry.browserId);
      const runtimePage = extensionPageProxy ?? page;
      const runtimeContext = extensionPageProxy ? extensionPageProxy.context() : context;
      const runtimeBrowser =
        pageEntry.mode === 'extension'
          ? {
              id: pageEntry.browserId,
              mode: this.browserService.getBrowser(pageEntry.browserId)?.mode ?? 'extension',
              pageId: pageEntry.id,
            }
          : browser;

      let savedSnippet: SavedCodeSnippet | undefined;
      if (input.saveAs) {
        savedSnippet = await this.snippetService.saveSnippet({
          name: input.saveAs.name,
          description: input.saveAs.description,
          code: this.getSnippetCode(input.code as string),
        });
      }

      const runtime = {
        page: runtimePage,
        context: runtimeContext,
        browser: runtimeBrowser,
      };

      // Adapted from playwriter/src/executor.ts:
      // race user code against a timer so one stuck snippet cannot hold the daemon indefinitely.
      // NOTE: a synchronous infinite loop still blocks the event loop; upgrade path is
      // vm.Script with its `timeout` option (playwriter executor.ts runs code that way).
      const timeoutMs = input.timeoutMs ?? DEFAULT_RUN_CODE_TIMEOUT_MS;
      const run = input.snippetPath
        ? this.snippetService.loadSnippet(input.snippetPath).then((snippet) => snippet.run(runtime))
        : this.executeInlineCode(input.code as string, runtime);
      const result = await Effect.runPromise(
        Effect.raceFirst(
          Effect.tryPromise({
            try: () => run,
            catch: (error) => ({ _tag: 'RunCodeError' as const, error }),
          }),
          Effect.sleep(timeoutMs).pipe(
            Effect.flatMap(() =>
              Effect.fail({
                _tag: 'RunCodeTimeout' as const,
                error: new Error(`Code execution timed out after ${timeoutMs}ms. Pass timeoutMs to allow longer runs.`),
              }),
            ),
          ),
        ),
      ).catch((failure: unknown) => {
        throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
          ? failure.error
          : failure;
      });

      if (result === undefined) {
        if (savedSnippet) {
          return this.successJson({ savedSnippet });
        }
        return this.success('Code executed successfully');
      }

      const response = this.successJson(savedSnippet ? { result, savedSnippet } : { result });
      const text = (response.content[0] as { text: string }).text;
      if (text.length <= MAX_TOOL_OUTPUT_CHARS) {
        return response;
      }
      return this.success(
        `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars; return a smaller value]`,
      );
    });
  }
}
