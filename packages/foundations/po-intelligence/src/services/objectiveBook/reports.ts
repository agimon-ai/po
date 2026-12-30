import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { and, desc, eq } from 'drizzle-orm';

import type { ObjectivePeriod } from '../objectivePeriod/type';
import { store } from '../storage';
import type { TeamRow } from './team';

/** What a position and its team looked like when a period closed. A later correction adds a version. */
export interface ObjectiveReport {
  readonly positionId: string;
  readonly period: ObjectivePeriod;
  readonly version: number;
  readonly createdAt: number;
  /** The position itself first, then everyone below it at that time. */
  readonly rows: readonly TeamRow[];
}

export interface ObjectiveReports {
  save(report: Pick<ObjectiveReport, 'positionId' | 'period' | 'rows'>): Promise<ObjectiveReport>;
  /** The newest version for one period, or for the newest period. Check who may see each row before you pass it on. */
  read(positionId: string, periodStart?: number): Promise<ObjectiveReport | undefined>;
}

interface ReportRow {
  position_id: string;
  period_start: number;
  period_end: number;
  version: number;
  body_json: string;
  created_at: number;
}

const toReport = (row: ReportRow): ObjectiveReport => ({
  positionId: row.position_id,
  period: { start: Number(row.period_start), end: Number(row.period_end) },
  version: Number(row.version),
  createdAt: Number(row.created_at),
  rows: (JSON.parse(row.body_json) as { rows: readonly TeamRow[] }).rows,
});

export function createReports(connection: ScopedPoDbNamespace, now: () => number): ObjectiveReports {
  return {
    save: ({ positionId, period, rows }) =>
      connection.transaction(async (tx) => {
        const last = await store(tx).first('reports', (t) => ({
          where: and(eq(t.position_id, positionId), eq(t.period_start, period.start)),
          order: [desc(t.version)],
        }));
        const version = Number(last?.version ?? 0) + 1;
        const createdAt = now();
        await store(tx).insert('reports', {
          position_id: positionId,
          period_start: period.start,
          period_end: period.end,
          version: version,
          body_json: JSON.stringify({ rows }),
          created_at: createdAt,
        });
        return { positionId, period, version, createdAt, rows };
      }),
    async read(positionId, periodStart) {
      const row = await store(connection).first('reports', (t) => ({
        where: and(
          eq(t.position_id, positionId),
          periodStart === undefined ? undefined : eq(t.period_start, periodStart),
        ),
        order: [desc(t.period_end), desc(t.version)],
      }));
      return row && toReport(row);
    },
  };
}
