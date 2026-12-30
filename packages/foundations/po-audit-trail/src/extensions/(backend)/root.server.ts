import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, FiberSet } from 'effect';

import { bindAuditStore } from '../../services/auditStore';

export default defineRoot(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const fork = yield* FiberSet.makeRuntime();
    return bindAuditStore(scope, fork);
  }),
  {
    id: '@agimon-ai/po-audit-trail/host',
    exclusive: true,
    inject: [PO_SERVER_SCOPE_CONTRACT],
  },
);
