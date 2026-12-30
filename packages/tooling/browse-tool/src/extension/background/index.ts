/**
 * Background Service Worker - Main Entry Point
 *
 * Initializes the extension and manages WebSocket connection
 * for browse-tool server communication.
 *
 * Uses WebSocket for real-time communication with fallback to HTTP polling.
 */

import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { extensionTelemetryClient } from '../services/ExtensionTelemetryClient.js';
import { tabRegistry } from '../services/TabRegistry.js';
import { taskPollerService } from '../services/TaskPollerService.js';
import { forgetConsoleMonitor, forgetNetworkCapture } from '../tools/handlers/state.js';
import { forgetDebuggerSession } from '../utils/debuggerSession.js';
import { getLinkToken, joinUrl, linkHeaders, readFragmentToken, setLinkToken } from '../utils/serverLink.js';
import { messageRouter } from './message-router.js';

void Effect.runPromise(Effect.logInfo('[Background] Playwright MCP Extension starting...'));

// Default server URL for auto-connect
const DEFAULT_SERVER_URL = 'http://localhost:3200';
const BOOTSTRAP_CONNECT_FLAG = 'playwright_mcp_connect';
const BOOTSTRAP_SERVER_URL_PARAM = 'playwright_mcp_server';
const BOOTSTRAP_BROWSER_ID_PARAM = 'playwright_mcp_browser_id';
const BOOTSTRAP_NAVIGATE_URL_PARAM = 'playwright_mcp_navigate';
const ACTIVE_RECORDING_TAB_ID_KEY = 'activeRecordingTabId';
const START_RECORDING_COMMAND = 'start-recording-tab';

async function relayExtensionLog(
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
  message: string,
  attributes: Record<string, unknown> = {},
): Promise<void> {
  try {
    const storage = await chrome.storage.local.get(['serverUrl', 'browserId']);
    const serverUrl = typeof storage.serverUrl === 'string' ? storage.serverUrl : undefined;
    if (!serverUrl) {
      return;
    }

    const fetchImpl = await Effect.runPromise(FetchHttpClient.Fetch);
    await fetchImpl(joinUrl(serverUrl, '/extension/browser-log'), {
      method: 'POST',
      headers: linkHeaders(await getLinkToken(), { 'content-type': 'application/json' }),
      body: JSON.stringify({
        level,
        message,
        attributes: {
          'browse_tool.extension.component': 'background-recording-finalizer',
          'browse_tool.browser.id': typeof storage.browserId === 'string' ? storage.browserId : undefined,
          ...attributes,
        },
      }),
      keepalive: true,
    });
  } catch {
    // Telemetry must never break extension behavior.
  }
}

