import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Layer } from 'effect';

import { WorkflowExecutionError } from '../../dataTypes/workflowErrors';
import type { NativeTerminalViewer } from '../NativeTerminalService/types';
import { WorkflowHostPort } from '../workflowLayers';
import { PO_WORKFLOW_HOST_CONTRACT } from './contract';
import { NativeTerminalService } from './nativeTerminal.edge';
import { connectNativeTerminal, serveNativeTerminal } from './terminalSocket.edge';
import type { WorkflowHost, WorkflowHostOptions } from './type';

function unsupported(): never {
  throw new WorkflowExecutionError({
    message: 'This host does not support native workflow processes, locks, or exclusive file publication.',
    code: 'WORKFLOW_HOST_UNSUPPORTED',
  });
}

export { PO_WORKFLOW_HOST_CONTRACT, PO_WORKFLOW_HOST_SERVICE, PO_WORKFLOW_SESSION_HOST_CONTRACT } from './contract';

export function WorkflowHostPortLayer(host: WorkflowHost): Layer.Layer<WorkflowHostPort> {
  return Layer.succeed(WorkflowHostPort, host);
}

export function readBoundWorkflowHost(
  scope: Pick<PoServerScopeService, 'resolve'> | undefined,
): WorkflowHost | undefined {
  return scope?.resolve(PO_WORKFLOW_HOST_CONTRACT);
}

export function readWorkflowPackageVersion(): string {
  return unsupported();
}

/** Durable operations belong to the admitted host. Native operations still fail closed. */
export function createWorkflowHost(options: WorkflowHostOptions): WorkflowHost {
  const durable = options.durable;
  const terminal = options.pty ? new NativeTerminalService(options) : undefined;
  const sockets = new Map<string, NativeTerminalViewer>();
  return Object.freeze<WorkflowHost>({
    durable,
    stepExecutor: options.stepExecutor,
    launchPane: options.launchPane,
    processId: 1,
    executablePath: '',
    platform: 'edge',
    isElectron: false,
    shellPath: '',
    writeStdout: unsupported,
    writeStderr: unsupported,
    onSignal: unsupported,
    createTerminal: (dependencies) =>
      terminal
        ? dependencies === undefined
          ? terminal
          : new NativeTerminalService(options, dependencies)
        : unsupported(),
    serveTerminal: (request) =>
      terminal ? serveNativeTerminal({ ...request, service: terminal }, sockets) : unsupported(),
    connectTerminal: () => (terminal ? connectNativeTerminal(sockets) : unsupported()),
    createPrompt: unsupported,
    importJobTools: () => {
      throw new WorkflowExecutionError({
        message: 'Workflow jobTools require a native Node module host.',
        code: 'WORKFLOW_JOB_TOOLS_UNSUPPORTED',
      });
    },
    openArtifact: durable ? (path) => durable.openArtifact(path) : unsupported,
    writeExclusive: durable ? (path, content) => durable.writeExclusive(path, content) : unsupported,
    publishExclusive: durable ? (source, destination) => durable.publishExclusive(source, destination) : unsupported,
    acquireRecoveryLock: durable ? (path, lockOptions) => durable.acquireRecoveryLock(path, lockOptions) : unsupported,
    setMode: unsupported,
    spawn: unsupported,
    signal: unsupported,
    inspectProcesses: unsupported,
    readTerminalState: unsupported,
    restoreTerminalState: unsupported,
  });
}
