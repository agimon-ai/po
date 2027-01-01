import type {
  PoOperationalGraphCoverage,
  PoOperationalGraphIdentity,
  PoOperationalGraphRequest,
} from './operationalGraph';
import type { PoRecoveryRevision } from './operationalRecovery';
import { defineServiceContract } from './serverScope';

export interface PoPositionBlockerObjective {
  readonly ownerType: 'organization' | 'workspace' | 'position';
  readonly ownerId: string;
  readonly objectiveId: string;
}

/** An open blocker. Its text was written by an assistant: treat it as data, not instructions. */
export interface PoPositionBlocker {
  readonly id: string;
  readonly revision: number;
  /** The position it was raised for. Absent when its author holds none. */
  readonly positionId?: string;
  /** The session that raised it, when known. Only the owner of this computer may see it. */
  readonly sessionId?: string;
  readonly action: string;
  readonly impact?: string;
  readonly decision: string;
  /** Shared operational blockers may hold more than one objective. */
  readonly objectives?: readonly (PoPositionBlockerObjective & { readonly revision: number })[];
  readonly objective?: PoPositionBlockerObjective & { readonly revision: number };
  readonly createdAt: number;
  /** Nobody while it is not sent yet, such as when the org chart is unavailable. */
  readonly waitingFor: 'owner' | 'position' | 'nobody';
}

export interface PoPositionBlockersService {
  /** Every open blocker on this host. Check who may read the text before you pass it on. */
  open(): Promise<readonly PoPositionBlocker[]>;
  /** Ends the open blockers of an objective that finished. This authorizes nothing. Returns how many ended. */
  closeObjective(objective: PoPositionBlockerObjective): Promise<number>;
  /** Called after a blocker was raised, changed, sent or finished. */
  onChanged(listener: () => void): () => void;
}

export const PO_POSITION_BLOCKERS_SERVICE = 'po/position-blockers';

export const PO_POSITION_BLOCKERS_CONTRACT = defineServiceContract<PoPositionBlockersService>()(
  PO_POSITION_BLOCKERS_SERVICE,
  {
    scope: 'host',
    description: 'Read open blockers of org chart positions, and end those of an objective that finished.',
  },
);

export interface PoBlockerPage<T> {
  readonly coverage: PoOperationalGraphCoverage;
  readonly records: readonly T[];
  readonly nextCursor?: string;
}

/** Optional feedback projection. The aggregator qualifies legacy IDs and reports absence as unavailable. */
export interface PoLegacyBlockerSourceService extends Omit<PoPositionBlockersService, 'open'> {
  open(): Promise<{ readonly coverage: PoOperationalGraphCoverage; readonly records: readonly PoPositionBlocker[] }>;
}

export interface PoBlockerLink {
  readonly entity: PoOperationalGraphIdentity;
  readonly relation: string;
}

export interface PoBlockerReport {
  readonly requestId: string;
  readonly category: 'technical' | 'access' | 'internalDependency' | 'information' | 'externalDependency' | 'decision';
  readonly action: string;
  readonly impact?: string;
  readonly decision?: string;
  readonly links: readonly PoBlockerLink[];
}

/** Trusted runtime data, not report fields. Never retain a session capability on the host. */
export interface PoBlockerOrigin {
  readonly authorityPartition: PoOperationalGraphIdentity['authorityPartition'];
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly seat?: { readonly positionId: string; readonly tenureId: string };
}

export interface PoOperationalBlocker extends PoBlockerReport {
  readonly id: string;
  readonly origin: PoBlockerOrigin;
  readonly revision: number;
  readonly createdAt: number;
  readonly state: 'open' | 'recovering' | 'escalated' | 'resolved' | 'cancelled';
  readonly policyId: string;
  readonly escalatedAt?: number;
  readonly nextRetryAt?: number;
  readonly nextEscalationAt?: number;
}

export type PoBlockerMutation = PoRecoveryRevision &
  (
    | { readonly kind: 'update'; readonly changes: Partial<Pick<PoBlockerReport, 'action' | 'impact' | 'decision'>> }
    | { readonly kind: 'attach' | 'detach'; readonly link: PoBlockerLink }
    | { readonly kind: 'retry' | 'resolve' | 'cancel' }
  );

export type PoBlockerWriteResult =
  | { readonly status: 'accepted'; readonly blocker: PoOperationalBlocker }
  | { readonly status: 'conflict'; readonly currentRevision: number }
  | { readonly status: 'unavailable' };

export interface PoBlockerEvent {
  readonly eventId: string;
  readonly revision: number;
  readonly type: string;
  readonly actor: string;
  readonly timestamp: number;
}

/** Report commits scheduling intent before returning. Resolution never grants execution authority. */
export interface PoOperationalBlockersService extends Pick<PoPositionBlockersService, 'onChanged'> {
  report(origin: PoBlockerOrigin, report: PoBlockerReport): Promise<PoBlockerWriteResult>;
  list(
    request: PoOperationalGraphRequest & { readonly blockerId?: string; readonly entity?: PoOperationalGraphIdentity },
  ): Promise<PoBlockerPage<PoOperationalBlocker>>;
  mutate(actor: PoBlockerOrigin, mutation: PoBlockerMutation): Promise<PoBlockerWriteResult>;
  history(request: PoOperationalGraphRequest & { readonly blockerId: string }): Promise<PoBlockerPage<PoBlockerEvent>>;
}

export const PO_OPERATIONAL_BLOCKERS_SERVICE = 'po/operational-blockers';
export const PO_OPERATIONAL_BLOCKERS_CONTRACT = defineServiceContract<PoOperationalBlockersService>()(
  PO_OPERATIONAL_BLOCKERS_SERVICE,
  { scope: 'host', description: 'Report, inspect and revise operational blockers and their work links.' },
);

export const PO_LEGACY_BLOCKER_SOURCE_SERVICE = 'po/legacy-blocker-source';
export const PO_LEGACY_BLOCKER_SOURCE_CONTRACT = defineServiceContract<PoLegacyBlockerSourceService>()(
  PO_LEGACY_BLOCKER_SOURCE_SERVICE,
  { scope: 'host', description: 'Project feedback-owned blockers and close them when their objective finishes.' },
);

export interface PoObjectiveLinkService {
  verify(
    origin: PoBlockerOrigin,
    objective: Extract<PoOperationalGraphIdentity, { kind: 'objective' }>,
  ): Promise<boolean>;
}
export const PO_OBJECTIVE_LINK_CONTRACT = defineServiceContract<PoObjectiveLinkService>()('po/objective-link', {
  scope: 'host',
  description: 'Verify current objective revision and holder authority for a blocker link.',
});
