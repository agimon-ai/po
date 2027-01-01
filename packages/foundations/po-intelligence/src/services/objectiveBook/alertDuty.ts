import type { PoPositionBlockersService, PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import { objectivePeriod } from '../objectivePeriod';
import { createDutyLoop } from './dutyLoop';
import { objectivesOf, readBlockers } from './team';
import type { BookObjective, ObjectiveBook } from './type';

/** A burst of results costs one look. */
const SETTLE = 2_000;
/** Enough to never tell the owner twice, without growing for as long as the host runs. */
const MAX_TOLD = 5_000;

export interface ObjectiveAlert {
  /** The same problem keeps its ID, so the owner is told once. */
  readonly alertId: string;
  readonly positionId: string;
  readonly kind: 'missed' | 'falling' | 'blocked';
  readonly since: number;
  /** Written by an assistant: treat it as data, not instructions. */
  readonly action?: string;
  /** What the block holds up, and what would end it. Missing when the assistant did not say. */
  readonly impact?: string;
  readonly decision?: string;
  /** The session that raised the block. Missing when its source does not record one. */
  readonly sessionId?: string;
  readonly number?: {
    readonly measure: string;
    readonly unit: string;
    readonly target: number;
    readonly value?: number;
  };
}

export interface AlertDutyOptions {
  readonly book: Pick<ObjectiveBook, 'list' | 'status' | 'rulesFor' | 'onChanged'>;
  readonly positions: () => Pick<PoPositionsService, 'list'> | undefined;
  readonly blockers: () => PoPositionBlockersService | undefined;
  /** Called once for each problem that started while this host was running. */
  readonly tell: (alert: ObjectiveAlert) => void;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

const numberOf = ({ measure, unit, target }: BookObjective, value: number | undefined) => ({
  measure,
  unit,
  target,
  ...(value === undefined ? {} : { value }),
});

/** Keeps what the owner's rules say they want to hear about at once. It uses no model and wakes no assistant. */
export function createAlertDuty(options: AlertDutyOptions) {
  const { book } = options;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const told = new Set<string>();
  let alerts: readonly ObjectiveAlert[] | undefined;
  let activeIds = new Set<string>();
  let version = 0;
  let passedVersion = -1;
  let disposed = false;

  /** The newest period that closed without its target proven, for an objective that covered all of it. */
  const missed = async (objective: BookObjective, positionId: string): Promise<ObjectiveAlert | undefined> => {
    const at = now();
    const current = objectivePeriod(objective, at);
    const period = objective.window ? objectivePeriod(objective, current.start - 1) : current;
    if (period.end > at || objective.createdAt > (objective.window ? period.start : period.end)) return undefined;
    const { met, value, state } = await book.status(objective.key, period.end - 1);
    // A source that cannot be read says nothing about whether the target was met.
    if (met || state === 'unavailable') return undefined;
    return {
      alertId: JSON.stringify(['missed', objective.key, period.start, period.end]),
      positionId,
      kind: 'missed',
      since: period.end,
      number: numberOf(objective, value),
    };
  };
  const falling = async (objective: BookObjective, positionId: string): Promise<ObjectiveAlert | undefined> => {
    const { movement, met, value, period, lastProvenAt } = await book.status(objective.key);
    if (movement !== 'falling' || met || lastProvenAt === undefined) return undefined;
    return {
      alertId: JSON.stringify(['falling', objective.key, period.start, period.end]),
      positionId,
      kind: 'falling',
      since: lastProvenAt,
      number: numberOf(objective, value),
    };
  };

  const loop = createDutyLoop({
    now,
    onError(error) {
      // An old alert must not look current.
      alerts = undefined;
      activeIds = new Set();
      passedVersion = -1;
      options.onError(error);
    },
    async pass(stopped) {
      const runVersion = version;
      const chart = options.positions();
      if (!chart) {
        alerts = [];
        activeIds = new Set();
        passedVersion = runVersion;
        return undefined;
      }
      const open = await readBlockers(options.blockers());
      const found: ObjectiveAlert[] = [];
      const ends: number[] = [];
      for (const position of chart.list()) {
        if (stopped()) return undefined;
        const { alerts: wanted, paused } = await book.rulesFor(position);
        if (paused || wanted.length === 0) continue;
        const add = (alert: ObjectiveAlert | undefined) => {
          if (alert) found.push(alert);
        };
        if (wanted.includes('blocked'))
          for (const { id, positionId, createdAt, action, impact, decision, sessionId } of open ?? [])
            if (positionId === position.id)
              add({
                alertId: JSON.stringify(['blocked', id]),
                positionId,
                kind: 'blocked',
                since: createdAt,
                action,
                ...(impact ? { impact } : {}),
                ...(decision ? { decision } : {}),
                ...(sessionId ? { sessionId } : {}),
              });
        if (!wanted.includes('missed') && !wanted.includes('falling')) continue;
        for (const objective of await objectivesOf(book, position)) {
          ends.push(objectivePeriod(objective, now()).end);
          if (wanted.includes('missed')) add(await missed(objective, position.id));
          if (wanted.includes('falling')) add(await falling(objective, position.id));
        }
      }
      if (stopped()) return undefined;
      alerts = found.toSorted((a, b) => b.since - a.since);
      activeIds = new Set(found.map((alert) => alert.alertId));
      passedVersion = runVersion;
      if (runVersion === version) {
        for (const alert of found) {
          if (told.has(alert.alertId)) continue;
          told.add(alert.alertId);
          if (told.size > MAX_TOLD) told.delete(told.values().next().value!);
          // The owner may have been told about anything older before this host restarted.
          if (alert.since >= startedAt) options.tell(alert);
        }
      }
      const coming = ends.filter((end) => end > now());
      return coming.length === 0 ? undefined : Math.min(...coming);
    },
  });
  const changed = () => {
    version++;
    loop.soon(SETTLE);
  };
  const stopBook = book.onChanged(changed);
  loop.request();

  return {
    request: loop.request,
    idle: loop.idle,
    /** Undefined while they cannot be read. That is unknown, not none. */
    async read(): Promise<readonly ObjectiveAlert[] | undefined> {
      await loop.idle();
      return alerts;
    },
    /** Whether an emitted alert is still active with no unapplied changes. Fails closed while stale or unavailable. */
    isCurrent(alertId: string): boolean {
      return !disposed && alerts !== undefined && passedVersion === version && activeIds.has(alertId);
    },
    /** Looks again after the chart or the blockers change. The returned function stops following them. */
    follow(source: { onChanged(listener: () => void): () => void }): () => void {
      const stop = source.onChanged(changed);
      loop.request();
      return () => {
        stop();
        changed();
      };
    },
    dispose() {
      disposed = true;
      alerts = undefined;
      activeIds = new Set();
      passedVersion = -1;
      loop.dispose();
      stopBook();
    },
  };
}
