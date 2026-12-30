import type {
  PoOperationalGraphIdentity as Identity,
  PoOperationalGraphRecord,
  PoOperationalGraphPage,
  PoOperationalGraphRequest,
} from './operationalGraph';
import { defineServerQuery } from './serverScope';

export interface OperationalProjection {
  node(entity: Identity): void;
  edge(from: Identity, to: Identity, relation: string): void;
  partial(): void;
  session: Identity;
  workspaceId: string;
  sessionId: string;
  authorityPartition: string;
}

export type OperationalRead = PoOperationalGraphRequest & { afterRevision?: number };
export function operationalQuery(sourceId: string) {
  return defineServerQuery<OperationalRead, Promise<PoOperationalGraphPage>>('po/operational/' + sourceId);
}

/** Session answers never leave their scope. A changed read invalidates the snapshot rather than pretending to have a delta log. */
export function operationalProjection(sourceId: string, project: (output: OperationalProjection) => Promise<void>) {
  let revision = 0;
  let previous = '';
  let observedAt = 0;
  return async (request: OperationalRead): Promise<PoOperationalGraphPage> => {
    const { authorityPartition, limit } = request;
    const [workspaceId, sessionId] = JSON.parse(authorityPartition);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500 ||
      typeof workspaceId !== 'string' ||
      typeof sessionId !== 'string' ||
      !workspaceId ||
      !sessionId
    )
      throw new RangeError('Invalid operational request');
    const records: PoOperationalGraphRecord[] = [];
    let partial = false;
    const base = { sourceId, sourceRevision: 0, observedAt: 0, confidence: 'confirmed' as const };
    function add(record: PoOperationalGraphRecord) {
      if (records.length >= 2000) {
        partial = true;
        return;
      }
      records.push(record);
    }
    await project({
      workspaceId,
      sessionId,
      authorityPartition,
      session: { authorityPartition, kind: 'session', ownerType: 'workspace', ownerId: workspaceId, id: sessionId },
      node: (entity) => add({ ...base, kind: 'node', entity }),
      edge: (from, to, relation) => add({ ...base, kind: 'edge', from, to, relation, approved: false }),
      partial: () => {
        partial = true;
      },
    });
    const text = JSON.stringify([authorityPartition, records, partial]);
    if (text !== previous) {
      revision++;
      observedAt = Date.now();
      previous = text;
    }
    const offset = Number(request.cursor ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('Invalid cursor');
    const changed = request.afterRevision !== undefined && request.afterRevision !== revision;
    return {
      coverage: { sourceId, state: changed ? 'unavailable' : partial ? 'partial' : 'ready', sourceRevision: revision },
      records:
        request.afterRevision !== undefined
          ? []
          : records
              .slice(offset, offset + limit)
              .map((record) => ({ ...record, sourceRevision: revision, observedAt })),
      ...(request.afterRevision === undefined && records.length > offset + limit
        ? { nextCursor: String(offset + limit) }
        : {}),
    };
  };
}
