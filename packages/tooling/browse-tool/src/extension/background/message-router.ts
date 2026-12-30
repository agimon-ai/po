/**
 * Message Router - Routes messages between extension components
 *
 * Handles communication between:
 * - Offscreen document (WebSocket server)
 * - Content scripts (DOM operations)
 * - Tool handlers (business logic)
 */

import { Effect } from 'effect';

import { tabRegistry } from '../services/TabRegistry.js';
import { executeToolRequest, type ToolContext } from '../tools/handlers/index.js';
import type { ExtensionMessage, ToolRequest, ToolResponse } from '../types/index.js';
import { markPoDrivenTab } from '../utils/pickerGuardMark.js';
import { getLinkToken } from '../utils/serverLink.js';

const toolContext: ToolContext = {
  tabRegistry,
};

const OFFSCREEN_MESSAGE_RETRY_COUNT = 3;
const OFFSCREEN_MESSAGE_RETRY_DELAY_MS = 100;
const RECORDER_PAGE_START_TIMEOUT_MS = 15000;
const ACTIVE_RECORDING_PAGE_TAB_ID_KEY = 'activeRecordingPageTabId';
const ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY = 'activeRecordingPageWindowId';
const RECORDER_PAGE_START_RESULT_KEY = 'activeRecordingPageStartResult';

function formatErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    return error.message ? `${error.name}: ${error.message}` : error.name;
  }

  return error instanceof Error ? error.message : String(error);
}

export class MessageRouter {
  constructor() {
    this.setupListeners();
  }

