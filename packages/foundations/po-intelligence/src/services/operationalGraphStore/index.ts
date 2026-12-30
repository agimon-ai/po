import type { PoOperationalGraphPage, PoOperationalGraphRecord } from '@agimon-ai/po-core/intelligence';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { and, eq } from 'drizzle-orm';

import { diagnose, type Finding } from '../operationalDiagnostics';
import { store, advanceGeneration, clearOld, saveCoverage, graphRecords } from '../storage';

/** Source pointers change together. Incomplete sources retain their old generation but are never served stale. */
export function publish(
  db: ScopedPoDbNamespace,
  partition: string,
  pages: readonly PoOperationalGraphPage[],
  current: () => boolean,
) {
  return db.transaction(async (tx) => {
    await advanceGeneration(tx, partition);
    const row = await store(tx).first('graph_generations', (t) => ({ where: eq(t.partition_id, partition) }));
    if (!row) throw new Error('Missing graph generation');
    const generation = Number(row.generation);
    for (const { coverage, records } of pages) {
      const { sourceId, state } = coverage;
      if (state === 'ready') {
        for (const [index, record] of records.entries()) {
          const table = record.kind === 'node' ? 'graph_nodes' : 'graph_edges';
          await store(tx).insert(table, {
            partition_id: partition,
            generation,
            source_id: sourceId,
            ordinal: index,
            payload: JSON.stringify(record),
          });
        }
        for (const table of ['graph_nodes', 'graph_edges'] as const)
          await clearOld(tx, table, partition, sourceId, generation);
      }
      await saveCoverage(
        tx,
        { partition_id: partition, source_id: sourceId, generation, coverage: JSON.stringify(coverage) },
        state === 'ready',
      );
    }
    const rows = await graphRecords(tx, partition, generation);
    // One row per stable finding. Earlier generations retain history but are not served.
    const history = await store(tx).list('graph_findings', (t) => ({ where: eq(t.partition_id, partition) }));
    const prior = new Map(
      history.map(({ ordinal, payload }) => {
        const finding = JSON.parse(payload) as Finding;
        return [finding.id, { ordinal, finding }] as const;
      }),
    );
    let ordinal = history.length;
    for (const finding of diagnose(partition, pages, Date.now())) {
      const old = prior.get(finding.id);
      if (old) {
        finding.firstObservedAt = old.finding.firstObservedAt;
        finding.lastObservedAt = Math.max(finding.lastObservedAt, old.finding.lastObservedAt);
        await store(tx).update('graph_findings', { generation: generation, payload: JSON.stringify(finding) }, (t) =>
          and(eq(t.partition_id, partition), eq(t.source_id, finding.sourceId), eq(t.ordinal, old.ordinal)),
        );
      } else {
        await store(tx).insert('graph_findings', {
          partition_id: partition,
          generation: generation,
          source_id: finding.sourceId,
          ordinal: ordinal++,
          payload: JSON.stringify(finding),
        });
      }
    }
    if (!current()) throw new Error('Graph generation invalidated');
    return rows
      .map(({ payload }) => JSON.parse(payload) as PoOperationalGraphRecord)
      .filter((record) => record.tombstonedAt === undefined);
  });
}
