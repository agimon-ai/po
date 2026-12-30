import { Check } from 'typebox/value';

import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import { CalendarPluginTargetSchema } from '../../schemas/calendarEvents';
import type { CalendarTarget } from '../../types/calendar';
import type { CalendarScope } from '../calendarScope/type';

export function createCalendarPlanner(workspaceId: string) {
  return {
    async listEvents(scope: Pick<CalendarScope, 'listSourced'>, packageName: string) {
      return (await scope.listSourced(packageName)).map((event) => structuredClone(event));
    },
    async findEvent(scope: Pick<CalendarScope, 'listSourced'>, packageName: string, externalId: string) {
      const event = (await scope.listSourced(packageName)).find((item) => item.source?.externalId === externalId);
      if (!event) throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
      return event;
    },
    target(draft: unknown, sessionId: string): CalendarTarget {
      if (typeof draft !== 'object' || draft === null || Array.isArray(draft))
        throw new CalendarRequestError({ message: 'Give the event as an object.', status: 400 });
      const requested = (draft as { target?: unknown }).target;
      if (!Check(CalendarPluginTargetSchema, requested))
        throw new CalendarRequestError({
          message: "Target {kind:'newSession', cwd} or {kind:'existingSession'}.",
          status: 400,
        });
      return requested.kind === 'newSession'
        ? { kind: 'newSession', workspaceId, cwd: requested.cwd }
        : { kind: 'existingSession', sessionId };
    },
  };
}
