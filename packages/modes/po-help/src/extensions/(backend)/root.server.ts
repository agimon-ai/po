import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { usePoDb } from '@agimon-ai/po-db';
import { Effect } from 'effect';

import { createImprovementStore, ImprovementBinding } from '../../services/improvementStore';
import type { ImprovementStore } from '../../services/improvementStore/type';

const makeBinding = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  // Self-improve proposals live in po/db; without it (edge hosts) the store stays unset and proposals refuse.
  let improvementStore: ImprovementStore | undefined;
  const stopDb = usePoDb(scope, {
    onBind: (namespace) => {
      improvementStore = createImprovementStore(namespace);
      return () => {
        improvementStore = undefined;
      };
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopDb));
  return { read: () => improvementStore };
});

export default defineRoot(Effect.void, {
  exclusive: false,
  services: [defineService(ImprovementBinding, makeBinding)],
});
