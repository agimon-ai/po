/**
 * Extension Tool Delegator Service
 *
 * DESIGN PATTERNS:
 * - Service Layer Pattern for tool execution delegation
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Strategy pattern for extension vs local execution
 *
 * CODING STANDARDS:
 * - Use typed interfaces for tool results
 * - Implement graceful fallback for unsupported tools
 * - Track tool support status
 *
 * AVOID:
 * - Hardcoded tool lists (use configuration)
 * - Missing error handling for delegation failures
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { type Path, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { ExtensionTargetRecoveringError, ExtensionTaskTimeoutError } from '../dataTypes/extensionTaskErrors.js';
import type { ToolFileSystem } from '../types/index.js';
import { type ExtensionTaskQueue } from './ExtensionTaskQueue.js';

export type ExtensionToolDelegatorFs = Pick<ToolFileSystem, 'mkdir' | 'writeFile'>;

type ExtensionRetryError = ExtensionTaskTimeoutError | ExtensionTargetRecoveringError;

function retryableErrorResult(error: ExtensionRetryError): CallToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: {
      error: {
        code: error.code,
        retryable: error.retryable,
        targetKey: error.targetKey,
        targetState: error.targetState,
        retryAfterMs: error.retryAfterMs,
      },
    },
    isError: true,
  };
}

/**
 * Tools not applicable in extension mode
 */
const EXTENSION_NOT_APPLICABLE_TOOLS = new Set([
  'browser_launch',
  'browser_list_profiles',
  'browser_create_profile',
  'browser_delete_profile',
  'browser_save_profile_state',
  'browser_start_trace',
  'browser_stop_trace',
  'run_spec',
  'discover_specs',
]);

export class ExtensionToolDelegator {
  /**
   * Tools supported by the Chrome extension
   */
  private readonly extensionSupportedTools = new Set([
    'browser_navigate',
    'browser_go_back',
    'browser_go_forward',
    'browser_reload',
    'browser_click',
    'browser_fill',
    'browser_type',
    'browser_upload_file',
    'browser_select',
    'browser_hover',
    'browser_drag',
    'browser_press_key',
    'browser_inspect_element',
    'browser_resolve_locator',
    'browser_pdf',
    'browser_screenshot',
    'browser_snapshot',
    'browser_list_pages',
    'browser_new_page',
    'browser_select_page',
    'browser_close_page',
    'browser_wait_for',
    'browser_evaluate_script',
    'browser_resize_page',
    'browser_handle_dialog',
    'browser_emulate',
    'browser_list_network_requests',
    'browser_get_network_request',
    'browser_replay_captured_request',
    'browser_list_console_messages',
    'browser_expect',
  ]);

  constructor(
    private taskQueue: ExtensionTaskQueue,
    private readonly paths: Pick<Path.Path, 'dirname'>,
    private readonly fs: ExtensionToolDelegatorFs,
  ) {}

  /**
   * Check if a tool is supported by the extension
   */
  isToolSupported(toolName: string): boolean {
    return this.extensionSupportedTools.has(toolName);
  }

  /**
   * Check if a tool is not applicable in extension mode
   */
  isToolNotApplicable(toolName: string): boolean {
    return EXTENSION_NOT_APPLICABLE_TOOLS.has(toolName);
  }

  /**
   * Delegate tool execution to the Chrome extension
   */
  async executeTool(toolName: string, args: Record<string, unknown>): Promise<CallToolResult> {
    if (this.isToolNotApplicable(toolName)) {
      return {
        content: [
          {
            type: 'text',
            text: `Tool "${toolName}" is not available in Chrome extension mode. This tool requires Playwright: relaunch with browser_launch mode "playwright" to use it.`,
          },
        ],
        isError: true,
      };
    }

    if (!this.isToolSupported(toolName)) {
      return {
        content: [
          {
            type: 'text',
            text: `Tool "${toolName}" is not yet implemented in Chrome extension mode. Relaunch with browser_launch mode "playwright" to use it.`,
          },
        ],
        isError: true,
      };
    }

    const status = this.taskQueue.getConnectionStatus();
    if (!status.connected) {
      return {
        content: [
          {
            type: 'text',
            text: 'Chrome extension is not connected. Please ensure the extension is running and connected to the server.',
          },
        ],
        isError: true,
      };
    }

    try {
      const requestedTimeout =
        typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? args.timeout : undefined;
      const result = await this.taskQueue.queueTask(toolName, args, requestedTimeout);

      if (!result.success) {
        // Error message can be in result.error or in result.result.content[0].text
        const errorText =
          result.error ||
          (result.result?.content?.[0] as { text?: string })?.text ||
          'Unknown error from Chrome extension';
        return {
          content: [
            {
              type: 'text',
              text: errorText,
            },
          ],
          isError: true,
        };
      }

      if (result.result) {
        return await this.persistScreenshotPath(toolName, args, result.result as CallToolResult);
      }
      return {
        content: [{ type: 'text' as const, text: 'Tool executed successfully' }],
      };
    } catch (error) {
      if (error instanceof ExtensionTaskTimeoutError || error instanceof ExtensionTargetRecoveringError) {
        return retryableErrorResult(error);
      }

      return {
        content: [
          {
            type: 'text',
            text: error instanceof Error ? error.message : String(error),
          },
        ],
        isError: true,
      };
    }
  }

  private async persistScreenshotPath(
    toolName: string,
    args: Record<string, unknown>,
    result: CallToolResult,
  ): Promise<CallToolResult> {
    const outputPath = typeof args.path === 'string' ? args.path.trim() : '';
    const firstContent = result.content[0];

    if (
      toolName !== 'browser_screenshot' ||
      !outputPath ||
      firstContent?.type !== 'image' ||
      typeof firstContent.data !== 'string'
    ) {
      return result;
    }

    await this.fs.mkdir(this.paths.dirname(outputPath), { recursive: true });
    await this.fs.writeFile(outputPath, Result.getOrThrow(Base64.decodeLenient(firstContent.data)));

    return {
      content: [{ type: 'text' as const, text: `Screenshot saved to: ${outputPath}` }],
    };
  }

  /**
   * Get list of supported tools
   */
  getSupportedTools(): string[] {
    return Array.from(this.extensionSupportedTools);
  }

  /**
   * Get list of not applicable tools
   */
  getNotApplicableTools(): string[] {
    return Array.from(EXTENSION_NOT_APPLICABLE_TOOLS);
  }
}
