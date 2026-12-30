import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { PO_LOG_HOST_USAGE_CONTRACT, PO_LOG_METRICS_CONTRACT } from '../../../../schemas/metricsContract';
import { createLogApi } from '../../../../services/hubApi';

/** The store is resolved per request: a host that keeps its own metrics binds it after this API mounts. */
export default defineRoute(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const path = yield* Path.Path;
    return createLogApi(
      () => scope.resolve(PO_LOG_METRICS_CONTRACT),
      () => scope.resolve(PO_LOG_HOST_USAGE_CONTRACT),
      path,
    );
  }),
);
