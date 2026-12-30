/**
 * Offscreen Document - WebSocket Server Host
 *
 * This offscreen document hosts the WebSocket server that
 * the browse-tool MCP server connects to as a client.
 * Offscreen documents persist beyond service worker lifecycle.
 */

import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';

import type { ExtensionMessage, ToolRequest, ToolResponse } from '../protocol/messages.js';
import {
  RECORDING_TIMESLICE_MS,
  type RecordingSession,
  blobToBase64,
  createBoundedRecordingSession,
  formatRecordingError,
  stopStreamTracks,
} from '../utils/recordingStream.js';
import { joinUrl, linkHeaders } from '../utils/serverLink.js';

const DEFAULT_PORT = 9222;

const connectedClients: Set<WebSocket> = new Set();

// ── Tab Recording State ─────────────────────────────────────────

let activeSession: RecordingSession | undefined;
let startingRecording = false;
let recordingServerUrl: string | undefined;
let recordingToken: string | undefined;
let recordingBrowserId: string | undefined;
let recordingTabId: number | undefined;
let recordingMediaSource: 'tab' | 'desktop' | 'displayMedia' = 'tab';
let recordingIncludeAudio = true;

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
      headers: linkHeaders(recordingToken, { 'content-type': 'application/json' }),
      body: JSON.stringify({
        level,
        message,
        attributes: {
          'browse_tool.extension.component': 'offscreen-recording',
          'browse_tool.browser.id': recordingBrowserId,
          'browse_tool.tab.id': recordingTabId,
          ...attributes,
        },
      }),
      keepalive: true,
    });
  } catch (error) {
    // Telemetry must never block recording.
    void Effect.runPromise(
      Effect.logDebug('[Offscreen] Telemetry delivery failed', {
        error: formatRecordingError(error),
      }),
    );
  }
}

