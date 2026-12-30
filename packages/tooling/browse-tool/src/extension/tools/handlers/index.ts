/**
 * Tool Handlers Index
 *
 * Exports the main tool execution function and all tool handlers.
 */

import type { LiveBrowseExecutionFence } from '../../../utils/liveDispatch.js';
import type { CallToolResult, ToolRequest } from '../../protocol/messages.js';
import type { TabRegistry } from '../../services/TabRegistry.js';
import { screenshotHandler, snapshotHandler } from './capture.js';
import { downloadHandler } from './download.js';
import { emulateHandler, handleDialogHandler, resizePageHandler } from './emulation.js';
import { dragHandler, hoverHandler, pressKeyHandler, selectHandler } from './input-extended.js';
import {
  clickHandler,
  fillHandler,
  inspectElementHandler,
  resolveLocatorHandler,
  typeHandler,
  uploadFileHandler,
} from './input.js';
import { liveHandler } from './live.js';
import { navigateHandler } from './navigate.js';
import { goBackHandler, goForwardHandler, reloadHandler } from './navigation.js';
import { pdfHandler } from './pdf.js';
import { startRecordingHandler, stopRecordingHandler } from './recording.js';
import { evaluateScriptHandler, waitForHandler } from './script.js';
import {
  clearStorageStateHandler,
  ensureConsoleMonitoring,
  getNetworkRequestHandler,
  getStorageStateHandler,
  listConsoleMessagesHandler,
  listNetworkRequestsHandler,
  replayCapturedRequestHandler,
  waitForResponseHandler,
} from './state.js';
import { closePageHandler, listPagesHandler, newPageHandler, selectPageHandler } from './tabs.js';

export interface ToolContext {
  tabRegistry: TabRegistry;
  readonly liveFence?: LiveBrowseExecutionFence;
}

type ToolHandler = (args: Record<string, unknown>, context: ToolContext, tabId?: number) => Promise<CallToolResult>;

const toolHandlers: Record<string, ToolHandler> = {
  browser_live_viewport: liveHandler,
  // Navigation
  browser_navigate: navigateHandler,
  browser_go_back: goBackHandler,
  browser_go_forward: goForwardHandler,
  browser_reload: reloadHandler,
  // Tab/Page management
  browser_list_pages: listPagesHandler,
  browser_new_page: newPageHandler,
  browser_select_page: selectPageHandler,
  browser_close_page: closePageHandler,
  // Basic input
  browser_click: clickHandler,
  browser_fill: fillHandler,
  browser_type: typeHandler,
  browser_upload_file: uploadFileHandler,
  browser_inspect_element: inspectElementHandler,
  browser_resolve_locator: resolveLocatorHandler,
  // Extended input
  browser_select: selectHandler,
  browser_hover: hoverHandler,
  browser_drag: dragHandler,
  browser_press_key: pressKeyHandler,
  // Capture
  browser_pdf: pdfHandler,
  browser_download: downloadHandler,
  browser_screenshot: screenshotHandler,
  browser_snapshot: snapshotHandler,
  // Script
  browser_evaluate_script: evaluateScriptHandler,
  browser_wait_for: waitForHandler,
  browser_wait_for_response: waitForResponseHandler,
  browser_get_storage_state: getStorageStateHandler,
  browser_clear_storage_state: clearStorageStateHandler,
  browser_list_network_requests: listNetworkRequestsHandler,
  browser_get_network_request: getNetworkRequestHandler,
  browser_replay_captured_request: replayCapturedRequestHandler,
  browser_list_console_messages: listConsoleMessagesHandler,
  // Emulation
  browser_resize_page: resizePageHandler,
  browser_handle_dialog: handleDialogHandler,
  browser_emulate: emulateHandler,
  // Recording
  browser_start_recording: startRecordingHandler,
  browser_stop_recording: stopRecordingHandler,
};

export async function executeToolRequest(request: ToolRequest, context: ToolContext): Promise<CallToolResult> {
  const handler = toolHandlers[request.tool];

  if (!handler) {
    return {
      content: [{ type: 'text', text: `Unknown tool: ${request.tool}` }],
      isError: true,
    };
  }

  // A new page supplies its destination ID, not an existing target.
  const creating = request.tool === 'browser_new_page';
  let tabId = creating
    ? undefined
    : request.pageId !== undefined
      ? context.tabRegistry.get(request.pageId)?.tabId
      : context.tabRegistry.getActive()?.tabId;
  if (!creating && request.pageId !== undefined && (!tabId || tabId < 0)) {
    return { content: [{ type: 'text', text: 'Page is not mapped to a tab' }], isError: true };
  }
  if (!creating && !tabId) {
    try {
      const [activeTab] = await globalThis.chrome.tabs.query({ active: true, currentWindow: true });
      tabId = activeTab?.id;
    } catch {
      // Chrome API might fail in some contexts
    }
  }

  try {
    if (tabId && handler !== liveHandler) {
      await ensureConsoleMonitoring(tabId).catch(() => {
        // Console monitoring is best-effort and must not block tool execution.
      });
    }

    return await handler(
      {
        ...request.arguments,
        ...(request.pageId ? { pageId: request.pageId } : {}),
      },
      context,
      tabId,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Tool execution failed: ${message}` }],
      isError: true,
    };
  }
}

export { toolHandlers };
