import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, Logger } from 'effect';

import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '../../schemas/reviewSettings';
import { createReviewSettingsRegistry } from '../../services/reviewSettingsRegistry';

/** Host services arbitrate between direct installation and workspace-selected mounts. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (host.scope !== 'session') {
      const loggers = new Set(yield* Logger.CurrentLoggers);
      loggers.delete(Logger.defaultLogger);
      const runLog = Effect.runSyncWith(Context.add(yield* Effect.context<never>(), Logger.CurrentLoggers, loggers));
      const warn = (message: string, error?: unknown) =>
        runLog(Effect.logWarning(message, ...(error === undefined ? [] : [error])));
      const registry = createReviewSettingsRegistry({ warn });
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const hostServices = scope.resolve(PO_HOST_SERVICES_CONTRACT);
      if (hostServices) {
        const withdraw = hostServices.register(host, {
          packageName: '@agimon-ai/po-review',
          activate: async (activation) => {
            await activation.provide(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, registry);
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(withdraw));
      } else if (host.scope === 'host') {
        const release = yield* Effect.promise(() => scope.provide(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, registry));
        yield* Effect.addFinalizer(() => Effect.promise(release));
      }
    }
    return { host, scope };
  }),
  {
    id: '@agimon-ai/po-review/host',
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    publishes: [PO_REVIEW_SETTINGS_REGISTRY_CONTRACT],
  },
);
