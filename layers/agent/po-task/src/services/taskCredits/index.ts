import type {
  PoMeasurementSource,
  PoMeasurementObjectiveRef,
  PoMeasurementMetricRef,
} from '@agimon-ai/po-core/hubChannel';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';

import type { TaskDocument } from '../../models/task';
import { queries } from './queries';

interface Snapshot {
  workspaceId: string;
  sessionId: string;
  document: TaskDocument;
  covered: boolean;
  seatId?: string;
  organizational?: boolean;
}
type Reader = () => Snapshot | undefined;
export const TaskCredits = defineServiceContract<{ attach(read: Reader): { changed(): void; dispose(): void } }>()(
  'po/task/credits',
  { scope: 'host', description: 'Project committed routine evidence for approved objective measurements.' },
);
const id = 'task_credits';
function link({
  objectiveRef: o,
  metricRef: m,
}: {
  objectiveRef?: PoMeasurementObjectiveRef;
  metricRef?: PoMeasurementMetricRef;
}) {
  if (o && m?.sourceId === id && m.metricId)
    return sha256(JSON.stringify([o.ownerType, o.ownerId, o.objectiveId, m.metricId]));
  return undefined;
}
export function taskCredits(db: ScopedPoDbNamespace, changed: () => void, failed: (error: unknown) => void) {
  const readers = new Set<Reader>();
  async function project({ workspaceId, sessionId, document }: Snapshot) {
    if (
      !document.tasks.some(
        (t) => t.binding?.metricRef?.sourceId === id || t.credits?.some((c) => c.metricRef?.sourceId === id),
      )
    )
      return;
    await db.transaction(async (tx) => {
      const cursor = await queries(tx)
        .selectCursor()
        .where(sql`workspace_id=${workspaceId} AND session_id=${sessionId}`)
        .then((rows) => rows[0]);
      if (cursor && Number(cursor.revision) > document.rev) throw new Error('Task revision regressed');
      if (cursor && Number(cursor.revision) === document.rev) return;
      for (const { binding, credits } of document.tasks) {
        if (!binding) continue;
        for (const credit of credits ?? []) {
          const hash = link(credit);
          if (!hash || !credit.evidenceHashes.length) continue;
          const evidence = sha256(JSON.stringify(credit.evidenceHashes.toSorted()));
          await queries(tx).insertFacts({
            workspace_id: workspaceId,
            session_id: sessionId,
            binding_id: binding.key,
            definition_hash: credit.definition,
            evidence_hash: evidence,
            link_hash: hash,
            completed_at: Date.parse(credit.completedAt),
          });
        }
      }
      await queries(tx).insertCursor({ workspace_id: workspaceId, session_id: sessionId, revision: document.rev });
    });
  }
  function bindings() {
    return [...readers].flatMap((read) => {
      const snapshot = read();
      if (!snapshot) return [];
      return snapshot.document.tasks.flatMap(({ binding, status }) => {
        if (!binding?.metricRef || !binding.objectiveRef || !link(binding) || status === 'deleted') return [];
        const owner = binding.objectiveRef;
        if (
          owner.ownerType === 'workspace'
            ? owner.ownerId !== snapshot.workspaceId
            : owner.ownerType === 'organization'
              ? !snapshot.organizational || owner.ownerId !== 'org'
              : owner.ownerId !== snapshot.seatId
        )
          return [];
        return [{ read, snapshot, binding, owner, metric: binding.metricRef.metricId }];
      });
    });
  }
  const source: PoMeasurementSource = {
    id,
    title: 'Verified routine executions',
    get metrics() {
      return [
        ...new Set(
          bindings()
            .filter((b) => b.snapshot.covered)
            .map((b) => b.metric),
        ),
      ].map((metric) => ({
        id: metric,
        title: metric,
        kind: 'count' as const,
        unit: 'executions',
      }));
    },
    async read(request, signal) {
      const unavailable = { state: 'unavailable' } as const;
      if (signal.aborted || request.unit !== 'executions' || !(request.start < request.end)) return unavailable;
      const matches = () =>
        bindings().filter(
          (b) =>
            b.metric === request.metricId &&
            b.owner.ownerType === request.ownerType &&
            b.owner.ownerId === request.ownerId &&
            b.owner.objectiveId === request.objectiveId,
        );
      const rows = matches();
      if (rows.length !== 1 || !rows[0]?.snapshot.covered) return unavailable;
      const { snapshot, binding, read } = rows[0]!;
      try {
        await project(snapshot);
        const { workspaceId, sessionId } = snapshot;
        const row = await queries(db)
          .rows<{ amount: number }>(
            sql`SELECT COUNT(*) AS amount FROM ${queries(db).tables.facts} WHERE workspace_id=${workspaceId} AND session_id=${sessionId} AND binding_id=${binding.key} AND definition_hash=${binding.definition} AND link_hash=${link(binding)!} AND completed_at>=${request.start} AND completed_at<${request.end}`,
          )
          .then((rows) => rows[0]);
        const current = matches();
        if (
          !row ||
          signal.aborted ||
          current.length !== 1 ||
          !current[0]?.snapshot.covered ||
          current[0].read !== read ||
          current[0].snapshot.document !== snapshot.document
        )
          return unavailable;
        return {
          state: 'known',
          amount: Number(row.amount),
          proof: 'measured',
          reference: sha256(
            JSON.stringify([
              workspaceId,
              sessionId,
              binding.key,
              binding.definition,
              request.start,
              request.end,
              snapshot.document.rev,
            ]),
          ),
        };
      } catch (error) {
        failed(error);
        return unavailable;
      }
    },
  };
  return {
    source,
    attach(read: Reader) {
      readers.add(read);
      function refresh() {
        const snapshot = read();
        if (snapshot)
          void project(snapshot).then(() => {
            if (readers.has(read)) changed();
          }, failed);
      }
      refresh();
      return {
        changed: refresh,
        dispose() {
          readers.delete(read);
          changed();
        },
      };
    },
  };
}
