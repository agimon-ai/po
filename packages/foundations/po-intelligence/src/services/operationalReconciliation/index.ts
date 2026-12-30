import {
  operationalGraphKey,
  type OperationalRead,
  type PoOperationalGraphIdentity as Identity,
  type PoOperationalGraphPage,
  type PoOperationalGraphRecord as RecordEntry,
} from '@agimon-ai/po-core/intelligence';

import { unavailable } from '../operationalHealth';

// Copy only the contract fields. A provider can return structurally compatible objects with private extras.
function identity(entity: Identity): Identity {
  const { authorityPartition, kind } = entity;
  if (kind === 'task')
    return {
      authorityPartition,
      kind,
      workspaceId: entity.workspaceId,
      sessionId: entity.sessionId,
      taskId: entity.taskId,
    };
  const { ownerId, ownerType } = entity;
  if (kind === 'objective')
    return {
      authorityPartition,
      kind,
      ownerId,
      ownerType: entity.ownerType,
      objectiveId: entity.objectiveId,
      revision: entity.revision,
    };
  return { authorityPartition, kind, ownerId, ownerType, id: entity.id };
}
function detached(record: RecordEntry): RecordEntry {
  const { sourceId, sourceRevision, observedAt, tombstonedAt, confidence } = record;
  const base = {
    sourceId,
    sourceRevision,
    observedAt,
    confidence,
    ...(tombstonedAt === undefined ? {} : { tombstonedAt }),
  };
  return record.kind === 'node'
    ? { ...base, kind: 'node', entity: identity(record.entity) }
    : {
        ...base,
        kind: 'edge',
        from: identity(record.from),
        to: identity(record.to),
        relation: record.relation,
        approved: confidence === 'confirmed' && record.approved === true,
      };
}
function key(record: RecordEntry) {
  return record.kind === 'node'
    ? operationalGraphKey(record.entity)
    : JSON.stringify([operationalGraphKey(record.from), record.relation, operationalGraphKey(record.to)]);
}

/** A snapshot must have one watermark. Replay deltas until the owner attests to an unchanged watermark. */
export async function reconcile(
  sourceId: string,
  authorityPartition: string,
  read: (request: OperationalRead) => Promise<PoOperationalGraphPage>,
  signal: AbortSignal,
): Promise<PoOperationalGraphPage> {
  const staged = new Map<string, RecordEntry>();
  let cursor: string | undefined;
  let afterRevision: number | undefined;
  let watermark: number | undefined;
  for (let i = 0; i < 32; i++) {
    signal.throwIfAborted();
    const page = await read({
      authorityPartition,
      limit: 250,
      ...(cursor === undefined ? {} : { cursor }),
      ...(afterRevision === undefined ? {} : { afterRevision }),
    });
    signal.throwIfAborted();
    const { records, nextCursor } = page;
    const { sourceId: owner, state, sourceRevision } = page.coverage;
    const coverage = { sourceId: owner, state, sourceRevision } as typeof page.coverage;
    if (coverage.sourceId !== sourceId || records.length > 250) return unavailable(sourceId);
    if (coverage.state !== 'ready') return { coverage, records: [] };
    const revision = coverage.sourceRevision;
    if (
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      (watermark !== undefined && watermark !== revision) ||
      revision < (afterRevision ?? 0)
    )
      return unavailable(sourceId);
    watermark = revision;
    for (const raw of records) {
      const record = detached(raw);
      if (
        record.sourceId !== sourceId ||
        !Number.isSafeInteger(record.sourceRevision) ||
        record.sourceRevision < 0 ||
        record.sourceRevision > revision ||
        JSON.stringify(record).length > 4096 ||
        (record.kind === 'node' ? [record.entity] : [record.from, record.to]).some(
          (e) => e.authorityPartition !== authorityPartition,
        )
      )
        return unavailable(sourceId);
      const id = key(record);
      const prior = staged.get(id);
      if (
        !prior ||
        prior.sourceRevision < record.sourceRevision ||
        (prior.sourceRevision === record.sourceRevision && record.tombstonedAt !== undefined)
      )
        staged.set(id, record);
    }
    cursor = nextCursor;
    if (cursor !== undefined) continue;
    if (afterRevision === revision)
      return {
        coverage,
        records: [...staged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, record]) => record),
      };
    afterRevision = revision;
    watermark = undefined;
  }
  return unavailable(sourceId);
}
