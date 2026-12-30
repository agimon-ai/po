import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Type } from 'typebox';

import type {
  CalendarAction,
  CalendarAssignment,
  CalendarCentralJob,
  CalendarEvent,
  CalendarOccurrence,
  CalendarSchedule,
  CalendarWorkflow,
} from '../types/calendar';
import type { CalendarHistoryView } from '../types/calendarApi';

export const PO_CALENDAR_EVENTS_SERVICE = 'po/calendar-events';
export const PO_CALENDAR_SOURCES_SERVICE = 'po/calendar-sources';

export const CalendarExternalIdSchema = Type.String({ minLength: 1, maxLength: 256 });
export const CalendarPluginTargetSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal('newSession'), cwd: Type.String({ minLength: 1, maxLength: 4096 }) },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal('existingSession') }, { additionalProperties: false }),
]);

export type CalendarEventWriterLevel = 'session' | 'workspace';
/** Workspace and session ids always come from the plugin's own session. */
export type CalendarPluginTarget = { kind: 'newSession'; cwd: string } | { kind: 'existingSession' };
/** Exactly one of `prompt`, `workflow` or `action` drives a fire. */
export type CalendarExecution =
  | { prompt: string; workflow?: never; action?: never }
  | { prompt?: never; workflow: CalendarWorkflow; action?: never }
  | { prompt?: never; workflow?: never; action: CalendarAction };
export type CalendarPluginDraft = {
  title: string;
  schedule: CalendarSchedule;
  target: CalendarPluginTarget;
  assignment?: CalendarAssignment;
  centralJob?: Pick<CalendarCentralJob, 'portable' | 'pendingExpiryMs' | 'visibility'>;
} & CalendarExecution;

/** One plugin's events at one owner level. People can still pause, resume, run and cancel them. */
export interface CalendarEventWriter {
  /** Rejects an external id this plugin already used at this level. */
  create(externalId: string, draft: CalendarPluginDraft): Promise<CalendarEvent>;
  /** Identical input changes nothing. A person's pause stays; a cancelled event comes back unchanged. */
  upsert(externalId: string, draft: CalendarPluginDraft): Promise<CalendarEvent>;
  /** This plugin's events at this level only. */
  list(): Promise<CalendarEvent[]>;
  /** Safe to repeat. */
  cancel(externalId: string): Promise<CalendarEvent>;
  /** What a person can do from Calendar: pause, resume or run this plugin's own event now. */
  action(externalId: string, action: CalendarEventWriterAction): Promise<CalendarEvent>;
  /** One page of this plugin's own event fires. */
  history(externalId: string, cursor?: string): Promise<CalendarHistoryView>;
}
export type CalendarEventWriterAction = 'pause' | 'resume' | 'run-now';
/** The calling plugin's own scope service (`yield* PO_SERVER_SCOPE_CONTRACT`); the host stamps its owner. */
export type CalendarCaller = Pick<PoServerScopeService, 'owner' | 'own'>;
export interface PoCalendarEventsService {
  /** Identity comes from the calling plugin's scope, never from arguments. */
  writer(caller: CalendarCaller, level: CalendarEventWriterLevel): CalendarEventWriter;
}
export type CalendarSourcedEvent = CalendarEvent & { lastOccurrence?: CalendarOccurrence };
/** One plugin's own events in every workspace and session, read-only. Changes go through a writer or Calendar. */
export interface CalendarSourceReader {
  /** Every status, each with its latest fire. Owners tell the levels apart. */
  list(): Promise<CalendarSourcedEvent[]>;
  /** One page of fires of this plugin's own event, by Calendar event id. */
  history(eventId: string, cursor?: string): Promise<CalendarHistoryView>;
}
export interface PoCalendarSourcesService {
  /** Identity comes from the calling plugin's scope, never from arguments. */
  reader(caller: CalendarCaller): CalendarSourceReader;
}

export const PO_CALENDAR_EVENTS_CONTRACT = defineServiceContract<PoCalendarEventsService>()(
  PO_CALENDAR_EVENTS_SERVICE,
  {
    scope: 'session',
    description: "Create, update and cancel the calling plugin's scheduled events at its session or workspace level.",
  },
);

export const PO_CALENDAR_SOURCES_CONTRACT = defineServiceContract<PoCalendarSourcesService>()(
  PO_CALENDAR_SOURCES_SERVICE,
  {
    scope: 'host',
    description: "Read the calling plugin's calendar events and fire history across workspaces and sessions.",
  },
);
