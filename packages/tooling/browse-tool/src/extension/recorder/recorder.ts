import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { browseLog } from '../../utils/logger.js';
import type { ExtensionMessage } from '../protocol/messages.js';
import {
  RECORDING_FLUSH_TIMEOUT_MS,
  RECORDING_TIMESLICE_MS,
  type RecordingSession,
  blobToBase64,
  createBoundedRecordingSession,
  formatRecordingError,
  stopStreamTracks,
} from '../utils/recordingStream.js';
import { getLinkToken, joinUrl, linkHeaders } from '../utils/serverLink.js';

const ACTIVE_RECORDING_PAGE_TAB_ID_KEY = 'activeRecordingPageTabId';
const ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY = 'activeRecordingPageWindowId';
const ACTIVE_RECORDING_TAB_ID_KEY = 'activeRecordingTabId';
const RECORDER_PAGE_START_RESULT_KEY = 'activeRecordingPageStartResult';

let activeSession: RecordingSession | undefined;
let startingRecording = false;
let recordingServerUrl: string | undefined;
let recordingBrowserId: string | undefined;
let recordingTabId: number | undefined;
let recorderPageTabId: number | undefined;
let recorderWindowId: number | undefined;

interface RecorderConfig {
  targetTabId: number;
  serverUrl: string;
  browserId: string;
}

interface DesktopCaptureSelection {
  streamId: string;
  canRequestAudioTrack: boolean;
}

function parseRecorderConfig(): RecorderConfig {
  const params = new URLSearchParams(globalThis.location.search);
  const targetTabId = Number.parseInt(params.get('targetTabId') ?? '', 10);
  const serverUrl = params.get('serverUrl') ?? '';
  const browserId = params.get('browserId') ?? '';

  if (!Number.isInteger(targetTabId) || targetTabId <= 0 || !serverUrl || !browserId) {
    throw new Error('Recorder page is missing targetTabId, serverUrl, or browserId');
  }

  return { targetTabId, serverUrl, browserId };
}

async function logRecordingEvent(
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  attributes: Record<string, unknown> = {},
): Promise<void> {
  try {
    if (!recordingServerUrl) {
      return;
    }

    const fetchImpl = await Effect.runPromise(FetchHttpClient.Fetch);
    await fetchImpl(joinUrl(recordingServerUrl, '/extension/browser-log'), {
      method: 'POST',
      headers: linkHeaders(await getLinkToken(), { 'content-type': 'application/json' }),
      body: JSON.stringify({
        level,
        message,
        attributes: {
          'browse_tool.extension.component': 'recorder-page',
          'browse_tool.browser.id': recordingBrowserId,
          'browse_tool.tab.id': recordingTabId,
          'browse_tool.recorder.page_tab_id': recorderPageTabId,
          ...attributes,
        },
      }),
      keepalive: true,
    });
  } catch (error) {
    browseLog.debug('Recorder telemetry delivery failed', formatRecordingError(error));
  }
}

async function uploadRecordingChunk(blob: Blob, mimeType: string, chunkIndex: number): Promise<void> {
  if (!recordingServerUrl || !recordingBrowserId) {
    throw new Error('Recorder page chunk upload is missing serverUrl or browserId');
  }

  const chunkBase64 = await blobToBase64(blob);

  await logRecordingEvent('debug', 'recorder page chunk upload started', {
    'browse_tool.recording.chunk_index': chunkIndex,
    'browse_tool.recording.chunk_size_bytes': blob.size,
    'browse_tool.recording.mime_type': mimeType,
  });

  const fetchImpl = await Effect.runPromise(FetchHttpClient.Fetch);
  const response = await fetchImpl(joinUrl(recordingServerUrl, '/extension/recording/chunk'), {
    method: 'POST',
    headers: linkHeaders(await getLinkToken(), { 'content-type': 'application/json' }),
    body: JSON.stringify({
      browserId: recordingBrowserId,
      chunkBase64,
      mimeType,
      chunkIndex,
    }),
  });

  if (!response.ok) {
    throw new Error(`Chunk upload failed with status ${response.status}`);
  }
}