async function finalizeRecordingForTab(tabId: number): Promise<void> {
  try {
    const storage = await chrome.storage.local.get([ACTIVE_RECORDING_TAB_ID_KEY, 'serverUrl', 'browserId']);
    await relayExtensionLog('info', 'background finalize recording triggered', {
      'browse_tool.tab.id': tabId,
    });

    const activeRecordingTabId =
      typeof storage[ACTIVE_RECORDING_TAB_ID_KEY] === 'number' ? storage[ACTIVE_RECORDING_TAB_ID_KEY] : undefined;

    if (activeRecordingTabId !== tabId) {
      await relayExtensionLog('debug', 'background finalize skipped due to tab mismatch', {
        'browse_tool.tab.id': tabId,
        'browse_tool.recording.active_tab_id': activeRecordingTabId,
      });
      return;
    }

    const response = await chrome.runtime.sendMessage({ type: 'STOP_RECORDING' }).catch((error: unknown) => ({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    await chrome.storage.local.remove(ACTIVE_RECORDING_TAB_ID_KEY);

    const serverUrl = typeof storage.serverUrl === 'string' ? storage.serverUrl : DEFAULT_SERVER_URL;
    const browserId = typeof storage.browserId === 'string' ? storage.browserId : undefined;

    if (!browserId) {
      return;
    }

    const fetchImpl = await Effect.runPromise(FetchHttpClient.Fetch);
    await fetchImpl(joinUrl(serverUrl, '/extension/recording'), {
      method: 'POST',
      headers: linkHeaders(await getLinkToken(), { 'content-type': 'application/json' }),
      body: JSON.stringify({
        browserId,
        ...(typeof response?.data === 'string' && response.data.length > 0 ? { videoBase64: response.data } : {}),
      }),
      keepalive: true,
    });
    await relayExtensionLog('info', 'background finalize requested recording artifact persistence', {
      'browse_tool.browser.id': browserId,
      'browse_tool.tab.id': tabId,
      'browse_tool.recording.stop_success': response?.success === true,
      ...(typeof response?.error === 'string' ? { 'browse_tool.recording.stop_error': response.error } : {}),
      ...(typeof response?.data === 'string'
        ? { 'browse_tool.recording.final_base64_size': response.data.length }
        : {}),
    });
  } catch (error) {
    await relayExtensionLog('error', 'background finalize recording failed', {
      'browse_tool.tab.id': tabId,
      'error.message': error instanceof Error ? error.message : String(error),
    });
    await Effect.runPromise(Effect.logError('[Background] Failed to finalize recording on tab removal:', error));
  }
}

async function startRecordingForActiveTab(trigger: 'command'): Promise<void> {
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab?.id) {
      throw new Error('No active tab available for recording');
    }

    await relayExtensionLog('info', 'background start recording command target resolved', {
      'browse_tool.recording.trigger': trigger,
      'browse_tool.tab.id': activeTab.id,
      ...(typeof activeTab.url === 'string' ? { 'browse_tool.tab.url': activeTab.url } : {}),
    });

    const activeRecordingState = await chrome.storage.local.get(ACTIVE_RECORDING_TAB_ID_KEY);
    const activeRecordingTabId =
      typeof activeRecordingState[ACTIVE_RECORDING_TAB_ID_KEY] === 'number'
        ? activeRecordingState[ACTIVE_RECORDING_TAB_ID_KEY]
        : undefined;

    if (activeRecordingTabId === activeTab.id) {
      await relayExtensionLog('debug', 'background start recording reused existing active tab', {
        'browse_tool.recording.trigger': trigger,
        'browse_tool.tab.id': activeTab.id,
      });
      return;
    }

    if (activeRecordingTabId !== undefined) {
      throw new Error(`Recording already in progress on tab ${activeRecordingTabId}`);
    }

    await relayExtensionLog('info', 'background start recording requesting recorder page startup', {
      'browse_tool.recording.trigger': trigger,
      'browse_tool.tab.id': activeTab.id,
    });
    const response = await chrome.runtime.sendMessage({
      type: 'REQUEST_START_RECORDING',
      tabId: activeTab.id,
    });
    await relayExtensionLog('info', 'background start recording recorder page response received', {
      'browse_tool.recording.trigger': trigger,
      'browse_tool.tab.id': activeTab.id,
      'browse_tool.recording.start_success': response?.success === true,
    });

    if (!response?.success) {
      throw new Error(response?.error ?? 'Failed to start recording');
    }

    await chrome.storage.local.set({ [ACTIVE_RECORDING_TAB_ID_KEY]: activeTab.id });
    await relayExtensionLog('info', 'background start recording succeeded', {
      'browse_tool.recording.trigger': trigger,
      'browse_tool.tab.id': activeTab.id,
    });
  } catch (error) {
    await relayExtensionLog('error', 'background start recording failed', {
      'browse_tool.recording.trigger': trigger,
      'error.message': error instanceof Error ? error.message : String(error),
    });
    await Effect.runPromise(Effect.logError('[Background] Failed to start recording from command:', error));
  }
}

interface BootstrapConfig {
  serverUrl?: string;
  browserId?: string;
  navigateUrl?: string;
  /** Per-launch link token, read from the URL fragment. */
  token?: string;
}

/**
 * Whether a bootstrap URL may point the extension at this server.
 *
 * Bootstrap parameters are read off open tabs, so any page the user visits can
 * supply them. This extension holds `<all_urls>`, `debugger` and `cookies`
 * permissions, so pointing it at an attacker's server would hand over the
 * browser. The daemon always runs on loopback, so nothing else is legitimate.
 */
function isLocalServerUrl(rawServerUrl: string): boolean {
  try {
    const { protocol, hostname } = new URL(rawServerUrl);
    if (protocol !== 'http:' && protocol !== 'https:') {
      return false;
    }

    const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
  } catch {
    return false;
  }
}

function parseBootstrapConfig(rawUrl: string): BootstrapConfig | null {
  try {
    const url = new URL(rawUrl);
    const params = url.searchParams;

    if (params.get(BOOTSTRAP_CONNECT_FLAG) !== '1') {
      return null;
    }

    const serverUrl = params.get(BOOTSTRAP_SERVER_URL_PARAM) ?? undefined;
    const browserId = params.get(BOOTSTRAP_BROWSER_ID_PARAM) ?? undefined;

    if (!serverUrl || !browserId) {
      return null;
    }

    if (!isLocalServerUrl(serverUrl)) {
      void Effect.runPromise(
        Effect.logWarning(`[Bootstrap] Refusing to connect to non-local server "${JSON.stringify(serverUrl)}"`),
      );
      return null;
    }

    return {
      serverUrl,
      browserId,
      navigateUrl: params.get(BOOTSTRAP_NAVIGATE_URL_PARAM) ?? undefined,
      token: readFragmentToken(rawUrl),
    };
  } catch {
    return null;
  }
}

async function getBootstrapConfigFromTabs(): Promise<BootstrapConfig | null> {
  const tabs = await chrome.tabs.query({});

  for (const tab of tabs) {
    if (!tab.url) {
      continue;
    }

    const config = parseBootstrapConfig(tab.url);
    if (!config) {
      continue;
    }

    if (config.navigateUrl) {
      await chrome.tabs.update(tab.id, { url: config.navigateUrl });
    }

    return config;
  }

  return null;
}

async function connectFromBootstrapConfig(config: BootstrapConfig): Promise<void> {
  if (!config.serverUrl || !config.browserId) {
    return;
  }

  if (!isValidUrl(config.serverUrl)) {
    throw new Error(`Invalid server URL: ${JSON.stringify(config.serverUrl)}`);
  }

  await chrome.storage.local.set({
    ...(config.serverUrl ? { serverUrl: config.serverUrl } : {}),
    ...(config.browserId ? { browserId: config.browserId } : {}),
  });
  await setLinkToken(config.token);

  await taskPollerService.startWithWebSocket(config.serverUrl, config.browserId);
}

async function connectFromTabUrl(tabId: number, url: string): Promise<void> {
  const config = parseBootstrapConfig(url);
  if (!config) {
    return;
  }

  try {
    if (config.navigateUrl) {
      await chrome.tabs.update(tabId, { url: config.navigateUrl });
    }

    await connectFromBootstrapConfig(config);
    void Effect.runPromise(Effect.logInfo('[Background] Auto-connecting to server via bootstrap URL'));
  } catch (error) {
    await Effect.runPromise(
      Effect.logError('[Background] Bootstrap WebSocket connection failed, retry via HTTP polling:', error),
    );
    await taskPollerService.start(config.serverUrl, config.browserId);
  }
}

function isValidUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value) {
    return false;
  }

  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

