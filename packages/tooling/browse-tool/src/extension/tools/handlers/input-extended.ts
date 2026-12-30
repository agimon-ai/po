/**
 * Extended Input Tool Handlers - select, hover, drag, press_key
 *
 * DESIGN PATTERNS:
 * - Content script messaging for DOM operations
 * - Consistent error handling pattern
 *
 * CODING STANDARDS:
 * - Use typed responses from content scripts
 * - Validate required arguments
 * - Return structured CallToolResult
 *
 * AVOID:
 * - Direct DOM manipulation in background script
 * - Missing error handling
 */

import {
  attachTelemetryToParams,
  type CallToolResult,
  ContentAction,
  type ContentResponse,
  createContentMessage,
} from '../../protocol/messages.js';
import { sendMessageToContentScript } from '../../utils/contentScriptInjector.js';
import { cdpHover, cdpPressKey } from './cdp-input.js';
import type { ToolContext } from './index.js';

function pickLocatorParams(args: Record<string, unknown>): Record<string, unknown> {
  return {
    selector: args.selector,
    xpath: args.xpath,
    text: args.text,
    uid: args.uid,
    frame: args.frame,
    role: args.role,
    name: args.name,
    label: args.label,
    placeholder: args.placeholder,
    exact: args.exact,
    testId: args.testId,
  };
}

export async function selectHandler(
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

  try {
    const message = createContentMessage(ContentAction.SELECT, {
      ...attachTelemetryToParams(args, {
        ...pickLocatorParams(args),
        value: args.values || args.value,
      }),
    });
    const response = await sendMessageToContentScript(tabId, message);

    if (!response.success) {
      return {
        content: [{ type: 'text', text: response.error || 'Select failed' }],
        isError: true,
      };
    }

    return {
      content: [{ type: 'text', text: 'Select performed successfully' }],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Select failed';
    return {
      content: [{ type: 'text', text: errorMessage }],
      isError: true,
    };
  }
}

export async function hoverHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return { content: [{ type: 'text', text: 'No active tab' }], isError: true };
  }

  try {
    const message = createContentMessage(ContentAction.PREPARE_FOR_INPUT, {
      ...attachTelemetryToParams(args, pickLocatorParams(args)),
    });
    const response: ContentResponse = await sendMessageToContentScript(tabId, message);

    if (!response.success) {
      return { content: [{ type: 'text', text: response.error || 'Hover failed' }], isError: true };
    }

    const result = response.result as { rect: { x: number; y: number; width: number; height: number } };
    const { rect } = result;
    await cdpHover(tabId, rect.x + rect.width / 2, rect.y + rect.height / 2);

    return { content: [{ type: 'text', text: 'Hover performed successfully' }] };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Hover failed';
    return { content: [{ type: 'text', text: errorMessage }], isError: true };
  }
}

export async function dragHandler(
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

  try {
    const source = (args.source as Record<string, unknown> | undefined) ?? {};
    const target = (args.target as Record<string, unknown> | undefined) ?? {};
    const message = createContentMessage(ContentAction.DRAG, {
      ...attachTelemetryToParams(args, {
        source: {
          ...pickLocatorParams(source),
        },
        target: {
          ...pickLocatorParams(target),
        },
      }),
    });
    const response = await sendMessageToContentScript(tabId, message);

    if (!response.success) {
      return {
        content: [{ type: 'text', text: response.error || 'Drag failed' }],
        isError: true,
      };
    }

    return {
      content: [{ type: 'text', text: 'Drag performed successfully' }],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Drag failed';
    return {
      content: [{ type: 'text', text: errorMessage }],
      isError: true,
    };
  }
}

export async function pressKeyHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return { content: [{ type: 'text', text: 'No active tab' }], isError: true };
  }

  const key = args.key as string;
  if (!key) {
    return { content: [{ type: 'text', text: 'key is required' }], isError: true };
  }

  try {
    const modifiers = args.modifiers as string[] | undefined;
    await cdpPressKey(tabId, key, modifiers, _context.liveFence);

    return { content: [{ type: 'text', text: `Key "${key}" pressed successfully` }] };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Press key failed';
    return { content: [{ type: 'text', text: errorMessage }], isError: true };
  }
}
