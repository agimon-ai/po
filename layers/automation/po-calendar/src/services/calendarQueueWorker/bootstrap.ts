import { createCalendarQueueWorker as attachWorker } from '.';
import { CALENDAR_WORKER_INDEX_SQL, CALENDAR_WORKER_SQL } from '../../constants/calendar';
import type { CalendarPort } from '../calendarStore/type';
import type { CalendarQueueWorkerOptions } from './type';

/** A worker DO owns its SQLite schema independently of the Node namespace. */
export async function createCalendarQueueWorker(
  options: CalendarQueueWorkerOptions & {
    database: Pick<CalendarPort, 'exec'>;
  },
) {
  await options.database.exec([...CALENDAR_WORKER_SQL, ...CALENDAR_WORKER_INDEX_SQL].join(';'));
  return attachWorker(options);
}
