import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_STATUS_CONTRACT, usePoDb } from '@agimon-ai/po-db';
import { Clock, Deferred, Effect, Exit, Path, Scope } from 'effect';

import { PO_CALENDAR_SOURCES_CONTRACT } from '../../schemas/calendarEvents';
import { createCalendarSourcesService } from '../../services/calendarEvents';
import { createCalendarRoot, FEDERATION_CLIENT } from '../../services/calendarRoot';
import type { CalendarRoot } from '../../services/calendarRoot/type';
import { makeCalendarAlarm } from '../../services/calendarScheduler';
import { calendarSessionHook } from '../../services/calendarStore';

/**
 * The Node host root. Each `po/db` binding builds one Calendar generation: its store, alarms, background work and the
 * derived contracts. Withdrawal stops that generation's alarms and unbinds its contracts. An unavailable `po/db` is
 * reported as a notice and fails this mount instead of leaving it waiting. Injecting `po/db-status` mounts the root
 * once the open settled and restarts it whenever po-db republishes, so routes never keep a stale generation.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const path = yield* Path.Path;
    const clock = yield* Clock.Clock;
    const alarm = yield* makeCalendarAlarm;
    const noticeAlarm = yield* makeCalendarAlarm;
    const context = yield* Effect.context<never>();
    const run = Effect.runPromiseWith(context);
    const first = yield* Deferred.make<CalendarRoot, Error>();
    const now = () => clock.currentTimeMillisUnsafe();
    const onSessionRemoved = calendarSessionHook(() => scope.resolve(FEDERATION_CLIENT)?.hostId() ?? 'local', now);
    const stop = usePoDb(scope, {
      onSessionRemoved,
      onBind: async (namespace) => {
        if (invocation.background?.signal.aborted) return;
        const handle = await createCalendarRoot({
          host,
          scope,
          namespace,
          invocation,
          path,
          clock,
          alarm,
          noticeAlarm,
        });
        const background = await run(Scope.make());
        let removeSources: (() => Promise<void> | void) | undefined;
        const teardown = async () => {
          await run(Scope.close(background, Exit.void));
          await removeSources?.();
          await handle.dispose();
        };
        try {
          removeSources = await scope.provide(
            PO_CALENDAR_SOURCES_CONTRACT,
            createCalendarSourcesService(handle.value.scope),
          );
          await handle.start();
          if (handle.background) await run(Scope.provide(handle.background, background));
        } catch (error) {
          await teardown();
          throw error;
        }
        await run(Deferred.succeed(first, handle.value));
        return teardown;
      },
      onUnavailable: (message, error) => {
        if (invocation.background?.signal.aborted) return;
        const detail = `Calendar scheduling is unavailable: ${message}${error instanceof Error ? `: ${error.message}` : ''}`;
        host.context.onNotice?.(detail);
        void run(Deferred.fail(first, new Error(detail)));
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    // Routes and child roots read this generation's value; a po/db rebind without a new status rebinds the contracts.
    const value: CalendarRoot = yield* Effect.orDie(Deferred.await(first));
    return value;
  }),
  {
    id: 'po-calendar/root/host',
    exclusive: true,
    inject: [PO_SERVER_SCOPE_CONTRACT, PO_DB_STATUS_CONTRACT],
    publishes: [PO_CALENDAR_SOURCES_CONTRACT],
  },
);
