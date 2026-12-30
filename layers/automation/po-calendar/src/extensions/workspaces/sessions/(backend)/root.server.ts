import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, defineService, PoInvocation, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import workspaceRoot from '../../(backend)/root.server';
import { PO_CALENDAR_EVENTS_CONTRACT } from '../../../../schemas/calendarEvents';
import { PO_LOOP_LAUNCHERS_CONTRACT } from '../../../../schemas/loopLaunchers';
import { CALENDAR_ROOT_SERVICE } from '../../../../services/calendarRoot/type';
import { createCalendarSessionState } from '../../../../services/calendarSession';
import type { CalendarSessionRoot, CalendarSessionState } from '../../../../services/calendarSession/type';

type Session = CalendarSessionRoot & Pick<CalendarSessionState, 'launchers' | 'events'>;
const ROOT_ID = 'po-calendar/root/session';
const current = Effect.suspend((): Effect.Effect<Session, never, PoRootIdentity<typeof ROOT_ID>> => sessionRoot.tag);

const sessionRoot = defineRoot(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const root = yield* workspaceRoot.tag;
    const { workspaceId, sessionId, startedBy } = host.context;
    if (!workspaceId || !sessionId) return yield* Effect.die(new Error('Calendar session identity is unavailable.'));
    const session = yield* Effect.acquireRelease(
      Effect.sync(() => createCalendarSessionState(agent, root, { workspaceId, sessionId }, startedBy, invocation)),
      (built) => Effect.promise(() => built.onDispose()),
    );
    const detach = session.attach(scope);
    yield* Effect.addFinalizer(() => Effect.sync(detach));
    yield* Effect.promise(() => session.onStart());
    const value: Session = {
      ...session.value,
      tools: session.tools,
      command: session.command,
      launchers: session.launchers,
      events: session.events,
    };
    return value;
  }),
  {
    id: ROOT_ID,
    exclusive: true,
    inject: [PoHeadlessHost, CALENDAR_ROOT_SERVICE],
    services: [
      defineService(
        PO_LOOP_LAUNCHERS_CONTRACT,
        Effect.map(current, (root) => root.launchers),
      ),
      defineService(
        PO_CALENDAR_EVENTS_CONTRACT,
        Effect.map(current, (root) => root.events),
      ),
    ],
  },
);

export default sessionRoot;
