import type { WakeProvider, WakeRecord } from '@agimon-ai/po-wake/wakeRecords';
import { Check } from 'typebox/value';

import { CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE } from '../../constants/calendar';
import { CalendarOccurrenceSchema } from '../../schemas/calendar';
import type { CalendarEvent, CalendarOwner } from '../../types/calendar';
import { describeCron } from '../calendarSchedule';
import { sameCalendarOwner } from '../calendarScope';
import type { CalendarOwnedSchedule, CalendarWakeProviderOptions } from './type';

const SOURCE = '@agimon-ai/po-calendar';
/** Past this many active events, po-wake declines to prove nothing covers the assistant, so busy reads stop too. */
const MAX_ACTIVE_EVENTS = 200;
const MAX_TITLE = 80;
/** Retained only to fence timers written before po-wake owned its deadlines. */
export const isRetiredCalendarWake = (event: Pick<CalendarEvent, 'source'>): boolean =>
  [CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE].some(
    (source) => event.source?.packageName === source.packageName && event.source.externalId === source.externalId,
  );

/** Check older fires too: newer skipped occurrences can push an open fire off the first page. */
export async function hasOpenCalendarOccurrence(eventId: string, readPage: (cursor?: string) => Promise<unknown>) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  // ponytail: bound settle work. A dedicated authority busy query can replace this if histories grow beyond the cap.
  for (let page = 0; page < 16; page++) {
    const view = record(await readPage(cursor));
    const rows = view?.['occurrences'];
    if (!Array.isArray(rows)) throw new Error('Calendar occurrence history is unavailable.');
    for (const row of rows) {
      if (!Check(CalendarOccurrenceSchema, row) || row.eventId !== eventId)
        throw new Error('Calendar returned invalid occurrence history.');
      if (row.state === 'queued' || row.state === 'running') return true;
    }
    const next = view?.['cursor'];
    if (next === undefined) return false;
    if (typeof next !== 'string' || !next || seen.has(next))
      throw new Error('Calendar returned an invalid history cursor.');
    seen.add(next);
    cursor = next;
  }
  throw new Error('Calendar history is too large to confirm the event is idle.');
}

export interface OwnedScheduleSource {
  list(): Promise<readonly CalendarEvent[]>;
  busy(eventId: string): Promise<boolean>;
}

/** Merges authoritative sources. Any source that fails makes the whole answer unavailable. */
export async function readOwnedSchedule(
  owner: CalendarOwner,
  sources: readonly OwnedScheduleSource[],
): Promise<CalendarOwnedSchedule> {
  try {
    const found = new Map<string, { event: CalendarEvent; source: OwnedScheduleSource }>();
    for (const source of sources)
      for (const event of await source.list())
        if (sameCalendarOwner(owner, event.owner) && !found.has(event.id)) found.set(event.id, { event, source });
    return {
      status: 'ok',
      events: [...found.values()].map((entry) => entry.event),
      busy: (id) => {
        const entry = found.get(id);
        return entry ? entry.source.busy(id) : Promise.resolve(false);
      },
    };
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error ? error.message : 'Calendar is unavailable.' };
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const cadence = (event: CalendarEvent): string => {
  const { schedule } = event;
  if (schedule.kind === 'once') return 'once';
  if (schedule.kind === 'interval') return `every ${schedule.seconds}s`;
  return describeCron(schedule.expr, schedule.tz).compact;
};

const describe = (event: CalendarEvent): string => {
  const next = event.nextDueAt === null ? 'none' : new Date(event.nextDueAt).toISOString();
  const delay = event.schedule.randomDelaySeconds
    ? `, up to ${event.schedule.randomDelaySeconds}s delay${
        event.nominalDueAt === undefined ? '' : ` after ${new Date(event.nominalDueAt).toISOString()}`
      }`
    : '';
  return `- ${event.title.slice(0, MAX_TITLE)} (${cadence(event)}; next ${next}${delay})`;
};

/**
 * Calendar's part of the assistant wake: this session's active owned events as records, covering when one is due within
 * the horizon or running. Internal wake timers written by older versions are not standing work.
 */
export function createCalendarWakeProvider(options: CalendarWakeProviderOptions): WakeProvider {
  const self = { level: 'session' as const, ...options.owner };
  const activeEvents = async () => {
    const schedule = await options.ownedSchedule();
    if (schedule.status !== 'ok') throw new Error(schedule.reason);
    return {
      schedule,
      active: schedule.events.filter(
        (entry) => entry.status === 'active' && sameCalendarOwner(self, entry.owner) && !isRetiredCalendarWake(entry),
      ),
    };
  };
  return {
    source: SOURCE,
    guidance: [
      'Keep work tied to a time on your Calendar schedule.',
      'Do not duplicate or retime existing commitments.',
      'Give a specific client follow-up a one-off event.',
      'Use Calendar only for wall-clock or cron-bound commitments; put flexible daily routines in Tasks.',
    ],
    async records(at, horizonMs) {
      const { schedule, active } = await activeEvents();
      const dueSoon = (event: CalendarEvent) => event.nextDueAt !== null && event.nextDueAt <= at + horizonMs;
      let running: string | undefined;
      if (!active.some(dueSoon) && active.length <= MAX_ACTIVE_EVENTS)
        for (const event of active)
          if (await schedule.busy(event.id)) {
            running = event.id;
            break;
          }
      return active.map((event): WakeRecord => ({
        source: SOURCE,
        title: event.title,
        covers: dueSoon(event) || event.id === running,
        line: describe(event),
      }));
    },
  };
}
