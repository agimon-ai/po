import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { snapshotMethod } from '../../../schemas/homeTabs';
import { PO_HOME_TABS_CONTRACT } from '../../../services/homeTabsService';
import { homeTabsSnapshot } from '../../../services/homeTabsSnapshot';

export default defineMethod(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return defineServerMethod(snapshotMethod, (_, caller) =>
      homeTabsSnapshot(
        scope.resolve(PO_HOME_TABS_CONTRACT),
        () => host.context.sessionService?.scopes?.() ?? [],
        caller,
      ),
    );
  }),
);
