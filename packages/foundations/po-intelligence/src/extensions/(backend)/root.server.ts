import {
  PO_OBJECTIVE_LINK_CONTRACT,
  PO_MEASUREMENT_SOURCE_CONTRACT,
  PO_POSITION_RESULTS_CONTRACT,
} from '@agimon-ai/po-core/hubChannel';
import { PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createConcurrencyLimiter } from '../../services/collection';
import { PO_INTELLIGENCE_HOST_LIMITER_CONTRACT } from '../../services/collection/hostLimiter';
import { DEFAULT_COLLECTION_BUDGETS } from '../../services/collection/types';
import {
  OBJECTIVE_BOOK_ADMIN_CONTRACT,
  OBJECTIVE_BOOK_CONTRACT,
  openObjectiveBook,
} from '../../services/objectiveBook/open';
import { objectiveRegistry } from '../../services/objectives/surface';
import { OBJECTIVE_REGISTRY } from '../../services/objectives/type';
import { openGraph } from '../../services/operationalGraph';

/** Provides a host-scoped collection concurrency limiter and objective designation registry shared across sessions. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (host.scope === 'host') {
      const runLog = Effect.runSyncWith(yield* Effect.context());
      yield* Effect.acquireRelease(
        Effect.promise(() => openGraph(scope, (message) => host.context.onNotice(message))),
        (close) => Effect.promise(close),
      );
      const closeBook = openObjectiveBook(scope, (message) => {
        try {
          host.context.onNotice(message);
        } catch {
          runLog(Effect.logWarning('[po-intelligence] Objective notice delivery failed.', message));
        }
      });
      yield* Effect.addFinalizer(() => Effect.sync(closeBook));
    }
    if (host.scope !== 'session') {
      const limiter = createConcurrencyLimiter(DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost);
      const registry = objectiveRegistry(() => host.context.sessionService?.scopes?.() ?? []);
      const hostServices = scope.resolve(PO_HOST_SERVICES_CONTRACT);
      if (hostServices) {
        const withdraw = hostServices.register(host, {
          packageName: '@agimon-ai/po-intelligence',
          activate: async (activation) => {
            await activation.provide(PO_INTELLIGENCE_HOST_LIMITER_CONTRACT, limiter);
            await activation.provide(OBJECTIVE_REGISTRY, registry);
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(withdraw));
      } else if (host.scope === 'host') {
        const releaseLimiter = yield* Effect.promise(() =>
          scope.provide(PO_INTELLIGENCE_HOST_LIMITER_CONTRACT, limiter),
        );
        const releaseRegistry = yield* Effect.promise(() => scope.provide(OBJECTIVE_REGISTRY, registry));
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await releaseRegistry();
            await releaseLimiter();
          }),
        );
      }
    }
    return { host, scope };
  }),
  {
    id: '@agimon-ai/po-intelligence/host',
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    publishes: [
      PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT,
      PO_INTELLIGENCE_HOST_LIMITER_CONTRACT,
      OBJECTIVE_REGISTRY,
      OBJECTIVE_BOOK_CONTRACT,
      OBJECTIVE_BOOK_ADMIN_CONTRACT,
      PO_OBJECTIVE_LINK_CONTRACT,
      PO_MEASUREMENT_SOURCE_CONTRACT,
      PO_POSITION_RESULTS_CONTRACT,
    ],
  },
);
