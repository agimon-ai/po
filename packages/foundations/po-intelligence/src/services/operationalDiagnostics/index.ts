import {
  operationalGraphKey as key,
  type PoOperationalGraphPage,
  type PoOperationalGraphRecord,
} from '@agimon-ai/po-core/intelligence';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';

import { sha256Hex } from '../authority';
import { currentFindings } from '../storage';

export interface Finding {
  id: string;
  severity: 'warning' | 'error';
  category: string;
  entities: string[];
  tenure: number | null;
  positionId: string | null;
  firstObservedAt: number;
  lastObservedAt: number;
  evidence: string[];
  confidence: 'confirmed' | 'derived';
  sourceId: string;
  action: string;
  requiredAuthority: string;
  verification: string;
}

type Edge = Extract<PoOperationalGraphRecord, { kind: 'edge' }>;

/** Negative joins require complete coverage from the corresponding owner. */
export function diagnose(partition: string, pages: readonly PoOperationalGraphPage[], now: number): Finding[] {
  const ready = new Set(pages.filter((p) => p.coverage.state === 'ready').map((p) => p.coverage.sourceId));
  const edges = pages.flatMap(({ coverage, records }) =>
    records.filter(
      (r): r is Edge =>
        coverage.state === 'ready' &&
        r.sourceId === coverage.sourceId &&
        r.kind === 'edge' &&
        r.confidence === 'confirmed' &&
        r.tombstonedAt === undefined &&
        r.from.authorityPartition === partition &&
        r.to.authorityPartition === partition,
    ),
  );
  const seat = edges.find((e) => e.sourceId === 'po-network' && e.relation === 'holds' && e.to.kind === 'position');
  const positionId = seat?.to.kind === 'position' ? seat.to.id : null;
  const current =
    seat &&
    edges.find((e) => e.sourceId === 'po-network' && e.relation === 'currentTenure' && key(e.from) === key(seat.to))
      ?.to;
  const tenure =
    current?.kind === 'handoff' && current.ownerId === positionId && Number.isSafeInteger(Number(current.id))
      ? Number(current.id)
      : null;
  const targets = (source: string, relation: string) =>
    new Set(edges.filter((e) => e.sourceId === source && e.relation === relation).map((e) => key(e.to)));
  const shared = targets('po-intelligence', 'sharedMetric');
  const verified = targets('po-task', 'verified');
  const findings = new Map<string, Finding>();
  function report(sourceId: string, category: string, action: string, edge?: Edge, derived = false) {
    const entities = edge ? [key(edge.from), key(edge.to)] : [];
    const id = sha256Hex(JSON.stringify([partition, positionId, tenure, sourceId, category, entities]));
    const position = edge && [edge.from, edge.to].find((e) => e.kind === 'position');
    findings.set(id, {
      id,
      sourceId,
      category,
      entities,
      tenure,
      positionId: position?.kind === 'position' ? position.id : positionId,
      severity: ['failed', 'exhausted', 'recovery-overdue', 'overdue'].includes(category) ? 'error' : 'warning',
      confidence: derived ? 'derived' : 'confirmed',
      firstObservedAt: now,
      lastObservedAt: now,
      evidence: edge ? [sourceId + ':' + edge.sourceRevision, ...entities] : [sourceId],
      action: sourceId + ': ' + action,
      requiredAuthority: sourceId + ':owner',
      verification: 'Confirm ready source coverage and absence of ' + category + ' on the next projection.',
    });
  }
  for (const { coverage } of pages)
    if (coverage.state !== 'ready') report(coverage.sourceId, coverage.state, 'Restore complete graph coverage');
  if (ready.has('po-network') && tenure === null)
    report('po-network', 'tenureGap', 'Verify position assignment and current tenure', seat, true);
  for (const e of edges) {
    const { sourceId, from, to, relation: r } = e;
    const issue = (action: string, category = r, derived = false) => report(sourceId, category, action, e, derived);
    switch (sourceId) {
      case 'po-profile':
        if (['missingAppliedKpi', 'staleAppliedKpi', 'removedConfiguredKpi', 'profileUnavailable'].includes(r))
          issue('Compare configured and applied profile KPIs');
        break;
      case 'po-routine':
        if (['missingTask', 'staleBinding', 'duplicateTask'].includes(r)) issue('Reconcile standing task bindings');
        if (r === 'expectsMetric' && ready.has('po-intelligence') && !shared.has(key(to)))
          issue('Verify objective metric sharing', 'missingSharedMetric', true);
        break;
      case 'po-intelligence':
        if (r === 'measurementUnavailable') issue('Check objective readings and metric access');
        if (from.kind === 'review') {
          if (r === 'missed' || r === 'measurement:missed') issue('Review the missed period', 'missed');
          if (['measurement:unknown', 'measurement:measurement_unavailable', 'measurement:blocked'].includes(r))
            issue('Check review measurement evidence');
        }
        break;
      case 'po-task':
        if (to.kind === 'handoff' && ['failed', 'stale', 'abandoned'].includes(r))
          issue('Verify delegation status with the assignee', 'staleHandoff');
        if (to.kind === 'task' && ['failed', 'abandoned'].includes(r))
          issue('Inspect task failure and recovery options');
        if (to.kind === 'task' && r === 'completed' && !verified.has(key(to)))
          issue('Check completion evidence', 'unverifiedCompletion', true);
        if (
          from.kind === 'task' &&
          r === 'due' &&
          to.kind === 'wake' &&
          /^due:\d+$/.test(to.id) &&
          Number(to.id.slice(4)) <= now
        )
          issue('Check overdue task progress', 'overdueTask', true);
        break;
      case 'po-blocker':
        if (r === 'exhausted') issue('Inspect exhausted recovery attempts');
        if (
          r === 'due' &&
          to.kind === 'wake' &&
          /^(retry|escalation):\d+$/.test(to.id) &&
          Number(to.id.split(':')[1]) <= now
        )
          issue('Check overdue retry or escalation', 'overdue', true);
        break;
      case 'po-wake':
        if (['repeated-unchanged', 'recovery-overdue', 'recovery-unverified'].includes(r))
          issue('Inspect wake receipts and verify recovery progress');
        break;
    }
  }
  return [...findings.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Only the published generation, never stale rows from unavailable sources. */
export async function listFindings(db: ScopedPoDbTransaction, partition: string): Promise<Finding[]> {
  const rows = await currentFindings(db, partition);
  return rows.map((row) => JSON.parse(row.payload) as Finding);
}
