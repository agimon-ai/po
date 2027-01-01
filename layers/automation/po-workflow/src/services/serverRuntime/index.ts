import { APPROVAL_ROOT_SERVICE } from '@agimon-ai/po-approval';
import { PO_READINESS_CONTRACT } from '@agimon-ai/po-config/readiness';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_WORKFLOW_ADMISSIONS_CONTRACT,
  PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT,
  PO_WORKFLOW_LAUNCH_CONTRACT,
  PO_WORKFLOW_RUNS_CONTRACT,
} from '@agimon-ai/po-core/workflow';
import { PO_NARRATION_CONTRACT } from '@agimon-ai/po-session/narration';
import { Effect, Layer } from 'effect';

import { NAMED_WORKFLOW_TOOL_NAMES } from '../../constants/workflow';
import type { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { registerRunProvider } from '../backgroundWork';
import { publishWorkflowLatentOffers, WORKFLOW_LATENT_LIMIT } from '../latentOffers';
import { WORKFLOW_ARTIFACT_CONTRACT, workflowArtifactVisible } from '../workflowArtifacts';
import { listWorkflows } from '../workflowDiscovery';
import { WorkflowSessionRuntime } from '../workflowLayers';
import { WORKFLOW_REGISTRY_OBSERVER_CONTRACT } from '../WorkflowRunObserverService/types';
import {
  createCodemodeBinder,
  createDefinitionOwnerBinder,
  createMountedAdmissions,
  createPublicLaunchService,
  createServerApiSurface,
  type ServerApiDeps,
} from './api';
import {
  createServerFeatures,
  makeScopedServerFeatures,
  preconditionError,
  toRuntimeArgs,
  type ServerFeatures,
  type ServerRuntimeArgs,
} from './features';
import {
  createScopeRefs,
  createServerLifecycle,
  makeServerLifecycle,
  startWorkflowSessionLifecycle,
  WORKFLOW_DELIVERED_ENTRY_TYPE,
  workflowFinishedRequestId,
  type ScopeRefs,
  type ServerLifecycle,
  type WorkflowRuntimeScope,
  type WorkflowServerRuntime,
} from './lifecycle';

export { WORKFLOW_DELIVERED_ENTRY_TYPE, workflowFinishedRequestId };
export type { WorkflowRuntimeScope, WorkflowServerRuntime };

function assembleRuntime(
  args: ServerRuntimeArgs,
  lifecycle: ServerLifecycle,
  features: ServerFeatures,
  refs: ScopeRefs,
): WorkflowServerRuntime {
  const { host, serverHost, runtime, children, outcome, translate, invocation } = args;
  const apiDeps: ServerApiDeps = {
    host,
    serverHost,
    runtime,
    lifecycle,
    features,
    children,
    outcome,
    translate,
    invocation,
    getArtifactStorage: () => refs.artifactStorage,
    getPublicServices: () => refs.publicServices,
    setPublicServices: (service) => {
      refs.publicServices = service;
    },
  };
  const surface = createServerApiSurface(apiDeps);
  const dynamicToolNames = surface.tools
    .map(({ name }) => name)
    .filter((name) => !NAMED_WORKFLOW_TOOL_NAMES.includes(name));
  return {
    ...surface,
    onStart: (mounted) =>
      startWorkflowSessionLifecycle(
        host,
        runtime,
        lifecycle,
        features,
        async () => {
          if (!refs.artifactStorage) return undefined;
          const { sessionId, environment } = host.context;
          return refs.artifactStorage.rootForSession(sessionId, environment);
        },
        mounted,
      ),
    async attach(scope) {
      refs.codeModeActive = () => scope.resolve(PO_CODEMODE_CONTRACT) !== undefined;
      const stops: (() => void)[] = [];
      const releases: (() => Promise<void>)[] = [];
      const detach = () =>
        runCleanups(
          [...stops.splice(0).reverse(), ...releases.splice(0).reverse()],
          'Workflow session services cleanup failed.',
        );
      const bindCodemode = createCodemodeBinder(apiDeps, scope, dynamicToolNames);
      const bindDefinitionOwner = createDefinitionOwnerBinder(apiDeps);
      try {
        stops.push(
          scope.follow(WORKFLOW_REGISTRY_OBSERVER_CONTRACT, (observer) => {
            refs.registryObserver = observer;
            return () => {
              if (refs.registryObserver === observer) refs.registryObserver = undefined;
            };
          }),
          scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
            return bindCodemode(codemode);
          }),
          publishWorkflowLatentOffers(
            scope,
            async () =>
              (
                await listWorkflows(runtime, host.context.cwd, {
                  page: 1,
                  pageSize: WORKFLOW_LATENT_LIMIT,
                  library: runtime.library,
                })
              ).workflows,
            () => host.context.selection,
          ),
        );
        refs.serverScope = scope;
        stops.push(
          () => {
            if (refs.serverScope === scope) refs.serverScope = undefined;
          },
          scope.follow(WORKFLOW_ARTIFACT_CONTRACT, (storage) => {
            const dispose = storage.registerWorkflowVisibility(workflowArtifactVisible);
            refs.artifactStorage = storage;
            return () => {
              if (refs.artifactStorage === storage) refs.artifactStorage = undefined;
              dispose();
            };
          }),
          scope.follow(APPROVAL_ROOT_SERVICE, (root) => {
            const stop = root.onChanged((sessionId) => {
              refs.approvalRevision++;
              if (refs.parkedSteps.has(sessionId)) features.wakeParked();
            });
            let active = true;
            const unsubscribe = () => {
              if (!active) return;
              active = false;
              if (features.getStopApprovalWatch() === unsubscribe) features.setStopApprovalWatch(undefined);
              stop();
            };
            features.setStopApprovalWatch(unsubscribe);
            if (lifecycle.isNarrationReady()) features.wakeParked();
            return unsubscribe;
          }),
          scope.follow(PO_READINESS_CONTRACT, (service) => {
            lifecycle.setReadiness(service);
            return () => {
              if (lifecycle.getReadiness() === service) lifecycle.setReadiness(undefined);
            };
          }),
          scope.follow(PO_NARRATION_CONTRACT, (service) => {
            refs.narration = service;
            return () => {
              if (refs.narration === service) refs.narration = undefined;
            };
          }),
        );
        const provider = registerRunProvider(scope);
        features.setRunProvider(provider);
        stops.push(() => {
          if (features.getRunProvider() === provider) features.setRunProvider(undefined);
          provider.dispose();
        });
        releases.push(await scope.provide(PO_WORKFLOW_RUNS_CONTRACT, features.workflowRuns));
        releases.push(
          await scope.provide(
            PO_WORKFLOW_ADMISSIONS_CONTRACT,
            createMountedAdmissions(apiDeps, features.getScopedAdmissions()),
          ),
        );
        releases.push(await scope.provide(PO_WORKFLOW_LAUNCH_CONTRACT, createPublicLaunchService(apiDeps)));
        stops.push(
          scope.follow(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT, (sources) => {
            return bindDefinitionOwner(sources);
          }),
        );
        return detach;
      } catch (error) {
        await detach().catch(features.reportLifecycleFailure);
        throw error;
      }
    },
    onDispose: () => features.dispose(),
  };
}

