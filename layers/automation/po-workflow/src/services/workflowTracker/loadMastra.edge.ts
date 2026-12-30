import type { PoAsyncContextService, PoModuleLoaderService } from '@agimon-ai/po-contract';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import type { WorkflowEnvironmentPort } from '../workflowRuntime/type';
import { createEdgeLifecycle, decorateEdgeWorkflowNamespace } from './edgeLifecycle';
import { workflowGuestSource } from './guestBundle.generated';

/** Edge host observes JSON lifecycle events. The executor and Zod live only in QuickJS. */
export function loadMastra(
  _moduleLoader?: PoModuleLoaderService,
  asyncContext?: PoAsyncContextService,
): {
  workflows: unknown;
  zod: unknown;
  edge?: boolean;
} {
  return { workflows: createEdgeLifecycle(undefined, asyncContext), zod: {}, edge: true };
}

export function decorateWorkflowNamespace(
  namespace: PoCodemodeNamespace,
  load: () => ReturnType<typeof loadMastra>,
  environment?: Pick<WorkflowEnvironmentPort, 'current' | 'subscribe' | 'isAvailable'>,
): PoCodemodeNamespace {
  return decorateEdgeWorkflowNamespace(
    namespace,
    () => load().workflows as ReturnType<typeof createEdgeLifecycle>,
    workflowGuestSource,
    environment,
  );
}
