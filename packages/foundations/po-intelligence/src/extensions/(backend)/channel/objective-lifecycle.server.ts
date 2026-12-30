import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { OBJECTIVE_REGISTRY } from '../../../services/objectives/type';

/** No frames or persisted grants. Each event causes a fresh read of the host marker. */
export default defineChannel(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const changed = ({ sessionId }: { sessionId: string }) => scope.resolve(OBJECTIVE_REGISTRY)?.changed(sessionId);
    return {
      start: () => ({
        payloadFor: () => undefined,
        sessionAdded: changed,
        // po-assistant-terminology: ignore - po-core hub session event field
        sessionBotChanged: changed,
        sessionRemoved: (id) => scope.resolve(OBJECTIVE_REGISTRY)?.changed(id, true),
        close: () => undefined,
      }),
    };
  }),
);
