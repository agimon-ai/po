import { Struct } from 'effect';
import { RecordFromPattern, StringKey, Type } from 'typebox';
import { Check } from 'typebox/value';

import type { CalendarEventDraft } from '../types/calendar';
import type { CalendarListFilters, CalendarListInput } from '../types/calendarApi';
import {
  CalendarCentralJobSchema,
  CalendarEventInputSchema,
  CalendarScheduleInputSchema,
  validateCalendarExecution,
} from './calendar';

export const CalendarDraftSchema = Type.Object(
  {
    ...Struct.omit(CalendarEventInputSchema.properties, ['owner', 'centralJob', 'createdBy']),
    centralJob: Type.Optional(
      Type.Object({
        ...CalendarCentralJobSchema.properties,
        origin: Type.Optional(CalendarCentralJobSchema.properties.origin),
        lane: Type.Optional(CalendarCentralJobSchema.properties.lane),
      }),
    ),
  },
  { additionalProperties: false },
);
/** The draft an agent writes: its schedule may omit `tz` and give a one-off time as local wall-clock time. */
export const CalendarAgentDraftSchema = Type.Object(
  { ...CalendarDraftSchema.properties, schedule: CalendarScheduleInputSchema },
  { additionalProperties: false },
);
export const CalendarCreateRequestSchema = Type.Object(
  {
    ...CalendarDraftSchema.properties,
    destinationHostId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    grant: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);
export const CalendarListInputSchema = Type.Object(
  {
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    status: Type.Optional(
      Type.Union(['open', 'active', 'paused', 'done', 'cancelled'].map((status) => Type.Literal(status))),
    ),
    workspaceId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    sessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    kind: Type.Optional(Type.Union([Type.Literal('once'), Type.Literal('interval'), Type.Literal('cron')])),
    q: Type.Optional(Type.String({ maxLength: 200 })),
    ownerLevel: Type.Optional(Type.Union([Type.Literal('session'), Type.Literal('workspace'), Type.Literal('global')])),
    from: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.String({ maxLength: 40 })])),
    to: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.String({ maxLength: 40 })])),
  },
  { additionalProperties: false },
);
const LIST_USAGE =
  'List with cursor, limit from 1 to 200, status (open, active, paused, done or cancelled), workspaceId, sessionId, kind (once, interval or cron), ownerLevel (session, workspace or global), from and to as epoch ms or ISO time with an offset, and q of at most 200 characters only.';
/** Epoch ms, or an ISO date-time that names its offset so it never depends on the server's zone. */
function listInstant(value: number | string | undefined): number | undefined {
  if (value === undefined || typeof value === 'number') return value;
  const at = /T.+(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) throw new Error(LIST_USAGE);
  return at;
}
export function parseCalendarListInput(value: unknown = {}): CalendarListInput {
  if (!Check(CalendarListInputSchema, value)) throw new Error(LIST_USAGE);
  const from = listInstant(value.from);
  const to = listInstant(value.to);
  if (from !== undefined && to !== undefined && from >= to) throw new Error('from must be before to.');
  return { ...value, from, to, limit: value.limit ?? 50 } as CalendarListInput;
}
export const CalendarCancelInputSchema = Type.Object(
  { id: Type.String({ minLength: 1, maxLength: 256 }) },
  { additionalProperties: false },
);
/** `patch` is checked against the event patch schema when the call is reviewed and again when it runs. */
export const CalendarUpdateInputSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 256 }),
    patch: RecordFromPattern(StringKey, Type.Unknown()),
  },
  { additionalProperties: false },
);
export function parseCalendarDraft(value: unknown): Omit<CalendarEventDraft, 'owner'> {
  if (!Check(CalendarDraftSchema, value) || !value.title.trim())
    throw new Error(
      'Provide title, schedule, target and one of prompt, workflow or action. Ownership comes from this route.',
    );
  validateCalendarExecution(value as Omit<CalendarEventDraft, 'owner'>);
  return value as Omit<CalendarEventDraft, 'owner'>;
}
/** What the person wants changed about one event, in their own words. */
export const CalendarAskSchema = Type.Object(
  { request: Type.String({ minLength: 1, maxLength: 2000 }) },
  { additionalProperties: false },
);
export function parseCalendarAsk(value: unknown): string {
  if (!Check(CalendarAskSchema, value) || !value.request.trim())
    throw new Error('Say what to change, in at most 2,000 characters.');
  return value.request.trim();
}
export const CalendarListFiltersSchema = Type.Object(
  {
    status: Type.Optional(
      Type.Union(['open', 'active', 'paused', 'done', 'cancelled'].map((status) => Type.Literal(status))),
    ),
    workspace: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    kind: Type.Optional(Type.Union([Type.Literal('once'), Type.Literal('interval'), Type.Literal('cron')])),
    q: Type.Optional(Type.String({ maxLength: 200 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  },
  { additionalProperties: false },
);
export function parseCalendarListFilters(value: unknown): CalendarListFilters {
  if (!Check(CalendarListFiltersSchema, value))
    throw new Error(
      'Filter by status (open, active, paused, done or cancelled), workspace, kind (once, interval or cron), q of at most 200 characters, and limit from 1 to 200.',
    );
  return value as CalendarListFilters;
}

/** Validate consent binding here; the destination verifies the device signature at fire time. */
export function parseCalendarRemoteGrant(
  value: unknown,
  homeHostId: string,
  destinationHostId: string,
  workspaceId: string,
  now: number,
): import('@agimon-ai/po-core').FederationEnvelope<'po/grant/v1'> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Cross-host events require a device-signed unattended grant.');
  const grant = value as import('@agimon-ai/po-core').FederationEnvelope<'po/grant/v1'>;
  const payload = grant.payload;
  if (
    grant.tag !== 'po/grant/v1' ||
    typeof grant.signature !== 'string' ||
    !grant.signature ||
    !payload ||
    typeof payload.constraints?.eventId !== 'string' ||
    !payload.constraints.eventId ||
    payload.constraints.eventId.length > 256 ||
    payload.constraints.eventId.includes('/') ||
    payload.constraints.package !== '@agimon-ai/po-calendar' ||
    payload.targetHostId !== destinationHostId ||
    payload.callingHostId !== homeHostId ||
    payload.workspaceId !== workspaceId ||
    !Array.isArray(payload.operations) ||
    !payload.operations.includes('fire') ||
    !Number.isSafeInteger(payload.issuedAt) ||
    !Number.isSafeInteger(payload.expiresAt) ||
    payload.expiresAt <= now ||
    payload.issuedAt > now ||
    payload.expiresAt <= payload.issuedAt ||
    payload.expiresAt - payload.issuedAt > 30 * 24 * 60 * 60 * 1000
  )
    throw new Error('The unattended grant does not match this calendar event or its 30-day expiry limit.');
  return grant;
}
