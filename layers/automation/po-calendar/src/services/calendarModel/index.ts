import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { CalendarStatements, CalendarStoreOptions } from '../calendarStore/type';
import { calendarStatements } from './storage';

export { calendarStatements };

export function calendarDatabase(namespace: ScopedPoDbNamespace): CalendarStoreOptions['database'] {
  return {
    ...calendarStatements(namespace),
    transaction: (work) => namespace.transaction((tx) => work(calendarStatements(tx))),
  };
}

// The independent Durable Object port only supports SQLite.
export function calendarVariant(tx: CalendarStatements): NonNullable<CalendarStatements['variant']> {
  return tx.variant ?? (({ sqlite }) => sqlite());
}
