import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { PO_SESSION_TEMP_DIR, type FileSystem } from '@agimon-ai/po-core/platform';
import type {
  PO_HOST_RUNTIME_CONTRACT,
  PoHostProcessService,
  PoModuleLoaderService,
  PoWorkspaceCache,
} from '@agimon-ai/po-core/serverPlugin';
import {
  createDefaultBundlerService,
  ComponentRendererService,
  getBundlerService,
  getBundlerServiceFromConfig,
  StyleSystemConfigLoader,
  type BaseBundlerService,
  type createWarmStoryRenderer,
  type StyleSystemHost,
  type StyleSystemPathService,
} from '@agimon-ai/po-style-system-tooling';
import { Schema, type Context } from 'effect';
import { Hono } from 'hono';

import { RenderImageError } from '../../dataTypes/RenderImageError';
import { StoryThumbnailError } from '../../dataTypes/StoryThumbnailError';
import { routes } from '../../types/apiRoutes';
import type {
  BuildStoryPreviewRequest,
  DisposeStoryPreviewRequest,
  ExportStoryPreviewImageRequest,
  StoryPreviewMetadataRequest,
} from '../../types/previewApi';
import { createDesignCheckFiles } from '../designOperations';
import { RenderImagesStore } from '../renderImages';
import type { RenderLedger } from '../renderImages/type';
import type { BoundedResourcePool } from '../sharedResources';
import {
  createHostBundlerChildLauncher,
  createStoryPreviewFiles,
  createStyleSystemHost,
  createStyleSystemOs,
  StoryPreviewService,
} from '../storyPreview';
import { StoryThumbnailService } from '../storyThumbnail';
import { type CatalogDiscoveryCache, StyleSystemCatalogService } from '../styleSystemCatalog';
import type { StyleIndexes } from '../workspaceEngine';

type ComponentRendererOptions = NonNullable<ConstructorParameters<typeof ComponentRendererService>[2]>;
type WarmStoryRendererInstance = ReturnType<typeof createWarmStoryRenderer>;
type PoHostRuntimeService = Context.Service.Shape<typeof PO_HOST_RUNTIME_CONTRACT>;

export interface CreateStyleSystemApiOptions {
  readonly indexes?: StyleIndexes;
  readonly catalogCache?: CatalogDiscoveryCache;
  readonly bundlerPool?: BoundedResourcePool<BaseBundlerService>;
  readonly rendererPool?: BoundedResourcePool<WarmStoryRendererInstance>;
  readonly borrowBrowser?: ComponentRendererOptions['sharedBrowser'];
  readonly desktopCapture?: () => ComponentRendererOptions['capturePage'];
  readonly workspaceCache?: () => PoWorkspaceCache | undefined;
  readonly scopeKey?: string;
  readonly trusted?: () => boolean;
  readonly colorScheme?: () => 'light' | 'dark' | undefined;
  readonly thumbnailService?: StoryThumbnailService;
  readonly host?: StyleSystemHost;
  readonly path?: StyleSystemPathService;
  readonly hostRuntime?: PoHostRuntimeService;
  readonly hostProcess?: PoHostProcessService;
  readonly moduleLoader?: PoModuleLoaderService;
}

const THUMBNAIL_ALLOWED_QUERY = new Set(['storyPath', 'appPath', 'exportName', 'theme']);

const decodeBase64 = Schema.decodeSync(Schema.Uint8ArrayFromBase64);

