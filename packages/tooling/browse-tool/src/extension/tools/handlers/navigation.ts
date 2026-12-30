import { Effect } from 'effect';
/**
 * Navigation Tool Handlers - go_back, go_forward, reload
 */

import { DEFAULT_TOOL_TIMEOUT_MS } from '../../../constants/timeouts.js';
import type { CallToolResult } from '../../protocol/messages.js';
import type { ToolContext } from './index.js';

async function waitForNavigation(tabId: number, timeout = DEFAULT_TOOL_TIMEOUT_MS): Promise<void> {
  return Effect.runPromise(
    Effect.callback<void>((resume) => {
      const listener = (updatedTabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') {
          globalThis.clearTimeout(timer);
          globalThis.chrome.tabs.onUpdated.removeListener(listener);
          resume(Effect.void);
        }
      };
      globalThis.chrome.tabs.onUpdated.addListener(listener);

      const timer = globalThis.setTimeout(() => {
        globalThis.chrome.tabs.onUpdated.removeListener(listener);
        resume(Effect.void);
      }, timeout);

      return Effect.sync(() => {
        globalThis.clearTimeout(timer);
        globalThis.chrome.tabs.onUpdated.removeListener(listener);
      });
    }),
  );
}

export async function goBackHandler(
  _args: Record<string, unknown>,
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
    await globalThis.chrome.tabs.goBack(tabId);
    await waitForNavigation(tabId);

    const tab = await globalThis.chrome.tabs.get(tabId);
    return {
      content: [{ type: 'text', text: `Navigated back to ${tab.url}` }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Go back failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function goForwardHandler(
  _args: Record<string, unknown>,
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
    await globalThis.chrome.tabs.goForward(tabId);
    await waitForNavigation(tabId);

    const tab = await globalThis.chrome.tabs.get(tabId);
    return {
      content: [{ type: 'text', text: `Navigated forward to ${tab.url}` }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Go forward failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function reloadHandler(
  _args: Record<string, unknown>,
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
    await globalThis.chrome.tabs.reload(tabId);
    await waitForNavigation(tabId);

    const tab = await globalThis.chrome.tabs.get(tabId);
    return {
      content: [{ type: 'text', text: `Reloaded ${tab.url}` }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Reload failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}
