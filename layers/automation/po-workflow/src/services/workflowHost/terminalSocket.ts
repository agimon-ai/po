/**
 * An RMUX-hosted run, reachable through the existing native-launcher socket.
 *
 * WHY A SOCKET:
 * The run record's `native` discriminator predates RMUX and points callers at
 * this transport. Keeping that contract avoids teaching every cockpit process
 * how to discover the private RMUX server and target.
 *
 * DESIGN PATTERNS:
 * - One line of JSON per request and per answer. A screen is a list of strings
 *   and a keystroke is a string, so nothing here earns a framing format
 * - One viewer per socket server, shared by its clients. RMUX owns screen state,
 *   so requests capture the pane without allocating an emulator
 * - The client connects per request. A unix socket connect costs a fraction of
 *   a millisecond, and a stateless client cannot leak a connection or need
 *   reconnect logic when a host restarts
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 *
 * AVOID:
 * - Putting the socket inside the run directory: a run directory path is
 *   already close to the 104 byte limit macOS puts on a unix socket path
 */

import type { PoHostNetworkService } from '@agimon-ai/po-contract';
import { Effect, Option } from 'effect';

import { WorkflowExecutionError } from '../../dataTypes/workflowErrors';
import type {
  WorkflowNativeTerminal as NativeTerminalService,
  NativeTerminalViewer,
} from '../NativeTerminalService/types';
import { runWorkflowBoundary } from '../workflowInvocation';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { NativeTerminalBridge } from '../WorkflowTerminalService/types';

export { terminalSocketPath } from '../NativeTerminalService/terminalSocket';
const REQUEST_TIMEOUT_MS = 2_000;
/** Geometry a reader gets before it has said how much room it has. */
const DEFAULT_COLUMNS = 120;
const DEFAULT_ROWS = 40;

export type TerminalSocketOp = 'snapshot' | 'write' | 'resize';

export interface TerminalSocketRequest {
  op: TerminalSocketOp;
  data?: string;
  columns?: number;
  rows?: number;
}

export interface TerminalSocketResponse {
  ok: boolean;
  lines?: string[];
  error?: string;
}

export interface ServeTerminalOptions {
  service: NativeTerminalService;
  runKey: string;
  socketPath: string;
  onNotice?: (message: string) => void;
  hostNetwork?: PoHostNetworkService;
}

export interface TerminalSocketServer {
  close(): Promise<void>;
}

/**
 * Serves one hosted run on a unix socket.
 *
 * The viewer is created on the first request rather than at bind time: a run
 * nobody ever opens should cost a socket file and nothing else.
 */