// Ensure offscreen document is created on startup (for legacy support)
messageRouter
  .ensureOffscreenDocument()
  .then(() => void Effect.runPromise(Effect.logInfo('[Background] Offscreen document ready')))
  .catch(
    (error: unknown) =>
      void Effect.runPromise(Effect.logError('[Background] Failed to create offscreen document:', error)),
  );

// Auto-connect to MCP server on startup using WebSocket
async function autoConnect(): Promise<void> {
  try {
    const bootstrapConfig = await getBootstrapConfigFromTabs();
    const savedValues = await chrome.storage.local.get(['serverUrl', 'browserId']);
    const serverUrl = bootstrapConfig?.serverUrl || savedValues.serverUrl || DEFAULT_SERVER_URL;
    const browserId = bootstrapConfig?.browserId || savedValues.browserId;

    if (!isValidUrl(serverUrl)) {
      throw new Error(`Invalid server URL: ${JSON.stringify(serverUrl)}`);
    }

    if (bootstrapConfig) {
      await connectFromBootstrapConfig(bootstrapConfig);
      void Effect.runPromise(Effect.logInfo('[Background] Bootstrap WebSocket connection established'));
      return;
    }

    void Effect.runPromise(
      Effect.logInfo(`[Background] Auto-connecting to server via WebSocket: ${JSON.stringify(serverUrl)}`),
    );
    await taskPollerService.startWithWebSocket(serverUrl, typeof browserId === 'string' ? browserId : undefined);
    void Effect.runPromise(Effect.logInfo('[Background] WebSocket connection established'));
  } catch (error) {
    await Effect.runPromise(
      Effect.logError('[Background] WebSocket connection failed, falling back to HTTP polling:', error),
    );
    // Fallback to HTTP polling if WebSocket fails
    try {
      const result = await chrome.storage.local.get('serverUrl');
      const serverUrl = result.serverUrl || DEFAULT_SERVER_URL;
      if (!isValidUrl(serverUrl)) throw new Error('Invalid saved server URL');
      await taskPollerService.start(serverUrl);
      void Effect.runPromise(Effect.logInfo('[Background] HTTP polling started'));
    } catch (pollError) {
      await Effect.runPromise(Effect.logError('[Background] HTTP polling also failed:', pollError));
    }
  }
}

