import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import { Effect } from 'effect';

export default defineRoot(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const stop = scope.follow(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, (registry) =>
      registry.register({
        id: 'goal',
        order: 10,
        icon: 'target',
        label: 'Goal review',
        description: 'Check the evidence before a goal is marked complete, blocked or resumed.',
        defaultEnabled: false,
        selection: 'single',
        maxModels: 1,
        supportsWorkspace: true,
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return {};
  }),
  { exclusive: true, id: '@agimon-ai/po-goal/host', inject: [PO_SERVER_SCOPE_CONTRACT] },
);
