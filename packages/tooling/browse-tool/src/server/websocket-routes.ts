/**
 * WebSocket Routes for Extension Communication
 *
 * DESIGN PATTERNS:
 * - WebSocket upgrade handler through a host-owned socket adapter
 * - Services passed in as a plain dependencies object
 * - Pub/sub pattern via WebSocketHub
 *
 * CODING STANDARDS:
 * - Use Hono WebSocket helpers for upgrade
 * - Keep route handlers thin, delegate to WebSocketHub
 * - Handle connection lifecycle properly
 *
 * AVOID:
 * - Business logic in route handlers
 * - Missing error handling
 * - Memory leaks from uncleaned connections
 */

import type { BrowseRuntime } from '../container/index.js';
import { browseLog } from '../utils/logger.js';

/** The runtime parts the extension hub handlers use. */
export type ExtensionHubDeps = Pick<
  BrowseRuntime,
  'webSocketHub' | 'extensionTaskQueue' | 'browserService' | 'pageRegistry' | 'extensionSessionRegistry'
>;

/**
 * Handle extension session registration, task results, tab mapping and
 * disconnects on the runtime's WebSocketHub, and start its liveness sweep.
 *
 * @returns Removes the handlers and stops the sweep
 */
export function wireExtensionHub(runtime: ExtensionHubDeps): () => void {
  const wsHub = runtime.webSocketHub;
  const taskQueue = runtime.extensionTaskQueue;
  const { browserService, pageRegistry } = runtime;
  const sessionRegistry = runtime.extensionSessionRegistry;

  wsHub.setEventHandlers({
    onSessionRegister: (connection, message) => {
      if (message.type === 'session:register') {
        const requestedBrowserId = message.payload.browserId || connection.browserId;
        const existingBrowser = browserService.getBrowser(requestedBrowserId);

        let browserId: string;
        let pageId: string;

        if (existingBrowser && (existingBrowser.mode === 'extension' || existingBrowser.mode === 'vm')) {
          browserId = existingBrowser.id;
          const existingPages = pageRegistry.findByBrowser(browserId);
          pageId = existingBrowser.currentPageId || existingPages[0]?.id || '';

          wsHub.reassignConnection(connection.id, browserId);

          if (!pageId && !existingBrowser.strictChromeForTesting) {
            pageId = pageRegistry.registerExtensionPage(browserId);
            existingBrowser.pageIds.add(pageId);
            existingBrowser.currentPageId = pageId;
          }

          browseLog.debug(`[WebSocket] Extension connected to existing browser: ${browserId}, pageId: ${pageId}`);
        } else {
          browserId = requestedBrowserId;
          browserService.registerExtensionBrowserWithId(browserId);
          pageId = pageRegistry.registerExtensionPage(browserId);

          const browserInstance = browserService.getBrowser(browserId);
          if (browserInstance) {
            browserInstance.pageIds.add(pageId);
            browserInstance.currentPageId = pageId;
          }

          browseLog.debug(`[WebSocket] Extension connected with new browser: ${browserId}, pageId: ${pageId}`);
        }

        const pageEntry = pageRegistry.get(pageId);
        if (pageEntry && !existingBrowser?.strictChromeForTesting) {
          pageEntry.extensionTabId = message.payload.tabId;
          pageEntry.url = message.payload.url ?? pageEntry.url;
        }

        const session = sessionRegistry.register({
          browserId,
          tabId: message.payload.tabId,
          url: message.payload.url,
          metadata: {
            transport: 'websocket',
          },
        });
        wsHub.sendSessionAck(connection, message.id ?? '', session.id, session.controlMode);

        // Reconnect must not rebind an owned page to the currently focused tab.
        if (!existingBrowser?.strictChromeForTesting)
          wsHub.broadcastPageCreated(browserId, pageId, pageRegistry.get(pageId)?.url);
      }
    },
    onTaskResult: (_connection, message) => {
      if (message.type === 'task:result') {
        const task = taskQueue.submitResult({
          taskId: message.payload.taskId,
          success: message.payload.success,
          result: message.payload.result,
          error: message.payload.error,
        });

        if (task?.browserId) {
          browserService.recordBrowserActivity(task.browserId, task.pageId);
        }
      }
    },
    onTabMapped: (_connection, message) => {
      if (message.type === 'tab:mapped') {
        const pageEntry = pageRegistry.get(message.payload.pageId);
        if (!pageEntry) {
          return;
        }

        pageEntry.extensionTabId = message.payload.tabId;
        browserService.recordBrowserActivity(pageEntry.browserId, pageEntry.id);
      }
    },
    onDisconnect: (connection) => {
      if (connection.sessionId) {
        sessionRegistry.removeSession(connection.sessionId);
      }
      browseLog.debug(`[WebSocket] Extension disconnected: ${connection.browserId}`);

      // A reconnect leaves another live connection, so only fail the browser's
      // work once nothing can deliver it. Otherwise callers wait out the full
      // task timeout for a result that can never arrive.
      if (!wsHub.hasConnection(connection.browserId)) {
        taskQueue.failPendingTasksForBrowser(
          connection.browserId,
          `Extension for browser "${connection.browserId}" disconnected`,
        );
      }
    },
  });

  // Sockets can die without a close frame (laptop suspend, crashed
  // extension); this drops them so pushes fall back to HTTP polling.
  wsHub.startLivenessSweep();

  return () => {
    wsHub.stopLivenessSweep();
    wsHub.setEventHandlers({});
  };
}
