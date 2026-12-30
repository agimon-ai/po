import { PO_OPERATIONAL_BLOCKERS_CONTRACT, PO_POSITION_BLOCKERS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WAKE_RECOVERY_CONTRACT } from '@agimon-ai/po-wake';
import { Effect } from 'effect';

import { bindBlockerHost } from '../../services/blockerHost';

export default defineRoot(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const log = Effect.runSyncWith(yield* Effect.context());
    const close = bindBlockerHost(scope, (message) => log(Effect.logWarning(message)));
    yield* Effect.addFinalizer(() => Effect.sync(close));
    return { scope };
  }),
  {
    id: '@agimon-ai/po-blocker/host',
    exclusive: false,
    inject: [PO_SERVER_SCOPE_CONTRACT],
    publishes: [PO_OPERATIONAL_BLOCKERS_CONTRACT, PO_POSITION_BLOCKERS_CONTRACT, PO_WAKE_RECOVERY_CONTRACT],
  },
);
