import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

/** No frames. Observe position trust changes and committed session deletions. */
export default defineChannel(
  Effect.gen(function* () {
    const { positions, bridge } = yield* root.tag;
    return {
      start: (host) => ({
        payloadFor: () => undefined,
        // po-assistant-terminology: ignore - po-core channel hook name and session scope field
        sessionBotChanged: ({ sessionId, bot }) => positions?.trustChanged(sessionId, bot !== undefined),
        sessionPermanentlyDeleted: (sessionId) => {
          void bridge.removeLocal(sessionId).catch((error: unknown) => {
            host.onNotice(`Group advert removal failed for ${sessionId}: ${String(error)}`);
          });
        },
        close: () => undefined,
      }),
    };
  }),
);
