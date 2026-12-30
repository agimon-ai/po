import { Check } from 'typebox/value';

import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import { CalendarExternalIdSchema } from '../../schemas/calendarEvents';
import type { CalendarCaller, PoCalendarSourcesService } from '../../schemas/calendarEvents';
import type { CalendarOwner } from '../../types/calendar';
import type { CalendarScope } from '../calendarScope/type';
import { createCalendarPlanner } from '../workspaceEngine';
import type { CalendarEventsService, CalendarEventsServiceOptions } from './type';

const packageOf = (caller: CalendarCaller) => {
  const packageName = caller.owner?.kind === 'package' ? caller.owner.packageName : undefined;
  if (!packageName) throw new Error('Calendar events need a plugin declared in its package poServer field.');
  return packageName;
};

/** Lets a plugin in a session keep its own Calendar events in sync, keyed by its package name and external id. */
export function createCalendarEventsService({
  root,
  owner: { workspaceId, sessionId },
  validateAction,
  creator,
}: CalendarEventsServiceOptions): CalendarEventsService {
  const planner = root.calendarPlanner ?? createCalendarPlanner(workspaceId);
  let disposed = false;
  return {
    writer(caller, level) {
      const packageName = packageOf(caller);
      if (level !== 'session' && level !== 'workspace') throw new Error("Choose the 'session' or 'workspace' level.");
      let writerClosed = false;
      // The writer closes with the calling plugin's generation.
      caller.own(() => {
        writerClosed = true;
      });
      const owner: CalendarOwner = level === 'session' ? { level, workspaceId, sessionId } : { level, workspaceId };
      const { scope } = root.forOwner(owner, { validateAction, creator });
      const live = () => {
        if (disposed || writerClosed)
          throw new CalendarRequestError({ message: 'This Calendar session has closed.', status: 409 });
      };
      const source = (externalId: unknown) => {
        if (!Check(CalendarExternalIdSchema, externalId))
          throw new CalendarRequestError({ message: 'Give an external id of 1 to 256 characters.', status: 400 });
        return { packageName, externalId };
      };
      const sourced = async (externalId: unknown) => {
        live();
        const key = source(externalId);
        return planner.findEvent(scope, packageName, key.externalId);
      };
      const write = async (externalId: string, draft: unknown, mode: 'create' | 'upsert') => {
        live();
        const key = source(externalId);
        const target = planner.target(draft, sessionId);
        return structuredClone(await scope.writeSourced(key, { ...(draft as object), target } as never, mode));
      };
      return {
        create: (externalId, draft) => write(externalId, draft, 'create'),
        upsert: (externalId, draft) => write(externalId, draft, 'upsert'),
        async list() {
          live();
          return planner.listEvents(scope, packageName);
        },
        async cancel(externalId) {
          live();
          const event = await scope.cancelSourced(source(externalId));
          if (!event) throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
          return structuredClone(event);
        },
        async action(externalId, action) {
          if (action !== 'pause' && action !== 'resume' && action !== 'run-now')
            throw new CalendarRequestError({ message: "Choose 'pause', 'resume' or 'run-now'.", status: 400 });
          const event = await sourced(externalId);
          return structuredClone(await scope.action(event.id, action));
        },
        async history(externalId, cursor) {
          const event = await sourced(externalId);
          return structuredClone(await scope.history(event.id, cursor));
        },
      };
    },
    dispose() {
      disposed = true;
    },
  };
}

/** Lets a plugin read its own Calendar events in every workspace and session through the global scope. */
export function createCalendarSourcesService(
  scope: Pick<CalendarScope, 'listVisibleSourced' | 'history'>,
): PoCalendarSourcesService {
  return {
    reader(caller) {
      const packageName = packageOf(caller);
      return {
        async list() {
          const events = await scope.listVisibleSourced(packageName);
          return Promise.all(
            events.map(async (event) => {
              const [lastOccurrence] = (await scope.history(event.id)).occurrences;
              return structuredClone(lastOccurrence ? { ...event, lastOccurrence } : event);
            }),
          );
        },
        async history(eventId, cursor) {
          if (!(await scope.listVisibleSourced(packageName)).some((event) => event.id === eventId))
            throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
          return structuredClone(await scope.history(eventId, cursor));
        },
      };
    },
  };
}
