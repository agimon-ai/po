import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import {
  CalendarEventSchema,
  CalendarEventPatchSchema,
  CalendarOccurrenceSchema,
  CalendarOwnerSchema,
} from './calendar';
import { CalendarAskSchema, CalendarCreateRequestSchema } from './calendarApi';

const list = Type.Object({
  events: Type.Array(
    Type.Object({
      ...CalendarEventSchema.properties,
      projectedDueAt: Type.Optional(Type.Number()),
      occurrences: Type.Optional(Type.Array(Type.Number())),
    }),
  ),
  cursor: Type.Optional(Type.String()),
  total: Type.Integer(),
  matched: Type.Integer(),
});
const history = Type.Object({
  occurrences: Type.Array(CalendarOccurrenceSchema),
  cursor: Type.Optional(Type.String()),
});
const targets = Type.Object({
  owner: CalendarOwnerSchema,
  workspaces: Type.Array(
    Type.Object({ id: Type.String(), name: Type.String(), path: Type.String(), active: Type.Boolean() }),
  ),
  sessions: Type.Array(
    Type.Object({
      sessionId: Type.String(),
      workspaceId: Type.Optional(Type.String()),
      name: Type.String(),
      asleep: Type.Boolean(),
    }),
  ),
});
export const apiContracts = defineApiContract({
  version: 1,
  sockets: [],
  dynamic: [],
  http: (['host', 'workspace', 'session'] as const).flatMap((scope) => [
    {
      id: `calendar.${scope}.list`,
      scope,
      basePath: 'calendar',
      path: '/events',
      method: 'GET' as const,
      authentication: 'owner' as const,
      description:
        'List schedules in this level and its descendants within a bounded date range, next run first, in pages of `limit` (at most 200) resumed by `cursor`. With an IANA `tz`, each event also lists its first run of every local day. Narrow with `status` (open, active, paused, done, cancelled), `workspace`, `kind` (once, interval, cron) and a text query `q`; `total` counts events in range and `matched` those the filters keep.',
      responses: jsonApiResponses(list),
    },
    {
      id: `calendar.${scope}.create`,
      scope,
      basePath: 'calendar',
      path: '/events',
      method: 'POST' as const,
      authentication: 'owner' as const,
      description: 'Schedule a prompt owned by this route level.',
      body: { required: true, contentType: 'application/json' as const, schema: CalendarCreateRequestSchema },
      responses: jsonApiResponses(CalendarEventSchema),
    },
    {
      id: `calendar.${scope}.get`,
      scope,
      basePath: 'calendar',
      path: '/events/:id',
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: 'Read one visible event.',
      responses: jsonApiResponses(CalendarEventSchema),
    },
    {
      id: `calendar.${scope}.update`,
      scope,
      basePath: 'calendar',
      path: '/events/:id',
      method: 'PATCH' as const,
      authentication: 'owner' as const,
      description: 'Update an event owned by this route level.',
      body: {
        required: true,
        contentType: 'application/json' as const,
        schema: Type.Object(
          {
            ...CalendarEventPatchSchema.properties,
            destinationHostId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
          },
          { additionalProperties: false },
        ),
      },
      responses: jsonApiResponses(CalendarEventSchema),
    },
    {
      id: `calendar.${scope}.action`,
      scope,
      basePath: 'calendar',
      path: '/events/:id/action',
      method: 'POST' as const,
      authentication: 'owner' as const,
      description: 'Pause, resume, cancel or run one event.',
      body: {
        required: true,
        contentType: 'application/json' as const,
        schema: Type.Object(
          {
            action: Type.Union(['pause', 'resume', 'cancel', 'run-now'].map((action) => Type.Literal(action))),
            destinationHostId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
          },
          { additionalProperties: false },
        ),
      },
      responses: jsonApiResponses(CalendarEventSchema),
    },
    ...(['pause', 'resume', 'run-now'] as const).map((action) => ({
      id: `calendar.${scope}.${action}`,
      scope,
      basePath: 'calendar',
      path: `/events/:id/${action}`,
      method: 'POST' as const,
      authentication: 'owner' as const,
      description: `${action} an event owned by this route level.`,
      responses: jsonApiResponses(CalendarEventSchema),
    })),
    {
      id: `calendar.${scope}.cancel`,
      scope,
      basePath: 'calendar',
      path: '/events/:id',
      method: 'DELETE' as const,
      authentication: 'owner' as const,
      description: 'Cancel an event owned by this route level.',
      responses: jsonApiResponses(CalendarEventSchema),
    },
    {
      id: `calendar.${scope}.ask`,
      scope,
      basePath: 'calendar',
      path: '/events/:id/ask',
      method: 'POST' as const,
      authentication: 'owner' as const,
      description: 'Open a new session that changes one owned event as the person asked, and return its id.',
      body: { required: true, contentType: 'application/json' as const, schema: CalendarAskSchema },
      responses: jsonApiResponses(Type.Object({ sessionId: Type.String() })),
    },
    {
      id: `calendar.${scope}.history`,
      scope,
      basePath: 'calendar',
      path: '/events/:id/history',
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: 'Read paginated occurrence history for a visible event.',
      responses: jsonApiResponses(history),
    },
    {
      id: `calendar.${scope}.targets`,
      scope,
      basePath: 'calendar',
      path: '/targets',
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: 'List admitted event targets restricted to this route level.',
      responses: jsonApiResponses(targets),
    },
  ]),
});
export default apiContracts;
