import { HOME_TABS_REVISION } from '@agimon-ai/po-core/hubChannel';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { bindHomeTabs, PO_HOME_TABS_CONTRACT } from '../../services/homeTabsService';

export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const log = Effect.runSyncWith(yield* Effect.context());
    const close = bindHomeTabs(
      scope,
      (message) => log(Effect.logWarning(message)),
      () => host.context.bumpRevision?.(HOME_TABS_REVISION),
    );
    yield* Effect.addFinalizer(() => Effect.sync(close));
    return { scope };
  }),
  {
    id: '@agimon-ai/po-home/host',
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    publishes: [PO_HOME_TABS_CONTRACT],
  },
);
