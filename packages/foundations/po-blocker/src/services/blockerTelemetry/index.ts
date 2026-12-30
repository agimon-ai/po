import { createPoTelemetry } from '@agimon-ai/po-core/telemetry';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';

import { resumptionAttemptCap } from '../blockerResumption';
import { openCondition } from '../blockerStore';
import { queries } from '../blockerStore/queries';

export async function blockerSnapshot(db: ScopedPoDbTransaction, now: number) {
  const age = (at: number | null) => (at === null ? 0 : Math.max(0, now - Number(at)));
  const metrics: Record<string, number> = {};
  const rows = await queries(db).rows<{
    bucket: string;
    total: number;
    oldest: number;
    retry: number | null;
    escalation: number | null;
  }>(
    sql`SELECT CASE WHEN category IN ('technical','access','internalDependency','information','externalDependency','decision') THEN category ELSE 'other' END AS bucket, COUNT(*) AS total,MIN(created_at) AS oldest,MIN(next_retry_at) AS retry,MIN(next_escalation_at) AS escalation FROM ${queries(db).tables.items} WHERE ${openCondition} AND purged_at IS NULL GROUP BY 1`,
  );
  for (const category of [
    'technical',
    'access',
    'internalDependency',
    'information',
    'externalDependency',
    'decision',
    'other',
  ]) {
    const row = rows.find((r) => r.bucket === category);
    metrics['open_' + category] = Number(row?.total ?? 0);
    metrics['oldest_ms_' + category] = age(row?.oldest ?? null);
  }
  metrics.deadline_lateness_ms = Math.max(0, ...rows.map((r) => Math.max(age(r.retry), age(r.escalation))));
  // Generations advance even when an ineligible attempt reuses its slot.
  const a = await queries(db)
    .rows<{
      claims: number;
      admitted: number;
      pending: number;
      uncertain: number;
    }>(
      sql`SELECT SUM(generation) AS claims,SUM(admissions) AS admitted,SUM(active) AS pending,SUM(unknowns) AS uncertain FROM ( SELECT MAX(claim_generation) AS generation,COUNT(CASE WHEN outcome='retry' THEN 1 END) AS admissions, COUNT(CASE WHEN outcome IS NULL THEN 1 END) AS active,COUNT(CASE WHEN outcome='uncertain' THEN 1 END) AS unknowns FROM ${queries(db).tables.attempts} JOIN ${queries(db).tables.items} USING(blocker_id) WHERE purged_at IS NULL GROUP BY blocker_id) AS totals`,
    )
    .then((rows) => rows[0]);
  metrics.claims = Number(a?.claims ?? 0);
  metrics.assessments_admitted = Number(a?.admitted ?? 0);
  metrics.assessments_pending = Number(a?.pending ?? 0);
  metrics.assessments_uncertain = Number(a?.uncertain ?? 0);
  if (metrics.claims) metrics.admission_ratio = metrics.assessments_admitted / metrics.claims;
  const deliveries = await queries(db).rows<{ bucket: string; total: number; oldest: number | null }>(
    sql`SELECT CASE WHEN r.state='pending' AND retry_count>=${resumptionAttemptCap} THEN 'failed' ELSE r.state END AS bucket, COUNT(*) AS total,MIN(e.timestamp) AS oldest FROM ${queries(db).tables.resumptions} r JOIN ${queries(db).tables.items} i ON i.blocker_id=r.blocker_id LEFT JOIN ${queries(db).tables.events} e ON e.blocker_id=r.blocker_id AND e.revision=r.resolution_gen WHERE i.purged_at IS NULL AND r.state IN ('pending','uncertain','delivered') GROUP BY 1`,
  );
  for (const state of ['pending', 'uncertain', 'failed', 'delivered']) {
    const row = deliveries.find((d) => d.bucket === state);
    metrics['resumptions_' + state] = Number(row?.total ?? 0);
    if (state !== 'delivered') metrics['oldest_' + state + '_ms'] = age(row?.oldest ?? null);
  }
  return metrics;
}
export function startBlockerTelemetry(db: ScopedPoDbTransaction) {
  const telemetry = createPoTelemetry({
    serviceName: 'po-blocker',
    packageName: '@agimon-ai/po-blocker',
    enableLogs: true,
    enableTraces: false,
  });
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function sample() {
    try {
      const snapshot = await blockerSnapshot(db, Date.now());
      if (!stopped) await telemetry.recordEvent('blocker.snapshot', snapshot);
    } catch {
      // Never forward database errors or disrupt recovery.
    }
    if (!stopped)
      timer = setTimeout(() => {
        void sample();
      }, 60000);
  }
  void sample();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await telemetry.shutdown().catch(() => undefined);
  };
}
