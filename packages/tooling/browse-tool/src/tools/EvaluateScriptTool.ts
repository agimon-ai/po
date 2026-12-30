/**
 * EvaluateScriptTool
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

const textEncoder = new TextEncoder();

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Path } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition, ToolFileSystem } from '../types/index.js';
import { browserOutputPath } from '../utils/ownerContext.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface EvaluateScriptToolInput extends PageTargetInput {
  /** JavaScript code to execute in the page context */
  script: string;
  /** Optional argument to pass to the script function */
  arg?: unknown;
}

export const EvaluateScriptToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  script: z
    .string()
    .describe(
      'JavaScript code to execute. Can be a function body or expression (e.g., "document.title" or "() => window.location.href")',
    ),
  arg: z.unknown().optional().describe('Optional argument to pass to the script if it is a function'),
});

export class EvaluateScriptTool extends BaseTool<EvaluateScriptToolInput> {
  static readonly TOOL_NAME = 'browser_evaluate_script';
  private static readonly INLINE_SIZE_THRESHOLD = 10_000;

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly paths: Pick<Path.Path, 'basename' | 'join'>,
    private readonly fs: Pick<ToolFileSystem, 'writeFile'>,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return EvaluateScriptToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: EvaluateScriptTool.TOOL_NAME,
      description:
        'Executes JavaScript code in the page context and returns the result. The script can be a function body or an expression.',
      inputSchema: z.toJSONSchema(EvaluateScriptToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: EvaluateScriptToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      EvaluateScriptTool.TOOL_NAME,
      input.pageId,
      { script: input.script, arg: input.arg },
      async () => {
        const page = this.resolvePage(input.pageId);

        // Execute the script in the page context
        const result = await page.evaluate(input.script, input.arg);

        // Serialize the result for output
        let serializedResult: string;
        try {
          serializedResult = JSON.stringify(result, null, 2) ?? String(result);
        } catch {
          serializedResult = String(result);
        }

        if (textEncoder.encode(serializedResult).byteLength <= EvaluateScriptTool.INLINE_SIZE_THRESHOLD) {
          return this.success(serializedResult);
        }

        // Save large serialized result to temp file
        const filename = `evaluate-${globalThis.crypto.randomUUID()}.json`;
        const filePath = await browserOutputPath(filename, this.paths);
        await this.fs.writeFile(filePath, serializedResult, 'utf-8');

        return this.success(`Result saved to: ${filePath}`);
      },
    );
  }
}