/** Effect Layer providing {@link WorkflowSessionRuntime} with scoped lifecycle/features and typed failures. */
export const WorkflowSessionRuntimeLayer = (
  ...params: Parameters<typeof toRuntimeArgs>
): Layer.Layer<WorkflowSessionRuntime, WorkflowLifecycleError> =>
  Layer.effect(
    WorkflowSessionRuntime,
    Effect.gen(function* () {
      const args = toRuntimeArgs(...params);
      const invalid = preconditionError(args.serverHost, args.runtime);
      if (invalid) return yield* invalid;
      const { refs, state } = createScopeRefs();
      let reportFailure = (_error: unknown): void => {};
      const lifecycle = yield* makeServerLifecycle({ host: args.host, reportFailure: (error) => reportFailure(error) });
      const features = yield* makeScopedServerFeatures(args, lifecycle, state);
      reportFailure = features.reportLifecycleFailure;
      return assembleRuntime(args, lifecycle, features, refs);
    }),
  );

/** Synchronous compatibility facade for `./testing` and callers migrating to {@link WorkflowSessionRuntimeLayer}. */
export function createWorkflowServerRuntime(...params: Parameters<typeof toRuntimeArgs>): WorkflowServerRuntime {
  const args = toRuntimeArgs(...params);
  const invalid = preconditionError(args.serverHost, args.runtime);
  if (invalid) throw invalid;
  const { refs, state } = createScopeRefs();
  let reportFailure = (_error: unknown): void => {};
  const lifecycle = createServerLifecycle({ host: args.host, reportFailure: (error) => reportFailure(error) });
  const features = createServerFeatures(args, lifecycle, state);
  reportFailure = features.reportLifecycleFailure;
  return assembleRuntime(args, lifecycle, features, refs);
}
