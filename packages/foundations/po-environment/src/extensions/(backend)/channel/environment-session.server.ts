import { defineChannel, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createEnvironmentChannel } from '../../../services/environmentChannel';
import { PO_ENVIRONMENT_CATALOG_CONTRACT } from '../../../types/environmentContract';
import root from '../root.server';

export default defineChannel(
  Effect.gen(function* () {
    const { store } = yield* root.tag;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return createEnvironmentChannel(store, yield* PoInvocation, (refresh) =>
      scope.follow(PO_ENVIRONMENT_CATALOG_CONTRACT, (catalog) => {
        refresh();
        const unsubscribe = catalog.subscribe(refresh);
        return () => {
          unsubscribe();
          refresh();
        };
      }),
    );
  }),
);
