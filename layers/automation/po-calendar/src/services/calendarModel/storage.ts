import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { eq, sql } from 'drizzle-orm';

import type { CalendarStatements } from '../calendarStore/type';
import type { CalendarModel } from './model';

// Scheduling expressions are shared with the isolated DO. Only Calendar-owned SQL fragments
// (JSON paths, index hints, and dialect syntax) are text; every value stays a Drizzle parameter.
function scheduleQuery(prefix: string, text: string, values: readonly unknown[]) {
  const parts = text.replaceAll('calendar_', prefix + '_').split('?');
  if (parts.length !== values.length + 1) throw new Error('Invalid Calendar statement bindings');
  const query = sql.raw(parts[0]!);
  for (const [i, value] of values.entries()) query.append(sql`${value}${sql.raw(parts[i + 1]!)}`);
  return query;
}
export function calendarStatements(scope: ScopedPoDbTransaction): CalendarStatements {
  const q = scope.query<CalendarModel>('calendar');
  const {
    db,
    tables: { events },
  } = q;
  const all = <T extends object>(text: string, ...values: unknown[]) =>
    q.rows<T>(scheduleQuery(scope.prefix, text, values));
  return {
    variant: q.variant,
    async readEvent(id) {
      return (await db.select({ data: events.data }).from(events).where(eq(events.id, id)))[0];
    },
    async saveEvent(id, data) {
      await db.insert(events).values({ id, data }).onConflictDoUpdate({ target: events.id, set: { data } });
    },
    all,
    async get<T extends object>(text: string, ...values: unknown[]) {
      return (await all<T>(text, ...values))[0];
    },
    run: (text, ...values) => q.write(scheduleQuery(scope.prefix, text, values)),
    runCounted(text, ...values) {
      const query = scheduleQuery(scope.prefix, text, values);
      return q.variant({
        sqlite: async ({ db }) => (await db.run(query)).changes,
        postgres: async ({ rows }) => (await rows(query.append(sql.raw(' RETURNING 1')))).length,
      });
    },
  };
}
