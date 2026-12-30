import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { HostTelemetry } from '@agimon-ai/po-contract';
import { defineRoot, PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_SERVICES_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_OUTCOME_CONTRACT } from '@agimon-ai/po-core/workflow';
import { PO_DB_SCOPED_CONTRACT, usePoDb } from '@agimon-ai/po-db';
import { Context, Effect, Latch, Layer, Option, Path, Ref } from 'effect';
import { Digest } from 'effect/crypto';

import { PO_WORKFLOW_STORE_CONTRACT, SCAFFOLD_REGISTRY_CONTRACT } from '../../schemas/workflowContracts';
import { createWorkflowHostContribution } from '../../services/restartSweep';
import { workflowTemplateSet } from '../../services/scaffoldWorkflow';
import { WORKFLOW_ARTIFACT_CONTRACT, workflowArtifactVisible } from '../../services/workflowArtifacts';
import { WorkflowLiveLeadsRegistryLayer } from '../../services/workflowChildren';
import {
  createWorkflowHost,
  PO_WORKFLOW_HOST_CONTRACT,
  readBoundWorkflowHost,
  WorkflowHostPortLayer,
} from '../../services/workflowHost';
import { invokeWorkflow } from '../../services/workflowInvocation';
import {
  WorkflowHostPort,
  WorkflowLiveLeadsRegistry,
  WorkflowOutcomeReaderService,
  WorkflowPolicyTableService,
  WorkflowRecoverySettingsRef,
  WorkflowRegistryCoordinator,
  WorkflowStoreRef,
} from '../../services/workflowLayers';
import { WorkflowOutcomeReaderLayer } from '../../services/workflowOutcome';
import {
  WORKFLOW_RECOVERY_SETTINGS_CONTRACT,
  WorkflowRecoverySettingsRefLayer,
} from '../../services/workflowRecoverySettings';
import type { WorkflowRecoverySettings } from '../../services/workflowRecoverySettings/type';
import { WorkflowRegistryCoordinatorLayer, WorkflowRegistryService } from '../../services/WorkflowRegistryService';
import { createWorkflowRuntime, workflowDigest } from '../../services/workflowRuntime';
import { WorkflowPolicyTableLayer } from '../../services/workflowServices';
import { PoDbWorkflowStoreService } from '../../services/workflowStore';
import type { WorkflowStorePort } from '../../services/workflowStore/type';
import { resolveApprovals, type WorkflowHostRoot } from './_lib/hostRoot';