// A restarted service worker picks up the page-to-tab map it had before suspension.
void tabRegistry.restore().catch((error: unknown) => {
  // Missing or unreadable mirror: pages get remapped as the server sends them.
  void Effect.runPromise(
    Effect.logDebug('[Background] Tab registry restore failed', {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
});

// Start auto-connect after a short delay to ensure service worker is ready
setTimeout(autoConnect, 500);

chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    forgetConsoleMonitor(_tabId);
  }
  if (!changeInfo.url || changeInfo.url === '') {
    return;
  }
  const config = parseBootstrapConfig(changeInfo.url);
  if (config) {
    void connectFromTabUrl(_tabId, changeInfo.url);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetConsoleMonitor(tabId);
  void finalizeRecordingForTab(tabId);
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) {
    forgetDebuggerSession(source.tabId);
    void forgetNetworkCapture(source.tabId);
  }
});

chrome.commands.onCommand.addListener((command) => {
  void relayExtensionLog('info', 'background command received', {
    'browse_tool.command.name': command,
  });
  if (command === START_RECORDING_COMMAND) {
    void startRecordingForActiveTab('command');
  }
});

// Keep the service worker alive
void chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepalive') {
    void Effect.runPromise(Effect.logDebug('[Background] Keepalive alarm'));
  }
});

// Listen for connection messages from popup
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'BROWSER_TELEMETRY_EVENT') {
    void extensionTelemetryClient.log(message.level || 'info', message.message || 'browser telemetry event', {
      attributes:
        typeof message.attributes === 'object' && message.attributes !== null ? message.attributes : undefined,
      context: typeof message.context === 'object' && message.context !== null ? message.context : undefined,
    });
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'CONNECT_TO_SERVER') {
    const serverUrl = message.serverUrl || 'http://localhost:3200';
    const browserId = message.browserId;
    void Effect.runPromise(
      Effect.logInfo(`[Background] Connecting to server via WebSocket: ${JSON.stringify(serverUrl)}`),
    );

    // Use WebSocket connection with HTTP polling fallback
    taskPollerService
      .startWithWebSocket(serverUrl, browserId)
      .then(() => {
        sendResponse({ success: true, message: 'Connected via WebSocket' });
      })
      .catch((error: unknown) => {
        void Effect.runPromise(
          Effect.logWarning('[Background] WebSocket failed, falling back to HTTP polling', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        void taskPollerService.start(serverUrl);
        sendResponse({ success: true, message: 'Connected via HTTP polling' });
      });
    return true;
  }

  if (message.type === 'DISCONNECT_FROM_SERVER') {
    void Effect.runPromise(Effect.logInfo('[Background] Disconnecting from server'));
    taskPollerService.stop();
    sendResponse({ success: true, message: 'Disconnected' });
    return true;
  }

  if (message.type === 'GET_CONNECTION_STATUS') {
    const state = taskPollerService.getState();
    sendResponse({
      connected: state.connected,
      status: state.status,
      serverUrl: state.serverUrl,
      taskCount: state.taskCount,
      lastError: state.lastError,
      useWebSocket: state.useWebSocket,
    });
    return true;
  }

  return false;
});

void Effect.runPromise(Effect.logInfo('[Background] Playwright MCP Extension started'));
