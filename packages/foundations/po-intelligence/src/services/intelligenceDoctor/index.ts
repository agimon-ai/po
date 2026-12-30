import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';

import { teamBelow } from '../objectiveBook/team';
import { listFindings, type Finding } from '../operationalDiagnostics';

export interface DoctorOptions {
  sessionId: string;
  resolve: () => IntelligenceAuthorityContext | undefined;
  chart: () => PoPositionsService | undefined;
  connection: () => ScopedPoDbTransaction | undefined;
}
export type Scope = 'self' | 'position' | 'managed' | 'workspace' | 'host';

function caller(options: DoctorOptions) {
  const { sessionId } = options;
  const auth = options.resolve();
  const chart = options.chart();
  if (
    !chart ||
    !auth?.trustedAssistant ||
    auth.sessionId !== sessionId ||
    !auth.workspaceId ||
    !auth.partitionKey ||
    !auth.sessionGeneration
  )
    return;
  const check = chart.verifyCaller({ sessionId, main: true });
  if (!check.ok) return;
  const seat = check.position;
  if (!seat.tenureOpen || seat.holderSessionId !== sessionId || seat.workspaceId !== auth.workspaceId) return;
  return { auth, chart, seat, stamp: JSON.stringify([auth, seat.id, seat.tenure, seat.revision]) };
}

/** Only position objective health and blocker status have a supervisory audience. */
const teamSources = ['po-intelligence', 'po-blocker'];
export function bindDoctor(options: DoctorOptions, guard: () => void) {
  const bound = caller(options);
  return async (scope: Scope = 'managed', depth = 2) => {
    guard();
    const db = options.connection();
    function audience() {
      const live = caller(options);
      if (!live || live.stamp !== bound?.stamp || live.chart !== bound.chart || !db || options.connection() !== db)
        throw new Error('Doctor authority or storage unavailable.');
      const { auth, chart, seat } = live;
      if ((scope === 'workspace' || scope === 'host') && !auth.grants.includes('intelligenceDoctor:' + scope))
        throw new Error('Diagnostic entitlement required.');
      const targets = [{ id: seat.id, sessionId: options.sessionId, tenure: seat.tenure, direct: true, self: true }];
      const sources = teamSources.filter((id) => auth.grants.includes('intelligenceDoctor:managed:' + id));
      if (scope !== 'self' && scope !== 'position' && sources.length) {
        const below = teamBelow(chart, seat.id);
        for (const position of chart.list()) {
          const relation = below.get(position.id);
          const sessionId = position.holderSessionId;
          if (
            !relation ||
            (!relation.direct && depth === 1) ||
            !sessionId ||
            !position.tenureOpen ||
            position.workspaceId !== auth.workspaceId
          )
            continue;
          const check = chart.verifyCaller({ sessionId, main: true });
          if (
            !check.ok ||
            check.position.id !== position.id ||
            check.position.tenure !== position.tenure ||
            check.position.holderSessionId !== sessionId ||
            !check.position.tenureOpen ||
            check.position.workspaceId !== auth.workspaceId
          )
            continue;
          targets.push({ id: position.id, sessionId, tenure: position.tenure, direct: relation.direct, self: false });
        }
      }
      return { targets, sources, workspaceId: seat.workspaceId };
    }
    if (!db) throw new Error('Doctor storage unavailable.');
    const before = audience();
    const issues: Finding[] = [];
    const counts = new Map<string, number>();
    for (const target of before.targets) {
      guard();
      const rows = await listFindings(db, JSON.stringify([before.workspaceId, target.sessionId]));
      for (const row of rows) {
        if (row.positionId !== target.id || row.tenure !== target.tenure) continue;
        if (target.self) {
          issues.push(row);
          continue;
        }
        if (!before.sources.includes(row.sourceId)) continue;
        if (!target.direct) {
          counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
          continue;
        }
        // Canonical keys embed the report's private partition, not a supervisory reference.
        issues.push({ ...row, entities: ['position:' + target.id], evidence: [row.sourceId + ':' + row.id] });
      }
    }
    guard();
    if (JSON.stringify(before) !== JSON.stringify(audience())) throw new Error('Doctor reporting authority changed.');
    return { issues, aggregates: Array.from(counts, ([category, count]) => ({ category, count })) };
  };
}
