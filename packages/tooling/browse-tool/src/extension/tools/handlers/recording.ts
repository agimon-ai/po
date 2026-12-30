import { Effect } from 'effect';
/**
 * Recording Tool Handlers - start/stop tab video recording
 *
 * Uses a dedicated recorder page to capture tab video and stream it
 * back to the browse-tool server.
 */

import type { CallToolResult } from '../../protocol/messages.js';
import type { ToolContext } from './index.js';

const ACTIVE_RECORDING_TAB_ID_KEY = 'activeRecordingTabId';
const ACTIVE_RECORDING_PAGE_TAB_ID_KEY = 'activeRecordingPageTabId';
const ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY = 'activeRecordingPageWindowId';
const RECORDER_PAGE_START_RESULT_KEY = 'activeRecordingPageStartResult';
const RECORDER_PAGE_START_TIMEOUT_MS = 15000;
const RECORDER_PAGE_START_POLL_MS = 100;

export async function getActiveRecordingTabId(): Promise<number | undefined> {
  const result = await globalThis.chrome.storage.local.get(ACTIVE_RECORDING_TAB_ID_KEY);
  return typeof result[ACTIVE_RECORDING_TAB_ID_KEY] === 'number' ? result[ACTIVE_RECORDING_TAB_ID_KEY] : undefined;
}

async function setActiveRecordingTabId(tabId: number): Promise<void> {
  await globalThis.chrome.storage.local.set({ [ACTIVE_RECORDING_TAB_ID_KEY]: tabId });
}

async function clearActiveRecordingTabId(): Promise<void> {
  await globalThis.chrome.storage.local.remove(ACTIVE_RECORDING_TAB_ID_KEY);
}

async function cleanupRecorderPageContext(): Promise<void> {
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
    } catch {
      // Best-effort cleanup only.
    }
  } else if (recorderPageWindowId !== undefined) {
    try {
      await globalThis.chrome.windows.remove(recorderPageWindowId);
    } catch {
      // Best-effort cleanup only.
    }
  }

  await globalThis.chrome.storage.local.remove([ACTIVE_RECORDING_PAGE_TAB_ID_KEY, ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY]);
}

async function startRecorderPageRecording(tabId: number): Promise<{ success: boolean; error?: string }> {
  const storage = await globalThis.chrome.storage.local.get(['serverUrl', 'browserId']);
  const serverUrl = typeof storage.serverUrl === 'string' ? storage.serverUrl : undefined;
  const browserId = typeof storage.browserId === 'string' ? storage.browserId : undefined;
  if (!serverUrl || !browserId) {
    return { success: false, error: 'Recording metadata unavailable for recorder page start' };
  }

  await cleanupRecorderPageContext();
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

  await globalThis.chrome.storage.local.set({
    [ACTIVE_RECORDING_PAGE_TAB_ID_KEY]: recorderWindow?.tabs?.[0]?.id,
    [ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY]: recorderWindow?.id,
  });

  const startedAt = Date.now();
  while (Date.now() - startedAt < RECORDER_PAGE_START_TIMEOUT_MS) {
    const startState = await globalThis.chrome.storage.local.get(RECORDER_PAGE_START_RESULT_KEY);
    const result = startState[RECORDER_PAGE_START_RESULT_KEY];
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

      await cleanupRecorderPageContext();
      return {
        success: false,
        error:
          'error' in result && typeof result.error === 'string'
            ? result.error
            : 'Recorder page failed to start recording',
      };
    }

    await Effect.runPromise(Effect.sleep(RECORDER_PAGE_START_POLL_MS));
  }

  await cleanupRecorderPageContext();
  return { success: false, error: `Recorder page did not report start result for tab ${tabId}` };
}

async function stopRecorderPageRecording(): Promise<unknown> {
  try {
    return await globalThis.chrome.runtime.sendMessage({
      type: 'RECORDER_STOP_RECORDING',
    });
  } catch {
    return globalThis.chrome.runtime.sendMessage({
      type: 'OFFSCREEN_STOP_RECORDING',
    });
  }
}

// Reserve synchronously: storage reports recording only after capture starts.
let startingRecording = false;
let liveInspections = 0;

export async function withLiveInspection<T>(inspect: () => Promise<T>): Promise<T> {
  if (startingRecording) throw new Error('live_browse_recording_active');
  liveInspections++;
  try {
    return await inspect();
  } finally {
    liveInspections--;
  }
}

export async function startRecordingHandler(
  _args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (liveInspections || startingRecording)
    return { content: [{ type: 'text', text: 'Recording startup or Live inspection in progress' }], isError: true };
  startingRecording = true;
  try {
    return await startRecording(tabId);
  } finally {
    startingRecording = false;
  }
}

async function startRecording(tabId?: number): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const activeRecordingTabId = await getActiveRecordingTabId();
  if (activeRecordingTabId !== undefined) {
    if (activeRecordingTabId === tabId) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ started: true, tabId, reused: true }),
          },
        ],
      };
    }

    return {
      content: [{ type: 'text', text: `Recording already in progress on tab ${activeRecordingTabId}` }],
      isError: true,
    };
  }

  try {
    await globalThis.chrome.tabs.update(tabId, { active: true });
    await globalThis.chrome.windows.update((await globalThis.chrome.tabs.get(tabId)).windowId, { focused: true });
    const response = await startRecorderPageRecording(tabId);

    if (!response?.success) {
      const responseSummary =
        response === undefined ? 'no response from runtime' : JSON.stringify(response, (_key, value) => value ?? null);
      return {
        content: [
          {
            type: 'text',
            text: `Failed to start recording: ${response?.error ?? responseSummary}`,
          },
        ],
        isError: true,
      };
    }

    await setActiveRecordingTabId(tabId);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ started: true, tabId }),
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Start recording failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function stopRecordingHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  _tabId?: number,
): Promise<CallToolResult> {
  const activeRecordingTabId = await getActiveRecordingTabId();
  const cleanupUi = args.cleanupUi === true;
  try {
    const rawResponse = await stopRecorderPageRecording();
    const response =
      rawResponse && typeof rawResponse === 'object' ? (rawResponse as Record<string, unknown>) : undefined;

    await clearActiveRecordingTabId();
    if (cleanupUi && response && typeof response === 'object' && 'success' in response && response.success === true) {
      await cleanupRecorderPageContext();
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            stopped: true,
            ...(typeof response?.data === 'string' ? { videoBase64: response.data } : {}),
            ...(typeof response?.error === 'string' ? { stopError: response.error } : {}),
          }),
        },
      ],
    };
  } catch (error) {
    if (activeRecordingTabId === undefined) {
      return {
        content: [{ type: 'text', text: 'No recording in progress' }],
        isError: true,
      };
    }

    await clearActiveRecordingTabId();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            stopped: true,
            stopError: error instanceof Error ? error.message : 'Stop recording failed',
          }),
        },
      ],
    };
  }
}
