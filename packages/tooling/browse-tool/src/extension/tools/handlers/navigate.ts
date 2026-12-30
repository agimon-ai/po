import { Effect } from 'effect';
/**
 * Navigate Tool Handler
 */

import { liveDispatch, type LiveBrowseExecutionFence } from '../../../utils/liveDispatch.js';
import type { CallToolResult } from '../../protocol/messages.js';
import type { ToolContext } from './index.js';

export function liveNavigate(tabId: number, url: string, fence: LiveBrowseExecutionFence) {
  return liveDispatch(fence)(() => globalThis.chrome.tabs.update(tabId, { url }));
}

export async function navigateHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  const url = args.url as string;

  if (!url) {
    return {
      content: [{ type: 'text', text: 'URL is required' }],
      isError: true,
    };
  }

  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  try {
    if (_context.liveFence) await liveNavigate(tabId, url, _context.liveFence);
    else await globalThis.chrome.tabs.update(tabId, { url });

    await Effect.runPromise(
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
        }, 30000);

        return Effect.sync(() => {
          globalThis.clearTimeout(timer);
          globalThis.chrome.tabs.onUpdated.removeListener(listener);
        });
      }),
    );

    const tab = await globalThis.chrome.tabs.get(tabId);

    return {
      content: [
        {
          type: 'text',
          text: `Navigated to ${tab.url}`,
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Navigation failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}