async function requestDesktopMediaStreamId(): Promise<DesktopCaptureSelection> {
  return Effect.runPromise(
    Effect.callback<DesktopCaptureSelection, { readonly _tag: 'CaptureError'; readonly error: Error }>((resume) => {
      const cancelTimeout = globalThis.setTimeout(() => {
        resume(
          Effect.fail({ _tag: 'CaptureError', error: new Error('Timed out waiting for desktop capture selection') }),
        );
      }, 15_000);

      const callback = (streamId?: string, options?: { canRequestAudioTrack?: boolean }) => {
        globalThis.clearTimeout(cancelTimeout);
        if (!streamId) {
          resume(Effect.fail({ _tag: 'CaptureError', error: new Error('Desktop capture selection was cancelled') }));
          return;
        }

        resume(
          Effect.succeed({
            streamId,
            canRequestAudioTrack: options?.canRequestAudioTrack === true,
          }),
        );
      };

      try {
        globalThis.chrome.desktopCapture.chooseDesktopMedia(['tab', 'audio'], callback);
      } catch (error) {
        globalThis.clearTimeout(cancelTimeout);
        resume(Effect.fail({ _tag: 'CaptureError', error: error instanceof Error ? error : new Error(String(error)) }));
      }
      return Effect.sync(() => {
        globalThis.clearTimeout(cancelTimeout);
      });
    }),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
}

async function persistStartResult(success: boolean, error?: string): Promise<void> {
  if (recordingTabId === undefined) {
    return;
  }

  await globalThis.chrome.storage.local.set({
    [RECORDER_PAGE_START_RESULT_KEY]: {
      tabId: recordingTabId,
      success,
      ...(error ? { error } : {}),
      ...(recorderPageTabId !== undefined ? { recorderTabId: recorderPageTabId } : {}),
      ...(recorderWindowId !== undefined ? { recorderWindowId: recorderWindowId } : {}),
      updatedAt: Date.now(),
    },
    ...(success ? { [ACTIVE_RECORDING_TAB_ID_KEY]: recordingTabId } : {}),
    ...(recorderPageTabId !== undefined ? { [ACTIVE_RECORDING_PAGE_TAB_ID_KEY]: recorderPageTabId } : {}),
    ...(recorderWindowId !== undefined ? { [ACTIVE_RECORDING_PAGE_WINDOW_ID_KEY]: recorderWindowId } : {}),
  });
}

function stopRecording(): Promise<string> {
  const session = activeSession;
  if (!session) {
    return Promise.reject(new Error('No recording in progress'));
  }

  const stats = session.getStats();
  void logRecordingEvent('info', 'recorder page stop requested', {
    'browse_tool.recording.chunk_count': stats.acceptedChunks,
    'browse_tool.recording.state': stats.state,
  });

  return session.stop().finally(() => {
    if (activeSession === session) {
      activeSession = undefined;
    }
  });
}

async function startRecording(config: RecorderConfig): Promise<void> {
  if (startingRecording || activeSession?.isActive()) {
    throw new Error('Recording already in progress');
  }

  startingRecording = true;
  let stream: MediaStream | undefined;
  let session: RecordingSession | undefined;

  try {
    recordingServerUrl = config.serverUrl;
    recordingBrowserId = config.browserId;
    recordingTabId = config.targetTabId;

    const currentTab = await globalThis.chrome.tabs.getCurrent();
    recorderPageTabId = currentTab?.id;
    recorderWindowId = currentTab?.windowId;

    await logRecordingEvent('info', 'recorder page requesting desktop capture stream id', {
      'browse_tool.recording.target_tab_id': config.targetTabId,
    });

    const selection = await requestDesktopMediaStreamId();
    await logRecordingEvent('info', 'recorder page desktop capture stream selected', {
      'browse_tool.recording.can_request_audio_track': selection.canRequestAudioTrack,
    });
    stream = await navigator.mediaDevices.getUserMedia({
      audio: selection.canRequestAudioTrack
        ? ({
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: selection.streamId,
            },
          } as MediaTrackConstraints)
        : false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: selection.streamId,
          minWidth: 1920,
          minHeight: 1080,
        },
      } as MediaTrackConstraints,
    });

    const mediaRecorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    session = createBoundedRecordingSession({
      recorder: mediaRecorder,
      stream,
      mimeType: mediaRecorder.mimeType || 'video/webm',
      uploadChunk: uploadRecordingChunk,
      log: logRecordingEvent,
      flushTimeoutMs: RECORDING_FLUSH_TIMEOUT_MS,
    });
    activeSession = session;

    session.start(RECORDING_TIMESLICE_MS);

    await logRecordingEvent('info', 'recorder page recording started', {
      'browse_tool.recording.mime_type': mediaRecorder.mimeType || 'video/webm',
      'browse_tool.recording.target_tab_id': config.targetTabId,
    });
  } catch (error) {
    if (!session) {
      stopStreamTracks(stream);
    }
    if (!activeSession?.isActive()) {
      activeSession = undefined;
    }
    throw error;
  } finally {
    startingRecording = false;
  }
}

globalThis.chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
  if (message.type !== 'RECORDER_STOP_RECORDING') {
    return false;
  }

  stopRecording()
    .then((data) => sendResponse({ success: true, data }))
    .catch((error) => sendResponse({ success: false, error: formatRecordingError(error) }));
  return true;
});

void (async () => {
  try {
    const config = parseRecorderConfig();
    await startRecording(config);
    await persistStartResult(true);
  } catch (error) {
    const errorMessage = formatRecordingError(error);
    await logRecordingEvent('error', 'recorder page start failed', {
      'error.message': errorMessage,
    });
    await persistStartResult(false, errorMessage);
    setTimeout(() => globalThis.close(), 50);
  }
})();
