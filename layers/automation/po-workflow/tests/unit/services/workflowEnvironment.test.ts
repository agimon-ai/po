import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowEnvironmentError } from '../../../src/dataTypes/WorkflowEnvironmentError';
import {
  WorkflowEnvironmentBindingSchema,
  WorkflowRunRecordSchema,
  type WorkflowEnvironmentBinding,
} from '../../../src/schemas/workflowEngine';
import {
  assertWorkflowEnvironment,
  captureWorkflowEnvironment,
  resolveBoundWorkflowEnvironment,
  sameEnvironmentBinding,
} from '../../../src/services/workflowRuntime';
import type { WorkflowEnvironmentPort } from '../../../src/services/workflowRuntime/type';
import { createEdgeLifecycle } from '../../../src/services/workflowTracker/edgeLifecycle';

function createFakeEnvironmentPort(initial: {
  environmentId: string;
  generation: number;
  variables?: Record<string, string>;
}) {
  let currentBinding: WorkflowEnvironmentBinding = {
    environmentId: initial.environmentId,
    generation: initial.generation,
  };
  let currentVars: Record<string, string> = { ...initial.variables };
  let available = true;
  let bound = true;
  const listeners = new Set<() => void>();

  const port: WorkflowEnvironmentPort = {
    isAvailable: () => available,
    current: async () => {
      if (!bound) {
        throw new WorkflowEnvironmentError({
          code: 'WORKFLOW_ENVIRONMENT_UNAVAILABLE',
          message: 'Session environment is unavailable.',
        });
      }
      return { ...currentBinding };
    },
    variables: async () => {
      if (!bound) {
        throw new WorkflowEnvironmentError({
          code: 'WORKFLOW_ENVIRONMENT_UNAVAILABLE',
          message: 'Session environment is unavailable.',
        });
      }
      return { ...currentVars };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    port,
    switchTo(environmentId: string, generation: number, variables: Record<string, string> = {}, notify = true) {
      currentBinding = { environmentId, generation };
      currentVars = { ...variables };
      if (notify) {
        for (const listener of listeners) listener();
      }
    },
    unmount(notify = true) {
      bound = false;
      if (notify) {
        for (const listener of listeners) listener();
      }
    },
    setAvailable(value: boolean) {
      available = value;
    },
    listenerCount: () => listeners.size,
  };
}

describe('workflowRuntime/environment', () => {
  it('captures nonsecret binding and overlays variables without mutating baseEnvironment', async () => {
    const baseEnvironment = Object.freeze({ HOST_KEY: 'host', SHARED: 'base' });
    const fake = createFakeEnvironmentPort({
      environmentId: 'env-a',
      generation: 1,
      variables: { SHARED: 'env-a', APP_MODE: 'dev' },
    });

    const captured = await captureWorkflowEnvironment({ baseEnvironment, environment: fake.port });

    expect(captured.binding).toEqual({ environmentId: 'env-a', generation: 1 });
    expect(captured.environment).toEqual({ HOST_KEY: 'host', SHARED: 'env-a', APP_MODE: 'dev' });
    expect(baseEnvironment).toEqual({ HOST_KEY: 'host', SHARED: 'base' });
  });

  it('rejects split reads when the environment switches during admission variable resolution', async () => {
    const baseEnvironment = Object.freeze({ HOST_KEY: 'host' });
    const fake = createFakeEnvironmentPort({
      environmentId: 'env-a',
      generation: 1,
      variables: { APP_MODE: 'dev' },
    });
    const originalVariables = fake.port.variables;
    const racingPort: WorkflowEnvironmentPort = {
      ...fake.port,
      variables: async () => {
        const vars = await originalVariables();
        fake.switchTo('env-b', 2, { APP_MODE: 'prod' }, false);
        return vars;
      },
    };

    await expect(captureWorkflowEnvironment({ baseEnvironment, environment: racingPort })).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
    });
  });

  it('detects A -> B -> A using both environmentId and monotonic generation', async () => {
    const fake = createFakeEnvironmentPort({ environmentId: 'env-a', generation: 1 });
    const bindingA1: WorkflowEnvironmentBinding = { environmentId: 'env-a', generation: 1 };

    // A -> B
    fake.switchTo('env-b', 2, {}, false);
    // B -> A (same environmentId, higher generation)
    fake.switchTo('env-a', 3, {}, false);

    expect(sameEnvironmentBinding(bindingA1, { environmentId: 'env-a', generation: 3 })).toBe(false);
    await expect(assertWorkflowEnvironment({ environment: fake.port }, bindingA1)).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
      expected: { environmentId: 'env-a', generation: 1 },
      actual: { environmentId: 'env-a', generation: 3 },
    });
  });

  it('catches missed notifications via authoritative current() check', async () => {
    const fake = createFakeEnvironmentPort({ environmentId: 'env-a', generation: 1 });
    const bindingA: WorkflowEnvironmentBinding = { environmentId: 'env-a', generation: 1 };

    // Switch silently without notifying subscribers.
    fake.switchTo('env-b', 2, {}, false);

    await expect(assertWorkflowEnvironment({ environment: fake.port }, bindingA)).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
    });
  });

  it('fails closed when a previously bound environment service becomes unavailable', async () => {
    const fake = createFakeEnvironmentPort({ environmentId: 'env-a', generation: 1 });
    const bindingA: WorkflowEnvironmentBinding = { environmentId: 'env-a', generation: 1 };

    fake.unmount(false);
    await expect(assertWorkflowEnvironment({ environment: fake.port }, bindingA)).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_UNAVAILABLE',
    });

    fake.setAvailable(false);
    await expect(assertWorkflowEnvironment({ environment: fake.port }, bindingA)).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_UNAVAILABLE',
    });
  });

  it('refuses legacy resumable session runs without a verifiable binding', async () => {
    const fake = createFakeEnvironmentPort({ environmentId: 'env-a', generation: 1 });
    await expect(
      assertWorkflowEnvironment({ environment: fake.port }, undefined, { requireBinding: true }),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_BINDING_REQUIRED',
    });
  });

  it('leaves host/workspace non-session workflows unchanged when environment port is absent', async () => {
    const baseEnvironment = Object.freeze({ HOST_KEY: 'host' });
    const captured = await captureWorkflowEnvironment({ baseEnvironment });
    expect(captured.binding).toBeUndefined();
    expect(captured.environment).toBe(baseEnvironment);
    await expect(assertWorkflowEnvironment({}, undefined, { requireBinding: true })).resolves.toBeUndefined();
  });

  it('revalidates binding before and after resolving variables for an existing run', async () => {
    const baseEnvironment = Object.freeze({ HOST_KEY: 'host' });
    const fake = createFakeEnvironmentPort({
      environmentId: 'env-a',
      generation: 1,
      variables: { MODE: 'dev' },
    });
    const resolved = await resolveBoundWorkflowEnvironment(
      { baseEnvironment, environment: fake.port },
      { environmentId: 'env-a', generation: 1 },
    );
    expect(resolved).toEqual({ HOST_KEY: 'host', MODE: 'dev' });
  });

  it('parses optional nonsecret environmentBinding on WorkflowRunRecordSchema', () => {
    expect(S.decodeUnknownSync(WorkflowEnvironmentBindingSchema)({ environmentId: 'env-a', generation: 2 })).toEqual({
      environmentId: 'env-a',
      generation: 2,
    });
    const baseRecord = {
      displayName: 'demo',
      dryRun: false,
      runKey: 'demo-run',
      stage: 'running' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
      workflowPath: 'demo.yaml',
      workspace: 'default',
    };
    expect(S.decodeUnknownSync(WorkflowRunRecordSchema)(baseRecord).environmentBinding).toBeUndefined();
    expect(
      S.decodeUnknownSync(WorkflowRunRecordSchema)({
        ...baseRecord,
        environmentBinding: { environmentId: 'env-a', generation: 2 },
      }).environmentBinding,
    ).toEqual({ environmentId: 'env-a', generation: 2 });
  });
});

