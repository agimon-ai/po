import { PO_AUTHOR_CONTRACT } from '@agimon-ai/po-author';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_PERSON_COLOR_SCHEME_CONTRACT } from '@agimon-ai/po-core/personColorScheme';
import { BACKGROUND_CONTEXT, getOrThrow, PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { redactGoalEvidence } from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  PO_ELECTRON_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_WORKSPACE_CACHE_CONTRACT,
  type PoServerResources,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import {
  type BaseBundlerService,
  ComponentRendererService,
  createDefaultBundlerService,
  type BundlerChildLauncher,
  createWarmStoryRenderer,
  getBundlerService,
  getBundlerServiceFromConfig,
  StyleSystemConfigLoader,
  type StyleSystemHost,
} from '@agimon-ai/po-style-system-tooling';
import { Effect, Metric, Option, Path } from 'effect';

import hostRoot from '../../../(backend)/root.server';
import { STORY_CANVAS_TYPE, STORY_PATH_PATTERN } from '../../../../constants/storyCanvas';
import { STYLE_SYSTEM_ARTIFACTS_CONTRACT, STYLE_SYSTEM_HEADLESS_HOST } from '../../../../schemas/contracts';
import { createChildRootBundles, resolveChildRoot } from '../../../../services/childRootBundles';
import { createDesignNamespace } from '../../../../services/designNamespace';
import type { DesignRenderer } from '../../../../services/designNamespace/type';
import { createDesignCheckFiles, createDesignOperations } from '../../../../services/designOperations';
import { createStyleSystemPageCapture, makeStoryBrowser } from '../../../../services/pageCapture';
import { PO_PAGE_CAPTURE_CONTRACT } from '../../../../services/pageCapture/type';
import { createStyleSystemApi } from '../../../../services/previewApi';
import { RenderImagesStore } from '../../../../services/renderImages';
import type { RenderArtifactStorage } from '../../../../services/renderImages/type';
import {
  createBoundedResourcePool,
  createSharedResourcePool,
  scopedSessionResources,
  sessionResources,
} from '../../../../services/sharedResources';
import {
  createStoryInteractionCapture,
  STORY_INTERACTION_CAPTURE_CONTRACT,
} from '../../../../services/storyInteractionCapture';
import {
  createHostBundlerChildLauncher,
  createStoryPreviewFiles,
  createStyleSystemHost,
  createStyleSystemOs,
  StoryPreviewService,
} from '../../../../services/storyPreview';
import { createReviewSession, STORY_REVIEW_SESSION_CONTRACT } from '../../../../services/storyReview/session';
import { subscribeStoryReviews } from '../../../../services/storyReviewApi';
import { createStoryReviewRubric, STORY_REVIEW_RUBRIC_CONTRACT } from '../../../../services/storyReviewRubric';
import { createCatalogDiscoveryCache, StyleSystemCatalogService } from '../../../../services/styleSystemCatalog';
import { createStyleIndexes, WorkspaceEngine } from '../../../../services/workspaceEngine';
// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const GUIDE = 'src/prompts/codemode-how-to-author-story/SKILL.md';

/**
 * Preview APIs also mount on hosts without code mode; rendering remains lazy. Also registers story
 * canvases with Author, softly, so this package still mounts where Author is absent.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const packageResource = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    const pathService = yield* Path.Path;
    const hostRuntime = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_RUNTIME_CONTRACT));
    const hostProcess = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_PROCESS_CONTRACT));
    const moduleLoader = Option.getOrUndefined(yield* Effect.serviceOption(PO_MODULE_LOADER_CONTRACT));
    // Sessions share pooled values through the host root; a session-only tree pools within itself.
    const hostShared = Option.getOrUndefined(yield* Effect.serviceOption(hostRoot.tag));
    const pool = hostShared?.pool ?? createSharedResourcePool();
    const borrowBrowser = hostShared?.borrowBrowser ?? (yield* makeStoryBrowser);
    const bundlerPool = hostShared?.bundlerPool ?? createBoundedResourcePool<BaseBundlerService>();
    const indexes = scope.resolve(WorkspaceEngine) ?? createStyleIndexes();
    const catalogCache = createCatalogDiscoveryCache();
    type Warm = ReturnType<typeof createWarmStoryRenderer>;
    const rendererPool = hostShared?.rendererPool ?? createBoundedResourcePool<Warm>();
    if (!hostShared) {
      yield* Effect.addFinalizer(() => Effect.promise(() => bundlerPool.close()));
      yield* Effect.addFinalizer(() => Effect.promise(() => rendererPool.close()));
    }
    const owner = new AbortController();
    const signal = owner.signal;
    yield* Effect.addFinalizer(() => Effect.sync(() => owner.abort(new Error('Style-system session is disposed.'))));
    // Follows a soft dependency now and stops following when the session closes.
    const follow = <T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) => {
      const stop = scope.follow(contract, attach);
      return Effect.addFinalizer(() => Effect.sync(stop));
    };
    yield* follow(PO_AUTHOR_CONTRACT, (author) => {
      const registration = author.registerCanvasType({
        type: STORY_CANVAS_TYPE,
        match: (path) => STORY_PATH_PATTERN.test(path),
        guide: {
          name: `codemode-how-to-author-${STORY_CANVAS_TYPE}`,
          description:
            'Review and edit a component story canvas (*.stories.ts, *.stories.tsx, *.stories.js, *.stories.jsx) through webmcp: fenced source edits on the story file; marks on the live preview are feedback only.',
          kind: 'skill',
          path: packageResource.path(import.meta.url, GUIDE),
          read: () => packageResource.read(import.meta.url, GUIDE),
        },
      });
      return () => registration.dispose();
    });
    let artifacts: RenderArtifactStorage | undefined;
    yield* follow(STYLE_SYSTEM_ARTIFACTS_CONTRACT, (storage) => {
      artifacts = storage;
      return () => {
        if (artifacts === storage) artifacts = undefined;
      };
    });
    const invocation = yield* PoInvocation;
    const { sessionId, workspaceRoot, cwd, environment } = host.context;
    const environmentKey = sha256(
      JSON.stringify(Object.entries(environment ?? {}).sort(([a], [b]) => a.localeCompare(b))),
    );
    // Under Po Desktop, its own Electron renders stories; elsewhere the shared Chrome does.
    const desktopCapture = () => {
      const electron = scope.resolve(PO_ELECTRON_CONTRACT);
      return (
        electron &&
        ((request: Parameters<typeof electron.capturePage>[0]) => {
          const current = scope.resolve(PO_ELECTRON_CONTRACT);
          if (!current) throw new Error('Desktop capture is no longer available.');
          return current.capturePage(request);
        })
      );
    };
    const api = createStyleSystemApi(
      () => scope.resolve(PO_FS_CONTRACT),
      (owner) => artifacts?.rootForSession(owner.sessionId!, owner.environment ?? {}) ?? Promise.resolve(undefined),
      invocation,
      () => scope.resolve(STORY_REVIEW_SESSION_CONTRACT),
      {
        catalogCache,
        indexes,
        bundlerPool,
        rendererPool,
        borrowBrowser,
        desktopCapture,
        scopeKey: environmentKey,
        workspaceCache: () => scope.resolve(PO_WORKSPACE_CACHE_CONTRACT),
        // No admitted workspace execution trust contract is published on session scopes yet; fail closed.
        trusted: () => false,
        path: pathService,
        ...(hostRuntime ? { hostRuntime } : {}),
        ...(hostProcess ? { hostProcess } : {}),
        ...(moduleLoader ? { moduleLoader } : {}),
      },
    );
    const value = { api: [api] as const, scope };
    if (host.context.scope !== 'session' || !sessionId || !workspaceRoot || !cwd) return value;
    const launchBundler = createHostBundlerChildLauncher(environment ?? {}, hostRuntime, hostProcess);
    const fs = yield* PO_FS_CONTRACT;
    const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
    const root = getOrThrow(yield* Effect.promise(() => fs.canonicalPath(workspaceRoot, BACKGROUND_CONTEXT)));
    const workingDirectory = getOrThrow(yield* Effect.promise(() => fs.canonicalPath(cwd, BACKGROUND_CONTEXT)));
    const temporaryDirectory = environment?.[PO_SESSION_TEMP_DIR];
    const styleSystemHost = createStyleSystemHost(fs, {
      path: pathService,
      os: createStyleSystemOs(
        host.context.homeDirectory ?? environment?.HOME,
        temporaryDirectory ?? environment?.TMPDIR,
      ),
      ...(moduleLoader ? { moduleLoader } : {}),
      signal,
    });
    const loader = new StyleSystemConfigLoader(root, undefined, styleSystemHost);
    // A session-only install has no host publication. Keep the local fallback for those trees.
    if (!hostShared?.hostCapture) {
      const withdraw = yield* Effect.promise(() =>
        scope.provide(PO_PAGE_CAPTURE_CONTRACT, createStyleSystemPageCapture(borrowBrowser)),
      );
      yield* Effect.addFinalizer(() => Effect.promise(withdraw));
    }
    // One checkout's previews: the session's own root, or a subagent's leased one.
    const createPreviews = (
      root: string,
      loader: StyleSystemConfigLoader,
      launchBundler: BundlerChildLauncher,
      catalog: StyleSystemCatalogService,
      bundleScopeKey: string,
      previewHost?: StyleSystemHost,
    ) =>
      new StoryPreviewService(
        root,
        {
          files: createStoryPreviewFiles(fs, pathService, signal),
          ...(previewHost ? { host: previewHost } : {}),
          createHandle: () => crypto.randomUUID(),
          rendererTemporaryRoot: () => {
            throw new Error('Image previews require session output storage.');
          },
          createRenderer: (config, appPath, imageDirectory) => {
            const bundler =
              config.bundler === undefined
                ? createDefaultBundlerService(root, launchBundler)
                : getBundlerService(config.bundler, root, launchBundler);
            return new ComponentRendererService(config, appPath, {
              workspaceRoot: root,
              temporaryDirectory: imageDirectory,
              ...(previewHost ? { host: previewHost } : {}),
              sharedBrowser: borrowBrowser,
              get capturePage() {
                return desktopCapture();
              },
              bundlerFactory: () => bundler,
            });
          },
          invalidateConfig: () => loader.invalidate(),
          loadConfig: async (appPath) => (await loader.resolveProject(appPath)).config,
          createBundler: (config) => {
            const create = () =>
              getBundlerServiceFromConfig({
                workspaceRoot: root,
                configLoader: loader,
                defaultFactory: () =>
                  config.bundler === undefined
                    ? createDefaultBundlerService(root, launchBundler)
                    : getBundlerService(config.bundler, root, launchBundler),
              });
            const key = ['po-style-system/bundler', root, bundleScopeKey, config.bundler ?? 'vite-react'] as const;
            return {
              prerenderComponent: (options: Parameters<BaseBundlerService['prerenderComponent']>[0]) =>
                bundlerPool.use(
                  key,
                  create,
                  (bundler) => bundler.cleanup(),
                  (bundler) => bundler.prerenderComponent(options),
                  signal,
                ),
            };
          },
        },
        catalog,
        temporaryDirectory,
        invocation,
      );
    const catalog = new StyleSystemCatalogService(root, createDesignCheckFiles(fs, signal), invocation, {
      cache: catalogCache,
      indexes,
      scopeKey: environmentKey,
      ...(styleSystemHost ? { host: styleSystemHost } : {}),
    });
    const previews = createPreviews(root, loader, launchBundler, catalog, environmentKey, styleSystemHost);
    let disposed = false;
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        disposed = true;
        await previews.close();
      }),
    );
    const capture = createStoryInteractionCapture();
    const rubric = scope.resolve(STORY_REVIEW_RUBRIC_CONTRACT) ?? createStoryReviewRubric();
    const stopCapture = yield* Effect.promise(() => scope.provide(STORY_INTERACTION_CAPTURE_CONTRACT, capture));
    yield* Effect.addFinalizer(() => Effect.promise(stopCapture));
    const hooks = { redactText: redactGoalEvidence, captureProvider: () => capture.current() };
    // Share a warm child only between owners with the same workspace and admitted environment.
    // Images return as base64, so the renderer keeps its own temporary output, not this session's.
    const openWarm = async (): Promise<Warm> => {
      const lease = sessionResources(pool);
      const { resources } = lease;
      try {
        const warm = await resources.acquire(
          ['po-style-system/warm-renderer', root, environmentKey],
          () =>
            createWarmStoryRenderer({
              redactText: redactGoalEvidence,
              workspaceRoot: root,
              ...(styleSystemHost ? { host: styleSystemHost } : {}),
              sharedBrowser: borrowBrowser,
              launchBundler,
            }),
          (value) => value.dispose(),
        );
        return { ...warm, dispose: () => lease.release() };
      } catch (error) {
        await lease.release();
        throw error;
      }
    };
    const useWarm = <T>(work: (warm: Warm) => Promise<T>, request?: AbortSignal) =>
      rendererPool.use(
        ['po-style-system/warm-renderer', root, environmentKey],
        openWarm,
        (warm) => warm.dispose(),
        work,
        request ? AbortSignal.any([signal, request]) : signal,
      );
    const renderer: DesignRenderer = {
      restart: () => useWarm((warm) => warm.restart()),
      call: (tool, input, request) => useWarm((warm) => warm.call(tool, input, request), request),
    };
    // Capture hooks belong to one mount, even when two generations overlap for the same session.
    const generationPool = createSharedResourcePool();
    const providerResources = yield* scopedSessionResources(generationPool);
    const acquireWithProvider = (
      resources: PoServerResources,
      key: readonly string[],
      workspaceRoot: string,
      launchBundler: BundlerChildLauncher,
      rendererHost?: StyleSystemHost,
    ) =>
      resources.acquire(
        key,
        () =>
          createWarmStoryRenderer({
            ...hooks,
            workspaceRoot,
            ...(rendererHost ? { host: rendererHost } : {}),
            sharedBrowser: borrowBrowser,
            get capturePage() {
              return desktopCapture();
            },
            launchBundler,
          }),
        (warm) => warm.dispose(),
      );
    let isolated: ReturnType<typeof acquireWithProvider> | undefined;
    const sessionRenderer: DesignRenderer = {
      async restart() {
        await renderer.restart();
        await (await isolated)?.restart();
      },
      async call(tool, input, runSignal) {
        if (tool !== 'get_component_visual' || (!capture.current() && !desktopCapture()))
          return renderer.call(tool, input, runSignal);
        isolated ??= acquireWithProvider(
          providerResources,
          ['po-style-system/provider-renderer', root, environmentKey],
          root,
          launchBundler,
          styleSystemHost,
        ).catch((error) => {
          isolated = undefined;
          throw error;
        });
        return (await isolated).call(tool, input, runSignal);
      },
    };
    const renders = new RenderImagesStore(
      {
        fs,
        path: pathService,
        sessionId,
        temporaryDirectory,
        artifactRoot: () => artifacts?.rootForSession(sessionId, environment ?? {}) ?? Promise.resolve(undefined),
      },
      invocation,
    );
    // Read per call: the person's scheme follows their latest message.
    const colorScheme = () => scope.resolve(PO_PERSON_COLOR_SCHEME_CONTRACT)?.read();
    const observe = (renderer: DesignRenderer): DesignRenderer => ({
      restart: () => renderer.restart(),
      async call(tool, input, runSignal) {
        let ok = false;
        try {
          const result = await renderer.call(tool, input, runSignal);
          ok = !result.isError;
          return result;
        } finally {
          // The child outcome is settled; tracing must not change it or include story data.
          await invocation
            .runExit(
              Effect.void.pipe(
                Effect.withSpan('po_style_system.render', {
                  attributes: { 'style_system.outcome': runSignal?.aborted ? 'cancelled' : ok ? 'ok' : 'failed' },
                }),
              ),
            )
            .catch(() => undefined);
        }
      },
    });
    // A subagent's checkout gets its own complete bundle, pooled per root and admitted environment.
    const perRoot = async (
      childRoot: string,
      childEnv: Readonly<Record<string, string | undefined>>,
      resources: PoServerResources,
      envKey: string,
    ) => {
      const childLaunchBundler = createHostBundlerChildLauncher({ ...childEnv }, hostRuntime, hostProcess);
      const childHost = createStyleSystemHost(fs, {
        path: pathService,
        os: createStyleSystemOs(
          host.context.homeDirectory ?? childEnv.HOME,
          childEnv[PO_SESSION_TEMP_DIR] ?? childEnv.TMPDIR,
        ),
        ...(moduleLoader ? { moduleLoader } : {}),
        signal,
      });
      const childLoader = new StyleSystemConfigLoader(childRoot, undefined, childHost);
      const childCatalog = new StyleSystemCatalogService(childRoot, createDesignCheckFiles(fs, signal), invocation, {
        cache: catalogCache,
        indexes,
        scopeKey: envKey,
        ...(childHost ? { host: childHost } : {}),
      });
      const childPreviews = createPreviews(childRoot, childLoader, childLaunchBundler, childCatalog, envKey, childHost);
      const childRenderer = await acquireWithProvider(
        resources,
        ['po-style-system/child-renderer', childRoot, envKey],
        childRoot,
        childLaunchBundler,
        childHost,
      );
      return {
        loader: childLoader,
        catalog: childCatalog,
        previews: childPreviews,
        renderer: childRenderer,
        launchBundler: childLaunchBundler,
        operations: createDesignOperations({
          indexes,
          invocation,
          fs,
          path: pathService,
          workspaceRoot: childRoot,
          cwd: childRoot,
          previews: childPreviews,
          colorScheme,
        }),
      };
    };
    // Bundles hold this session's file system, so the key also names the session.
    const childBundles = createChildRootBundles({
      pool: generationPool,
      environmentKey: (childEnv) =>
        sha256(JSON.stringify([sessionId, ...Object.entries(childEnv).sort(([a], [b]) => a.localeCompare(b))])),
      create: perRoot,
      dispose: async (bundle) => {
        await bundle.previews.close();
      },
    });
    // Idle TTL releases bundles during the session; closing the session releases the rest.
    yield* Effect.addFinalizer(() =>
      Effect.promise(() =>
        childBundles
          .close()
          .catch((error) =>
            invocation
              .runExit(Effect.logWarning('Style-system child bundles failed to close.', { error }))
              .catch(() => undefined),
          ),
      ),
    );
    const review = createReviewSession({
      scope,
      owner: agent,
      fs,
      path: pathService,
      host: styleSystemHost,
      root,
      sessionId,
      home: host.context.homeDirectory ?? environment?.HOME,
      environment: environment ?? {},
      signal,
      renders,
      measure: (name) => {
        const counter = 'po_style_system.story_review.' + name;
        void invocation
          .runExit(
            Effect.andThen(Metric.update(Metric.counter(counter, { incremental: true }), 1), Effect.logDebug(counter)),
          )
          .catch(() => undefined);
      },
      rubric,
    });
    yield* Effect.addFinalizer(() => Effect.promise(review.dispose));
    if ('reviews' in review) {
      const stopPublish = subscribeStoryReviews(review, (payload) =>
        host.context.directEvents?.publish('style_review', sessionId, payload),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopPublish));
      const stopReview = yield* Effect.promise(() => scope.provide(STORY_REVIEW_SESSION_CONTRACT, review));
      yield* Effect.addFinalizer(() => Effect.promise(stopReview));
    }
    const reviews = 'reviews' in review ? review.reviews : undefined;
    const target = 'target' in review ? review.target : undefined;
    const namespace = createDesignNamespace(observe(sessionRenderer), {
      reviews,
      requests: 'requests' in review ? review.requests : undefined,
      reviewEnabled: review.reviewEnabled,
      planning: review.planning,
      resolveStory: review.resolver(root, catalog),
      reconcile: target?.reconcile,
      approvals: { applyStyleRuleProposal: review.proposal, ...(target ? { requestTargetApproval: target } : {}) },
      fs,
      path: pathService,
      sessionId,
      workspaceRoot: root,
      cwd: workingDirectory,
      colorScheme,
      operations: createDesignOperations({
        indexes,
        invocation,
        fs,
        path: pathService,
        workspaceRoot: root,
        cwd: workingDirectory,
        previews,
        colorScheme,
      }),
      // Scanned once per session, only when a render names an app that cannot build react-native.
      nativeStoryApp: (componentName, appPath) => catalog.nativeStoryApp(componentName, appPath),
      childScope: async (child, runSignal, work) => {
        const childRoot = await resolveChildRoot(fs, root, child.cwd, pathService);
        const childCwd = getOrThrow(await fs.canonicalPath(child.cwd, BACKGROUND_CONTEXT));
        return childBundles.use(childRoot, child.environment, runSignal, (bundle) =>
          work({
            workspaceRoot: childRoot,
            cwd: childCwd,
            renderer: observe(bundle.renderer),
            resolveStory: review.resolver(childRoot, bundle.catalog),
            operations: bundle.operations,
            nativeStoryApp: (componentName, appPath) => bundle.catalog.nativeStoryApp(componentName, appPath),
          }),
        );
      },
      assertAvailable: () => {
        signal.throwIfAborted();
        if (disposed) throw new Error('Style-system session is disposed.');
      },
      onVisual: async (input, result, runSignal, provenance) => {
        try {
          if (provenance) {
            const saved = await renders.saveEvidence(input, result.images, provenance, runSignal);
            runSignal.throwIfAborted();
            signal.throwIfAborted();
            const warnings: string[] = [];
            if (saved.provenance && reviews)
              await reviews
                .record(saved.artifact.id, saved.provenance)
                .catch(() => warnings.push('Story review unavailable.'));
            else warnings.push('Durable Story review unavailable.');
            scope
              .resolve(STYLE_SYSTEM_HEADLESS_HOST)
              ?.context.client.setStatus('style-system.renders', saved.artifact.id);
            return { artifacts: [saved.artifact], warnings };
          }
          const artifacts = await renders.save(input, result.images, runSignal);
          runSignal.throwIfAborted();
          signal.throwIfAborted();
          if (disposed) throw new Error('Style-system session is disposed.');
          // Each render also lands in the session's artifacts, the same copy a thumbnail click makes.
          // Its artifact: path is returned so a canvas story node can use it as ref.capture.
          // ponytail: a failed copy is silent and leaves path unset; the click retries it. Renders are never pruned (follow-up).
          // promote runs serially inside the store, so mapping keeps the copies in order.
          const promoted = await Promise.all(
            artifacts.map(async (item) => {
              const copy = await renders.promote(item.id, runSignal).catch(() => undefined);
              return copy ? { ...item, path: copy.path } : item;
            }),
          );
          runSignal.throwIfAborted();
          if (promoted.length > 0)
            scope
              .resolve(STYLE_SYSTEM_HEADLESS_HOST)
              ?.context.client.setStatus('style-system.renders', promoted.at(-1)!.id);
          return { artifacts: promoted };
        } catch (error) {
          runSignal.throwIfAborted();
          signal.throwIfAborted();
          if (disposed) throw new Error('Style-system session is disposed.');
          return {
            warnings: [
              `Activity screenshot could not be saved: ${error instanceof Error ? error.message : String(error)}`,
            ],
          };
        }
      },
    });
    yield* follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const binding = new AbortController();
      const registration = codemode.register('@agimon-ai/po-style-system', {
        ...namespace,
        bind(run) {
          agent?.assertActive('@agimon-ai/po-style-system');
          binding.signal.throwIfAborted();
          return namespace.bind({ ...run, signal: AbortSignal.any([run.signal, binding.signal]) });
        },
      });
      return () => {
        binding.abort(new Error('Style-system session is disposed.'));
        registration.dispose();
      };
    });
    return value;
  }),
  {
    exclusive: true,
    id: '@agimon-ai/po-style-system/session',
    inject: [PO_FS_CONTRACT],
    // Undeclared capabilities are withheld, and story indexing and bundling fail without these.
    optionalHostCapabilities: [PO_HOST_RUNTIME_CONTRACT, PO_HOST_PROCESS_CONTRACT, PO_MODULE_LOADER_CONTRACT],
  },
);
