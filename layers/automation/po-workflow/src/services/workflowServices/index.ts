import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import {
  PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT,
  type PoWorkflowConfig,
  type PoWorkflowRunState,
  type PoWorkflowDefinitionSource,
} from '@agimon-ai/po-core/workflow';
import { Clock, Deferred, Effect, Exit, Layer, Option, type Scope } from 'effect';

import {
  WorkflowAuthorizationError,
  WorkflowConfigurationError,
  WorkflowLifecycleError,
  WorkflowRegistryError,
} from '../../dataTypes/workflowErrors';
import { isAbsolute, resolve } from '../workflowHost/path';
import type { WorkflowDurableHost } from '../workflowHost/type';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { WorkflowPolicyTableService, WorkflowSourcesService } from '../workflowLayers';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { LauncherSessions, WorkflowPolicy, WorkflowPolicyTable, WorkflowServices } from './type';

/** How long admission waits for a revived launcher's coordinator to register again. */
const LAUNCHER_REVIVE_TIMEOUT_MS = 60_000;

/** Only the host can wake a dormant launcher. Workspace mounts resolve the current host binding. */
export const WORKFLOW_LAUNCHER_SESSIONS = defineServiceContract<LauncherSessions>()('po/workflow-launcher-sessions', {
  scope: 'host',
  description: 'Wake dormant launcher sessions so workflow settlement and recovery coordination can complete.',
});

export const createWorkflowPolicyTable = (): WorkflowPolicyTable => ({ policies: new Map(), waiters: new Set() });

/** Only the workspace publishes sources. Session consumers follow this binding. */
export const provideWorkflowSources = (
  services: WorkflowServices,
  scope: Pick<PoServerScopeService, 'provide'>,
): Promise<() => Promise<void>> => scope.provide(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT, services);

export interface WorkflowServicesOptions {
  sessions?: () => LauncherSessions | undefined;
  reviveTimeoutMs?: number;
  policyTable?: WorkflowPolicyTable;
  durableHost?: Pick<WorkflowDurableHost, 'policyTable' | 'reviveLauncher'>;
  /** Optional Effect Clock override for deterministic timer control in tests. */
  clock?: Clock.Clock;
  /** Optional host/session invocation boundary; defaults to unmounted compatibility invocation. */
  invocation?: WorkflowInvocation;
}

interface WorkflowPolicyWaiter {
  key: string;
  resolve: (policy: WorkflowPolicy | undefined) => void;
}

/**
 * Waits for `key` to register in `policyWaiters`, or resolves `undefined` on timeout,
 * abort, interruption, or disposal. Listener and waiter cleanup runs on every exit path.
 */
export const waitForPolicyEffect = (
  policyWaiters: WorkflowPolicyTable['waiters'],
  ownWaiters: Set<WorkflowPolicyWaiter>,
  key: string,
  signal: AbortSignal,
  reviveTimeoutMs: number,
  deferred: Deferred.Deferred<WorkflowPolicy | undefined> = Deferred.makeUnsafe<WorkflowPolicy | undefined>(),
): Effect.Effect<WorkflowPolicy | undefined> =>
  Effect.suspend(() => {
    if (signal.aborted) return Effect.undefined;
    const waiter: WorkflowPolicyWaiter = {
      key,
      resolve: (policy) => {
        Deferred.doneUnsafe(deferred, Exit.succeed(policy));
      },
    };
    const cancel = () => waiter.resolve(undefined);
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        signal.addEventListener('abort', cancel, { once: true });
        policyWaiters.add(waiter);
        ownWaiters.add(waiter);
      }),
      () => Deferred.await(deferred).pipe(Effect.timeoutOption(reviveTimeoutMs), Effect.map(Option.getOrUndefined)),
      () =>
        Effect.sync(() => {
          signal.removeEventListener('abort', cancel);
          policyWaiters.delete(waiter);
          ownWaiters.delete(waiter);
        }),
    );
  });

