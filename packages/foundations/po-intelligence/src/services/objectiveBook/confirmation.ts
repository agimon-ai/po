import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, isNull } from 'drizzle-orm';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import { store, pendingReadings } from '../storage';
import { isMetric, metricSource, sharedMetric } from './measurements';
import { toReading } from './rows';
import type { BookCaller, ObjectiveReading, UnconfirmedResult } from './type';

/** Newest first. The owner confirms these one by one, so a longer list would not help. */
const SHOWN = 100;

interface ConfirmationOptions {
  readonly connection: ScopedPoDbNamespace;
  readonly positions: () => PoPositionsService | undefined;
  readonly now: () => number;
  readonly holder: (caller: BookCaller) => PoPosition;
  readonly committed: <T>(work: (tx: ScopedPoDbTransaction) => Promise<T>) => Promise<T>;
}

const authorOf = (reading: ObjectiveReading): string | undefined =>
  reading.positionId ?? (reading.key.ownerType === 'position' ? reading.key.ownerId : undefined);

/** A number the owner stopped sharing is neither shown nor confirmed. */
async function mayShow(db: ScopedPoDbTransaction, reading: ObjectiveReading): Promise<boolean> {
  if (!isMetric(reading.sourceId)) return true;
  const metric = await sharedMetric(db, reading.key);
  return metric !== undefined && metricSource(metric) === reading.sourceId;
}

export function createConfirmation(options: ConfirmationOptions) {
  /** Without a chart no supervisor can be found, so the owner is the only one left. */
  const supervisors = (author: string | undefined) =>
    (author === undefined ? [] : (options.positions()?.route(author).steps ?? [])).flatMap(
      ({ positionId }) => positionId ?? [],
    );

  return {
    unconfirmed: async (): Promise<readonly UnconfirmedResult[]> => {
      const rows = await pendingReadings(options.connection);
      const found: UnconfirmedResult[] = [];
      for (const row of rows) {
        const reading = toReading(row);
        if (supervisors(authorOf(reading)).length > 0 || !(await mayShow(options.connection, reading))) continue;
        found.push({ reading, measure: row.measure, unit: row.unit, timeZone: row.time_zone ?? 'UTC' });
        if (found.length === SHOWN) break;
      }
      return found;
    },

    confirm: (caller: BookCaller | 'owner', readingId: string): Promise<ObjectiveReading> =>
      options.committed(async (tx) => {
        const read = async (current: boolean) => {
          const row = await store(tx).first('readings', (t) => ({
            where: and(eq(t.reading_id, readingId), current ? isNull(t.replaced_by) : undefined),
          }));
          return row && { reading: toReading(row), sessionId: row.session_id };
        };
        const found = await read(true);
        if (!found) throw new ObjectiveBookError({ fault: 'reading-missing' });
        const { reading, sessionId } = found;
        if (reading.proof !== 'claimed' && reading.proof !== 'entered') return reading;
        let by = 'owner';
        if (caller === 'owner') {
          if (!(await mayShow(tx, reading))) throw new ObjectiveBookError({ fault: 'not-shared' });
        } else {
          const position = options.holder(caller);
          // Moving to a higher position never lets an assistant vouch for what it wrote itself.
          if (sessionId === caller.sessionId || !supervisors(authorOf(reading)).includes(position.id))
            throw new ObjectiveBookError({
              fault: 'not-allowed',
              detail: 'A supervisor must confirm a result, never its author.',
            });
          by = position.id + ':' + String(position.tenure);
        }
        await store(tx).update('readings', { proof: 'confirmed', proof_by: by, proof_at: options.now() }, (t) =>
          eq(t.reading_id, readingId),
        );
        return (await read(false))!.reading;
      }),
  };
}
