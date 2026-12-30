import type { HostConfigService } from '@agimon-ai/po-config';
import type { PoWorkflowExecutionPolicyRequest, PoWorkflowRunRef } from '@agimon-ai/po-core/workflow';
import { Clock, Effect, Exit, Fiber, Layer, Ref, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';

import {
  WorkflowAuthorizationError,
  WorkflowConfigurationError,
  WorkflowLifecycleError,
  WorkflowRecoveryError,
  WorkflowRegistryError,
} from '../../../src/dataTypes/workflowErrors';
import {
  WorkflowOutcomeReaderService,
  WorkflowPolicyTableService,
  WorkflowRecoverySettingsRef,
  WorkflowSourcesService,
} from '../../../src/services/workflowLayers';
import { readWorkflowOutcomeEffect, WorkflowOutcomeReaderLayer } from '../../../src/services/workflowOutcome';
import { readCheckEditsEffect, WorkflowRecoverySettingsRefLayer } from '../../../src/services/workflowRecoverySettings';
import {
  createWorkflowPolicyTable,
  createWorkflowServices,
  makeWorkflowServices,
  waitForPolicyEffect,
  WorkflowPolicyTableLayer,
  WorkflowServicesLayer,
} from '../../../src/services/workflowServices';
import type { WorkflowPolicy } from '../../../src/services/workflowServices/type';

const policyRequest = (signal: AbortSignal): PoWorkflowExecutionPolicyRequest => ({
  binding: {
    association: {
      coordinator: 'claims',
      namespace: 'default',
    },
  } as unknown as PoWorkflowExecutionPolicyRequest['binding'],
  ownerSessionId: 'owner',
  launcherSessionId: 'source',
  reason: 'launch',
  signal,
});

const receipt = (runId = 'run-1'): PoWorkflowRunRef => ({
  runId,
  runKey: 'key-1',
  ownerSessionId: 'owner',
  registryWorkspace: '/repo',
});

describe('waitForPolicyEffect (TestClock)', () => {
  it('resolves when policy registers before timeout and cleans up waiters', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const table = createWorkflowPolicyTable();
          const ownWaiters = new Set<{ key: string; resolve: (policy: WorkflowPolicy | undefined) => void }>();
          const signal = yield* Effect.abortSignal;
          const key = JSON.stringify(['source', 'claims']);

          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              waitForPolicyEffect(table.waiters, ownWaiters, key, signal, 60_000),
              Clock.Clock,
              clock,
            ),
          );
          yield* clock.adjust(0);
          expect(table.waiters.size).toBe(1);
          expect(ownWaiters.size).toBe(1);

          const policy: WorkflowPolicy = {
            generation: 'gen-1',
            callback: async () => undefined,
            keys: new Set(),
          };
          for (const waiter of table.waiters) waiter.resolve(policy);
          const result = yield* Fiber.join(fiber);

          expect(result).toBe(policy);
          expect(table.waiters.size).toBe(0);
          expect(ownWaiters.size).toBe(0);
        }),
      ),
    );
  });

  it('times out deterministically under TestClock and cleans up waiters', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const table = createWorkflowPolicyTable();
          const ownWaiters = new Set<{ key: string; resolve: (policy: WorkflowPolicy | undefined) => void }>();
          const signal = yield* Effect.abortSignal;
          const key = JSON.stringify(['source', 'claims']);

          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              waitForPolicyEffect(table.waiters, ownWaiters, key, signal, 60_000),
              Clock.Clock,
              clock,
            ),
          );
          yield* clock.adjust(59_999);
          expect(table.waiters.size).toBe(1);
          expect(ownWaiters.size).toBe(1);

          yield* clock.adjust(1);
          const result = yield* Fiber.join(fiber);

          expect(result).toBeUndefined();
          expect(table.waiters.size).toBe(0);
          expect(ownWaiters.size).toBe(0);
        }),
      ),
    );
  });

  it('cleans up waiters on fiber interruption', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const table = createWorkflowPolicyTable();
          const ownWaiters = new Set<{ key: string; resolve: (policy: WorkflowPolicy | undefined) => void }>();
          const signal = yield* Effect.abortSignal;
          const key = JSON.stringify(['source', 'claims']);

          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              waitForPolicyEffect(table.waiters, ownWaiters, key, signal, 60_000),
              Clock.Clock,
              clock,
            ),
          );
          yield* clock.adjust(0);
          expect(table.waiters.size).toBe(1);

          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);

          expect(Exit.isFailure(exit)).toBe(true);
          expect(table.waiters.size).toBe(0);
          expect(ownWaiters.size).toBe(0);
        }),
      ),
    );
  });

  it('returns undefined on abort and when signal is already aborted', async () => {
    const abort = new AbortController();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const table = createWorkflowPolicyTable();
          const ownWaiters = new Set<{ key: string; resolve: (policy: WorkflowPolicy | undefined) => void }>();
          const key = JSON.stringify(['source', 'claims']);

          const immediate = yield* Effect.provideService(
            waitForPolicyEffect(table.waiters, ownWaiters, key, AbortSignal.abort(), 60_000),
            Clock.Clock,
            clock,
          );
          expect(immediate).toBeUndefined();
          expect(table.waiters.size).toBe(0);

          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              waitForPolicyEffect(table.waiters, ownWaiters, key, abort.signal, 60_000),
              Clock.Clock,
              clock,
            ),
          );
          yield* clock.adjust(0);
          expect(table.waiters.size).toBe(1);
          abort.abort();
          const result = yield* Fiber.join(fiber);

          expect(result).toBeUndefined();
          expect(table.waiters.size).toBe(0);
          expect(ownWaiters.size).toBe(0);
        }),
      ),
    );
  });
});

