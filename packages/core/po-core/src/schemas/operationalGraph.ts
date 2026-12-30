import { Effect, type Scope } from 'effect';

import { defineServiceContract } from './serverScope';

export type PoOperationalAuthorityPartition = string;
export type PoOperationalSourceRevision = number;

export type PoOperationalGraphIdentity = { readonly authorityPartition: PoOperationalAuthorityPartition } & (
  | { readonly kind: 'task'; readonly workspaceId: string; readonly sessionId: string; readonly taskId: number }
  | {
      readonly kind: 'objective';
      readonly ownerType: 'organization' | 'workspace' | 'position';
      readonly ownerId: string;
      readonly objectiveId: string;
      readonly revision: number;
    }
  | {
      readonly kind:
        | 'workspace'
        | 'session'
        | 'kpi'
        | 'binding'
        | 'credit'
        | 'metric'
        | 'position'
        | 'profile'
        | 'routine'
        | 'blocker'
        | 'wake'
        | 'handoff'
        | 'reading'
        | 'review'
        | 'attempt'
        | 'check';
      readonly ownerType: string;
      readonly ownerId: string;
      readonly id: string;
    }
);

/** Revision belongs to the observation, not to the objective's stable key. */
export function operationalGraphKey(entity: PoOperationalGraphIdentity): string {
  const prefix = [entity.authorityPartition, entity.kind];
  if (entity.kind === 'task') {
    if (!Number.isSafeInteger(entity.taskId)) throw new RangeError('Expected a safe integer task ID');
    return JSON.stringify([...prefix, entity.workspaceId, entity.sessionId, entity.taskId]);
  }
  return JSON.stringify([
    ...prefix,
    entity.ownerType,
    entity.ownerId,
    entity.kind === 'objective' ? entity.objectiveId : entity.id,
  ]);
}

export type PoOperationalGraphCoverage = { readonly sourceId: string } & (
  | { readonly state: 'ready' | 'partial'; readonly sourceRevision: PoOperationalSourceRevision }
  | { readonly state: 'unavailable' | 'missingSource'; readonly sourceRevision: PoOperationalSourceRevision | null }
);

export interface PoOperationalGraphProvenance {
  readonly sourceId: string;
  readonly sourceRevision: PoOperationalSourceRevision;
  readonly observedAt: number;
  readonly tombstonedAt?: number;
}

/** Only owner-approved confirmed links can inform decisions. Never project private payloads. */
export type PoOperationalGraphRecord = PoOperationalGraphProvenance & {
  readonly confidence: 'confirmed' | 'derived' | 'suggested' | 'ambiguous';
} & (
    | { readonly kind: 'node'; readonly entity: PoOperationalGraphIdentity }
    | {
        readonly kind: 'edge';
        readonly from: PoOperationalGraphIdentity;
        readonly to: PoOperationalGraphIdentity;
        readonly relation: string;
        readonly approved: boolean;
      }
  );

export interface PoOperationalGraphRequest {
  readonly authorityPartition: PoOperationalAuthorityPartition;
  readonly cursor?: string;
  readonly limit: number;
}

export interface PoOperationalGraphPage {
  readonly coverage: PoOperationalGraphCoverage;
  readonly records: readonly PoOperationalGraphRecord[];
  readonly nextCursor?: string;
}

/** Host-owned read projection only. Never capture a session capability. */
export interface PoOperationalGraphSource {
  readonly sourceId: string;
  snapshot(request: PoOperationalGraphRequest, signal: AbortSignal): Promise<PoOperationalGraphPage>;
  delta(
    request: PoOperationalGraphRequest & { readonly afterRevision: PoOperationalSourceRevision },
    signal: AbortSignal,
  ): Promise<PoOperationalGraphPage>;
}

export interface PoOperationalGraphSourcesService {
  register(source: PoOperationalGraphSource): Effect.Effect<void, never, Scope.Scope>;
}

/** Each binding owns a distinct generation, even when re-registering the same adapter. */
export function createOperationalGraphSources() {
  const bindings = new Map<string, { source: PoOperationalGraphSource }>();
  const register: PoOperationalGraphSourcesService['register'] = (source) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const binding = { source };
        bindings.set(source.sourceId, binding);
        return binding;
      }),
      (binding) =>
        Effect.sync(() => {
          if (bindings.get(source.sourceId) === binding) bindings.delete(source.sourceId);
        }),
    ).pipe(Effect.asVoid);

  async function read(
    sourceId: string,
    request: PoOperationalGraphRequest & { readonly afterRevision?: number },
    signal: AbortSignal,
  ): Promise<PoOperationalGraphPage> {
    if (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 500)
      throw new RangeError('Expected a page limit of 1–500');
    const binding = bindings.get(sourceId);
    if (!binding) return { coverage: { sourceId, state: 'missingSource', sourceRevision: null }, records: [] };
    const page =
      request.afterRevision === undefined
        ? await binding.source.snapshot(request, signal)
        : await binding.source.delta({ ...request, afterRevision: request.afterRevision }, signal);
    if (
      bindings.get(sourceId) !== binding ||
      page.coverage.sourceId !== sourceId ||
      page.records.length > request.limit ||
      page.records.some(
        (record) =>
          record.sourceId !== sourceId ||
          (record.kind === 'node'
            ? record.entity.authorityPartition !== request.authorityPartition
            : record.from.authorityPartition !== request.authorityPartition ||
              record.to.authorityPartition !== request.authorityPartition),
      )
    ) {
      return { coverage: { sourceId, state: 'unavailable', sourceRevision: null }, records: [] };
    }
    return page;
  }
  return { register, read };
}

/** Session provider rechecks visibility on every page; callers cannot choose their authority. */
export interface PoOperationalGraphService {
  query(
    request: Omit<PoOperationalGraphRequest, 'authorityPartition'>,
    signal: AbortSignal,
  ): Promise<{
    readonly coverage: readonly PoOperationalGraphCoverage[];
    readonly records: readonly PoOperationalGraphRecord[];
    readonly nextCursor?: string;
  }>;
}

export const PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT = defineServiceContract<PoOperationalGraphSourcesService>()(
  'po/operational-graph-source',
  {
    scope: 'host',
    description: 'Register host-owned read projections for operational intelligence.',
  },
);
export const PO_OPERATIONAL_GRAPH_CONTRACT = defineServiceContract<PoOperationalGraphService>()(
  'po/operational-graph',
  {
    scope: 'session',
    description: 'Read visible operational relationships and source coverage.',
  },
);
