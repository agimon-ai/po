import { defineChannel, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createAuthorChannel } from '../../../services/webAuthorChannel';

export default defineChannel(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    return createAuthorChannel(yield* PoInvocation, host.scope === 'session' ? undefined : host.scope);
  }),
);
