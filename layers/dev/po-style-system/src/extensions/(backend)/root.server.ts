import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_PAGE_CAPTURE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import type { BaseBundlerService, createWarmStoryRenderer } from '@agimon-ai/po-style-system-tooling';
import { Effect } from 'effect';

import { STYLE_SYSTEM_SCAFFOLD_REGISTRY_CONTRACT } from '../../schemas/contracts';
import { createStyleSystemPageCapture, makeStoryBrowser } from '../../services/pageCapture';
import { createBoundedResourcePool, createSharedResourcePool } from '../../services/sharedResources';
import { createStoryReviewLimiter, STORY_REVIEW_LIMITER_CONTRACT } from '../../services/storyReviewLimiter';

/** Offers the style-system template set to po-scaffold and holds the values every session shares. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const packageResource = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    const borrowBrowser = yield* makeStoryBrowser;
    const bundlerPool = createBoundedResourcePool<BaseBundlerService>();
    const rendererPool = createBoundedResourcePool<ReturnType<typeof createWarmStoryRenderer>>();
    const hostCapture = host.scope === 'host';
    const shared = {
      pool: createSharedResourcePool(),
      borrowBrowser,
      bundlerPool,
      rendererPool,
      hostCapture,
    };
    if (hostCapture) {
      const withdraw = yield* Effect.promise(() =>
        scope.provide(PO_PAGE_CAPTURE_CONTRACT, createStyleSystemPageCapture(borrowBrowser)),
      );
      yield* Effect.addFinalizer(() => Effect.promise(withdraw));
    }
    yield* Effect.addFinalizer(() => Effect.promise(() => bundlerPool.close()));
    yield* Effect.addFinalizer(() => Effect.promise(() => rendererPool.close()));
    if (host.scope === 'session') return shared;
    const limiter = createStoryReviewLimiter();
    let coverage: Promise<'supported' | 'unsupported'> | undefined;
    const registerStory = (owner: typeof scope) =>
      owner.follow(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, (registry) =>
        registry.register({
          id: 'story',
          interactionCoverage: () =>
            (coverage ??= import('@agimon-ai/po-style-system-tooling')
              .then(({ probeInteractionCoverage }) => probeInteractionCoverage())
              .catch(() => 'unsupported' as const)),
          order: 30,
          icon: 'image',
          label: 'Story review',
          description:
            'Review generated story images and interactions. Automated findings do not grant human approval.',
          defaultEnabled: false,
          selection: 'single',
          maxModels: 1,
          supportsWorkspace: true,
          fallback: true,
          maxFallbackModels: 2,
          requiresInput: 'image',
          triggers: ['artifact', 'on-demand'],
          defaultTrigger: 'artifact',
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
    const stopHostServices = scope.follow(PO_HOST_SERVICES_CONTRACT, (owners) => {
      registryActive = true;
      const withdraw = owners.register(host, {
        packageName: '@agimon-ai/po-style-system',
        activate: async (activation) => {
          await stopDirect();
          if (activation.signal.aborted) return undefined;
          const release = await activation.provide(STORY_REVIEW_LIMITER_CONTRACT, limiter);
          if (activation.signal.aborted) {
            await release();
            return undefined;
          }
          const unregister = registerStory(activation.scope);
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
      directUnregister = registerStory(scope);
      const release = yield* Effect.promise(() => scope.provide(STORY_REVIEW_LIMITER_CONTRACT, limiter));
      if (registryActive) {
        const unregister = directUnregister;
        directUnregister = undefined;
        unregister?.();
        yield* Effect.promise(release);
      } else {
        directRelease = release;
      }
    }
    if (host.scope !== 'host') return shared;
    // The registry may bind after this package mounts; follow re-registers whenever it appears or changes.
    const stop = scope.follow(STYLE_SYSTEM_SCAFFOLD_REGISTRY_CONTRACT, (registry) => {
      const registration = registry.register(
        {
          id: 'style-system',
          label: 'Style System',
          description: 'React components and stories for Design discovery.',
          readTemplate: (file) => packageResource.read(import.meta.url, `templates/style-system/${file}`),
        },
        '@agimon-ai/po-style-system',
      );
      return () => registration.dispose();
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return shared;
  }),
  {
    exclusive: true,
    id: '@agimon-ai/po-style-system/host',
    publishes: [STORY_REVIEW_LIMITER_CONTRACT, PO_PAGE_CAPTURE_CONTRACT],
  },
);
