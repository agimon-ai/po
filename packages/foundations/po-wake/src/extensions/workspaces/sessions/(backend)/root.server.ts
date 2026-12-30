import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { operationalQuery } from '@agimon-ai/po-core/intelligence';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { PO_WAKE_RECORDS_CONTRACT } from '../../../../schemas/wakeRecords';
import { publishWakeLatentOffers } from '../../../../services/latentOffers';
import { wakeSource } from '../../../../services/operationalSource';
import { WAKE_ROOT_CONTRACT } from '../../../../services/wakeRoot/type';
import { createWakeSessionState, mountWakeSession } from '../../../../services/wakeSession';
import { WAKE_SESSION_ROOT_ID, WakeSessionRoot } from '../../../../services/wakeSession/root';

const readRecords = Effect.map(WakeSessionRoot, (session) => session.records);

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const root = yield* WAKE_ROOT_CONTRACT;
    const { workspaceId, sessionId } = host.context;
    if (!workspaceId || !sessionId) return yield* Effect.die(new Error('Wake session identity is unavailable.'));
    const stopLatent = publishWakeLatentOffers(scope, () => agent.context.selection);
    yield* Effect.addFinalizer(() => Effect.sync(stopLatent));
    const invocation = yield* PoInvocation;
    const session = yield* mountWakeSession(
      () => createWakeSessionState(agent, root, { workspaceId, sessionId }, Date.now, invocation),
      scope,
    );
    scope.answer(
      operationalQuery('po-wake'),
      wakeSource(
        { workspaceId, sessionId },
        () => session.describe(),
        () => agent.context.session?.entriesNewestFirst({ limit: 64 }),
      ),
    );
    return session;
  }),
  {
    id: WAKE_SESSION_ROOT_ID,
    exclusive: true,
    inject: [PoHeadlessHost, WAKE_ROOT_CONTRACT],
    services: [defineService(PO_WAKE_RECORDS_CONTRACT, readRecords)],
  },
);
