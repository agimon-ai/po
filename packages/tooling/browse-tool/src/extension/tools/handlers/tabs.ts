import { Effect } from 'effect';
/**
 * Tab Management Tool Handlers
 */

import type { CallToolResult } from '../../protocol/messages.js';
import type { ToolContext } from './index.js';

const TAB_METADATA_WAIT_TIMEOUT_MS = 1500;
const TAB_METADATA_WAIT_POLL_MS = 50;

async function waitForTabMetadata(tabId: number): Promise<chrome.tabs.Tab> {
  const startedAt = Date.now();
  let latestTab = await globalThis.chrome.tabs.get(tabId);

  while (Date.now() - startedAt < TAB_METADATA_WAIT_TIMEOUT_MS) {
    const hasUrl = typeof latestTab.url === 'string' && latestTab.url.length > 0;
    const hasTitle = typeof latestTab.title === 'string' && latestTab.title.length > 0;
    if (latestTab.status === 'complete' || (hasUrl && hasTitle)) {
      return latestTab;
    }

    await Effect.runPromise(Effect.sleep(TAB_METADATA_WAIT_POLL_MS));
    latestTab = await globalThis.chrome.tabs.get(tabId);
  }

  return latestTab;
}

export async function listPagesHandler(
  _args: Record<string, unknown>,
  context: ToolContext,
  _tabId?: number,
): Promise<CallToolResult> {
  try {
    // Query Chrome directly to get all tabs
    const chromeTabs = await globalThis.chrome.tabs.query({});

    // Sync with registry and build list
    const tabList = chromeTabs
      .filter((tab) => tab.id !== undefined)
      .map((tab) => {
        const tabId = tab.id as number;
        const pageId = context.tabRegistry.getByTabId(tabId)?.id || `tab-${tabId}`;
        return {
          id: pageId,
          url: tab.url || '',
          title: tab.title || '',
          active: tab.active,
        };
      });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(tabList, null, 2),
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to list pages';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function newPageHandler(
  args: Record<string, unknown>,
  context: ToolContext,
  _tabId?: number,
): Promise<CallToolResult> {
  try {
    const url = (args.url as string) || 'about:blank';
    const pageIdFromServer = typeof args.pageId === 'string' ? args.pageId : undefined;
    const setAsCurrent = args.setAsCurrent !== false;
    const tab = await globalThis.chrome.tabs.create({ url, active: setAsCurrent });

    if (!tab.id) {
      return {
        content: [{ type: 'text', text: 'Failed to create tab' }],
        isError: true,
      };
    }

    const resolvedTab = await waitForTabMetadata(tab.id);

    let pageId = pageIdFromServer;
    if (pageId) {
      context.tabRegistry.registerPage(pageId, resolvedTab.url);
      context.tabRegistry.mapPageToTab(pageId, tab.id);
    } else {
      pageId = await context.tabRegistry.register(tab.id);
    }

    await context.tabRegistry.updateMetadata(pageId);

    if (setAsCurrent) {
      context.tabRegistry.setActive(pageId);
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            pageId,
            tabId: tab.id,
            url: resolvedTab.url,
            title: resolvedTab.title,
            isActive: setAsCurrent,
          }),
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to create page';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function selectPageHandler(
  args: Record<string, unknown>,
  context: ToolContext,
  _tabId?: number,
): Promise<CallToolResult> {
  const pageId = args.pageId as string;

  if (!pageId) {
    return {
      content: [{ type: 'text', text: 'pageId is required' }],
      isError: true,
    };
  }

  try {
    const tabInfo = context.tabRegistry.get(pageId);
    if (!tabInfo) {
      return {
        content: [{ type: 'text', text: `Page not found: ${pageId}` }],
        isError: true,
      };
    }

    await globalThis.chrome.tabs.update(tabInfo.tabId, { active: true });
    context.tabRegistry.setActive(pageId);

    return {
      content: [
        {
          type: 'text',
          text: `Selected page: ${tabInfo.title} (${tabInfo.url})`,
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to select page';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function closePageHandler(
  args: Record<string, unknown>,
  context: ToolContext,
  _tabId?: number,
): Promise<CallToolResult> {
  const pageId = args.pageId as string;

  if (!pageId) {
    return {
      content: [{ type: 'text', text: 'pageId is required' }],
      isError: true,
    };
  }

  try {
    const tabInfo = context.tabRegistry.get(pageId);
    if (!tabInfo) {
      return {
        content: [{ type: 'text', text: `Page not found: ${pageId}` }],
        isError: true,
      };
    }

    await globalThis.chrome.tabs.remove(tabInfo.tabId);
    context.tabRegistry.remove(pageId);

    return {
      content: [
        {
          type: 'text',
          text: `Closed page: ${pageId}`,
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to close page';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}