async function uploadRecordingChunk(blob: Blob, mimeType: string, chunkIndex: number): Promise<void> {
  if (!recordingServerUrl || !recordingBrowserId) {
    throw new Error('Extension recording chunk upload is missing serverUrl or browserId');
  }

  const chunkBase64 = await blobToBase64(blob);

  await logRecordingEvent('debug', 'offscreen recording chunk upload started', {
    'browse_tool.recording.chunk_count': chunkIndex + 1,
    'browse_tool.recording.chunk_index': chunkIndex,
    'browse_tool.recording.chunk_size_bytes': blob.size,
    'browse_tool.recording.mime_type': mimeType,
  });

  const fetchImpl = await Effect.runPromise(FetchHttpClient.Fetch);
  const response = await fetchImpl(joinUrl(recordingServerUrl, '/extension/recording/chunk'), {
    method: 'POST',
    headers: linkHeaders(recordingToken, { 'content-type': 'application/json' }),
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

  await logRecordingEvent('debug', 'offscreen recording chunk uploaded', {
    'browse_tool.recording.chunk_count': chunkIndex + 1,
    'browse_tool.recording.chunk_index': chunkIndex,
    'browse_tool.recording.chunk_size_bytes': blob.size,
    'browse_tool.recording.mime_type': mimeType,
  });
}

async function startRecording(
  streamId: string,
  mediaSource: 'tab' | 'desktop' | 'displayMedia',
  includeAudio: boolean,
): Promise<void> {
  if (startingRecording || activeSession?.isActive()) {
    throw new Error('Recording already in progress');
  }

  startingRecording = true;
  let stream: MediaStream | undefined;
  let session: RecordingSession | undefined;

  try {
    try {
      await navigator.storage.persist();
    } catch (error) {
      void logRecordingEvent('warn', 'Storage persistence unavailable', { error: formatRecordingError(error) });
    }

    await logRecordingEvent('info', 'offscreen requesting media stream', {
      'browse_tool.recording.media_source': mediaSource,
      'browse_tool.recording.audio_requested': includeAudio,
      'browse_tool.recording.stream_id_present': streamId.length > 0,
    });

    try {
      if (mediaSource === 'displayMedia') {
        stream = await navigator.mediaDevices.getDisplayMedia({
          audio: includeAudio
            ? ({
                suppressLocalAudioPlayback: false,
              } as MediaTrackConstraints)
            : false,
          video: {
            displaySurface: 'browser',
          } as MediaTrackConstraints,
          preferCurrentTab: true,
          selfBrowserSurface: 'include',
          surfaceSwitching: 'exclude',
          systemAudio: includeAudio ? 'include' : 'exclude',
          monitorTypeSurfaces: 'exclude',
        } as DisplayMediaStreamOptions & {
          preferCurrentTab?: boolean;
          selfBrowserSurface?: 'include' | 'exclude';
          surfaceSwitching?: 'include' | 'exclude';
          systemAudio?: 'include' | 'exclude';
          monitorTypeSurfaces?: 'include' | 'exclude';
        });
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: includeAudio
            ? ({
                mandatory: {
                  chromeMediaSource: mediaSource,
                  chromeMediaSourceId: streamId,
                },
              } as MediaTrackConstraints)
            : false,
          video: {
            mandatory: {
              chromeMediaSource: mediaSource,
              chromeMediaSourceId: streamId,
              minWidth: 1920,
              minHeight: 1080,
            },
          } as MediaTrackConstraints,
        });
      }
    } catch (error) {
      await logRecordingEvent('error', 'offscreen getUserMedia failed', {
        'error.message': formatRecordingError(error),
        'browse_tool.recording.media_source': mediaSource,
        'browse_tool.recording.audio_requested': includeAudio,
      });
      throw error;
    }

    await logRecordingEvent('debug', 'offscreen recording stream acquired', {
      'browse_tool.recording.audio_track_count': stream.getAudioTracks().length,
      'browse_tool.recording.video_track_count': stream.getVideoTracks().length,
      'browse_tool.recording.media_source': mediaSource,
      'browse_tool.recording.audio_requested': includeAudio,
    });
    await logRecordingEvent('info', 'offscreen recording started', {
      'browse_tool.recording.stream_id_present': streamId.length > 0,
    });

    const mediaRecorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    await logRecordingEvent('debug', 'offscreen media recorder created', {
      'browse_tool.recording.mime_type': mediaRecorder.mimeType || 'video/webm',
      'browse_tool.recording.state': mediaRecorder.state,
    });

    session = createBoundedRecordingSession({
      recorder: mediaRecorder,
      stream,
      mimeType: mediaRecorder.mimeType || 'video/webm',
      uploadChunk: uploadRecordingChunk,
      log: logRecordingEvent,
    });
    activeSession = session;

    await logRecordingEvent('debug', 'offscreen media recorder start requested', {
      'browse_tool.recording.timeslice_ms': RECORDING_TIMESLICE_MS,
      'browse_tool.recording.mime_type': mediaRecorder.mimeType || 'video/webm',
    });
    session.start(RECORDING_TIMESLICE_MS);
    await logRecordingEvent('debug', 'offscreen media recorder start completed', {
      'browse_tool.recording.state': mediaRecorder.state,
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

function stopRecording(): Promise<string> {
  const session = activeSession;
  if (!session) {
    void logRecordingEvent('warn', 'offscreen stop requested without active recorder or buffered data');
    return Promise.reject(new Error('No recording in progress'));
  }

  return session.stop().finally(() => {
    if (activeSession === session) {
      activeSession = undefined;
    }
  });
}

class WebSocketServer {
  private port: number;

  constructor(port: number = DEFAULT_PORT) {
    this.port = port;
  }

  async start(): Promise<void> {
    void Effect.runPromise(Effect.logInfo(`[Offscreen] Starting WebSocket server on port ${this.port}`));

    // Note: In a Chrome extension offscreen document, we can't run a real WebSocket server.
    // Instead, we'll use chrome.runtime messaging to communicate with the background script,
    // which can use Native Messaging or other mechanisms.
    // For now, we'll simulate the server behavior and relay messages.

    this.setupMessageListener();
    this.notifyBackgroundConnected();
  }

  private setupMessageListener(): void {
    chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
      if (message.type === 'TOOL_REQUEST') {
        this.handleToolRequest(message.request)
          .then((response) => {
            sendResponse({ success: true, response });
          })
          .catch((error) => {
            sendResponse({ success: false, error: error.message });
          });
        return true;
      }

      if (message.type === 'OFFSCREEN_START_RECORDING') {
        recordingServerUrl = message.serverUrl;
        recordingToken = message.token;
        recordingBrowserId = message.browserId;
        recordingTabId = message.tabId;
        recordingMediaSource = message.mediaSource ?? 'tab';
        recordingIncludeAudio = message.includeAudio !== false;
        startRecording(message.streamId ?? '', recordingMediaSource, recordingIncludeAudio)
          .then(() => sendResponse({ success: true }))
          .catch((error) => sendResponse({ success: false, error: formatRecordingError(error) }));
        return true;
      }

      if (message.type === 'OFFSCREEN_STOP_RECORDING') {
        stopRecording()
          .then((data) => sendResponse({ success: true, data }))
          .catch((error) => sendResponse({ success: false, error: formatRecordingError(error) }));
        return true;
      }

      return false;
    });
  }

  private async handleToolRequest(request: ToolRequest): Promise<ToolResponse> {
    // Forward the request to the background script for execution
    return Effect.runPromise(
      Effect.callback<ToolResponse, { readonly _tag: 'ToolRequestError'; readonly error: Error }>((resume) => {
        chrome.runtime.sendMessage({ type: 'EXECUTE_TOOL', request }, (response) => {
          if (chrome.runtime.lastError) {
            resume(Effect.fail({ _tag: 'ToolRequestError', error: new Error(chrome.runtime.lastError.message) }));
          } else if (response.error) {
            resume(Effect.fail({ _tag: 'ToolRequestError', error: new Error(response.error) }));
          } else {
            resume(Effect.succeed(response.result));
          }
        });
      }),
    ).catch((failure: unknown) => {
      throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
        ? failure.error
        : failure;
    });
  }

  private notifyBackgroundConnected(): void {
    void chrome.runtime.sendMessage({
      type: 'WEBSOCKET_STATUS',
      connected: true,
      clientCount: connectedClients.size,
    });
  }

  stop(): void {
    void Effect.runPromise(Effect.logInfo('[Offscreen] Stopping WebSocket server'));
    connectedClients.clear();
    void chrome.runtime.sendMessage({
      type: 'WEBSOCKET_STATUS',
      connected: false,
      clientCount: 0,
    });
  }
}

// Initialize the WebSocket server
const wsServer = new WebSocketServer(DEFAULT_PORT);
wsServer.start().catch((error: unknown) => {
  void Effect.runPromise(
    Effect.logError('[Offscreen] Failed to start WebSocket server', {
      error: formatRecordingError(error),
    }),
  );
});

// Keep the offscreen document alive
setInterval(() => {
  void Effect.runPromise(Effect.logDebug('[Offscreen] Keepalive ping'));
}, 20000);