describe('workflowTracker/edgeLifecycle environment fencing', () => {
  const makeGraph = () => ({
    kind: 'workflow',
    id: 'wf-1',
    nodes: [{ kind: 'then', steps: [{ kind: 'step', id: 'step-1' }] }],
  });

  function setupEdge(envPort: WorkflowEnvironmentPort) {
    const lifecycle = createEdgeLifecycle();
    const controller = new AbortController();
    const onDispose = vi.fn();
    const members = {
      createStep: lifecycle.createStep,
      createWorkflow: lifecycle.createWorkflow,
      agent: vi.fn(async () => ({ ok: true })),
      resume: vi.fn(async () => ({ ok: true })),
    };
    const binding = lifecycle.bind(
      members,
      {
        sessionId: 'sess-1',
        signal: controller.signal,
        onDispose,
      } as never,
      controller.signal,
      envPort,
    );
    return { binding, members, controller };
  }

  it('halts edge steps and agent/resume calls after A -> B -> A even without notification', async () => {
    const fake = createFakeEnvironmentPort({ environmentId: 'env-a', generation: 1 });
    const { binding, members } = setupEdge(fake.port);

    await binding.start({ runId: 'run-1', graph: makeGraph(), inputData: {} });
    // Silent A -> B -> A (missed notification).
    fake.switchTo('env-b', 2, {}, false);
    fake.switchTo('env-a', 3, {}, false);

    await expect(binding.step({ runId: 'run-1', stepId: 'step-1', inputData: {} })).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
    });
    await expect(binding.agent({ prompt: 'hi' })).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
    });
    await expect(binding.resume('rec-1')).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
    });
    expect(members.agent).not.toHaveBeenCalled();
    expect(members.resume).not.toHaveBeenCalled();
  });

  it('cancels active edge run when switch notification arrives and allows a new run under B', async () => {
    const fake = createFakeEnvironmentPort({ environmentId: 'env-a', generation: 1 });
    const first = setupEdge(fake.port);

    await first.binding.start({ runId: 'run-a', graph: makeGraph(), inputData: {} });
    fake.switchTo('env-b', 2, {}, true);
    // Allow async subscription check to settle.
    await Promise.resolve();
    await Promise.resolve();

    await expect(first.binding.step({ runId: 'run-a', stepId: 'step-1', inputData: {} })).rejects.toMatchObject({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
    });

    // A fresh binding/run launched after switching to B binds cleanly to B.
    const second = setupEdge(fake.port);
    await second.binding.start({ runId: 'run-b', graph: makeGraph(), inputData: {} });
    await expect(second.binding.agent({ prompt: 'under-b' })).resolves.toEqual({ ok: true });
  });
});
