import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import { Effect } from 'effect';

import { LINT_LIMITER_CONTRACT } from '../../schemas/contracts';
import { createReviewLimiter } from '../../services/reviewLimiter';

/**
 * Offers `po/lint-limiter`, the host-wide review concurrency limiter. The host services registry picks
 * one owner: the host when po-lint is installed there, otherwise the workspace that selected it. Without
 * a registry the host level binds it itself.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const limiter = createReviewLimiter();
    if (host.scope === 'session') return limiter;
    const registerCode = (owner: typeof scope) =>
      owner.follow(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, (registry) =>
        registry.register({
          id: 'code',
          order: 20,
          icon: 'code',
          label: 'Code review',
          description: 'Check code changes against project rules.',
          defaultEnabled: true,
          selection: 'multiple',
          maxModels: 3,
          supportsWorkspace: true,
          modelsHelpText: 'Each model runs separately and uses tokens.',
        }),
      );
    let registryActive = false;
    let directUnregister: (() => void) | undefined;
    let directRelease: (() => Promise<void>) | undefined;
    let directStopping: Promise<void> | undefined;
    const stopDirect = (): Promise<void> => {
      const unregister = directUnregister;
      directUnregister = undefined;
      unregister?.();
      const release = directRelease;
      directRelease = undefined;
      if (!release) return directStopping ?? Promise.resolve();
      const next = (directStopping ?? Promise.resolve()).then(release);
      directStopping = next;
      return next;
    };
    const stopHostServices = scope.follow(PO_HOST_SERVICES_CONTRACT, (hostServices) => {
      registryActive = true;
      const withdraw = hostServices.register(host, {
        packageName: '@agimon-ai/po-lint',
        activate: async (activation) => {
          await stopDirect();
          if (activation.signal.aborted) return undefined;
          const release = await activation.provide(LINT_LIMITER_CONTRACT, limiter);
          if (activation.signal.aborted) {
            await release();
            return undefined;
          }
          const unregister = registerCode(activation.scope);
          if (activation.signal.aborted) {
            unregister();
            await release();
            return undefined;
          }
          return unregister;
        },
      });
      return () => {
        registryActive = false;
        withdraw();
      };
    });
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        stopHostServices();
        await stopDirect();
      }),
    );
    if (!registryActive && host.scope === 'host') {
      directUnregister = registerCode(scope);
      const release = yield* Effect.promise(() => scope.provide(LINT_LIMITER_CONTRACT, limiter));
      if (registryActive) {
        const unregister = directUnregister;
        directUnregister = undefined;
        unregister?.();
        yield* Effect.promise(release);
      } else {
        directRelease = release;
      }
    }
    return limiter;
  }),
  { exclusive: false, id: '@agimon-ai/po-lint/host', publishes: [LINT_LIMITER_CONTRACT] },
);