export async function serveNativeTerminal(
  options: ServeTerminalOptions,
  _sockets?: Map<string, NativeTerminalViewer>,
  hostNetwork?: PoHostNetworkService,
): Promise<TerminalSocketServer> {
  const network = options.hostNetwork ?? hostNetwork;
  if (!network?.serveUnixLineSocket) {
    throw new WorkflowExecutionError({
      message: 'Serving native workflow terminals requires an admitted HostNetwork capability.',
      code: 'WORKFLOW_HOST_UNSUPPORTED',
    });
  }
  const notice = options.onNotice ?? ((): void => {});
  let viewer: NativeTerminalViewer | undefined;

  const answer = async (request: TerminalSocketRequest): Promise<TerminalSocketResponse> => {
    if (viewer === undefined) {
      viewer = await options.service.attach(
        options.runKey,
        request.columns ?? DEFAULT_COLUMNS,
        request.rows ?? DEFAULT_ROWS,
      );
    }
    if (request.op === 'write') {
      await viewer.write(request.data ?? '');
      return { ok: true };
    }
    if (request.op === 'resize') {
      await viewer.resize(request.columns ?? DEFAULT_COLUMNS, request.rows ?? DEFAULT_ROWS);
      return { ok: true };
    }
    if (request.columns !== undefined && request.rows !== undefined) {
      await viewer.resize(request.columns, request.rows);
    }
    return { ok: true, lines: await viewer.snapshot() };
  };

  const server = await network.serveUnixLineSocket({
    socketPath: options.socketPath,
    handleLine: async (line) => {
      let response: TerminalSocketResponse;
      try {
        response = await answer(JSON.parse(line) as TerminalSocketRequest);
      } catch (error) {
        response = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      return JSON.stringify(response);
    },
    onError: (error) => notice(`terminal socket for ${options.runKey}: ${error.message}`),
  });

  return {
    close: async () => {
      viewer?.detach();
      viewer = undefined;
      await server.close();
    },
  };
}

/** One request over a fresh connection, or a typed failure naming what went wrong. */
function request(
  socketPath: string,
  body: TerminalSocketRequest,
  invocation: import('../workflowInvocation').WorkflowInvocation,
  hostNetwork?: PoHostNetworkService,
): Promise<TerminalSocketResponse> {
  if (!hostNetwork?.requestUnixLineSocket) {
    return Promise.reject(
      new WorkflowExecutionError({
        message: 'Connecting to native workflow terminals requires an admitted HostNetwork capability.',
        code: 'WORKFLOW_HOST_UNSUPPORTED',
      }),
    );
  }
  const effect = Effect.tryPromise({
    try: (signal) => hostNetwork.requestUnixLineSocket!(socketPath, JSON.stringify(body), signal),
    catch: (error) =>
      new WorkflowExecutionError({
        message: error instanceof Error ? error.message : String(error),
        code: 'WORKFLOW_TERMINAL_SOCKET_ERROR',
        cause: error,
      }),
  }).pipe(
    Effect.flatMap((line) =>
      Effect.try({
        try: () => JSON.parse(line) as TerminalSocketResponse,
        catch: (error) =>
          new WorkflowExecutionError({
            message: error instanceof Error ? error.message : String(error),
            code: 'WORKFLOW_TERMINAL_PROTOCOL_ERROR',
            cause: error,
          }),
      }),
    ),
    Effect.timeoutOption(REQUEST_TIMEOUT_MS),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new WorkflowExecutionError({
              message: `The run's terminal did not answer within ${REQUEST_TIMEOUT_MS}ms.`,
              code: 'WORKFLOW_TERMINAL_TIMEOUT',
            }),
          ),
        onSome: Effect.succeed,
      }),
    ),
  );
  return runWorkflowBoundary(invocation, 'host.terminal_request', effect);
}

/**
 * The reader's half: a bridge over one run's socket, shaped for the terminal
 * facade so a natively hosted run reads like any other launcher.
 */
export function connectNativeTerminal(
  _sockets?: Map<string, NativeTerminalViewer>,
  invocation = createUnmountedWorkflowInvocation(),
  hostNetwork?: PoHostNetworkService,
): NativeTerminalBridge {
  return {
    async snapshot(socketPath, options) {
      const response = await request(socketPath, { op: 'snapshot' }, invocation, hostNetwork);
      if (!response.ok) {
        throw new WorkflowExecutionError({
          message: response.error ?? 'The run refused to answer.',
          code: 'WORKFLOW_TERMINAL_REQUEST_FAILED',
        });
      }
      const lines = response.lines ?? [];
      return options.lines === undefined ? lines : lines.slice(-options.lines);
    },
    async write(socketPath, data) {
      const response = await request(socketPath, { op: 'write', data }, invocation, hostNetwork);
      if (!response.ok) {
        throw new WorkflowExecutionError({
          message: response.error ?? 'The run refused the keystrokes.',
          code: 'WORKFLOW_TERMINAL_REQUEST_FAILED',
        });
      }
    },
    async resize(socketPath, columns, rows) {
      const response = await request(socketPath, { op: 'resize', columns, rows }, invocation, hostNetwork);
      if (!response.ok) {
        throw new WorkflowExecutionError({
          message: response.error ?? 'The run refused the resize.',
          code: 'WORKFLOW_TERMINAL_REQUEST_FAILED',
        });
      }
    },
  };
}
