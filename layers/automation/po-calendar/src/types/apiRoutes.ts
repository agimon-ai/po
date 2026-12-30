import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { CalendarEvent } from './calendar';
import type { CalendarListView, CalendarHistoryView, CalendarTargetsView } from './calendarApi';

export const routes = {
  list: {
    method: 'GET',
    path: '/events',
    query: ['from', 'to', 'cursor', 'tz', 'status', 'workspace', 'kind', 'q', 'limit'],
    response: undefined as unknown as ApiResponseOf<CalendarListView>,
  },
  create: { method: 'POST', path: '/events', response: undefined as unknown as ApiResponseOf<CalendarEvent> },
  update: { method: 'PATCH', path: '/events/:id', response: undefined as unknown as ApiResponseOf<CalendarEvent> },
  cancel: { method: 'DELETE', path: '/events/:id', response: undefined as unknown as ApiResponseOf<CalendarEvent> },
  pause: { method: 'POST', path: '/events/:id/pause', response: undefined as unknown as ApiResponseOf<CalendarEvent> },
  resume: {
    method: 'POST',
    path: '/events/:id/resume',
    response: undefined as unknown as ApiResponseOf<CalendarEvent>,
  },
  runNow: {
    method: 'POST',
    path: '/events/:id/run-now',
    response: undefined as unknown as ApiResponseOf<CalendarEvent>,
  },
  ask: {
    method: 'POST',
    path: '/events/:id/ask',
    response: undefined as unknown as ApiResponseOf<{ sessionId: string }>,
  },
  history: {
    method: 'GET',
    path: '/events/:id/history',
    query: ['cursor'],
    response: undefined as unknown as ApiResponseOf<CalendarHistoryView>,
  },
  targets: { method: 'GET', path: '/targets', response: undefined as unknown as ApiResponseOf<CalendarTargetsView> },
} as const satisfies ApiRoutes;
