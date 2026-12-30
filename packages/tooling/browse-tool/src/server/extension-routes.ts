/**
 * Extension HTTP Routes
 *
 * DESIGN PATTERNS:
 * - Hono router for HTTP routing
 * - RESTful API endpoints for extension communication
 * - Services passed in as a plain dependencies object
 *
 * CODING STANDARDS:
 * - Use Hono for HTTP routing
 * - Keep route handlers thin, delegate to services
 * - Return appropriate HTTP status codes
 *
 * AVOID:
 * - Business logic in route handlers
 * - Missing error handling
 */

import type { Path } from 'effect';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { RecordingAdmissionError } from '../dataTypes/browserServiceErrors.js';
import type { IBrowserService } from '../services/BrowserService.js';
import type {
  HandoffRequest,
  IExtensionSessionRegistry,
  SessionHeartbeatRequest,
  SessionRegistrationRequest,
} from '../services/ExtensionSessionRegistry.js';
import type { ExtensionTaskQueue, ExtensionTaskResult } from '../services/ExtensionTaskQueue.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import {
  type ITelemetryService,
  resolveBrowserTelemetryConfig,
  TelemetryService,
} from '../services/TelemetryService.js';
import { browseLog } from '../utils/logger.js';

interface ExtensionRoutesDeps {
  browserService: Pick<
    IBrowserService,
    'recordBrowserActivity' | 'persistExtensionRecordingArtifact' | 'persistExtensionRecordingChunk'
  >;
  extensionSessionRegistry: Pick<
    IExtensionSessionRegistry,
    'register' | 'heartbeat' | 'requestHandoff' | 'acknowledgeHandoff' | 'listSessions'
  >;
  extensionTaskQueue: Pick<ExtensionTaskQueue, 'getNextTask' | 'submitResult' | 'getConnectionStatus' | 'queueSize'>;
  pageRegistry: Pick<IPageRegistry, 'get'>;
  telemetry?: ITelemetryService;
  paths: Pick<Path.Path, 'dirname' | 'join' | 'resolve'>;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Task request body from extension polling
 */
interface TaskPollResponse {
  task?: {
    id: string;
    tool: string;
    arguments: Record<string, unknown>;
    telemetry?: {
      traceId?: string;
      parentSpanId?: string;
    };
  };
}

/**
 * Result submission body from extension
 */
interface ResultSubmitRequest {
  taskId: string;
  success: boolean;
  result?: {
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  };
  error?: string;
}

interface TabMappedRequest {
  pageId: string;
  tabId: number;
}

interface RecordingArtifactRequest {
  browserId: string;
  videoBase64?: string;
}

interface RecordingChunkRequest {
  browserId: string;
  chunkBase64: string;
  mimeType?: string;
  chunkIndex?: number;
}

interface BrowserLogRequest {
  level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  message: string;
  attributes?: Record<string, unknown>;
}

function emitExtensionRecordingDebug(enabled: boolean, message: string, details?: Record<string, unknown>): void {
  if (!enabled) {
    return;
  }

  const payload = details ? ` ${JSON.stringify(details)}` : '';
  browseLog.debug(`[ExtensionRecordingDebug] ${message}${payload}`);
}

/**
 * Status response
 */
interface StatusResponse {
  connected: boolean;
  lastPollAt?: string;
  lastResultAt?: string;
  pendingTasks: number;
  queueSize: number;
}

/**
 * Create extension routes for Chrome extension communication
 *
 * @param deps - Services, usually a BrowseRuntime
 * @returns Configured Hono router
 */
/**
 * Upload ceilings for recording payloads.
 *
 * These bodies are base64 and are parsed into memory before anything validates
 * them, so without a ceiling a single request can exhaust the daemon's heap.
 * A chunk covers one MediaRecorder timeslice; the session upload covers a whole
 * recording.
 */
const RECORDING_CHUNK_BODY_LIMIT = bodyLimit({
  maxSize: 24 * 1024 * 1024,
  onError: (c) => c.json({ error: 'Recording chunk exceeds the maximum accepted size' }, 413),
});

const RECORDING_BODY_LIMIT = bodyLimit({
  maxSize: 128 * 1024 * 1024,
  onError: (c) => c.json({ error: 'Recording exceeds the maximum accepted size' }, 413),
});

/** Upload ceiling for extension task result payloads (matches queue pending byte budget). */
const EXTENSION_RESULT_BODY_LIMIT = bodyLimit({
  maxSize: 16 * 1024 * 1024,
  onError: (c) => c.json({ success: false, error: 'Task result exceeds the maximum accepted size' }, 413),
});

/** Upload ceiling for extension control, registration, heartbeat, handoff, and log payloads. */
const EXTENSION_CONTROL_BODY_LIMIT = bodyLimit({
  maxSize: 1 * 1024 * 1024,
  onError: (c) => c.json({ success: false, error: 'Request body exceeds the maximum accepted size' }, 413),
});

export function createExtensionRoutes(deps: ExtensionRoutesDeps): Hono {
  const router = new Hono();
  const env = deps.env ?? {};
  const debugExtensionRecordingStdout = env.BROWSE_TOOL_DEBUG_EXTENSION_RECORDING === '1';
  const telemetry: ITelemetryService = deps.telemetry ?? new TelemetryService({ env }, deps.paths);

  router.get('/telemetry-config', async (c) => {
    try {
      const requestOrigin = new URL(c.req.url).origin;
      return c.json(await resolveBrowserTelemetryConfig(env, requestOrigin, undefined, deps.paths));
    } catch (error) {
      return c.json(
        {
          enabled: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * GET /extension/tasks
   * Extension polls for next task to execute
   */
  router.get('/tasks', (c) => {
    try {
      const taskQueue = deps.extensionTaskQueue;
      // Scoped by browser so two polling extensions cannot run each other's work.
      const task = taskQueue.getNextTask(c.req.query('browserId'));

      if (!task) {
        return c.json<TaskPollResponse>({});
      }

      return c.json<TaskPollResponse>({
        task: {
          id: task.id,
          tool: task.tool,
          arguments: task.arguments,
          telemetry: task.telemetry,
        },
      });
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * POST /extension/result
   * Extension submits task execution result
   */
  router.post('/result', EXTENSION_RESULT_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as ResultSubmitRequest;

      if (!body.taskId) {
        return c.json(
          {
            success: false,
            error: 'Missing taskId in request body',
          },
          400,
        );
      }

      const taskQueue = deps.extensionTaskQueue;
      const browserService = deps.browserService;

      const result: ExtensionTaskResult = {
        taskId: body.taskId,
        success: body.success,
        result: body.result,
        error: body.error,
      };

      const task = taskQueue.submitResult(result);

      if (!task) {
        return c.json(
          {
            success: false,
            error: `Task ${body.taskId} not found or already completed`,
          },
          404,
        );
      }

      if (task.browserId) {
        browserService.recordBrowserActivity(task.browserId, task.pageId);
      }

      return c.json({ success: true });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * GET /extension/status
   * Connection health check and status
   */
  router.get('/status', (c) => {
    try {
      const taskQueue = deps.extensionTaskQueue;
      const status = taskQueue.getConnectionStatus();

      const response: StatusResponse = {
        connected: status.connected,
        lastPollAt: status.lastPollAt?.toISOString(),
        lastResultAt: status.lastResultAt?.toISOString(),
        pendingTasks: status.pendingTasks,
        queueSize: taskQueue.queueSize,
      };

      return c.json(response);
    } catch (error) {
      return c.json(
        {
          connected: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * POST /extension/register
   * Extension registers a stealth browser session
   */
  router.post('/register', EXTENSION_CONTROL_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as SessionRegistrationRequest;

      if (!body.browserId) {
        return c.json(
          {
            success: false,
            error: 'Missing browserId in request body',
          },
          400,
        );
      }

      const sessionRegistry = deps.extensionSessionRegistry;

      const session = sessionRegistry.register(body);

      return c.json({
        success: true,
        session: {
          id: session.id,
          browserId: session.browserId,
          controlMode: session.controlMode,
          createdAt: session.createdAt.toISOString(),
        },
      });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * POST /extension/heartbeat
   * Extension sends heartbeat to keep session alive
   */
  router.post('/heartbeat', EXTENSION_CONTROL_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as SessionHeartbeatRequest;

      if (!body.sessionId) {
        return c.json(
          {
            success: false,
            error: 'Missing sessionId in request body',
          },
          400,
        );
      }

      const sessionRegistry = deps.extensionSessionRegistry;

      const session = sessionRegistry.heartbeat(body);

      if (!session) {
        return c.json(
          {
            success: false,
            error: `Session ${body.sessionId} not found`,
          },
          404,
        );
      }

      return c.json({
        success: true,
        session: {
          id: session.id,
          controlMode: session.controlMode,
          handoffRequested: session.handoffRequested,
          lastHeartbeatAt: session.lastHeartbeatAt.toISOString(),
        },
      });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  router.post('/tab-mapped', EXTENSION_CONTROL_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as TabMappedRequest;

      if (!body.pageId || typeof body.tabId !== 'number') {
        return c.json(
          {
            success: false,
            error: 'Missing pageId or tabId in request body',
          },
          400,
        );
      }

      const pageRegistry = deps.pageRegistry;
      const browserService = deps.browserService;
      const pageEntry = pageRegistry.get(body.pageId);

      if (!pageEntry) {
        return c.json(
          {
            success: false,
            error: `Page ${body.pageId} not found`,
          },
          404,
        );
      }

      pageEntry.extensionTabId = body.tabId;
      browserService.recordBrowserActivity(pageEntry.browserId, body.pageId);

      return c.json({ success: true });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  router.post('/recording', RECORDING_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as RecordingArtifactRequest;

      if (!body.browserId) {
        return c.json(
          {
            success: false,
            error: 'Missing browserId in request body',
          },
          400,
        );
      }

      const browserService = deps.browserService;
      const persisted = await browserService.persistExtensionRecordingArtifact(body.browserId, body.videoBase64);
      emitExtensionRecordingDebug(debugExtensionRecordingStdout, 'artifact received', {
        browserId: body.browserId,
        videoBase64Size: body.videoBase64?.length ?? 0,
        persisted,
      });

      if (!persisted) {
        return c.json(
          {
            success: false,
            error: `Browser "${body.browserId}" has no active recording target`,
          },
          404,
        );
      }

      browserService.recordBrowserActivity(body.browserId);
      return c.json({ success: true });
    } catch (error) {
      if (error instanceof RecordingAdmissionError) {
        return c.json(
          {
            success: false,
            error: error.message,
          },
          error.statusCode,
        );
      }
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  router.post('/recording/chunk', RECORDING_CHUNK_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as RecordingChunkRequest;

      if (!body.browserId || !body.chunkBase64) {
        return c.json(
          {
            success: false,
            error: 'Missing browserId or chunkBase64 in request body',
          },
          400,
        );
      }

      const browserService = deps.browserService;
      const persisted = await browserService.persistExtensionRecordingChunk(body.browserId, body.chunkBase64);
      emitExtensionRecordingDebug(debugExtensionRecordingStdout, 'chunk received', {
        browserId: body.browserId,
        chunkIndex: body.chunkIndex,
        mimeType: body.mimeType,
        persisted: !!persisted,
        chunkBase64Size: body.chunkBase64.length,
      });

      if (!persisted) {
        return c.json(
          {
            success: false,
            error: `Browser "${body.browserId}" has no active recording target`,
          },
          404,
        );
      }

      telemetry.log('debug', 'extension recording chunk received', {
        attributes: {
          'browse_tool.extension.recording.chunk_received': true,
          'browse_tool.browser.id': body.browserId,
          'browse_tool.recording.chunk_bytes': persisted.chunkBytes,
          'browse_tool.recording.total_bytes': persisted.totalBytes,
          'browse_tool.recording.chunk_count': persisted.chunkCount,
          ...(typeof body.chunkIndex === 'number' ? { 'browse_tool.recording.chunk_index': body.chunkIndex } : {}),
          ...(typeof body.mimeType === 'string' ? { 'browse_tool.recording.mime_type': body.mimeType } : {}),
        },
      });

      browserService.recordBrowserActivity(body.browserId);
      return c.json({ success: true });
    } catch (error) {
      if (error instanceof RecordingAdmissionError) {
        return c.json(
          {
            success: false,
            error: error.message,
          },
          error.statusCode,
        );
      }
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  router.post('/browser-log', EXTENSION_CONTROL_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as BrowserLogRequest;

      if (!body.message || typeof body.message !== 'string') {
        return c.json(
          {
            success: false,
            error: 'Missing message in request body',
          },
          400,
        );
      }

      telemetry.log(body.level ?? 'info', body.message, {
        attributes: {
          'browse_tool.extension.log_relay': true,
          ...(typeof body.attributes === 'object' && body.attributes !== null ? body.attributes : {}),
        },
      });
      emitExtensionRecordingDebug(debugExtensionRecordingStdout, 'browser log relayed', {
        level: body.level ?? 'info',
        message: body.message,
        attributes: body.attributes,
      });

      return c.json({ success: true });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * POST /extension/handoff
   * Request handoff from spec to AI control
   */
  router.post('/handoff', EXTENSION_CONTROL_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as HandoffRequest;

      if (!body.sessionId) {
        return c.json(
          {
            success: false,
            error: 'Missing sessionId in request body',
          },
          400,
        );
      }

      const sessionRegistry = deps.extensionSessionRegistry;

      const session = sessionRegistry.requestHandoff(body);

      if (!session) {
        return c.json(
          {
            success: false,
            error: `Session ${body.sessionId} not found`,
          },
          404,
        );
      }

      return c.json({
        success: true,
        message: 'Handoff requested. AI will take control when ready.',
        session: {
          id: session.id,
          controlMode: session.controlMode,
          handoffRequested: session.handoffRequested,
        },
      });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * POST /extension/handoff/acknowledge
   * AI acknowledges handoff and takes control
   */
  router.post('/handoff/acknowledge', EXTENSION_CONTROL_BODY_LIMIT, async (c) => {
    try {
      const body = (await c.req.json()) as { sessionId: string };

      if (!body.sessionId) {
        return c.json(
          {
            success: false,
            error: 'Missing sessionId in request body',
          },
          400,
        );
      }

      const sessionRegistry = deps.extensionSessionRegistry;

      const session = sessionRegistry.acknowledgeHandoff(body.sessionId);

      if (!session) {
        return c.json(
          {
            success: false,
            error: `Session ${body.sessionId} not found or no handoff pending`,
          },
          404,
        );
      }

      return c.json({
        success: true,
        message: 'Handoff acknowledged. AI now has control.',
        session: {
          id: session.id,
          controlMode: session.controlMode,
          handoffRequested: session.handoffRequested,
        },
      });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * GET /extension/sessions
   * List all active extension sessions
   */
  router.get('/sessions', (c) => {
    try {
      const sessionRegistry = deps.extensionSessionRegistry;

      const sessions = sessionRegistry.listSessions();

      return c.json({
        sessions: sessions.map((s) => ({
          id: s.id,
          browserId: s.browserId,
          tabId: s.tabId,
          currentUrl: s.currentUrl,
          controlMode: s.controlMode,
          activeSpecPath: s.activeSpecPath,
          handoffRequested: s.handoffRequested,
          createdAt: s.createdAt.toISOString(),
          lastHeartbeatAt: s.lastHeartbeatAt.toISOString(),
        })),
      });
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  return router;
}
