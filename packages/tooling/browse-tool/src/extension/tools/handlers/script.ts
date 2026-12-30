import { Effect } from 'effect';
/**
 * Script Tool Handlers - evaluate_script, wait_for
 *
 * DESIGN PATTERNS:
 * - Content script messaging for script execution and wait operations
 *
 * CODING STANDARDS:
 * - Use content script messaging for page-context evaluation
 * - Use typed responses
 * - Handle timeouts properly
 *
 * AVOID:
 * - Unsafe script execution
 * - Missing timeout handling
 */

import { DEFAULT_TOOL_TIMEOUT_MS } from '../../../constants/timeouts.js';
import {
  attachTelemetryToParams,
  type CallToolResult,
  ContentAction,
  createContentMessage,
} from '../../protocol/messages.js';
import { sendMessageToContentScript } from '../../utils/contentScriptInjector.js';
import { acquireDebuggerSession, type ReleaseDebuggerSession } from '../../utils/debuggerSession.js';
import type { ToolContext } from './index.js';

function addSelectorSyntaxHint(message: string): string {
  if (!/querySelector(All)?|not a valid selector|is not a valid selector/i.test(message)) {
    return message;
  }

  return `${message}\nHint: DOM querySelector APIs only accept CSS selectors. Use browse-tool text/role/name fields for Playwright-style selectors, or quote CSS attribute values such as script[type="application/ld+json"].`;
}

export async function evaluateScriptHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const script = args.script as string;
  if (!script) {
    return {
      content: [{ type: 'text', text: 'script is required' }],
      isError: true,
    };
  }

  let releaseDebugger: ReleaseDebuggerSession | undefined;
  try {
    const arg = args.arg;
    const functionLikePattern = /^\s*(?:async\s+)?(?:function\b|\(?\s*[\w$,\s]*\)?\s*=>)/;
    const isFunctionExpression = functionLikePattern.test(script);
    const expression = isFunctionExpression
      ? arg !== undefined
        ? `(${script})(${JSON.stringify(arg)})`
        : `(${script})()`
      : script;

    releaseDebugger = await acquireDebuggerSession(tabId);
    const response = (await globalThis.chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      allowUnsafeEvalBlockedByCSP: true,
    })) as {
      result?: { value?: unknown; unserializableValue?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string; value?: string } };
    };
    await releaseDebugger();

    if (response.exceptionDetails) {
      const errorMessage =
        response.exceptionDetails.exception?.description ||
        response.exceptionDetails.exception?.value ||
        response.exceptionDetails.text ||
        'Script execution failed';
      return {
        content: [{ type: 'text', text: addSelectorSyntaxHint(errorMessage) }],
        isError: true,
      };
    }

    const value = response.result?.value ?? response.result?.unserializableValue ?? null;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(value, null, 2),
        },
      ],
    };
  } catch (error) {
    await releaseDebugger?.();

    const message = error instanceof Error ? addSelectorSyntaxHint(error.message) : 'Script execution failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function waitForHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const timeout = (args.timeout as number) || DEFAULT_TOOL_TIMEOUT_MS;
  const selector = args.selector as string | undefined;
  const text = args.text as string | undefined;

  // Timeout-only waits do not need the content script.
  // This is the path used by ExtensionPageProxy.waitForTimeout().
  if (!selector && !text) {
    await Effect.runPromise(Effect.sleep(timeout));
    return {
      content: [{ type: 'text', text: `Waited for ${timeout}ms` }],
    };
  }

  try {
    const message = createContentMessage(ContentAction.WAIT_FOR, {
      ...attachTelemetryToParams(args, {
        selector,
        text,
        state: args.state || 'visible',
        timeout,
      }),
    });
    const response = await sendMessageToContentScript(tabId, message);

    if (!response.success) {
      return {
        content: [{ type: 'text', text: response.error || 'Wait condition not met' }],
        isError: true,
      };
    }

    return {
      content: [{ type: 'text', text: 'Wait condition satisfied' }],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Wait failed';
    return {
      content: [{ type: 'text', text: errorMessage }],
      isError: true,
    };
  }
}
