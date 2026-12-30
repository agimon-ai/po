import type { PoAsyncContextService, PoModuleLoaderService } from '@agimon-ai/po-contract';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import type { WorkflowEnvironmentPort } from '../workflowRuntime/type';

/** Loads Mastra's workflow factories and the guest Zod API on first use, so idle sessions never pay for Mastra. */
export function decorateWorkflowNamespace(
  namespace: PoCodemodeNamespace,
  _load: () => ReturnType<typeof loadMastra>,
  _environment?: Pick<WorkflowEnvironmentPort, 'current' | 'subscribe' | 'isAvailable'>,
): PoCodemodeNamespace {
  return namespace;
}

export function loadMastra(
  moduleLoader?: PoModuleLoaderService,
  _asyncContext?: PoAsyncContextService,
): {
  workflows: unknown;
  zod: unknown;
  edge?: boolean;
} {
  if (moduleLoader === undefined) {
    throw new WorkflowConfigurationError({
      message: 'Dynamic workflow loading requires an admitted host ModuleLoader capability.',
      code: 'WORKFLOW_MODULE_LOADER_REQUIRED',
    });
  }
  const requireModule = moduleLoader.createRequire(new URL(import.meta.url));
  // Guests keep the Zod 3 API the guide documents; zod 4 ships it at zod/v3.
  return {
    workflows: requireModule('@mastra/core/workflows', (exports) => exports),
    zod: requireModule('zod/v3', (exports) => exports),
  };
}