  private setupListeners(): void {
    globalThis.chrome.runtime.onMessage.addListener((message: ExtensionMessage, _, sendResponse) => {
      if (
        message.type === 'OFFSCREEN_START_RECORDING' ||
        message.type === 'OFFSCREEN_STOP_RECORDING' ||
        message.type === 'RECORDER_STOP_RECORDING'
      ) {
        return false;
      }

      this.handleMessage(message)
        .then(sendResponse)
        .catch((error) => sendResponse({ error: formatErrorMessage(error) }));
      return true; // Async response
    });

    // Listen for tab events to keep registry in sync
    globalThis.chrome.tabs.onRemoved.addListener((tabId) => {
      const entry = tabRegistry.getByTabId(tabId);
      if (entry) {
        tabRegistry.remove(entry.id);
      }
    });

    globalThis.chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
      // A new document in a driven tab starts unmarked; mark it while it loads and once it is done.
      if ((changeInfo.status === 'loading' || changeInfo.status === 'complete') && tabRegistry.getByTabId(tabId)) {
        markPoDrivenTab(tabId);
      }
      if (changeInfo.url || changeInfo.title) {
        const entry = tabRegistry.getByTabId(tabId);
        if (entry) {
          await tabRegistry.updateMetadata(entry.id);
        }
      }
    });
  }

  private async handleMessage(message: ExtensionMessage): Promise<unknown> {
    switch (message.type) {
      case 'WEBSOCKET_STATUS':
        // WebSocket status updates from offscreen document
        return { success: true, connected: message.connected };

      case 'TOOL_REQUEST':
        return this.handleToolRequest(message.request);

      case 'EXECUTE_TOOL':
        return this.handleToolRequest(message.request);

      case 'TAB_RESULT':
        return { success: true };

      case 'REQUEST_START_RECORDING':
        return this.startRecorderPageRecordingForTab(message.tabId);

      case 'START_RECORDING': {
        const storage = await globalThis.chrome.storage.local.get(['serverUrl', 'browserId']);
        const serverUrl = typeof storage.serverUrl === 'string' ? storage.serverUrl : undefined;
        const browserId = typeof storage.browserId === 'string' ? storage.browserId : undefined;
        if (!serverUrl || !browserId || typeof message.tabId !== 'number' || typeof message.streamId !== 'string') {
          return { success: false, error: 'Recording metadata unavailable for offscreen start' };
        }

        return this.forwardRecordingMessage({
          type: 'OFFSCREEN_START_RECORDING',
          streamId: message.streamId,
          serverUrl,
          token: await getLinkToken(),
          browserId,
          tabId: message.tabId,
          mediaSource: message.mediaSource,
          includeAudio: message.includeAudio,
        });
      }

      case 'STOP_RECORDING':
        return this.forwardStopRecordingMessage();

      default:
        return { error: 'Unknown message type' };
    }
  }

  private async startRecorderPageRecordingForTab(tabId: number): Promise<unknown> {
    const storage = await globalThis.chrome.storage.local.get(['serverUrl', 'browserId']);
    const serverUrl = typeof storage.serverUrl === 'string' ? storage.serverUrl : undefined;
    const browserId = typeof storage.browserId === 'string' ? storage.browserId : undefined;
    if (!serverUrl || !browserId) {
      return { success: false, error: 'Recording metadata unavailable for recorder page start' };
    }

    await this.cleanupRecorderPageContext();
    await globalThis.chrome.storage.local.remove(RECORDER_PAGE_START_RESULT_KEY);
    const recorderUrl = new URL(globalThis.chrome.runtime.getURL('recorder.html'));
    recorderUrl.searchParams.set('targetTabId', String(tabId));
    recorderUrl.searchParams.set('serverUrl', serverUrl);
    recorderUrl.searchParams.set('browserId', browserId);

    const recorderWindow = await globalThis.chrome.windows.create({
      url: recorderUrl.toString(),
      type: 'popup',
      focused: false,
      width: 420,
      height: 140,
    });

    const recorderPageTabId = recorderWindow?.tabs?.[0]?.id;
    const recorderPageWindowId = recorderWindow?.id;
    await globalThis.chrome.storage.local.set({
      [ACTIVE_RECORDING_PAGE_TAB_ID_KEY]: recorderPageTabId,
      [ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY]: recorderPageWindowId,
    });

    return await this.waitForRecorderPageStartResult(tabId);
  }

  private async handleToolRequest(request: ToolRequest): Promise<{ result?: ToolResponse; error?: string }> {
    try {
      const result = await executeToolRequest(request, toolContext);
      const response: ToolResponse = {
        id: crypto.randomUUID(),
        type: 'response',
        requestId: request.id,
        success: !result.isError,
        result,
      };
      return { result: response };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        result: {
          id: crypto.randomUUID(),
          type: 'response',
          requestId: request.id,
          success: false,
          error: { code: 'EXECUTION_ERROR', message: errorMessage },
        },
      };
    }
  }

  async ensureOffscreenDocument(): Promise<void> {
    const existingContexts = await globalThis.chrome.runtime.getContexts({
      contextTypes: [globalThis.chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });

    if (existingContexts.length > 0) {
      return;
    }

    await globalThis.chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: [
        globalThis.chrome.offscreen.Reason.USER_MEDIA,
        globalThis.chrome.offscreen.Reason.DISPLAY_MEDIA,
        globalThis.chrome.offscreen.Reason.BLOBS,
      ],
      justification: 'WebSocket server and tab video recording for browse-tool',
    });
  }

  private async forwardStopRecordingMessage(): Promise<unknown> {
    const storage = await globalThis.chrome.storage.local.get([ACTIVE_RECORDING_PAGE_TAB_ID_KEY]);
    const recorderPageTabId =
      typeof storage[ACTIVE_RECORDING_PAGE_TAB_ID_KEY] === 'number'
        ? storage[ACTIVE_RECORDING_PAGE_TAB_ID_KEY]
        : undefined;

    if (recorderPageTabId !== undefined) {
      try {
        return await this.sendRuntimeMessage({ type: 'RECORDER_STOP_RECORDING' });
      } catch {
        // Fall through to the legacy offscreen path if the recorder page is unavailable.
      }
    }

    return this.forwardRecordingMessage({ type: 'OFFSCREEN_STOP_RECORDING' });
  }

  private async forwardRecordingMessage(
    message:
      | Extract<ExtensionMessage, { type: 'OFFSCREEN_START_RECORDING' }>
      | Extract<ExtensionMessage, { type: 'OFFSCREEN_STOP_RECORDING' }>,
  ): Promise<unknown> {
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= OFFSCREEN_MESSAGE_RETRY_COUNT; attempt += 1) {
      await this.ensureOffscreenDocument();

      try {
        const response = await this.sendRuntimeMessage(message);
        if (response !== undefined) {
          return response;
        }

        lastError = new Error(`Offscreen document returned no response for ${message.type}`);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }

      if (attempt < OFFSCREEN_MESSAGE_RETRY_COUNT) {
        await this.delay(OFFSCREEN_MESSAGE_RETRY_DELAY_MS);
      }
    }

    throw lastError ?? new Error(`Failed to deliver ${message.type} to offscreen document`);
  }

  private async sendRuntimeMessage(message: ExtensionMessage): Promise<unknown> {
    return Effect.runPromise(
      Effect.callback<unknown, { readonly _tag: 'RuntimeMessageError'; readonly error: Error }>((resume) => {
        globalThis.chrome.runtime.sendMessage(message, (response) => {
          if (globalThis.chrome.runtime.lastError) {
            resume(
              Effect.fail({
                _tag: 'RuntimeMessageError',
                error: new Error(globalThis.chrome.runtime.lastError.message),
              }),
            );
            return;
          }

          resume(Effect.succeed(response));
        });
      }),
    ).catch((failure: unknown) => {
      throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
        ? failure.error
        : failure;
    });
  }

  private async delay(ms: number): Promise<void> {
    await Effect.runPromise(Effect.sleep(ms));
  }

  private async waitForRecorderPageStartResult(tabId: number): Promise<unknown> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < RECORDER_PAGE_START_TIMEOUT_MS) {
      const storage = await globalThis.chrome.storage.local.get(RECORDER_PAGE_START_RESULT_KEY);
      const result = storage[RECORDER_PAGE_START_RESULT_KEY];
      if (
        result &&
        typeof result === 'object' &&
        'tabId' in result &&
        result.tabId === tabId &&
        'success' in result &&
        typeof result.success === 'boolean'
      ) {
        await globalThis.chrome.storage.local.remove(RECORDER_PAGE_START_RESULT_KEY);

        if (result.success) {
          return { success: true };
        }

        await this.cleanupRecorderPageContext();
        return {
          success: false,
          error:
            'error' in result && typeof result.error === 'string'
              ? result.error
              : 'Recorder page failed to start recording',
        };
      }

      await this.delay(OFFSCREEN_MESSAGE_RETRY_DELAY_MS);
    }

    await this.cleanupRecorderPageContext();
    return { success: false, error: `Recorder page did not report start result for tab ${tabId}` };
  }

  private async cleanupRecorderPageContext(): Promise<void> {
    const storage = await globalThis.chrome.storage.local.get([
      ACTIVE_RECORDING_PAGE_TAB_ID_KEY,
      ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY,
    ]);
    const recorderPageTabId =
      typeof storage[ACTIVE_RECORDING_PAGE_TAB_ID_KEY] === 'number'
        ? storage[ACTIVE_RECORDING_PAGE_TAB_ID_KEY]
        : undefined;
    const recorderPageWindowId =
      typeof storage[ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY] === 'number'
        ? storage[ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY]
        : undefined;

    if (recorderPageTabId !== undefined) {
      try {
        await globalThis.chrome.tabs.remove(recorderPageTabId);
      } catch (error) {
        // Best-effort cleanup: the recorder tab may already be closed.
        void Effect.runPromise(
          Effect.logWarning('[po-browse] Could not close the recorder tab', {
            tabId: recorderPageTabId,
            error: String(error),
          }),
        );
      }
    } else if (recorderPageWindowId !== undefined) {
      try {
        await globalThis.chrome.windows.remove(recorderPageWindowId);
      } catch (error) {
        // Best-effort cleanup: the recorder window may already be closed.
        void Effect.runPromise(
          Effect.logWarning('[po-browse] Could not close the recorder window', {
            windowId: recorderPageWindowId,
            error: String(error),
          }),
        );
      }
    }

    await globalThis.chrome.storage.local.remove([
      ACTIVE_RECORDING_PAGE_TAB_ID_KEY,
      ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY,
    ]);
  }
}

export const messageRouter = new MessageRouter();
