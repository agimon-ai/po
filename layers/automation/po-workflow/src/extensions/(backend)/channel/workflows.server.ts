import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createWorkflowsChannel } from '../../../services/workflowsHubChannel';
import hostRoot from '../root.server';

export default defineChannel(
  Effect.gen(function* () {
    const root = yield* hostRoot.tag;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const sessions = host.context.sessionService;
    return createWorkflowsChannel({
      runtime: root.runtime,
      approvals: () => root.approvals(),
      ...(sessions ? { isLiveSession: (sessionId: string) => sessions.isLive(sessionId) === true } : {}),
    });
  }),
);
