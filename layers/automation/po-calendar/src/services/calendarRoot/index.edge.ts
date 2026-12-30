import type { PoServerHostService, PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import type { CalendarOwner } from '../../types/calendar';
import { createCalendarApi } from '../calendarApi';
import { CALENDAR_CLOUD_ROOT_SERVICE } from '../calendarCloud/type';
import { createCalendarExecutors } from '../calendarExecutor';
import type { CalendarScope } from '../calendarScope/type';
import { CALENDAR_ROOT_SERVICE, type CalendarRoot, type CalendarRootHandle, type CalendarRootTiming } from './type';

export { FEDERATION_CLIENT } from './federation';

export interface CalendarRootInput extends Partial<CalendarRootTiming> {
  readonly host: Pick<PoServerHostService, 'scope' | 'context'>;
  readonly scope: PoServerScopeService;
}

/** A cloud host binds its Calendar root; any other edge mount refuses scheduling. */
export async function createCalendarRoot({ host, scope }: CalendarRootInput): Promise<CalendarRootHandle> {
  const unavailable = (): never => {
    throw new CalendarRequestError({ message: 'Calendar scheduling requires a Node host.', status: 409 });
  };
  const executors = createCalendarExecutors();
  const store = { get: unavailable, getOccurrence: unavailable };
  const forOwner = (owner: CalendarOwner): CalendarRoot => {
    const scope: CalendarScope = {
      owner,
      list: unavailable,
      page: unavailable,
      listOwned: unavailable,
      create: unavailable,
      update: unavailable,
      action: unavailable,
      history: unavailable,
      ask: unavailable,
      writeSourced: unavailable,
      cancelSourced: unavailable,
      listSourced: unavailable,
      listVisibleSourced: unavailable,
      targets: () => ({ workspaces: [], sessions: [] }),
    };
    return {
      scope,
      api: createCalendarApi(scope, unavailable),
      executors,
      store,
      forOwner,
      changeScope: async () => undefined,
    };
  };
  const cloud = scope.resolve(CALENDAR_CLOUD_ROOT_SERVICE);
  const value = cloud ?? forOwner({ level: 'global' });
  const remove = await scope.provide(CALENDAR_ROOT_SERVICE, value);
  return {
    value,
    dispose: remove,
    start: async () => {
      if (!cloud) host.context.onNotice('Calendar scheduling is unavailable on the edge host.');
    },
  };
}
