import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { operationalProjection } from '@agimon-ai/po-core/intelligence';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { and, desc, eq } from 'drizzle-orm';

import { sha256Hex } from '../authority';
import { sharedMetric } from '../objectiveBook/measurements';
import type { ObjectiveBookReader } from '../objectiveBook/type';
import { store } from '../storage';

/** Only the current holder's visible readings. Never include proof keys or review text. */
export function objectiveSource(scope: PoServerScopeService, book: ObjectiveBookReader, db: ScopedPoDbNamespace) {
  return operationalProjection('po-intelligence', async (out) => {
    const check = scope.resolve(PO_POSITIONS_CONTRACT)?.verifyCaller({ sessionId: out.sessionId, main: true });
    if (!check?.ok || check.position.workspaceId !== out.workspaceId) {
      out.partial();
      return;
    }
    const { id, tenure } = check.position;
    const position = {
      authorityPartition: out.authorityPartition,
      kind: 'position' as const,
      ownerType: 'workspace',
      ownerId: out.workspaceId,
      id,
    };
    const objectives = await book.list({ ownerType: 'position', ownerId: id });
    if (objectives.length > 50) out.partial();
    for (const { key, revision } of objectives.slice(0, 50)) {
      const entity = { authorityPartition: out.authorityPartition, kind: 'objective' as const, ...key, revision };
      out.node(entity);
      const binding = await sharedMetric(db, key);
      if (binding) {
        const metric = {
          authorityPartition: out.authorityPartition,
          kind: 'metric' as const,
          ownerType: 'session',
          ownerId: out.sessionId,
          id: sha256Hex(
            JSON.stringify([key.ownerType, key.ownerId, key.objectiveId, binding.sourceId, binding.metricId]),
          ),
        };
        out.node(metric);
        out.edge(entity, metric, 'sharedMetric');
      }
      const status = await book.status(key);
      out.edge(position, entity, status.value === undefined ? 'measurementUnavailable' : 'measured');
      const readings = await store(db).list('readings', (t) => ({
        where: and(
          eq(t.owner_type, 'position'),
          eq(t.owner_id, id),
          eq(t.objective_id, key.objectiveId),
          eq(t.revision, revision),
        ),
        order: [desc(t.period_start), t.reading_id],
        limit: 20,
      }));
      for (const row of readings) {
        const reading = {
          ...position,
          kind: 'reading' as const,
          ownerType: 'position',
          ownerId: id,
          id: row.reading_id,
        };
        out.node(reading);
        out.edge(reading, entity, row.proof);
      }
    }
    const reviews = await store(db).list('daily_reviews', (t) => ({
      where: and(eq(t.position_id, id), eq(t.tenure, tenure)),
      order: [desc(t.review_day)],
      limit: 30,
    }));
    for (const row of reviews) {
      const review = { ...position, kind: 'review' as const, ownerType: 'position', ownerId: id, id: row.review_day };
      out.node(review);
      out.edge(review, position, row.outcome);
      out.edge(review, position, 'measurement:' + row.measurement_disposition);
    }
  });
}

export const objectiveSources = new WeakMap<ObjectiveBookReader, ReturnType<typeof objectiveSource>>();