describe('workflowServices Layers and typed errors', () => {
  it('binds makeWorkflowServices lifecycle to Scope and disposes waiters on close', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const clock = yield* TestClock.make();
          const services = yield* makeWorkflowServices({
            sessions: () => ({ dormant: () => [{ sessionId: 'source' }], revive: async () => 'revived' as const }),
            reviveTimeoutMs: 60_000,
          }).pipe(Effect.provideService(Clock.Clock, clock), Effect.provideService(Scope.Scope, scope));

          const pending = services.beforeExecution(policyRequest(yield* Effect.abortSignal));
          yield* Scope.close(scope, Exit.void);

          yield* Effect.promise(() => expect(pending).rejects.toBeInstanceOf(WorkflowLifecycleError));
          expect(() => services.register({ source: 'after', directory: '/repo' })).toThrow(WorkflowLifecycleError);
        }),
      ),
    );
  });

  it('provides WorkflowSourcesService and WorkflowPolicyTableService via Layer.effect / Layer.sync', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const table = yield* WorkflowPolicyTableService;
          const services = yield* WorkflowSourcesService;
          expect(table.policies.size).toBe(0);
          expect(services.list()).toEqual([]);
        }).pipe(Effect.provide(Layer.mergeAll(WorkflowPolicyTableLayer, WorkflowServicesLayer()))),
      ),
    );
  });

  it('raises typed Data.TaggedError instances for invalid registrations and admission failures', async () => {
    const services = createWorkflowServices();
    try {
      expect(() => services.register({ source: 'bad', directory: 'relative' })).toThrow(WorkflowConfigurationError);
      services.register({ source: 'repo', directory: '/repo' });
      expect(() => services.register({ source: 'repo', directory: '/other' })).toThrow(WorkflowRegistryError);
      expect(() =>
        services.registerPolicy('source', 'claims', async () => undefined, { environmentKeys: ['PO_TOKEN'] }),
      ).toThrow(WorkflowAuthorizationError);
      await expect(services.beforeExecution(policyRequest(new AbortController().signal))).rejects.toBeInstanceOf(
        WorkflowAuthorizationError,
      );
    } finally {
      services.dispose();
    }
  });
});

describe('workflowRecoverySettings and workflowOutcome Layers and typed errors', () => {
  it('returns typed WorkflowConfigurationError from readCheckEditsEffect and exposes WorkflowRecoverySettingsRefLayer', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const unavailable = yield* Effect.flip(readCheckEditsEffect(undefined, '/missing/config.yaml'));
          expect(unavailable).toBeInstanceOf(WorkflowConfigurationError);

          const badSource = {
            path: '/bad/config.yaml',
            read: async () => ({ text: 'workflows:\n  recovery:\n    checkEdits: maybe\n', settings: {} }),
          } as unknown as HostConfigService;
          const invalid = yield* Effect.flip(readCheckEditsEffect(badSource, '/bad/config.yaml'));
          expect(invalid).toBeInstanceOf(WorkflowConfigurationError);

          const ref = yield* WorkflowRecoverySettingsRef;
          const settings = yield* Ref.get(ref);
          expect(settings?.shared).toBe(true);
        }).pipe(Effect.provide(WorkflowRecoverySettingsRefLayer(true))),
      ),
    );
  });

  it('returns typed WorkflowRecoveryError from readWorkflowOutcomeEffect and exposes WorkflowOutcomeReaderLayer', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            readWorkflowOutcomeEffect(
              {
                registries: async () => {
                  throw new Error('registry offline');
                },
              },
              receipt(),
            ),
          );
          expect(error).toBeInstanceOf(WorkflowRecoveryError);
          expect(error.message).toBe('registry offline');

          const reader = yield* WorkflowOutcomeReaderService;
          const outcome = yield* Effect.promise(() => reader.read(receipt()));
          expect(outcome).toEqual({ pending: true });
        }).pipe(Effect.provide(WorkflowOutcomeReaderLayer({ registries: async () => [] }))),
      ),
    );
  });
});
