import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { PO_CALENDAR_SOURCES_CONTRACT } from '../../schemas/calendarEvents';
import { createCalendarSourcesService } from '../../services/calendarEvents';
import { createCalendarRoot } from '../../services/calendarRoot/index.edge';
import type { CalendarRoot } from '../../services/calendarRoot/type';

/** The edge host root: no `po/db` exists on the edge, so it serves the bound cloud root without waiting for one. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const handle = yield* Effect.acquireRelease(
      Effect.promise(() => createCalendarRoot({ host, scope })),
      (built) => Effect.promise(() => built.dispose()),
    );
    const removeSources = yield* Effect.promise(() =>
      scope.provide(PO_CALENDAR_SOURCES_CONTRACT, createCalendarSourcesService(handle.value.scope)),
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => removeSources()));
    yield* Effect.promise(() => handle.start());
    const value: CalendarRoot = handle.value;
    return value;
  }),
  {
    exclusive: true,
    id: 'po-calendar/root/host',
    inject: [PO_SERVER_SCOPE_CONTRACT],
    publishes: [PO_CALENDAR_SOURCES_CONTRACT],
  },
);