export function createPreviewApi(
  previews: StoryPreviewService,
  renders?: RenderImagesStore,
  lifetimeSignal?: AbortSignal,
  thumbnails?: StoryThumbnailService,
): Hono {
  const app = new Hono();
  const catalog = previews.catalog;
  const requestSignal = (signal: AbortSignal) => (lifetimeSignal ? AbortSignal.any([signal, lifetimeSignal]) : signal);
  app.post(routes.catalog.path, async (context) => {
    let request: unknown;
    try {
      request = await context.req.json();
    } catch {
      return context.json({ error: 'The catalog request body is not JSON.' }, 400);
    }
    if (
      request === null ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => key !== 'refresh') ||
      ('refresh' in request && typeof request.refresh !== 'boolean')
    ) {
      return context.json({ error: 'Catalog requests accept only an optional boolean refresh.' }, 400);
    }
    try {
      return context.json(await catalog.read(request));
    } catch (reason) {
      return context.json(
        { error: reason instanceof Error ? reason.message : 'Unable to discover the style system.' },
        400,
      );
    }
  });

  app.post(routes.metadata.path, async (context) => {
    let request: StoryPreviewMetadataRequest;
    try {
      request = (await context.req.json()) as StoryPreviewMetadataRequest;
    } catch {
      return context.json({ error: 'The story metadata request body is not JSON.' }, 400);
    }
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.storyPath !== 'string' ||
      (request.appPath !== undefined && typeof request.appPath !== 'string')
    ) {
      return context.json({ error: 'Story metadata requires a storyPath.' }, 400);
    }
    try {
      return context.json(await previews.metadata(request));
    } catch (reason) {
      return context.json({ error: reason instanceof Error ? reason.message : 'Unable to read story metadata.' }, 400);
    }
  });

  app.post(routes.build.path, async (context) => {
    let request: BuildStoryPreviewRequest;
    try {
      request = (await context.req.json()) as BuildStoryPreviewRequest;
    } catch {
      return context.json({ error: 'The preview request body is not JSON.' }, 400);
    }
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.appPath !== 'string' ||
      typeof request.storyPath !== 'string' ||
      typeof request.storyExport !== 'string' ||
      (request.theme !== undefined && typeof request.theme !== 'string')
    ) {
      return context.json({ error: 'A preview requires appPath, storyPath, and an exact storyExport.' }, 400);
    }
    try {
      // A superseded or closed request must not keep building, nor leave an artifact nobody disposes.
      return context.json(await previews.build(request, requestSignal(context.req.raw.signal as AbortSignal)));
    } catch (reason) {
      return context.json(
        { error: reason instanceof Error ? reason.message : 'Unable to build the story preview.' },
        400,
      );
    }
  });

  app.post(routes.image.path, async (context) => {
    let request: ExportStoryPreviewImageRequest;
    try {
      request = (await context.req.json()) as ExportStoryPreviewImageRequest;
    } catch {
      return context.json({ error: 'The image request body is not JSON.' }, 400);
    }
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.appPath !== 'string' ||
      typeof request.storyPath !== 'string' ||
      typeof request.storyExport !== 'string' ||
      (request.theme !== undefined && typeof request.theme !== 'string')
    ) {
      return context.json({ error: 'An image export requires appPath, storyPath, and an exact storyExport.' }, 400);
    }
    try {
      return context.json(await previews.exportImage(request, requestSignal(context.req.raw.signal as AbortSignal)));
    } catch (reason) {
      return context.json(
        { error: reason instanceof Error ? reason.message : 'Unable to export the story image.' },
        400,
      );
    }
  });

  app.get(routes.thumbnail.path, async (context) => {
    try {
      if (!thumbnails) {
        throw new StoryThumbnailError({ message: 'Story thumbnail rendering is unavailable.', status: 503 });
      }
      const url = new URL(context.req.url);
      if ([...url.searchParams.keys()].some((key) => !THUMBNAIL_ALLOWED_QUERY.has(key))) {
        throw new StoryThumbnailError({
          message: 'Thumbnail requests accept only storyPath, appPath, exportName, and optional theme.',
          status: 400,
        });
      }
      const storyPath = context.req.query('storyPath');
      const appPath = context.req.query('appPath');
      const exportName = context.req.query('exportName');
      const theme = context.req.query('theme');
      if (!storyPath || !appPath || !exportName) {
        throw new StoryThumbnailError({
          message: 'Thumbnail requests require storyPath, appPath, and exportName.',
          status: 400,
        });
      }
      const result = await thumbnails.getThumbnail(
        { storyPath, appPath, exportName, ...(theme !== undefined ? { theme } : {}) },
        requestSignal(context.req.raw.signal as AbortSignal),
      );
      const etag = '"' + result.digest + '"';
      const headers = {
        'Content-Type': result.contentType,
        ETag: etag,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'X-Po-Cache': result.cacheStatus,
      };
      const ifNoneMatch = context.req.header('if-none-match');
      if (ifNoneMatch && ifNoneMatch.split(',').some((candidate) => candidate.trim() === etag)) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(new Uint8Array(result.bytes), { status: 200, headers });
    } catch (error) {
      const status = error instanceof StoryThumbnailError ? error.status : 503;
      return context.json(
        { error: error instanceof Error ? error.message : 'Unable to generate the story thumbnail.' },
        status,
      );
    }
  });

  app.delete(routes.dispose.path, async (context) => {
    let request: DisposeStoryPreviewRequest;
    try {
      request = (await context.req.json()) as DisposeStoryPreviewRequest;
    } catch {
      return context.json({ error: 'The dispose request body is not JSON.' }, 400);
    }
    if (request === null || typeof request !== 'object' || typeof request.handle !== 'string') {
      return context.json({ error: 'A preview handle is required.' }, 400);
    }
    return context.json({ disposed: await previews.dispose(request.handle) });
  });

  app.get(routes.renders.path, async (context) => {
    try {
      if (!renders) throw new RenderImageError({ message: 'Activity screenshot storage is unavailable.', status: 503 });
      if ([...new URL(context.req.url).searchParams.keys()].some((key) => key !== 'limit' && key !== 'cursor')) {
        throw new RenderImageError({ message: 'Screenshot lists accept only limit and cursor.', status: 400 });
      }
      const limit = context.req.query('limit');
      if (limit !== undefined && !/^[1-9][0-9]?$/u.test(limit))
        throw new RenderImageError({ message: 'Invalid screenshot page.', status: 400 });
      return context.json(
        await renders.list(
          limit === undefined ? 6 : Number(limit),
          context.req.query('cursor') ?? '0',
          requestSignal(context.req.raw.signal as AbortSignal),
        ),
      );
    } catch (error) {
      return context.json(
        { error: error instanceof Error ? error.message : 'Unable to list screenshots.' },
        error instanceof RenderImageError ? error.status : 503,
      );
    }
  });

  app.get(routes.render.path, async (context) => {
    try {
      if (!renders) throw new RenderImageError({ message: 'Activity screenshot storage is unavailable.', status: 503 });
      if (
        [...new URL(context.req.url).searchParams.keys()].some(
          (key) => !['id', 'offset', 'count', 'sourceSha256'].includes(key),
        )
      ) {
        throw new RenderImageError({
          message: 'Screenshot reads accept only an id and optional chunk selectors.',
          status: 400,
        });
      }
      const offset = context.req.query('offset');
      const count = context.req.query('count');
      const sourceSha256 = context.req.query('sourceSha256');
      const chunked = offset !== undefined || count !== undefined || sourceSha256 !== undefined;
      if (chunked && (offset === undefined || count === undefined || !/^\d+$/u.test(offset) || !/^\d+$/u.test(count)))
        throw new RenderImageError({ message: 'Invalid screenshot chunk.', status: 400 });
      return context.json(
        await renders.read(
          context.req.query('id') ?? '',
          requestSignal(context.req.raw.signal as AbortSignal),
          chunked
            ? { offset: Number(offset), count: Number(count), ...(sourceSha256 !== undefined ? { sourceSha256 } : {}) }
            : undefined,
        ),
      );
    } catch (error) {
      return context.json(
        { error: error instanceof Error ? error.message : 'Unable to read screenshot.' },
        error instanceof RenderImageError ? error.status : 503,
      );
    }
  });

  app.post(routes.promoteRender.path, async (context) => {
    try {
      let body: unknown;
      try {
        body = await context.req.json();
      } catch {
        throw new RenderImageError({ message: 'Screenshot promotion requires a JSON id.', status: 400 });
      }
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        !('id' in body) ||
        typeof body.id !== 'string' ||
        new URL(context.req.url).search !== ''
      )
        throw new RenderImageError({ message: 'Screenshot promotion accepts only an id.', status: 400 });
      if (!renders) throw new RenderImageError({ message: 'Activity screenshot storage is unavailable.', status: 503 });
      return context.json(await renders.promote(body.id, requestSignal(context.req.raw.signal as AbortSignal)));
    } catch (error) {
      return context.json(
        { error: error instanceof Error ? error.message : 'Unable to copy screenshot.' },
        error instanceof RenderImageError ? error.status : 503,
      );
    }
  });

  return app;
}

