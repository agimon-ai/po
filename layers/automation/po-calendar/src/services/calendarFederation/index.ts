import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import type { CalendarEvent } from '../../types/calendar';
import { sameCalendarOwner } from '../calendarScope';
import type { CalendarFederation, CalendarFederationOptions } from './type';

export function createCalendarFederation({
  store,
  forOwner,
  member = false,
}: CalendarFederationOptions): CalendarFederation {
  return {
    async handle(operation, owner, input, caller) {
      if (!caller?.principal?.issuer || !caller.principal.subject)
        throw new CalendarRequestError({ message: 'A verified federation caller is required.', status: 403 });
      const admittedOwner =
        owner.level === 'global' ? { level: 'global' as const, principal: caller.principal } : owner;
      const scope = forOwner(admittedOwner);
      const body =
        input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      if (!member && ['create', 'update', 'action'].includes(operation) && body.destinationHostId !== store.hostId)
        throw new CalendarRequestError({ message: 'Write destination does not match this host.', status: 400 });
      const visible = (event: CalendarEvent) => {
        const policy = event.centralJob;
        if (policy) {
          const principal =
            policy.origin.principal ?? (event.owner.level === 'global' ? event.owner.principal : undefined);
          return (
            policy.visibility === 'shared' ||
            (!!principal &&
              principal.issuer === caller.principal.issuer &&
              principal.subject === caller.principal.subject)
          );
        }
        return (
          event.owner.level !== 'global' ||
          (!!event.owner.principal &&
            sameCalendarOwner(event.owner, {
              level: 'global',
              principal: caller.principal,
            }))
        );
      };
      if (operation === 'list') {
        let result = await scope.list(
          Number(body.from),
          Number(body.to),
          body.cursor as string | undefined,
          body.tz as string | undefined,
          body.filters ?? {},
        );
        const events = result.events.filter(visible);
        // C8 partial results carry items, not page metadata, so drain provider pages here.
        while (result.cursor) {
          result = await scope.list(
            Number(body.from),
            Number(body.to),
            result.cursor,
            body.tz as string | undefined,
            body.filters ?? {},
          );
          events.push(...result.events.filter(visible));
        }
        return { events, total: events.length, matched: events.length };
      }
      if (operation === 'targets' && member) return { owner: admittedOwner, ...(await scope.targets()) };
      if (operation === 'create') return scope.create(body);
      const id = body.id;
      if (typeof id !== 'string') throw new CalendarRequestError({ message: 'An event id is required.', status: 400 });
      const event = await store.get(id);
      if (!event || !visible(event))
        throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
      // A current org member may manage shared scopes, never another member's private global scope.
      const eventScope =
        member && (event.owner.level !== 'global' || event.centralJob?.visibility === 'shared')
          ? forOwner(event.owner)
          : scope;
      await eventScope.history(id);
      if (operation === 'get') return event;
      if (operation === 'history') return eventScope.history(id, body.cursor as string | undefined);
      // A sender that names a revision gets the store's atomic owner and revision guard; older senders send none.
      const expectedRevision = body.expectedRevision;
      if (
        expectedRevision !== undefined &&
        (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1)
      )
        throw new CalendarRequestError({ message: 'expectedRevision must be a positive integer.', status: 400 });
      if (operation === 'update') return eventScope.update(id, body.patch, expectedRevision as number | undefined);
      if (operation === 'ask' && member) return eventScope.ask(id, body);
      if (operation === 'action') {
        if (!['pause', 'resume', 'cancel', 'run-now'].includes(String(body.action)))
          throw new CalendarRequestError({ message: 'Invalid calendar action.', status: 400 });
        return eventScope.action(
          id,
          body.action as 'pause' | 'resume' | 'cancel' | 'run-now',
          expectedRevision as number | undefined,
        );
      }
      throw new CalendarRequestError({ message: 'Calendar fire is handled by the destination host.', status: 400 });
    },
  };
}
