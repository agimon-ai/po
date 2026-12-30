import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { MODEL_GUIDANCE_TRUST } from '../../../../../services/modelGuidanceStore/type';
import { modelGuidanceHook } from './_lib/beforeAgentStart.server';

export default defineHook(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const hook = yield* modelGuidanceHook(
      scope.resolve(PO_FS_CONTRACT),
      host.context.homeDirectory,
      scope.resolve(MODEL_GUIDANCE_TRUST),
    );
    return {
      ...hook,
      name: 'model-guidance-apply-before-agent-start',
      description: 'Apply guidance for the selected model to the system prompt before the agent starts.',
      event: 'before_agent_start' as const,
    };
  }),
);