/** Workspace-owned views. Authorization is attached by the owning runtime, never by a sibling lookup. */
export function createWorkflowServices(options: WorkflowServicesOptions = {}): WorkflowServices {
  const reviveTimeoutMs = options.reviveTimeoutMs ?? LAUNCHER_REVIVE_TIMEOUT_MS;
  const clock = options.clock;
  const invocation = options.invocation ?? createUnmountedWorkflowInvocation();
  let disposed = false;
  const durable = options.durableHost;
  const { policies, waiters: policyWaiters } =
    durable?.policyTable ?? options.policyTable ?? createWorkflowPolicyTable();
  /** Generations registered through this copy, withdrawn when it disposes. */
  const ownPolicies = new Map<string, string>();
  /** Admissions of this copy waiting for a revived launcher; disposal releases them. */
  const ownWaiters = new Set<WorkflowPolicyWaiter>();
  /** Waits for `key` to register, or settles undefined on timeout, abort, disposal or `cancel`. */
  const waitForPolicy = (key: string, signal: AbortSignal) => {
    const deferred = Deferred.makeUnsafe<WorkflowPolicy | undefined>();
    const waiter: WorkflowPolicyWaiter = {
      key,
      resolve: (policy) => {
        Deferred.doneUnsafe(deferred, Exit.succeed(policy));
      },
    };
    const cancel = () => waiter.resolve(undefined);
    if (signal.aborted) {
      return { registered: Promise.resolve(undefined), cancel };
    }
    const cleanup = () => {
      signal.removeEventListener('abort', cancel);
      policyWaiters.delete(waiter);
      ownWaiters.delete(waiter);
    };
    signal.addEventListener('abort', cancel, { once: true });
    policyWaiters.add(waiter);
    ownWaiters.add(waiter);
    const waitEffect = Deferred.await(deferred).pipe(
      Effect.timeoutOption(reviveTimeoutMs),
      Effect.map(Option.getOrUndefined),
      Effect.ensuring(Effect.sync(cleanup)),
    );
    const provided = clock ? Effect.provideService(waitEffect, Clock.Clock, clock) : waitEffect;
    return {
      registered: runWorkflowBoundary(invocation, 'wait_for_policy', provided, { signal }).catch(() => undefined),
      cancel,
    };
  };
  /**
   * A launcher that went dormant (a Po restart, an idle release) holds its coordinator with it. Reopen it
   * without a prompt, as the restart sweep does for owners, and wait for its coordinator to register again.
   */
  const reviveLauncher = async (
    launcher: string,
    key: string,
    signal: AbortSignal,
  ): Promise<WorkflowPolicy | undefined> => {
    const host = durable === undefined ? options.sessions?.() : undefined;
    const revive =
      durable?.reviveLauncher?.bind(durable) ??
      (host?.dormant().some((entry) => entry.sessionId === launcher)
        ? (id: string) => host.revive(id, { automatic: true })
        : undefined);
    if (!revive) return undefined;
    signal.throwIfAborted();
    const { registered, cancel } = waitForPolicy(key, signal);
    // The boot can itself recover work. Do not wait for it to finish once the coordinator is available.
    void Promise.resolve()
      .then(() => revive(launcher))
      .then((outcome) => {
        if (outcome === 'paused' || outcome === 'not_found') cancel();
      }, cancel);
    return (await registered) ?? policies.get(key);
  };
  const owners = new Map<string, { generation: string; value: Parameters<WorkflowServices['registerOwner']>[1] }>();
  const sources = new Map<string, { generation: string; value: PoWorkflowDefinitionSource }>();
  const sourceListeners = new Set<(sources: readonly PoWorkflowDefinitionSource[]) => void>();
  const runs = new Map<
    string,
    { owner: string; launcher?: string; state: PoWorkflowRunState; config?: PoWorkflowConfig }
  >();
  const listeners = new Set<{ session: string; runId: string; listener: (state: PoWorkflowRunState) => void }>();
  const list = (): readonly PoWorkflowDefinitionSource[] =>
    disposed ? [] : [...sources.values()].map(({ value }) => ({ ...value }));
  const emitSources = (): void => {
    for (const listener of sourceListeners) listener(list());
  };
  const read = (session: string, id: string) => {
    const run = disposed ? undefined : runs.get(id);
    return run !== undefined && (run.owner === session || run.launcher === session) ? run : undefined;
  };
  return {
    registerPolicy(session, coordinator, callback, options) {
      if (disposed || !session || !coordinator) {
        throw new WorkflowLifecycleError({
          message: 'Workflow policy registration is unavailable.',
          code: 'WORKFLOW_POLICY_REGISTRATION_UNAVAILABLE',
          context: { session, coordinator, disposed },
        });
      }
      const key = JSON.stringify([session, coordinator]);
      // A remounted session runtime registers before the one it replaces disposes. The newest registration wins;
      // the stale handle's dispose is fenced by generation. One runtime refuses its own duplicates.
      const keys = new Set(options.environmentKeys);
      for (const name of keys) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^(PO_|WORKFLOW_)/.test(name)) {
          throw new WorkflowAuthorizationError({
            message: 'Protected workflow policy environment key.',
            code: 'WORKFLOW_PROTECTED_ENV_KEY',
            context: { session, coordinator, key: name },
          });
        }
      }
      const generation = crypto.randomUUID();
      const policy = { generation, callback, keys, settle: options.settle };
      policies.set(key, policy);
      ownPolicies.set(key, generation);
      for (const waiter of policyWaiters) if (waiter.key === key) waiter.resolve(policy);
      return {
        dispose() {
          if (policies.get(key)?.generation === generation) policies.delete(key);
          if (ownPolicies.get(key) === generation) ownPolicies.delete(key);
        },
      };
    },
    async beforeExecution(request) {
      const key = JSON.stringify([request.launcherSessionId, request.binding.association.coordinator]);
      let policy = policies.get(key);
      if (!disposed && !policy) policy = await reviveLauncher(request.launcherSessionId, key, request.signal);
      if (disposed) {
        throw new WorkflowLifecycleError({
          message: 'Workflow policy coordinator is unavailable for its source session: these services were replaced.',
          code: 'WORKFLOW_SERVICES_REPLACED',
          context: {
            launcherSessionId: request.launcherSessionId,
            coordinator: request.binding.association.coordinator,
          },
        });
      }
      if (!policy) {
        const launcherPrefix = JSON.stringify([request.launcherSessionId]).slice(0, -1);
        const known = [...policies.keys()].filter((entry) => entry.startsWith(launcherPrefix)).length;
        throw new WorkflowAuthorizationError({
          message: `Workflow policy coordinator is unavailable for its source session (${String(known)} coordinator(s) registered for the launcher, ${String(policies.size)} in total).`,
          code: 'WORKFLOW_POLICY_COORDINATOR_UNAVAILABLE',
          context: {
            launcherSessionId: request.launcherSessionId,
            coordinator: request.binding.association.coordinator,
            known,
            total: policies.size,
          },
        });
      }
      request.signal.throwIfAborted();
      const result = await policy.callback({
        ...structuredClone({ ...request, signal: undefined }),
        signal: request.signal,
      });
      request.signal.throwIfAborted();
      if (policies.get(key)?.generation !== policy.generation) {
        throw new WorkflowLifecycleError({
          message: 'Workflow policy registration changed during admission.',
          code: 'WORKFLOW_POLICY_CHANGED',
          context: {
            launcherSessionId: request.launcherSessionId,
            coordinator: request.binding.association.coordinator,
          },
        });
      }
      for (const [name, value] of Object.entries(result?.environment ?? {})) {
        if (!policy.keys.has(name) || typeof value !== 'string') {
          throw new WorkflowAuthorizationError({
            message: 'Workflow policy returned an unregistered environment key.',
            code: 'WORKFLOW_UNREGISTERED_ENV_KEY',
            context: {
              launcherSessionId: request.launcherSessionId,
              coordinator: request.binding.association.coordinator,
              key: name,
            },
          });
        }
      }
      return result === undefined ? undefined : structuredClone(result);
    },
    async settle(request) {
      const key = JSON.stringify([request.launcherSessionId, request.binding.association.coordinator]);
      const policy = policies.get(key);
      if (disposed || !policy) return 'unavailable';
      if (!policy.settle) return 'unsupported';
      request.signal.throwIfAborted();
      await policy.settle({ ...structuredClone({ ...request, signal: undefined }), signal: request.signal });
      // A coordinator replaced mid-call may not have recorded it, so the newer one is asked again.
      return policies.get(key)?.generation === policy.generation ? 'delivered' : 'unavailable';
    },
    registerOwner(session, owner) {
      // A reloaded session runtime takes over from the one it replaces, as with policies.
      if (disposed) {
        throw new WorkflowLifecycleError({
          message: 'Workflow services are disposed.',
          code: 'WORKFLOW_SERVICES_DISPOSED',
          context: { session },
        });
      }
      const generation = crypto.randomUUID();
      owners.set(session, { generation, value: owner });
      return {
        dispose() {
          if (owners.get(session)?.generation === generation) owners.delete(session);
        },
      };
    },
    owner: (session) => (disposed ? undefined : owners.get(session)?.value),
    register(value) {
      if (disposed) {
        throw new WorkflowLifecycleError({
          message: 'Workflow services are disposed.',
          code: 'WORKFLOW_SERVICES_DISPOSED',
          context: { source: value.source },
        });
      }
      if (!value.source || !isAbsolute(value.directory)) {
        throw new WorkflowConfigurationError({
          message: 'A workflow source requires a name and absolute directory.',
          code: 'WORKFLOW_SOURCE_INVALID',
          context: { source: value.source, directory: value.directory },
        });
      }
      if (sources.has(value.source)) {
        throw new WorkflowRegistryError({
          message: `Workflow source already registered: ${value.source}`,
          code: 'WORKFLOW_SOURCE_ALREADY_REGISTERED',
          context: { source: value.source },
        });
      }
      const generation = crypto.randomUUID();
      sources.set(value.source, { generation, value: { source: value.source, directory: resolve(value.directory) } });
      emitSources();
      return {
        source: value.source,
        generation,
        dispose() {
          if (sources.get(value.source)?.generation !== generation) return;
          sources.delete(value.source);
          emitSources();
        },
      };
    },
    list,
    subscribe(listener) {
      if (disposed) return () => {};
      sourceListeners.add(listener);
      listener(list());
      return () => {
        sourceListeners.delete(listener);
      };
    },
    forSession(session) {
      return {
        async readConfig(id) {
          const value = read(session, id)?.config;
          return value === undefined ? undefined : structuredClone(value);
        },
        async readState(id) {
          const value = read(session, id)?.state;
          return value === undefined ? undefined : structuredClone(value);
        },
        subscribe(runId, listener) {
          if (disposed) return () => {};
          const entry = { session, runId, listener };
          listeners.add(entry);
          const state = read(session, runId)?.state;
          if (state !== undefined) listener(structuredClone(state));
          return () => {
            listeners.delete(entry);
          };
        },
      };
    },
    update(owner, state, launcher, config) {
      if (disposed || state.run.ownerSessionId !== owner) return;
      const previous = runs.get(state.run.runId);
      if (previous !== undefined && previous.owner !== owner) return;
      runs.set(state.run.runId, {
        owner,
        launcher,
        state: structuredClone(config !== undefined && previous !== undefined ? previous.state : state),
        config: config === undefined ? previous?.config : structuredClone(config),
      });
      for (const entry of listeners)
        if (entry.runId === state.run.runId && read(entry.session, entry.runId) !== undefined)
          entry.listener(structuredClone(runs.get(state.run.runId)!.state));
    },
    withdraw(owner) {
      // A replaced runtime leaving must not take its successor's runs and listeners with it.
      if (owners.has(owner)) return;
      for (const [id, run] of runs) if (run.owner === owner) runs.delete(id);
      for (const entry of listeners) if (entry.session === owner) listeners.delete(entry);
    },
    dispose() {
      disposed = true;
      for (const waiter of ownWaiters) waiter.resolve(undefined);
      runs.clear();
      // Only this copy's registrations leave; sessions still on another copy keep theirs.
      for (const [key, generation] of ownPolicies)
        if (policies.get(key)?.generation === generation) policies.delete(key);
      ownPolicies.clear();
      owners.clear();
      sources.clear();
      listeners.clear();
      sourceListeners.clear();
    },
  };
}

/** Scoped Effect constructor for `WorkflowServices`; disposes registrations and waiters on scope close. */
export const makeWorkflowServices = (
  options: WorkflowServicesOptions = {},
): Effect.Effect<WorkflowServices, never, Scope.Scope> =>
  Effect.gen(function* () {
    const ambientClock = options.clock ?? (yield* Clock.clockWith(Effect.succeed));
    const services = createWorkflowServices({ ...options, clock: ambientClock });
    yield* Effect.addFinalizer(() => Effect.sync(() => services.dispose()));
    return services;
  });

export const WorkflowPolicyTableLayer = Layer.sync(WorkflowPolicyTableService, createWorkflowPolicyTable);

export const WorkflowServicesLayer = (options: WorkflowServicesOptions = {}) =>
  Layer.effect(WorkflowSourcesService, makeWorkflowServices(options));
