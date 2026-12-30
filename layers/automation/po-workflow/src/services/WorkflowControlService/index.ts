/** Run-scoped cooperative lifecycle control for workflow runs. */
import { Effect, Layer } from 'effect';

import { WorkflowRegistryError } from '../../dataTypes/WorkflowRegistryError';
import { WorkflowControl, WorkflowRegistry } from '../workflowLayers';
import {
  type WorkflowPauseRequest,
  WorkflowRegistryService,
  type WorkflowResumeRequest,
  type WorkflowStopRequest,
} from '../WorkflowRegistryService';

export type WorkflowControlAction = 'pause' | 'resume' | 'stop';

export type WorkflowControlRequest = WorkflowPauseRequest | WorkflowResumeRequest | WorkflowStopRequest;

export interface WorkflowControlInput {
  action: WorkflowControlAction;
  expectedRunId: string;
  reason?: string;
  runKey: string;
  workspace?: string;
}

function toControlError(operation: string, cause: unknown): WorkflowRegistryError {
  if (cause instanceof WorkflowRegistryError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new WorkflowRegistryError({
    message,
    code: 'WORKFLOW_CONTROL_REQUEST_FAILED',
    context: { operation },
    cause,
  });
}

export class WorkflowControlService {
  constructor(private readonly registry: WorkflowRegistryService) {}

  async request(input: WorkflowControlInput): Promise<WorkflowControlRequest> {
    if (input.action === 'pause') {
      return await this.requestPause(input.workspace, input.runKey, input.reason, input.expectedRunId);
    }
    if (input.action === 'resume') {
      return await this.requestResume(input.workspace, input.runKey, input.expectedRunId);
    }
    return await this.requestStop(input.workspace, input.runKey, input.reason, input.expectedRunId);
  }

  requestEffect(input: WorkflowControlInput): Effect.Effect<WorkflowControlRequest, WorkflowRegistryError> {
    if (input.action === 'pause') {
      return this.requestPauseEffect(input.workspace, input.runKey, input.reason, input.expectedRunId);
    }
    if (input.action === 'resume') {
      return this.requestResumeEffect(input.workspace, input.runKey, input.expectedRunId);
    }
    return this.requestStopEffect(input.workspace, input.runKey, input.reason, input.expectedRunId);
  }

  async requestPause(
    workspace: string | undefined,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
  ): Promise<WorkflowPauseRequest> {
    return await this.registry.requestPause(workspace, runKey, reason, expectedRunId);
  }

  requestPauseEffect(
    workspace: string | undefined,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
  ): Effect.Effect<WorkflowPauseRequest, WorkflowRegistryError> {
    return Effect.tryPromise({
      try: () => this.requestPause(workspace, runKey, reason, expectedRunId),
      catch: (cause) => toControlError('requestPause', cause),
    });
  }

  async requestResume(
    workspace: string | undefined,
    runKey: string,
    expectedRunId: string,
  ): Promise<WorkflowResumeRequest> {
    return await this.registry.requestResume(workspace, runKey, expectedRunId);
  }

  requestResumeEffect(
    workspace: string | undefined,
    runKey: string,
    expectedRunId: string,
  ): Effect.Effect<WorkflowResumeRequest, WorkflowRegistryError> {
    return Effect.tryPromise({
      try: () => this.requestResume(workspace, runKey, expectedRunId),
      catch: (cause) => toControlError('requestResume', cause),
    });
  }

  async requestStop(
    workspace: string | undefined,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
  ): Promise<WorkflowStopRequest> {
    return await this.registry.requestStop(workspace, runKey, reason, expectedRunId);
  }

  requestStopEffect(
    workspace: string | undefined,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
  ): Effect.Effect<WorkflowStopRequest, WorkflowRegistryError> {
    return Effect.tryPromise({
      try: () => this.requestStop(workspace, runKey, reason, expectedRunId),
      catch: (cause) => toControlError('requestStop', cause),
    });
  }
}

export function WorkflowControlLayer(registry: WorkflowRegistryService): Layer.Layer<WorkflowControl> {
  return Layer.effect(
    WorkflowControl,
    Effect.sync(() => new WorkflowControlService(registry)),
  );
}

export const WorkflowControlLive: Layer.Layer<WorkflowControl, never, WorkflowRegistry> = Layer.effect(
  WorkflowControl,
  Effect.gen(function* () {
    const registry = yield* WorkflowRegistry;
    return new WorkflowControlService(registry);
  }),
);
