import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { homeBlockerMethods } from '../../../schemas/homeBlocker';
import { blockerHome } from '../../../services/blockerHome';
import hostRoot from '../root.server';

export default defineMethod(
  Effect.gen(function* () {
    const { onIntervention } = yield* hostRoot.tag;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const home = blockerHome(
      yield* PO_SERVER_SCOPE_CONTRACT,
      host.context.sessionService?.scopes?.bind(host.context.sessionService),
      onIntervention,
    );
    return defineServerMethod(homeBlockerMethods.retryNow, (request, caller) =>
      home.action('retryNow', request, caller),
    );
  }),
);
