import type { PoContextContribution } from '@agimon-ai/po-core/contextContributions';
import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import {
  operationalGraphKey,
  type PoOperationalGraphIdentity as Entity,
  type PoOperationalGraphRecord as Row,
  type PoOperationalGraphService,
  type IntelligenceAuthorityContext,
} from '@agimon-ai/po-core/intelligence';

import { IntelligenceNamespaceError } from '../../dataTypes/intelligenceNamespaceErrors';
import { sha256Hex } from '../authority';
import { owners } from '../operationalHealth';
import { visibility } from '../operationalVisibility';

export type OperationalMember =
  | 'context'
  | 'objectives'
  | 'routines'
  | 'blockers'
  | 'dependencies'
  | 'health'
  | 'related'
  | 'explain';

function denied(): never {
  throw new IntelligenceNamespaceError({
    code: 'authority-changed',
    message: 'Operational access is unavailable or has changed.',
  });
}

function matches(member: OperationalMember, row: Row) {
  const kinds = row.kind === 'node' ? [row.entity.kind] : [row.from.kind, row.to.kind];
  switch (member) {
    case 'health':
      return false;
    case 'objectives':
      return kinds.includes('objective') || row.sourceId === 'po-intelligence';
    case 'blockers':
      return kinds.includes('blocker');
    case 'routines':
      return kinds.includes('routine') || row.sourceId === 'po-routine';
    case 'dependencies':
      return (
        row.kind === 'edge' &&
        (['requires', 'blocks', 'blockedBy', 'assigned', 'dependsOn'].includes(row.relation) ||
          kinds.includes('handoff'))
      );
    case 'related':
      return row.kind === 'edge';
    default:
      return true;
  }
}

export function operationalContext(
  graph: PoOperationalGraphService,
  resolve: () => IntelligenceAuthorityContext | undefined,
  chart: () => PoPositionsService | undefined,
) {
  return async (member: OperationalMember, signal: AbortSignal, id?: string) => {
    const auth = resolve();
    if (!auth?.trustedAssistant) return denied();
    const access = visibility(resolve, chart);
    if (!access || !access.current()) return denied();
    const seat = chart()?.verifyCaller({ sessionId: auth.sessionId, main: true });
    const scope = JSON.stringify([
      auth.authorityFingerprint,
      auth.sessionGeneration,
      auth.partitionKey,
      seat?.ok ? [seat.position.id, seat.position.tenure] : null,
    ]);
    const ref = (entity: Entity) => {
      if (
        entity.authorityPartition !== access.partition ||
        (entity.kind === 'task'
          ? entity.sessionId !== auth.sessionId || entity.workspaceId !== auth.workspaceId
          : entity.ownerType === 'session' && entity.ownerId !== auth.sessionId)
      )
        return denied();
      const key =
        entity.kind === 'task' ? String(entity.taskId) : entity.kind === 'objective' ? entity.objectiveId : entity.id;
      return {
        id: sha256Hex(scope + operationalGraphKey(entity)),
        kind: entity.kind,
        key: key.slice(0, 256),
        ...(entity.kind === 'objective' ? { revision: entity.revision } : {}),
      };
    };
    function describe(row: Row) {
      const base = {
        source: row.sourceId,
        observedAt: row.observedAt,
        sourceRevision: row.sourceRevision,
        confidence: row.confidence,
      };
      return row.kind === 'node'
        ? { ...base, entity: ref(row.entity) }
        : {
            ...base,
            entity: ref(row.from),
            relation: row.relation.slice(0, 128),
            target: ref(row.to),
            approved: row.approved,
          };
    }
    const records: ReturnType<typeof describe>[] = [];
    let due = 0,
      activeBlockers = 0,
      measurementGaps = 0;
    const recovery: number[] = [];
    let cursor: string | undefined;
    let found = false,
      truncated = false;
    let coverage: { source: string; state: string }[] = [];
    for (let page = 0; page < 32; page++) {
      if (signal.aborted || !access.current()) return denied();
      const result = await graph.query({ limit: 500, ...(cursor ? { cursor } : {}) }, signal);
      if (signal.aborted || !access.current()) return denied();
      coverage = result.coverage
        .filter((c) => owners.includes(c.sourceId))
        .map((c) => ({ source: c.sourceId, state: c.state }));
      if (cursor && !result.records.length) return denied();
      for (const row of result.records) {
        if (row.tombstonedAt !== undefined) continue;
        const item = describe(row);
        // Owner observations inform display only. They never confer approval or credit.
        if (row.kind === 'edge' && row.confidence === 'confirmed') {
          if (row.sourceId === 'po-intelligence' && row.relation === 'measurementUnavailable') measurementGaps++;
          if (row.sourceId === 'po-blocker' && row.relation === 'active' && row.from.kind === 'blocker')
            activeBlockers++;
          if (row.relation === 'due' && row.to.kind === 'wake') {
            const time = Number(row.to.id.split(':')[1]);
            if (Number.isSafeInteger(time) && time > 0 && time <= 8640000000000000) {
              if (row.sourceId === 'po-task' && time <= Date.now()) due++;
              if (row.sourceId === 'po-blocker') recovery.push(time);
            }
          }
        }
        if (id !== undefined && item.entity.id !== id && (!('target' in item) || item.target.id !== id)) continue;
        found = true;
        if (!matches(member, row)) continue;
        if (records.length < 48) records.push(item);
        else truncated = true;
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    if (id !== undefined && !found)
      throw new IntelligenceNamespaceError({ code: 'handle-not-found', message: 'Unknown operational reference.' });
    const recoveryDeadlines = recovery
      .sort((a, b) => a - b)
      .slice(0, 5)
      .map((t) => new Date(t).toISOString());
    return {
      records,
      coverage,
      due,
      activeBlockers,
      measurementGaps,
      recoveryDeadlines,
      truncated: truncated || Boolean(cursor),
    };
  };
}
export type OperationalReader = ReturnType<typeof operationalContext>;
export type OperationalResult = Awaited<ReturnType<OperationalReader>>;

export function operationalContribution(read: OperationalReader, signal: AbortSignal): PoContextContribution {
  return {
    source: '@agimon-ai/po-intelligence',
    id: 'operational-context',
    label: 'Operational context',
    order: 450,
    snapshot: () => undefined,
    async unstable_prompt() {
      if (signal.aborted) return;
      try {
        const result = await read('health', signal);
        if (signal.aborted) return;
        const coverage = result.coverage.map((c) => c.source + ': ' + c.state).join(', ');
        return [
          'Session observations only. See intelligence.context().',
          'Due work: ' +
            result.due +
            '; active blockers: ' +
            result.activeBlockers +
            '; measurement gaps: ' +
            result.measurementGaps +
            '.',
          'Next recovery deadlines: ' + (result.recoveryDeadlines.join(', ') || 'none observed') + '.',
          'Coverage (counts reflect only observed records): ' +
            (result.truncated ? 'truncated; ' : '') +
            (coverage || 'unavailable'),
        ]
          .join('\n')
          .slice(0, 1500);
      } catch {
        return undefined;
      }
    },
  };
}