export function createStyleSystemApi(
  readFs: () => FileSystem | undefined = () => undefined,
  artifactRoot?: (context: PoApiContext) => Promise<string | undefined>,
  invocation?: ConstructorParameters<typeof RenderImagesStore>[1],
  reviewSession?: () => RenderLedger | undefined,
  options: CreateStyleSystemApiOptions = {},
): PoApi {
  return {
    basePath: 'style-system-preview',
    start(context: PoApiContext): PoApiHandler {
      if (context.scope !== 'session' || !context.sessionId || context.workspaceRoot === undefined)
        throw new Error('Style-system preview requires a workspace-scoped session.');
      const fs = readFs();
      if (!fs) throw new Error('Style-system preview requires the host filesystem.');
      const pathService = options.path ?? options.host?.path;
      if (!pathService) throw new Error('Style-system preview requires the host path service.');
      const temporaryDirectory = context.environment?.[PO_SESSION_TEMP_DIR];
      const root = context.workspaceRoot;
      const launchBundler = createHostBundlerChildLauncher(
        context.environment ?? {},
        options.hostRuntime,
        options.hostProcess,
      );
      const lifetime = new AbortController();
      const designFiles = createDesignCheckFiles(fs, lifetime.signal);
      const styleSystemHost =
        options.host ??
        createStyleSystemHost(fs, {
          path: pathService,
          os: createStyleSystemOs(
            context.homeDirectory ?? context.environment?.HOME,
            temporaryDirectory ?? context.environment?.TMPDIR,
          ),
          ...(options.moduleLoader ? { moduleLoader: options.moduleLoader } : {}),
          signal: lifetime.signal,
        });
      const loader = new StyleSystemConfigLoader(root, undefined, styleSystemHost);
      const catalog = new StyleSystemCatalogService(root, designFiles, invocation, {
        cache: options.catalogCache,
        indexes: options.indexes,
        scopeKey: options.scopeKey,
        ...(styleSystemHost ? { host: styleSystemHost } : {}),
      });
      const bundleScopeKey = options.scopeKey ?? context.sessionId;
      const service = new StoryPreviewService(
        root,
        {
          files: createStoryPreviewFiles(fs, pathService, lifetime.signal),
          ...(styleSystemHost ? { host: styleSystemHost } : {}),
          createHandle: () => crypto.randomUUID(),
          rendererTemporaryRoot: () => {
            throw new Error('Image previews require session output storage.');
          },
          loadConfig: async (appPath) => (await loader.resolveProject(appPath)).config,
          createRenderer: (config, appPath, imageDirectory) => {
            const bundler =
              config.bundler === undefined
                ? createDefaultBundlerService(root, launchBundler)
                : getBundlerService(config.bundler, root, launchBundler);
            return new ComponentRendererService(config, appPath, {
              workspaceRoot: root,
              temporaryDirectory: imageDirectory,
              ...(styleSystemHost ? { host: styleSystemHost } : {}),
              ...(options.borrowBrowser ? { sharedBrowser: options.borrowBrowser } : {}),
              get capturePage() {
                return options.desktopCapture?.();
              },
              bundlerFactory: () => bundler,
            });
          },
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
            if (!options.bundlerPool) return create();
            const key = ['po-style-system/bundler', root, bundleScopeKey, config.bundler ?? 'vite-react'] as const;
            return {
              prerenderComponent: (prerenderOptions: Parameters<BaseBundlerService['prerenderComponent']>[0]) =>
                options.bundlerPool!.use(
                  key,
                  create,
                  (bundler) => bundler.cleanup(),
                  (bundler) => bundler.prerenderComponent(prerenderOptions),
                  lifetime.signal,
                ),
            };
          },
        },
        catalog,
        temporaryDirectory,
        invocation,
      );
      const renders = new RenderImagesStore(
        {
          fs,
          path: pathService,
          sessionId: context.sessionId,
          checkoutRoot: root,
          reviewSession,
          temporaryDirectory,
          artifactRoot: () => artifactRoot?.(context) ?? Promise.resolve(undefined),
        },
        invocation,
      );
      const thumbnails =
        options.thumbnailService ??
        new StoryThumbnailService({
          workspaceRoot: root,
          fs: designFiles,
          path: pathService,
          readCatalog: (signal) => catalog.read({}, signal),
          renderFrame: async (request, signal) => {
            const exported = await service.exportImage(request, signal, {
              priority: 'low',
              retainImage: false,
            });
            return decodeBase64(exported.data);
          },
          workspaceCache: options.workspaceCache,
          trusted: options.trusted,
          colorScheme: options.colorScheme,
          ...(styleSystemHost ? { host: styleSystemHost } : {}),
        });
      const previews = createPreviewApi(service, renders, lifetime.signal, thumbnails);
      return {
        fetch: (request) => previews.fetch(request),
        close: () => {
          lifetime.abort();
          return service.close();
        },
      };
    },
  };
}
