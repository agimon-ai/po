import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import hostRoot from '../../(backend)/root.server';
import { CALENDAR_ROOT_SERVICE, type CalendarRoot } from '../../../services/calendarRoot/type';
import { createCalendarPlanner } from '../../../services/workspaceEngine';

export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const root = yield* hostRoot.tag;
    const workspaceId = host.context.workspaceId;
    if (!workspaceId) return yield* Effect.die(new Error('Calendar workspace identity is unavailable.'));
    const value: CalendarRoot = root.forOwner({ level: 'workspace', workspaceId });
    return { ...value, calendarPlanner: createCalendarPlanner(workspaceId) };
  }),
  { exclusive: true, id: 'po-calendar/root/workspace', inject: [CALENDAR_ROOT_SERVICE] },
);
