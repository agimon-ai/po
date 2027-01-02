import {
  PO_BLOCKER_PROGRESS_CONTRACT,
  PO_OPERATIONAL_BLOCKERS_CONTRACT,
  PO_POSITION_BLOCKERS_CONTRACT,
} from '@agimon-ai/po-core/hubChannel';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WAKE_RECOVERY_CONTRACT } from '@agimon-ai/po-wake';
import { Effect } from 'effect';

import { blockerProgress } from '../../services/blockerHome';
import { bindBlockerHost } from '../../services/blockerHost';
import { interventionRecorder } from '../../services/interventionTelemetry';

export default defineRoot(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const log = Effect.runSyncWith(yield* Effect.context());
    const close = bindBlockerHost(scope, (message) => log(Effect.logWarning(message)));
    yield* Effect.addFinalizer(() => Effect.sync(close));
    if (scope.level === 'host')
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_BLOCKER_PROGRESS_CONTRACT, blockerProgress(scope))),
        (release) => Effect.promise(release),
      );
    return { scope, onIntervention: interventionRecorder(yield* PoInvocation) };
  }),
  {
    id: '@agimon-ai/po-blocker/host',
    exclusive: false,
    inject: [PO_SERVER_SCOPE_CONTRACT],
    publishes: [
      PO_BLOCKER_PROGRESS_CONTRACT,
      PO_OPERATIONAL_BLOCKERS_CONTRACT,
      PO_POSITION_BLOCKERS_CONTRACT,
      PO_WAKE_RECOVERY_CONTRACT,
    ],
  },
);
