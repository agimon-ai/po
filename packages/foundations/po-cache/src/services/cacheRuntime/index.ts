import type { PoHarnessContext } from '@agimon-ai/po-config';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { PO_MODE_CATALOG_CONTRACT, type ModeRecord } from '@agimon-ai/po-mode';

import {
  PO_PROMPT_CACHE_CHILD_PROJECTION_ENV,
  PO_PROMPT_CACHE_PARENT_NAMESPACE_ENV,
  PO_PROMPT_CACHE_ROOT_SESSION_ENV,
} from '../../constants/environment';
import type { PromptCacheModeState } from '../../types/cache';
import type { CacheExtensionDependencies } from '../../types/extension';
import { sha256Base64Url } from '../digest';
import { OwnedEnvironmentValue } from '../environment';
import { createParentPromptCacheNamespace, createRootSessionIdentity } from '../namespace';
import { normalizePromptCacheUsage } from '../promptCacheUsage';
import type { CacheRuntime } from './type';

type ModeStateWithVariant = ModeRecord['state'] & { readonly modelContextVariant?: string };
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function modeState(record: ModeRecord): PromptCacheModeState {
  const state = record.state as ModeStateWithVariant;
  return {
    source: record.descriptor.source,
    id: record.descriptor.id,
    activation: state.activation,
    ...(state.modelContextVariant ? { modelContextVariant: state.modelContextVariant } : {}),
  };
}
function isErrorMessage(message: unknown): boolean {
  const record = typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : undefined;
  return record?.stopReason === 'error' || record?.stopReason === 'aborted';
}

export function createCacheRuntime(
  dependencies: CacheExtensionDependencies,
  environment: Readonly<Record<string, string | undefined>>,
  /** Undefined while no session configuration is bound, as during teardown. */
  readHarness: () =>
    | Pick<PoHarnessContext, 'preset' | 'domains' | 'profile' | 'personaFile' | 'compositionFingerprint'>
    | undefined,
  namespaceEnvironment: Record<string, string | undefined>,
): CacheRuntime {
  const parentNamespaceEnvironment = new OwnedEnvironmentValue(
    PO_PROMPT_CACHE_PARENT_NAMESPACE_ENV,
    namespaceEnvironment,
  );
  const rootSessionEnvironment = new OwnedEnvironmentValue(PO_PROMPT_CACHE_ROOT_SESSION_ENV, namespaceEnvironment);
  const projectedParentNamespace = stringValue(environment[PO_PROMPT_CACHE_PARENT_NAMESPACE_ENV]);
  const childProjection = stringValue(environment[PO_PROMPT_CACHE_CHILD_PROJECTION_ENV]);
  const isProjectedChild = Boolean(projectedParentNamespace && childProjection);
  let rootSessionId: string | undefined;
  let parentNamespace = projectedParentNamespace;
  let modes: readonly PromptCacheModeState[] = [];

  const refreshParentNamespace = (): string | undefined => {
    if (isProjectedChild) return parentNamespace;
    if (!rootSessionId) return undefined;
    const harness = readHarness();
    // Modes also change while the session tears down, after its configuration has gone; keep the last namespace.
    if (!harness) return parentNamespace;
    parentNamespace = createParentPromptCacheNamespace(
      {
        rootSessionId,
        compositionFingerprint: harness.compositionFingerprint,
        preset: harness.preset,
        domains: harness.domains,
        profile: harness.profile,
        persona: harness.personaFile,
        modes,
      },
      sha256Base64Url,
    );
    parentNamespaceEnvironment.set(parentNamespace);
    rootSessionEnvironment.set(createRootSessionIdentity(rootSessionId, sha256Base64Url));
    return parentNamespace;
  };

  const followModes = (scope: Pick<PoServerScopeService, 'follow'>): (() => void) => {
    if (isProjectedChild) return () => undefined;
    return scope.follow(PO_MODE_CATALOG_CONTRACT, (catalog) => {
      const refreshModes = (): void => {
        modes = catalog.getSnapshot().modes.map(modeState);
        refreshParentNamespace();
      };
      refreshModes();
      return catalog.subscribe(refreshModes);
    });
  };
  return {
    followModes,
    events: {
      session_start: (_event, ctx) => {
        if (!isProjectedChild) {
          rootSessionId = stringValue(ctx.sessionId);
          refreshParentNamespace();
        }
      },

      message_end: (event) => {
        if (isErrorMessage(event.message)) return;
        const usage = normalizePromptCacheUsage(event.message);
        if (usage) dependencies.telemetry.observe(usage, dependencies.now());
      },
    },
    dispose: () => {
      parentNamespaceEnvironment.restore();
      rootSessionEnvironment.restore();
      dependencies.telemetry.reset();
    },
  };
}
