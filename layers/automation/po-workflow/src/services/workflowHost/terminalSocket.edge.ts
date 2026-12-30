import { WorkflowConfigurationError, WorkflowLifecycleError } from '../../dataTypes/workflowErrors';
import type { ServeTerminalOptions, TerminalSocketServer } from '../NativeTerminalService/terminalSocket';
import type { NativeTerminalViewer } from '../NativeTerminalService/types';
import type { NativeTerminalBridge } from '../WorkflowTerminalService/types';

export type {
  ServeTerminalOptions,
  TerminalSocketOp,
  TerminalSocketRequest,
  TerminalSocketResponse,
  TerminalSocketServer,
} from '../NativeTerminalService/terminalSocket';

export { terminalSocketPath } from '../NativeTerminalService/terminalSocket';

/** Socket paths are opaque keys within one host, never filesystem targets. */
type Sockets = Map<string, NativeTerminalViewer>;

function requireSockets(sockets: Sockets | undefined): Sockets {
  if (!sockets) {
    throw new WorkflowConfigurationError({
      message: 'Edge native terminal sockets require an in-memory socket map.',
      code: 'WORKFLOW_TERMINAL_SOCKETS_REQUIRED',
    });
  }
  return sockets;
}

export async function serveNativeTerminal(
  { service, runKey, socketPath }: ServeTerminalOptions,
  sockets?: Sockets,
): Promise<TerminalSocketServer> {
  const map = requireSockets(sockets);
  const viewer = await service.attach(runKey, 120, 40);
  if (map.has(socketPath)) {
    viewer.detach();
    throw new WorkflowLifecycleError({
      message: 'Workflow terminal already served',
      code: 'WORKFLOW_TERMINAL_ALREADY_SERVED',
    });
  }
  map.set(socketPath, viewer);
  return {
    close: async () => {
      if (map.get(socketPath) === viewer) map.delete(socketPath);
      viewer.detach();
    },
  };
}

export function connectNativeTerminal(
  sockets?: Sockets,
  _invocation?: import('../workflowInvocation').WorkflowInvocation,
): NativeTerminalBridge {
  const map = requireSockets(sockets);
  function viewer(path: string): NativeTerminalViewer {
    const result = map.get(path);
    if (!result) {
      throw new WorkflowLifecycleError({
        message: 'Unknown workflow terminal',
        code: 'WORKFLOW_TERMINAL_UNKNOWN',
      });
    }
    return result;
  }
  return {
    async snapshot(path, { lines }) {
      const screen = await viewer(path).snapshot();
      return lines === undefined ? screen : screen.slice(-lines);
    },
    async write(path, data) {
      await viewer(path).write(data);
    },
    async resize(path, columns, rows) {
      await viewer(path).resize(columns, rows);
    },
  };
}