export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const fs = yield* PO_FS_CONTRACT;
    const invocation = yield* PoInvocation;
    const report = (error: unknown) =>
      host.context.onNotice(`Workflow: ${error instanceof Error ? error.message : String(error)}`);
    const cleanups: (() => void | Promise<void>)[] = [];
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => runCleanups(cleanups.splice(0).reverse(), 'Workflow host cleanup failed.').catch(report)),
    );

    const publish = (provide: () => Promise<() => Promise<void>>) =>
      Effect.uninterruptible(
        Effect.promise(async () => {
          cleanups.push(await provide());
        }),
      );

    const environment = host.context.environment ?? {};
    const homeDirectory = host.context.homeDirectory ?? environment.HOME;
    if (homeDirectory === undefined)
      return yield* Effect.die(new Error('Workflow storage requires the admitted host home directory.'));
    const cwd = host.context.cwd ?? fs.cwd;
    const hostPath = yield* Path.Path;
    const boundHost = readBoundWorkflowHost(scope);
    const workflowHost =
      boundHost ??
      createWorkflowHost({
        environment,
        cwd,
        homeDirectory,
        invocation,
        fs,
        path: hostPath,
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
        new Error('Workflow storage requires mounted filesystem services, and a shell unless the host runs none.'),
      );

    const workflowStoreRefLayer = Layer.effect(
      WorkflowStoreRef,
      Effect.gen(function* () {
        const ref = yield* Ref.make<WorkflowStorePort | undefined>(undefined);
        const ready = yield* Latch.make(false);
        return { ref, ready };
      }),
    );
    const recoverySettingsRefLayer =
      host.scope === 'host'
        ? WorkflowRecoverySettingsRefLayer(true)
        : Layer.effect(WorkflowRecoverySettingsRef, Ref.make<WorkflowRecoverySettings | undefined>(undefined));

    // Build all host-scoped services once; finalizers bind automatically to this root's Effect Scope.
    const hostContext = yield* Layer.build(
      Layer.mergeAll(
        WorkflowHostPortLayer(workflowHost),
        recoverySettingsRefLayer,
        WorkflowPolicyTableLayer,
        workflowStoreRefLayer,
        WorkflowRegistryCoordinatorLayer,
        WorkflowLiveLeadsRegistryLayer,
      ),
    );
    const boundOrCreatedHost = Context.get(hostContext, WorkflowHostPort);
    const recoverySettingsRef = Context.get(hostContext, WorkflowRecoverySettingsRef);
    const policyTable = Context.get(hostContext, WorkflowPolicyTableService);
    const storeRef = Context.get(hostContext, WorkflowStoreRef);
    const registryCoordinator = Context.get(hostContext, WorkflowRegistryCoordinator);
    const liveLeads = Context.get(hostContext, WorkflowLiveLeadsRegistry);

    // Run state lives in the shared database; session roots read the same store through the contract.
    // Each po/db generation opens its own store; an unavailable po/db is reported instead of waited on.
    let store: WorkflowStorePort | undefined;
    let dbBound = false;
    cleanups.push(
      scope.follow(PO_DB_SCOPED_CONTRACT, () => {
        dbBound = true;
      }),
    );
    cleanups.push(
      usePoDb(scope, {
        // Session removal must not erase run history or evidence owned by the workflow.
        onBind: async (namespace) => {
          const opened = PoDbWorkflowStoreService.attach({ namespace });
          store = opened;
          // The store contract is host scoped; a root built below the host keeps its store to itself.
          const release = scope.level === 'host' ? await scope.provide(PO_WORKFLOW_STORE_CONTRACT, opened) : undefined;
          storeRef.ready.openUnsafe();
          return async () => {
            if (store === opened) store = undefined;
            await release?.();
          };
        },
        onUnavailable: (message, error) => {
          report(error instanceof Error ? `${message}: ${error.message}` : message);
          storeRef.ready.openUnsafe();
        },
      }),
    );

    // One copy for the whole host, bound where every session root resolves it, so a Help change reaches every assistant.
    const ownedSettings = yield* Ref.get(recoverySettingsRef);
    if (ownedSettings) {
      yield* publish(() => scope.provide(WORKFLOW_RECOVERY_SETTINGS_CONTRACT, ownedSettings));
    }
    const recoverySettings = (): WorkflowRecoverySettings | undefined =>
      ownedSettings ?? scope.resolve(WORKFLOW_RECOVERY_SETTINGS_CONTRACT);

    // Host scoped: below the host, each session root binds its own native host instead.
    if (scope.level === 'host' && boundHost === undefined) {
      yield* publish(() => scope.provide(PO_WORKFLOW_HOST_CONTRACT, boundOrCreatedHost));
    }
    const telemetryHost = Option.getOrUndefined(yield* Effect.serviceOption(HostTelemetry));
    const runtime = createWorkflowRuntime({
      path: yield* Path.Path,
      invocation,
      sha256Hex: workflowDigest(invocation, yield* Digest.Digest),
      telemetryHost,
      baseEnvironment: environment,
      hostConfig: () => scope.resolve(PO_HOST_CONFIG_CONTRACT),
      cwd,
      homeDirectory,
      fs,
      ...(shell ? { shell } : {}),
      workflowHost: boundOrCreatedHost,
      workflowStore: () => store,
      registryCoordinator,
      liveLeads,
      ...(recoverySettings() ? { recoverySettings: () => recoverySettings()! } : {}),
    });
    // The host's own durable store answers outcome-only evidence for receipts it issued, with no session mounted.
    if (host.scope === 'host') {
      const outcomeContext = yield* Layer.build(
        WorkflowOutcomeReaderLayer({
          registries: async (runId) => {
            // Resolve the authority from the host database, never from a path in the receipt.
            const run = await runtime.workflowStore?.()?.readRun(runId);
            return run ? [new WorkflowRegistryService(runtime, run.authorityId)] : [];
          },
        }),
      );
      const reader = Context.get(outcomeContext, WorkflowOutcomeReaderService);
      yield* publish(() =>
        scope.provide(PO_WORKFLOW_OUTCOME_CONTRACT, {
          read: (receipt) => invokeWorkflow(invocation, 'read_outcome', () => reader.read(receipt)),
        }),
      );
    }
    if (host.scope !== 'session') {
      cleanups.push(
        scope.follow(WORKFLOW_ARTIFACT_CONTRACT, (storage) =>
          storage.registerWorkflowVisibility(workflowArtifactVisible),
        ),
      );
      if (host.scope === 'host')
        cleanups.push(
          scope.follow(SCAFFOLD_REGISTRY_CONTRACT, (registry) => {
            const registration = registry.register(workflowTemplateSet, '@agimon-ai/po-workflow');
            return () => registration.dispose();
          }),
        );
      cleanups.push(
        scope.follow(PO_HOST_SERVICES_CONTRACT, (services) =>
          services.register(host, createWorkflowHostContribution(runtime)),
        ),
      );
    }
    // A database bound before this root opens its store (or reports why it cannot) before anything reads run state.
    if (dbBound) yield* storeRef.ready.await;
    yield* Ref.set(storeRef.ref, store);
    const value: WorkflowHostRoot = {
      runtime,
      workflowStore: () => store,
      policyTable,
      registryCoordinator,
      liveLeads,
      approvals: () => resolveApprovals(scope),
    };
    return value;
  }),
  {
    id: '@agimon-ai/po-workflow/host',
    exclusive: true,
    inject: [PO_FS_CONTRACT, PO_HOST_RUNTIME_CONTRACT, PO_HOST_PROCESS_CONTRACT],
    optionalHostCapabilities: [PO_HOST_NETWORK_CONTRACT, PO_HOST_TERMINAL_CONTRACT, PO_MODULE_LOADER_CONTRACT],
    publishes: [
      PO_WORKFLOW_HOST_CONTRACT,
      PO_WORKFLOW_OUTCOME_CONTRACT,
      PO_WORKFLOW_STORE_CONTRACT,
      WORKFLOW_RECOVERY_SETTINGS_CONTRACT,
    ],
  },
);
