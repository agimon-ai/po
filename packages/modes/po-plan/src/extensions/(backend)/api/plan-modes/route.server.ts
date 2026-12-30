import { PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createPlanModesApi } from '../../../../services/planModesApi';
import root from '../../root.server';

/** Mounts Settings > Plan modes at `plan-modes` for the host and each workspace; the folder states both. */
export default defineRoute(
  Effect.gen(function* () {
    const { planModes } = yield* root.tag;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return createPlanModesApi(
      planModes,
      () => scope.resolve(PO_FS_CONTRACT),
      {
        path: yield* Path.Path,
        hostConfig: () => scope.resolve(PO_HOST_CONFIG_CONTRACT),
        workspaceConfig: () => scope.resolve(PO_WORKSPACE_CONFIG_CONTRACT),
      },
      yield* PoInvocation,
    );
  }),
);
