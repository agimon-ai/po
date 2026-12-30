/**
 * HandleDialogTool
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
import type { Dialog } from 'playwright';
import { z } from 'zod';

import { DEFAULT_TOOL_TIMEOUT_MS } from '../constants/timeouts.js';
import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface HandleDialogToolInput extends PageTargetInput {
  /** Whether to accept or dismiss the dialog */
  accept: boolean;
  /** Text to enter for prompt dialogs */
  promptText?: string;
  /** Timeout in milliseconds to wait for dialog */
  timeout?: number;
}

export const HandleDialogToolInputSchema = z.object({
  pageId: z.string().describe('Optional page ID to override browser current page'),
  accept: z.boolean().describe('Whether to accept (true) or dismiss (false) the dialog'),
  promptText: z.string().optional().describe('Text to enter for prompt dialogs (only used when accept is true)'),
  timeout: z
    .number()
    .optional()
    .default(DEFAULT_TOOL_TIMEOUT_MS)
    .describe(`Timeout in milliseconds to wait for dialog (default: ${DEFAULT_TOOL_TIMEOUT_MS})`),
});

export class HandleDialogTool extends BaseTool<HandleDialogToolInput> {
  static readonly TOOL_NAME = 'browser_handle_dialog';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return HandleDialogToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: HandleDialogTool.TOOL_NAME,
      description:
        'Handles JavaScript dialogs (alert, confirm, prompt) by accepting or dismissing them. Set up a listener before triggering the action that opens the dialog.',
      inputSchema: z.toJSONSchema(HandleDialogToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: HandleDialogToolInput): Promise<CallToolResult> {
    return this.safeExecute(() =>
      this.executeWithMode(
        HandleDialogTool.TOOL_NAME,
        input.pageId,
        { accept: input.accept, promptText: input.promptText, timeout: input.timeout },
        async () => {
          const page = this.resolvePage(input.pageId);
          const timeout = input.timeout ?? DEFAULT_TOOL_TIMEOUT_MS;
          const timeoutId = setTimeout(() => {
            page.off('dialog', onDialog);
          }, timeout);

          const onDialog = async (dialog: Dialog) => {
            clearTimeout(timeoutId);
            try {
              if (input.accept) {
                await dialog.accept(input.promptText);
              } else {
                await dialog.dismiss();
              }
            } finally {
              page.off('dialog', onDialog);
            }
          };

          page.once('dialog', onDialog);

          return this.successJson({
            armed: true,
            action: input.accept ? 'accept' : 'dismiss',
            timeout,
            promptText: input.promptText ?? null,
          });
        },
      ),
    );
  }
}
