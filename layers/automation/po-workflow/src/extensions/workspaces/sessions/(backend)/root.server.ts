import { PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { HostTelemetry } from '@agimon-ai/po-contract';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessActivity } from '@agimon-ai/po-core/headless';
import { PO_AGENT_RUN_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { defineActivity, defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_ASYNC_CONTEXT_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SESSION_FILES_CONTRACT,
  PO_SHELL_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import {
  PO_WORKFLOW_ADMISSIONS_CONTRACT,
  PO_WORKFLOW_CONTEXT_CONTRACT,
  PO_WORKFLOW_IDENTITY_CONTRACT,
  PO_WORKFLOW_LAUNCH_CONTRACT,
  PO_WORKFLOW_RUNS_CONTRACT,
} from '@agimon-ai/po-core/workflow';
import { PO_DB_SCOPED_CONTRACT, usePoDb } from '@agimon-ai/po-db';
import { PO_ENVIRONMENT_CONTRACT, type SessionEnvironment } from '@agimon-ai/po-environment/contract';
import { scaffoldLibraryFor } from '@agimon-ai/po-scaffold';
import {
  Context,
  Deferred,
  Effect,
  Latch,
  Layer,
  MutableRef,
  Option,
  Path,
  PubSub,
  Ref,
  SubscriptionRef,
} from 'effect';
import { Digest } from 'effect/crypto';

import hostRoot from '../../../(backend)/root.server';
import { DYNAMIC_WORKFLOW_CHANNEL } from '../../../../constants/dynamicWorkflow';
import { NAMED_WORKFLOW_TOOL_NAMES } from '../../../../constants/workflow';
import { workflowBoundaryFailure } from '../../../../dataTypes/workflowBoundaryFailure';
import { WorkflowCapabilityError } from '../../../../dataTypes/WorkflowCapabilityError';
import { WorkflowEnvironmentError } from '../../../../dataTypes/WorkflowEnvironmentError';
import {
  PO_WORKFLOW_STORE_CONTRACT,
  PROFILE_SECRETS_CONTRACT,
  SCAFFOLD_REGISTRY_CONTRACT,
} from '../../../../schemas/workflowContracts';
import { mountJobTools, selectJobTools } from '../../../../services/jobTools';
import { WorkflowSessionRuntimeLayer } from '../../../../services/serverRuntime';
import { WORKFLOW_ARTIFACT_CONTRACT } from '../../../../services/workflowArtifacts';
import type { JobIdentityResolver, StepSecretResolver } from '../../../../services/workflowEngine/type';
import {
  createWorkflowHost,
  PO_WORKFLOW_SESSION_HOST_CONTRACT,
  readBoundWorkflowHost,
} from '../../../../services/workflowHost';
import { snapshotAsyncContext } from '../../../../services/workflowHost/asyncContext';
import { runWorkflowBoundary } from '../../../../services/workflowInvocation';
import {
  WorkflowEnvironmentService,
  WorkflowRunQueue,
  WorkflowSessionRuntime,
  WorkflowStoreRef,
} from '../../../../services/workflowLayers';
import { readWorkflowLibrary } from '../../../../services/workflowLibrary';
import {
  createWorkflowRecoverySettings,
  WORKFLOW_RECOVERY_SETTINGS_CONTRACT,
} from '../../../../services/workflowRecoverySettings';
import type { WorkflowRecoverySettings } from '../../../../services/workflowRecoverySettings/type';
import {
  awaitWorkflowMountEffect,
  createWorkflowRuntime,
  makeWorkflowRunQueue,
  requireShell,
  workflowDigest,
} from '../../../../services/workflowRuntime';
import type { WorkflowEnvironmentPort, WorkflowRuntimeContext } from '../../../../services/workflowRuntime/type';
import { PoDbWorkflowStoreService } from '../../../../services/workflowStore';
import type { WorkflowStorePort } from '../../../../services/workflowStore/type';
import { makeTrackerBindings, mountWorkflowTracker } from '../../../../services/workflowTracker';
import { WorkflowDefinitions } from '../../../../services/workspaceEngine';
import {
  ALLOCATION_UPGRADE_REQUIRED,
  WORKFLOW_SESSION_ROOT_ID,
  WorkflowSessionRootKey,
  type WorkflowSessionRoot,
} from './_lib/sessionRoot';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // Optional: a session mounted without an agent serves only the API.
    // The host hands this package its own owner view of the session's headless host.
    const agent = yield* PoHeadlessHost;
    const fs = yield* PO_FS_CONTRACT;
    const files = yield* PO_SESSION_FILES_CONTRACT;
    const invocation = yield* PoInvocation;
    const shared = Option.getOrUndefined(yield* Effect.serviceOption(hostRoot.tag));
    const signal = yield* Effect.abortSignal;
    const report = (error: unknown) =>
      host.context.onNotice(`Workflow: ${error instanceof Error ? error.message : String(error)}`);
    const release = (cleanup: () => void | Promise<void>) =>
      Effect.tryPromise({ try: () => Promise.resolve(cleanup()), catch: workflowBoundaryFailure }).pipe(
        Effect.catch((error) => Effect.sync(() => report(error))),
      );
    const followCleanup = (stop: () => void | Promise<void>) => Effect.addFinalizer(() => release(stop));

    // A sibling session may reload this workspace. Keep the binding, not a retired session scope.
    const workspaceSourceRef = yield* Ref.make<typeof PO_WORKSPACE_CONFIG_CONTRACT.Service | undefined>(undefined);
    yield* followCleanup(
      scope.follow(PO_WORKSPACE_CONFIG_CONTRACT, (source) => {
        MutableRef.set(workspaceSourceRef.ref, source);
        return () => {
          if (Ref.getUnsafe(workspaceSourceRef) === source) MutableRef.set(workspaceSourceRef.ref, undefined);
        };
      }),
    );

    // Only a host that shares no copy, such as a Worker session object, falls back to one per session.
    const ownRecoverySettingsRef = yield* Ref.make<WorkflowRecoverySettings | undefined>(undefined);
    const recoverySettings = (): WorkflowRecoverySettings => {
      const bound = scope.resolve(WORKFLOW_RECOVERY_SETTINGS_CONTRACT);
      if (bound !== undefined) return bound;
      const existing = Ref.getUnsafe(ownRecoverySettingsRef);
      if (existing !== undefined) return existing;
      const created = createWorkflowRecoverySettings(false);
      MutableRef.set(ownRecoverySettingsRef.ref, created);
      return created;
    };

    // A host root shares its store. A session-only host (a Worker session object) mounts no host root, so the
    // session opens the store over po/db itself, whenever po/db is bound: it may bind after this mount.
    const sharedStoreRef = yield* Ref.make<WorkflowStorePort | undefined>(undefined);
    yield* followCleanup(
      scope.follow(PO_WORKFLOW_STORE_CONTRACT, (binding) => {
        MutableRef.set(sharedStoreRef.ref, binding);
        return () => {
          if (Ref.getUnsafe(sharedStoreRef) === binding) MutableRef.set(sharedStoreRef.ref, undefined);
        };
      }),
    );

    const workflowStoreRefLayer = Layer.effect(
      WorkflowStoreRef,
      Effect.gen(function* () {
        const ref = yield* Ref.make<WorkflowStorePort | undefined>(undefined);
        const ready = yield* Latch.make(false);
        return { ref, ready };
      }),
    );

    const workflowEnvironmentLayer = Layer.effect(
      WorkflowEnvironmentService,
      Effect.gen(function* () {
        // Follow the session environment service eagerly so switches notify active runs and unmount fails closed.
        const stateRef = yield* SubscriptionRef.make<{
          readonly current: SessionEnvironment | undefined;
          readonly everBound: boolean;
        }>({ current: undefined, everBound: false });
        const changes = yield* PubSub.unbounded<void>();
        const environmentListeners = new Set<() => void>();
        const notifyEnvironmentListeners = () => {
          PubSub.publishUnsafe(changes, undefined);
          for (const listener of environmentListeners) listener();
        };
        yield* followCleanup(
          scope.follow(PO_ENVIRONMENT_CONTRACT, (service) => {
            stateRef.value = { current: service, everBound: true };
            PubSub.publishUnsafe(stateRef.pubsub, stateRef.value);
            const unsubscribe = service.subscribe(notifyEnvironmentListeners);
            // Catch any change that committed before this provider attached or re-bound.
            notifyEnvironmentListeners();
            return () => {
              unsubscribe();
              const current = SubscriptionRef.getUnsafe(stateRef);
              if (current.current === service) {
                stateRef.value = { current: undefined, everBound: current.everBound };
                PubSub.publishUnsafe(stateRef.pubsub, stateRef.value);
                notifyEnvironmentListeners();
              }
            };
          }),
        );
        const environmentPort: WorkflowEnvironmentPort = {
          isAvailable: () => {
            const state = SubscriptionRef.getUnsafe(stateRef);
            return state.current !== undefined || state.everBound;
          },
          current: async (callSignal) => {
            const service = SubscriptionRef.getUnsafe(stateRef).current;
            if (!service) {
              throw new WorkflowEnvironmentError({
                code: 'WORKFLOW_ENVIRONMENT_UNAVAILABLE',
                message: 'Session environment is unavailable; refusing to continue workflow execution.',
              });
            }
            const effective = await service.current(callSignal);
            return { environmentId: effective.profile.id, generation: effective.generation };
          },
          variables: async () => {
            const service = SubscriptionRef.getUnsafe(stateRef).current;
            if (!service) {
              throw new WorkflowEnvironmentError({
                code: 'WORKFLOW_ENVIRONMENT_UNAVAILABLE',
                message: 'Session environment is unavailable; refusing to resolve workflow environment variables.',
              });
            }
            return await runWorkflowBoundary(invocation, 'environment_variables', service.variables());
          },
          subscribe: (listener) => {
            environmentListeners.add(listener);
            return () => {
              environmentListeners.delete(listener);
            };
          },
        };
        return environmentPort;
      }),
    );

    const sessionInfraContext = yield* Layer.build(
      Layer.mergeAll(
        workflowStoreRefLayer,
        workflowEnvironmentLayer,
        Layer.effect(
          WorkflowRunQueue,
          makeWorkflowRunQueue(snapshotAsyncContext(scope.resolve(PO_ASYNC_CONTEXT_CONTRACT))),
        ),
      ),
    );
    const storeRef = Context.get(sessionInfraContext, WorkflowStoreRef);
    const environmentPort = Context.get(sessionInfraContext, WorkflowEnvironmentService);
    const enqueueRun = Context.get(sessionInfraContext, WorkflowRunQueue);

    let dbBound = false;
    yield* followCleanup(
      scope.follow(PO_DB_SCOPED_CONTRACT, () => {
        dbBound = true;
      }),
    );
    yield* followCleanup(
      usePoDb(scope, {
        onBind: (namespace) => {
          storeRef.ready.openUnsafe();
          if (Ref.getUnsafe(sharedStoreRef) !== undefined) return;
          const opened = PoDbWorkflowStoreService.attach({ namespace });
          MutableRef.set(storeRef.ref.ref, opened);
          return () => {
            if (Ref.getUnsafe(storeRef.ref) === opened) MutableRef.set(storeRef.ref.ref, undefined);
          };
        },
        onUnavailable: (message, error) => {
          storeRef.ready.openUnsafe();
          // With a host root, the host already reported this once.
          if (Ref.getUnsafe(sharedStoreRef) === undefined)
            report(error instanceof Error ? `${message}: ${error.message}` : message);
        },
      }),
    );
    // Already bound: open it (or report why it cannot) before anything reads run state.
    if (dbBound) yield* storeRef.ready.await;

    const hostContext = host.context;
    const environment = hostContext.environment ?? {};
    const homeDirectory = hostContext.homeDirectory ?? environment.HOME;
    if (homeDirectory === undefined)
      return yield* Effect.die(new Error('Workflow storage requires the admitted host home directory.'));
    const cwd = hostContext.cwd ?? fs.cwd;
    const sessionPath = yield* Path.Path;
    const boundHost = readBoundWorkflowHost(scope);
    const workflowHost =
      boundHost ??
      createWorkflowHost({
        invocation,
        environment,
        cwd,
        homeDirectory,
        temporaryDirectory: files.temporaryDirectory,
        fs,
        path: sessionPath,
        hostRuntime: scope.resolve(PO_HOST_RUNTIME_CONTRACT),
        registries: scope.resolve(PO_HOST_REGISTRIES_CONTRACT),
        hostProcess: scope.resolve(PO_HOST_PROCESS_CONTRACT),
        hostNetwork: scope.resolve(PO_HOST_NETWORK_CONTRACT),
        hostTerminal: scope.resolve(PO_HOST_TERMINAL_CONTRACT),
        moduleLoader: scope.resolve(PO_MODULE_LOADER_CONTRACT),
      });
    // A host that runs no commands never mounts a shell, so preflight refuses what needs one.
    const shell = workflowHost.noShell ? undefined : scope.resolve(PO_SHELL_CONTRACT);
    if (!workflowHost.noShell && shell === undefined)
      return yield* Effect.die(
        new Error(
          'Workflow execution requires mounted filesystem and session-file services, and a shell unless the host runs none.',
        ),
      );
    if (boundHost === undefined) {
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_WORKFLOW_SESSION_HOST_CONTRACT, workflowHost)),
        release,
      );
    }
    const telemetryHost = Option.getOrUndefined(yield* Effect.serviceOption(HostTelemetry));
    const awaitDispatchReady = (
      agent as { awaitDispatchReady?: (options?: { signal?: AbortSignal }) => Promise<void> }
    ).awaitDispatchReady?.bind(agent);
    const hostPath = yield* Path.Path;
    const initial = createWorkflowRuntime({
      definitions: yield* WorkflowDefinitions,
      path: hostPath,
      invocation,
      ...(shared?.registryCoordinator ? { registryCoordinator: shared.registryCoordinator } : {}),
      ...(shared?.liveLeads ? { liveLeads: shared.liveLeads } : {}),
      ...(awaitDispatchReady ? { awaitDispatchReady } : {}),
      enqueueRun,
      sha256Hex: workflowDigest(invocation, yield* Digest.Digest),
      telemetryHost,
      baseEnvironment: environment,
      environment: environmentPort,
      hostConfig: () => scope.resolve(PO_HOST_CONFIG_CONTRACT),
      workspaceConfig: () => Ref.getUnsafe(workspaceSourceRef),
      cwd,
      homeDirectory,
      temporaryDirectory: files.temporaryDirectory,
      fs,
      ...(shell ? { shell } : {}),
      workflowHost,
      library: readWorkflowLibrary(scope),
      workflowStore: () => Ref.getUnsafe(sharedStoreRef) ?? Ref.getUnsafe(storeRef.ref),
      recoverySettings,
    });
    const { library: templates } = scaffoldLibraryFor({ path: hostPath, host, scope }, initial.fs, {
      workspaceRoot: hostContext.workspaceRoot ?? initial.cwd,
      ...(hostContext.startedBy ? { person: hostContext.startedBy } : {}),
    });
    const admitted: WorkflowRuntimeContext = Object.freeze({
      ...initial,
      // Templates exist only while a scaffold registry is bound.
      get templates() {
        return scope.resolve(SCAFFOLD_REGISTRY_CONTRACT) ? templates : undefined;
      },
    });
    // Read on every step, so a profile plugin mounted after this one still serves it.
    const resolveSecrets: StepSecretResolver = async ({ cwd: secretCwd, profile, names }) => {
      const secrets = scope.resolve(PROFILE_SECRETS_CONTRACT);
      if (secrets === undefined) throw new Error('Profile secrets are unavailable');
      return await secrets.resolveEnv({ cwd: secretCwd, profile, names: [...names] });
    };
    // Bound by the workspace identity provider; read it fresh on every call.
    const identity = () => {
      const service = scope.resolve(PO_WORKFLOW_IDENTITY_CONTRACT);
      if (service === undefined) throw new Error('this host binds no identity provider.');
      return service;
    };
    const resolveIdentity: JobIdentityResolver = {
      discover: (requirements) => {
        const service = identity();
        if (service.discover === undefined)
          throw new Error(
            'The identity provider does not support explicit allocation discovery. Upgrade the provider.',
          );
        return service.discover(requirements);
      },
      allocate: (request) => {
        const service = identity();
        if (!service.allocate) throw new Error(ALLOCATION_UPGRADE_REQUIRED);
        return service.allocate(request);
      },
      revalidateAllocation: (allocation) => {
        const service = identity();
        if (!service.revalidateAllocation) throw new Error(ALLOCATION_UPGRADE_REQUIRED);
        return service.revalidateAllocation(allocation);
      },
      resolve: (request) => identity().resolve(request),
      revalidate: (binding) => identity().revalidate(binding),
    };

    const workflow = scope.resolve(PO_WORKFLOW_CONTEXT_CONTRACT);
    const directory = workflow && selectJobTools(workflow);
    if (workflow && directory) {
      const codemode = scope.resolve(PO_CODEMODE_CONTRACT);
      if (!codemode)
        return yield* Effect.fail(
          new WorkflowCapabilityError({
            code: 'WORKFLOW_CODE_MODE_UNAVAILABLE',
            message: 'Workflow jobTools requires code mode in this managed step session.',
          }),
        );
      yield* Effect.acquireRelease(
        Effect.promise(() =>
          mountJobTools(
            {
              directory,
              sessionId: agent.context.sessionId,
              cwd: admitted.cwd,
              workflow,
              fs: admitted.fs,
              shell: requireShell(admitted),
              workflowHost: admitted.workflowHost,
              environment: admitted.baseEnvironment,
              signal,
            },
            codemode,
            agent,
          ),
        ),
        release,
      );
    }
    const sessionRuntimeContext = yield* Layer.build(
      WorkflowSessionRuntimeLayer(
        agent,
        host,
        admitted,
        resolveSecrets,
        workflow?.children,
        resolveIdentity,
        workflow?.outcome,
        (key, fallback, vars) =>
          scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
          formatMessage(fallback, vars),
        invocation,
      ),
    ).pipe(Effect.orDie);
    const plugin = Context.get(sessionRuntimeContext, WorkflowSessionRuntime);
    // Dynamic workflows run in step sessions too, so their fan-out appears under the step.
    const trackerBindings = yield* makeTrackerBindings;
    yield* Effect.acquireRelease(
      Effect.promise(() =>
        mountWorkflowTracker(
          {
            scope,
            warn: report,
            agent,
            runtime: admitted,
            closeReason: () => agent.context.session.closeReason,
            artifactRoot: async () =>
              scope
                .resolve(WORKFLOW_ARTIFACT_CONTRACT)
                ?.rootForSession(agent.context.sessionId, host.context.environment),
            sessionId: agent.context.sessionId,
            signal,
            // Read per call: po-session binds it, and a reload replaces it.
            agentRun: () => scope.resolve(PO_AGENT_RUN_CONTRACT),
            asyncContext: scope.resolve(PO_ASYNC_CONTEXT_CONTRACT),
            moduleLoader: scope.resolve(PO_MODULE_LOADER_CONTRACT),
            publish: (snapshot) =>
              host.context.directEvents?.publish(DYNAMIC_WORKFLOW_CHANNEL, snapshot.sessionId, snapshot),
          },
          trackerBindings,
        ),
      ),
      release,
    );
    yield* Effect.acquireRelease(
      Effect.promise(() => plugin.attach(scope)),
      release,
    );
    // The child and step tools vary per session, so the root registers them beside the named tool files.
    for (const tool of plugin.tools.filter(({ name }) => !NAMED_WORKFLOW_TOOL_NAMES.includes(name))) {
      yield* Effect.acquireRelease(
        Effect.sync(() => agent.registerTool(tool)),
        (registration) => release(() => registration.dispose()),
      );
    }
    // Po binds runExit only after all roots have returned. Gate history and recovery on
    // typed host dispatch readiness and a single admission probe without polling.
    const ready = yield* Deferred.make<void>();
    yield* Effect.forkScoped(
      awaitWorkflowMountEffect(invocation, { awaitDispatchReady, signal }).pipe(
        Effect.andThen(Deferred.succeed(ready, undefined)),
      ),
    );
    // Closing a root before binding must not release startup into a detached store.
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const gate = run(Deferred.await(ready));
    yield* Effect.promise(() => plugin.onStart(gate));
    const value: WorkflowSessionRoot = {
      runtime: admitted,
      api: plugin.api,
      tools: plugin.tools,
      commands: plugin.commands,
      hooks: plugin.hooks,
      resources: plugin.resources,
      activities: plugin.activities,
      ...(plugin.toolRestrictions ? { toolRestrictions: plugin.toolRestrictions } : {}),
    };
    return value;
  }),
  {
    id: WORKFLOW_SESSION_ROOT_ID,
    exclusive: true,
    inject: [
      PoHeadlessHost,
      PO_FS_CONTRACT,
      PO_SESSION_FILES_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
      PO_HOST_PROCESS_CONTRACT,
      PO_ASYNC_CONTEXT_CONTRACT,
      WorkflowDefinitions,
    ],
    optionalHostCapabilities: [PO_HOST_NETWORK_CONTRACT, PO_HOST_TERMINAL_CONTRACT, PO_MODULE_LOADER_CONTRACT],
    publishes: [
      PO_WORKFLOW_ADMISSIONS_CONTRACT,
      PO_WORKFLOW_SESSION_HOST_CONTRACT,
      PO_WORKFLOW_LAUNCH_CONTRACT,
      PO_WORKFLOW_RUNS_CONTRACT,
    ],
    // The host starts root activities when it activates the session, after the root is built.
    activities: [
      defineActivity(
        Effect.map(
          WorkflowSessionRootKey,
          (root): PoHeadlessActivity =>
            root.activities?.[0] ?? { name: '@agimon-ai/po-workflow', start: () => () => undefined },
        ),
      ),
    ],
  },
);
