import type { PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { WAKE_ROOT_CONTRACT } from '../../../services/wakeRoot/type';

/** No frames: mounts or withdraws a session's wake as it comes live or its assistant designation changes. */
export default defineChannel(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // Read per change: the elected host root may move between activations.
    const recover = ({ sessionId, workspaceId }: PoHubSessionScope) => {
      if (workspaceId) scope.resolve(WAKE_ROOT_CONTRACT)?.sessionChanged({ sessionId, workspaceId });
    };
    return {
      start: () => ({
        payloadFor: () => undefined,
        sessionAdded: recover,
        // po-assistant-terminology: ignore - po-core channel hook name
        sessionBotChanged: recover,
        close: () => undefined,
      }),
    };
  }),
);
