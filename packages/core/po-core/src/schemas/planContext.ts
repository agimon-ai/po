import { defineServiceContract } from './serverScope';

export const PO_PLAN_CONTEXT_SERVICE = 'po/plan-context';

/** Plan mode state at the moment a caller asks, for tagging durable writes with their origin. */
export interface PoPlanContextSnapshot {
  readonly active: boolean;
  readonly flavor?: string;
  readonly planPath?: string;
}

/** Session-scoped and optional: absent when Plan mode is not installed. Reads never block. */
export interface PoPlanContextService {
  snapshot(): PoPlanContextSnapshot;
}

export const PO_PLAN_CONTEXT_CONTRACT = defineServiceContract<PoPlanContextService>()(PO_PLAN_CONTEXT_SERVICE, {
  scope: 'session',
  description: 'Report whether Plan mode is active, its flavor and plan path, so writers can tag entries with it.',
});
