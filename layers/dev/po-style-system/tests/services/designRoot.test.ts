import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { PO_AUTHOR_CONTRACT, type PoAuthorService } from '@agimon-ai/po-author';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PO_SESSION_TEMP_DIR, type PoPlatform } from '@agimon-ai/po-core/platform';
import { PO_BROWSER_CAPACITY_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PoServerScope, type PoServerHostService, type PoServerResources } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import type { WarmRendererResult } from '@agimon-ai/po-style-system-tooling';
import { Effect, Logger, Tracer } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DesignVisualResult } from '../../src/services/designNamespace';
import type { RenderImagesOptions } from '../../src/services/renderImages/type';
import { STORY_INTERACTION_CAPTURE_CONTRACT } from '../../src/services/storyInteractionCapture';
import { STORY_REVIEW_RUBRIC_CONTRACT } from '../../src/services/storyReviewRubric';
import { WorkspaceEngine } from '../../src/services/workspaceEngine';
import type { RenderImageMetadata, RenderImageSource } from '../../src/types/renderImages';

const mocks = vi.hoisted(() => ({
  createWarmRenderer: vi.fn(),
  createStoryBrowser: vi.fn(),
  launch: vi.fn(),
  createBundlerChildLauncher: vi.fn(),
  storeOptions: [] as RenderImagesOptions[],
  save: vi.fn<(source: RenderImageSource, images: unknown, signal: AbortSignal) => Promise<RenderImageMetadata[]>>(),
  list: vi.fn(),
  promote: vi.fn(),
  author: undefined as unknown,
  acquire: vi.fn(),
  closingPool: vi.fn(),
}));

vi.mock('@agimon-ai/po-style-system-tooling', async (original) => {
  const tooling = await original<typeof import('@agimon-ai/po-style-system-tooling')>();
  mocks.createBundlerChildLauncher.mockImplementation(tooling.createBundlerChildLauncher);
  return {
    ...tooling,
    createWarmStoryRenderer: mocks.createWarmRenderer,
    createStoryBrowser: mocks.createStoryBrowser,
    launchBrowserWithFallback: mocks.launch,
    createBundlerChildLauncher: mocks.createBundlerChildLauncher,
  };
});
vi.mock('../../src/services/renderImages', async (original) => ({
  ...(await original<typeof import('../../src/services/renderImages')>()),
  RenderImagesStore: class {
    constructor(private readonly options: RenderImagesOptions) {
      mocks.storeOptions.push(options);
    }
    save = mocks.save;
    promote = mocks.promote;
    list = async (...args: unknown[]) => {
      mocks.list(...args);
      return { sessionId: this.options.sessionId, items: [], nextCursor: null };
    };
  },
}));

vi.mock('../../src/services/sharedResources', async (original) => {
  const shared = await original<typeof import('../../src/services/sharedResources')>();
  return {
    ...shared,
    createBoundedResourcePool: <T>() => {
      const pool = shared.createBoundedResourcePool<T>();
      const record = mocks.acquire;
      const use: typeof pool.use = (key, create, dispose, work, signal) => {
        record(key, create, dispose);
        return pool.use(key, create, dispose, work, signal);
      };
      return {
        ...pool,
        use,
        close() {
          mocks.closingPool();
          return pool.close();
        },
      };
    },
    scopedSessionResources: (pool: Parameters<typeof shared.scopedSessionResources>[0]) => {
      const record = mocks.acquire;
      return Effect.map(shared.scopedSessionResources(pool), (resources): PoServerResources => ({
        acquire(key, create, dispose) {
          record(key, create, dispose);
          return resources.acquire(key, create, dispose);
        },
      }));
    },
  };
});

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';

import { serverPlugin } from '../../generated/server';
import { STYLE_SYSTEM_ARTIFACTS_CONTRACT, STYLE_SYSTEM_HEADLESS_HOST } from '../../src/schemas/contracts';
import { PO_PAGE_CAPTURE_CONTRACT } from '../../src/services/pageCapture/type';

/** A session scope served by a recording host, with the generated plugin installed in it. */
async function installSession(options: {
  readonly withWorkspace?: boolean;
  readonly context: Record<string, unknown>;
  readonly fs: object;
  readonly bind: (session: PoServerScope, host: PoServerScope) => Promise<void>;
  readonly telemetry?: PoPlatform['telemetry'];
}) {
  const apis: PoApi[] = [];
  const host = {
    scope: 'session',
    context: options.context,
    registerApi: (api: PoApi) => {
      apis.push(api);
      return { mounted: true, dispose: () => undefined };
    },
    registerChannel: () => ({ mounted: true, dispose: () => undefined }),
    registerMethod: () => ({ mounted: true, dispose: () => undefined }),
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const platform = {
    homeDirectory: '/home',
    // As the Node platform does: the session serves with its own package reader.
    packageResource: nodePackageResource,
    asyncContext: createNodePlatform().asyncContext,
    // Hidden from equality checks, so the store still receives exactly the fs the test built.
    env: () => Object.defineProperty(options.fs, 'cleanup', { value: async () => undefined, configurable: true }),
    telemetry: options.telemetry,
  } as unknown as PoPlatform;
  // No host server serves the outer level: the host scope only holds host-scoped contracts.
  const outer = await PoServerScope.open('host');
  const workspace = options.withWorkspace ? await PoServerScope.open('workspace', outer) : undefined;
  if (workspace) {
    await workspace.serve({
      host: {
        ...host,
        scope: 'workspace',
        context: { scope: 'workspace', workspaceRoot: '/repo' },
      } as unknown as PoServerHostService,
      platform,
    });
    expect(await workspace.install([serverPlugin])).toContain(serverPlugin.name);
  }
  const session = await PoServerScope.open('session', workspace ?? outer);
  await session.serve({ host, platform });
  await options.bind(session, outer);
  const notices: string[] = [];
  const installed = await session.install([serverPlugin], { onNotice: (message) => notices.push(message) });
  if (!installed.includes(serverPlugin.name)) throw new Error(notices.join('\n') || 'Style system did not install.');
  const dispose = async () => {
    await session.dispose();
    await workspace?.dispose();
    await outer.dispose();
  };
  return { session, workspace, apis, dispose };
}

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXYAAAAASUVORK5CYII=';
const rendered: WarmRendererResult = {
  text: 'rendered',
  images: [{ data: png, mimeType: 'image/png' }],
  isError: false,
};
const input = { componentName: 'Components/Button', appPath: '.', storyName: 'Playground' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function mount(
  sessionId = 'owner',
  environment: Record<string, string | undefined> = { [PO_SESSION_TEMP_DIR]: `/output/${sessionId}` },
  workspaceRoot = `/admitted/${sessionId}`,
  telemetry?: PoPlatform['telemetry'],
  capacity?: { acquired: () => void; released: () => void; reserve?: (kind: 'context' | 'page') => () => void },
) {
  const owner = new AbortController();
  const renderer = { call: vi.fn(async () => rendered), dispose: vi.fn(async () => undefined) };
  mocks.createWarmRenderer.mockReturnValueOnce(renderer);
  const fs = {
    canonicalPath: vi.fn(async (value: string) => ({ ok: true, value: value.replace('/admitted/', '/canonical/') })),
  };
  const rootForSession = vi.fn(async () => `/artifacts/${sessionId}`);
  const setStatus = vi.fn();
  const disposeRegistration = vi.fn();
  let namespace!: PoCodemodeNamespace;
  const register = vi.fn((_source: string, contribution: PoCodemodeNamespace) => {
    namespace = contribution;
    return { dispose: disposeRegistration };
  });
  const acquire = vi.fn();
  mocks.acquire = acquire;
  const hostContext = {
    scope: 'session' as const,
    sessionId,
    workspaceRoot,
    cwd: `${workspaceRoot}/cwd`,
    environment,
    onNotice: vi.fn(),
  };
  const { session, apis, dispose } = await installSession({
    context: hostContext,
    fs,
    telemetry,
    bind: async (scope, outer) => {
      await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);
      await outer.bind(STYLE_SYSTEM_ARTIFACTS_CONTRACT, { rootForSession });
      if (capacity)
        await outer.bind(PO_BROWSER_CAPACITY_CONTRACT, {
          name: 'po/browser-capacity',
          reserve: capacity.reserve,
          acquire: Effect.acquireRelease(
            Effect.sync(() => {
              capacity.acquired();
              return { launched: Effect.void };
            }),
            () => Effect.sync(capacity.released),
          ),
        });
      await scope.bind(STYLE_SYSTEM_HEADLESS_HOST, {
        context: { client: { setStatus } },
        assertActive: vi.fn(),
        registerResource: () => ({ dispose: () => undefined }),
        // An active session: the API activity starts at once and stops with its registration.
        registerActivity: (activity: { start: () => () => void }) => ({ dispose: activity.start() }),
      } as unknown as Parameters<typeof scope.bind<unknown>>[1]);
      if (mocks.author) await scope.bind(PO_AUTHOR_CONTRACT, mocks.author as PoAuthorService);
    },
  });
  const bind = (identity = sessionId) => {
    const run = new AbortController();
    const disposals: (() => void | Promise<void>)[] = [];
    const members = namespace.bind({
      sessionId: identity,
      signal: run.signal,
      onDispose: (cleanup) => disposals.push(cleanup),
    }) as {
      componentVisual: (value: typeof input) => Promise<DesignVisualResult>;
    };
    return {
      run,
      members,
      dispose: async () => {
        for (const cleanup of disposals) await cleanup();
      },
    };
  };
  return {
    fs,
    rootForSession,
    owner,
    renderer,
    setStatus,
    acquire,
    register,
    session,
    bind,
    hostContext,
    api: apis.find(({ basePath }) => basePath === 'style-system-preview')!,
    close: async () => {
      await dispose();
      expect(disposeRegistration).toHaveBeenCalledOnce();
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createWarmRenderer.mockReset();
  mocks.author = undefined;
  mocks.storeOptions.length = 0;
  mocks.promote.mockResolvedValue({ sessionId: 'owner', path: 'artifact:style-system-renders/capture.png' });
  mocks.save.mockImplementation(async (source) => [
    {
      ...source,
      id: '42f86560-9a9a-456c-b056-579ca10a8e37',
      label: `${source.componentName} / ${source.storyName}`,
      createdAt: '2026-10-20T00:00:00.000Z',
      byteLength: Buffer.from(png, 'base64').length,
      width: 1,
      height: 1,
    },
  ]);
});

describe('style-system root screenshot bridge', () => {
  it('inherits indexes and review criteria from the mounted workspace', async () => {
    const { session, workspace, dispose } = await installSession({
      withWorkspace: true,
      context: { scope: 'session', sessionId: 'shared', workspaceRoot: '/repo', cwd: '/repo', environment: {} },
      fs: { canonicalPath: async (value: string) => ({ ok: true, value }) },
      bind: async () => {},
    });
    try {
      const indexes = workspace!.resolve(WorkspaceEngine);
      const rubric = workspace!.resolve(STORY_REVIEW_RUBRIC_CONTRACT);
      expect(indexes).toBeDefined();
      expect(rubric).toBeDefined();
      expect(session.resolve(WorkspaceEngine)).toBe(indexes);
      expect(session.resolve(STORY_REVIEW_RUBRIC_CONTRACT)).toBe(rubric);
    } finally {
      await dispose();
    }
  });

  it.each([false, true])('uses the host process permit through disconnect (authority: %s)', async (available) => {
    const returned = vi.fn<() => void>();
    const capacity = { acquired: vi.fn(), released: vi.fn(), reserve: vi.fn((_kind: string) => returned) };
    const chrome = Object.assign(new EventEmitter(), { isConnected: () => true, close: vi.fn(async () => undefined) });
    const tooling = await vi.importActual<typeof import('@agimon-ai/po-style-system-tooling')>(
      '@agimon-ai/po-style-system-tooling',
    );
    mocks.createStoryBrowser.mockImplementationOnce(tooling.createStoryBrowser);
    mocks.launch.mockResolvedValue(chrome);
    const mounted = await mount(undefined, undefined, undefined, undefined, available ? capacity : undefined);
    try {
      await mounted.bind().members.componentVisual(input);
      const borrow = mocks.createWarmRenderer.mock.calls[0]![0].sharedBrowser;
      if (!available) {
        await expect(borrow()).rejects.toThrow('Host browser capacity is unavailable');
        expect(mocks.launch).not.toHaveBeenCalled();
        return;
      }
      const leases = await Promise.all([borrow(), borrow()]);
      expect(capacity.reserve.mock.calls).toEqual([['context'], ['page'], ['context'], ['page']]);
      expect(returned).not.toHaveBeenCalled();
      for (const lease of leases) {
        lease.release();
        lease.release();
      }
      expect(returned).toHaveBeenCalledTimes(4);
      expect(mocks.launch).toHaveBeenCalledOnce();
      expect(capacity.acquired).toHaveBeenCalledOnce();
    } finally {
      await mounted.close();
    }
    expect(capacity.released).not.toHaveBeenCalled();
    chrome.emit('disconnected');
    await vi.waitFor(() => expect(capacity.released).toHaveBeenCalledOnce());
  });
  it('shares four capture permits with Canvas and releases them after context cleanup', async () => {
    const release = vi.fn();
    const dispose = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const browser = {
      newContext: vi.fn(async () => ({
        route: vi.fn(),
        close,
        newPage: async () => ({ setContent: vi.fn(), screenshot: async () => Buffer.from('board') }),
      })),
    };
    const acquire = vi.fn(async () => ({ browser, release }));
    mocks.createStoryBrowser.mockReturnValueOnce({ acquire, dispose });
    const mounted = await mount();
    const held: { release(): void }[] = [];
    try {
      await mounted.bind().members.componentVisual(input);
      expect(mocks.createStoryBrowser).not.toHaveBeenCalled();
      const borrow = mocks.createWarmRenderer.mock.calls[0]![0].sharedBrowser;
      for (let i = 0; i < 4; i++) held.push(await borrow());
      const capture = mounted.session.resolve(PO_PAGE_CAPTURE_CONTRACT)!;
      const request = { html: '<p>board</p>', width: 100, height: 100, darkMode: false };
      const controller = new AbortController();
      const cancelled = capture.captureHtml(request, controller.signal);
      controller.abort(new Error('cancelled board'));
      await expect(cancelled).rejects.toThrow('cancelled board');
      const board = capture.captureHtml(request);
      expect(acquire).toHaveBeenCalledTimes(4);
      held.pop()!.release();
      await expect(board).resolves.toEqual({ png: Buffer.from('board').toString('base64') });
      expect(mocks.createStoryBrowser).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(close.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[1]!);
    } finally {
      held.forEach((lease) => lease.release());
      await mounted.close();
    }
    expect(dispose).toHaveBeenCalledOnce();
  });
  it('keeps lazy provider renderers and their disposal local to each mount of the same session', async () => {
    const first = await mount();
    const second = await mount();
    const providers = [first, second].map(({ session }) => {
      const capture = vi.fn();
      session.resolve(STORY_INTERACTION_CAPTURE_CONTRACT)!.register({ version: 1, id: 'probe', priority: 1, capture });
      return capture;
    });
    expect(mocks.createWarmRenderer).not.toHaveBeenCalled();
    mocks.createWarmRenderer.mockReset();
    const a = { call: vi.fn(async () => rendered), dispose: vi.fn() };
    const b = { call: vi.fn(async () => rendered), dispose: vi.fn() };
    mocks.createWarmRenderer.mockReturnValueOnce(a).mockReturnValueOnce(b);
    await Promise.all([first.bind().members.componentVisual(input), first.bind().members.componentVisual(input)]);
    await second.bind().members.componentVisual(input);
    expect(a.call).toHaveBeenCalledTimes(2);
    expect(b.call).toHaveBeenCalledOnce();
    expect(mocks.createWarmRenderer.mock.calls[0]![0].captureProvider()).toBe(providers[0]);
    expect(mocks.createWarmRenderer.mock.calls[1]![0].captureProvider()).toBe(providers[1]);
    await first.close();
    expect(a.dispose).toHaveBeenCalledOnce();
    expect(b.dispose).not.toHaveBeenCalled();
    await second.close();
    expect(b.dispose).toHaveBeenCalledOnce();
  });

  it('keys renderers by workspace and environment and publishes exact returned bytes once without image()', async () => {
    const first = await mount('first');
    const second = await mount('second');
    expect(mocks.createWarmRenderer).not.toHaveBeenCalled();
    expect(first.acquire).not.toHaveBeenCalled();
    expect(second.acquire).not.toHaveBeenCalled();
    const binding = first.bind();
    const result = await binding.members.componentVisual(input);
    expect(first.acquire).toHaveBeenCalledWith(
      ['po-style-system/warm-renderer', '/canonical/first', expect.stringMatching(/^[a-f0-9]{64}$/)],
      expect.any(Function),
      expect.any(Function),
    );
    expect(mocks.createWarmRenderer).toHaveBeenNthCalledWith(1, {
      workspaceRoot: '/canonical/first',
      host: {
        fs: expect.objectContaining({ readFile: expect.any(Function), writeFile: expect.any(Function) }),
        path: expect.objectContaining({ join: expect.any(Function), resolve: expect.any(Function) }),
        os: { homedir: expect.any(Function), tmpdir: expect.any(Function) },
      },
      redactText: expect.any(Function),
      sharedBrowser: expect.any(Function),
      launchBundler: mocks.createBundlerChildLauncher.mock.results[0]!.value,
    });
    expect(mocks.createBundlerChildLauncher).toHaveBeenNthCalledWith(
      1,
      first.hostContext.environment,
      expect.any(Function),
    );
    expect(mocks.storeOptions[0]).toEqual({
      fs: first.fs,
      path: expect.anything(),
      sessionId: 'first',
      temporaryDirectory: '/output/first',
      artifactRoot: expect.any(Function),
    });
    await expect(mocks.storeOptions[0]!.artifactRoot!()).resolves.toBe('/artifacts/first');
    expect(() => first.bind('second')).toThrow('another session');
    expect(first.renderer.call).toHaveBeenCalledOnce();
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(
      { ...input, appPath: '/canonical/first/cwd' },
      rendered.images,
      expect.any(AbortSignal),
    );
    expect(result).toMatchObject({
      text: 'rendered',
      images: rendered.images,
      artifacts: [{ appPath: '/canonical/first/cwd', path: 'artifact:style-system-renders/capture.png' }],
    });
    expect(mocks.promote).toHaveBeenCalledExactlyOnceWith(result.artifacts![0]!.id, expect.any(AbortSignal));
    expect(first.setStatus).toHaveBeenCalledExactlyOnceWith('style-system.renders', result.artifacts![0]!.id);
    expect(second.setStatus).not.toHaveBeenCalled();
    await first.close();
    await expect(binding.members.componentVisual(input)).rejects.toThrow('disposed');
    expect(first.renderer.dispose).toHaveBeenCalledOnce();
    expect(second.renderer.dispose).not.toHaveBeenCalled();
    await expect(second.bind().members.componentVisual(input)).resolves.toMatchObject({ images: rendered.images });
    expect(second.acquire).toHaveBeenCalledWith(
      ['po-style-system/warm-renderer', '/canonical/second', expect.stringMatching(/^[a-f0-9]{64}$/)],
      expect.any(Function),
      expect.any(Function),
    );
    await second.close();
  });

  it('shares renderer keys only for the same canonical workspace and admitted environment regardless of entry order', async () => {
    const environment = { Z_SECRET: 'admitted-secret', A_SETTING: 'enabled' };
    const first = await mount('first', environment, '/admitted/shared');
    const reordered = await mount('second', { A_SETTING: 'enabled', Z_SECRET: 'admitted-secret' }, '/canonical/shared');
    const isolated = await mount('third', { ...environment, Z_SECRET: 'different-secret' }, '/admitted/shared');
    for (const mounted of [first, reordered, isolated]) await mounted.bind().members.componentVisual(input);
    const key = first.acquire.mock.calls[0]![0];
    expect(key).toEqual([
      'po-style-system/warm-renderer',
      '/canonical/shared',
      createHash('sha256')
        .update(
          JSON.stringify([
            ['A_SETTING', 'enabled'],
            ['Z_SECRET', 'admitted-secret'],
          ]),
        )
        .digest('hex'),
    ]);
    expect(reordered.acquire.mock.calls[0]![0]).toEqual(key);
    expect(isolated.acquire.mock.calls[0]![0]).not.toEqual(key);
    expect(JSON.stringify(key)).not.toContain('admitted-secret');
    expect(mocks.createBundlerChildLauncher).toHaveBeenNthCalledWith(
      3,
      isolated.hostContext.environment,
      expect.any(Function),
    );
    await first.close();
    await reordered.close();
    await isolated.close();
  });

  it('keeps a failed render unchanged when the borrowed tracer also fails', async () => {
    const span = vi.fn(Tracer.nativeTracer.span.bind(Tracer.nativeTracer));
    const flush = vi.fn(async () => undefined);
    const mounted = await mount(undefined, undefined, undefined, {
      tracer: Tracer.make({ span }),
      logger: Logger.make(() => undefined),
      endpointSource: 'none',
      flush,
    });
    span.mockClear(); // Exclude the resource scopes opened during mount.
    const failure = new Error('renderer failed with private story details');
    mounted.renderer.call.mockRejectedValue(failure);
    try {
      await expect(mounted.bind().members.componentVisual(input)).rejects.toBe(failure);
      await vi.waitFor(() => expect(span).toHaveBeenCalledOnce());
      const recorded = span.mock.results[0]!.value as Tracer.Span;
      expect(recorded.name).toBe('po_style_system.render');
      expect(Object.fromEntries(recorded.attributes)).toEqual({ 'style_system.outcome': 'failed' });
      span.mockImplementationOnce(() => {
        throw new Error('tracer unavailable');
      });
      await expect(mounted.bind().members.componentVisual(input)).rejects.toBe(failure);
      await vi.waitFor(() => expect(span).toHaveBeenCalledTimes(2));
      expect(mounted.renderer.call).toHaveBeenCalledTimes(2);
      expect(mocks.save).not.toHaveBeenCalled();
    } finally {
      await mounted.close();
    }
    expect(flush).not.toHaveBeenCalled();
  });
  it('keeps inline screenshots and reports a save failure without claiming an Activity update', async () => {
    const mounted = await mount();
    mocks.save.mockRejectedValueOnce(new Error('Disk is full'));
    await expect(mounted.bind().members.componentVisual(input)).resolves.toEqual({
      text: rendered.text,
      images: rendered.images,
      warnings: ['Activity screenshot could not be saved: Disk is full'],
    });
    expect(mounted.setStatus).not.toHaveBeenCalled();
    await mounted.close();
  });

  it('keeps a saved render and its Activity update when the artifact copy fails', async () => {
    const mounted = await mount();
    mocks.promote.mockRejectedValueOnce(new Error('Session artifacts are unavailable.'));
    const result = await mounted.bind().members.componentVisual(input);
    expect(result.warnings).toBeUndefined();
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts![0]!.path).toBeUndefined();
    expect(mounted.setStatus).toHaveBeenCalledOnce();
    await mounted.close();
  });
  it.each(['abort', 'dispose'] as const)('refuses a saved result and status after run %s', async (end) => {
    const mounted = await mount();
    const saving = deferred<void>();
    const saved = deferred<RenderImageMetadata[]>();
    mocks.save.mockImplementationOnce(async () => {
      saving.resolve();
      return saved.promise;
    });
    const binding = mounted.bind();
    const pending = binding.members.componentVisual(input);
    await saving.promise;
    if (end === 'abort') binding.run.abort(new Error('Run stopped'));
    else await binding.dispose();
    expect(mocks.save.mock.calls[0]![2].aborted).toBe(true);
    saved.resolve([]);
    await expect(pending).rejects.toThrow(end === 'abort' ? 'Run stopped' : 'disposed');
    expect(mounted.setStatus).not.toHaveBeenCalled();
    await mounted.close();
  });

  it('refuses a late renderer result after the owning scope closes', async () => {
    const mounted = await mount();
    const rendering = deferred<void>();
    const completed = deferred<WarmRendererResult>();
    mounted.renderer.call.mockImplementationOnce(async () => {
      rendering.resolve();
      return completed.promise;
    });
    const pending = mounted.bind().members.componentVisual(input);
    await rendering.promise;
    const closing = mounted.close();
    await vi.waitFor(() => expect(mocks.closingPool).toHaveBeenCalled());
    expect(mounted.renderer.dispose).not.toHaveBeenCalled();
    const rejected = expect(pending).rejects.toThrow('disposed');
    completed.resolve(rendered);
    await Promise.all([closing, rejected]);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mounted.setStatus).not.toHaveBeenCalled();
  });

  it('aborts an in-flight promotion when its API mount closes', async () => {
    const mounted = await mount();
    const api = mounted.api.start(mounted.hostContext);
    const copying = deferred<void>();
    const done = deferred<void>();
    let promotionSignal!: AbortSignal;
    mocks.promote.mockImplementationOnce(async (_id: string, signal: AbortSignal) => {
      promotionSignal = signal;
      copying.resolve();
      await done.promise;
      signal.throwIfAborted();
      return { sessionId: 'owner', path: 'artifact:style-system-renders/capture.png' };
    });
    const request = new Request('http://po.test/render/promote', { method: 'POST', body: '{"id":"capture"}' });
    const pending = api.fetch(request as Parameters<typeof api.fetch>[0]);
    await copying.promise;
    await Promise.resolve(api.close?.());
    expect(promotionSignal.aborted).toBe(true);
    done.resolve();
    expect((await pending).status).toBe(503);
    await mounted.close();
  });

  it('binds screenshot reads to the API mount instead of accepting a requested session or root', async () => {
    const mounted = await mount();
    const api = mounted.api.start({
      ...mounted.hostContext,
      sessionId: 'api-owner',
      workspaceRoot: '/canonical/api-owner',
      environment: { [PO_SESSION_TEMP_DIR]: '/output/api-owner' },
    });
    expect(mocks.storeOptions.at(-1)).toEqual({
      fs: mounted.fs,
      path: expect.objectContaining({ join: expect.any(Function), resolve: expect.any(Function) }),
      sessionId: 'api-owner',
      temporaryDirectory: '/output/api-owner',
      artifactRoot: expect.any(Function),
      checkoutRoot: '/canonical/api-owner',
      reviewSession: expect.any(Function),
    });
    await expect(mocks.storeOptions.at(-1)!.artifactRoot!()).resolves.toBe('/artifacts/owner');
    expect(mounted.rootForSession).toHaveBeenCalledWith('api-owner', { [PO_SESSION_TEMP_DIR]: '/output/api-owner' });
    const definingApi = mounted.api.start(mounted.hostContext);
    await Promise.resolve(definingApi.close?.());
    const response = await api.fetch(new Request('http://po.test/renders?limit=6') as Parameters<typeof api.fetch>[0]);
    expect(await response.json()).toEqual({ sessionId: 'api-owner', items: [], nextCursor: null });
    for (const query of ['sessionId=other', 'root=/output/other']) {
      expect(
        (await api.fetch(new Request(`http://po.test/renders?${query}`) as Parameters<typeof api.fetch>[0])).status,
      ).toBe(400);
    }
    expect(mocks.list).toHaveBeenCalledOnce();
    const requestSignal = mocks.list.mock.calls[0]![2] as AbortSignal;
    expect(requestSignal.aborted).toBe(false);
    await Promise.resolve(api.close?.());
    expect(requestSignal.aborted).toBe(true);
    await mounted.close();
  });

  it('fails closed on GET /thumbnail when no admitted execution trust signal is bound', async () => {
    const mounted = await mount();
    const api = mounted.api.start(mounted.hostContext);
    const response = await api.fetch(
      new Request(
        'http://po.test/thumbnail?storyPath=apps/web/src/Button.stories.tsx&appPath=apps/web&exportName=Primary',
      ) as Parameters<typeof api.fetch>[0],
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Thumbnail rendering is disabled in untrusted workspaces.',
    });
    expect(mocks.createWarmRenderer).not.toHaveBeenCalled();
    await Promise.resolve(api.close?.());
    await mounted.close();
  });
});

describe('style-system root Author story canvas', () => {
  it('registers the story canvas type with its guide and disposes it on teardown', async () => {
    const dispose = vi.fn();
    const registerCanvasType = vi.fn((_entry: unknown) => ({ dispose }));
    mocks.author = { registerCanvasType };
    const mounted = await mount();
    expect(registerCanvasType).toHaveBeenCalledOnce();
    const entry = registerCanvasType.mock.calls[0]![0] as {
      type: string;
      match: (path: string) => boolean;
      guide: { name: string; kind: string; path: string; read: () => Promise<string> };
    };
    expect(entry).toMatchObject({ type: 'story', guide: { name: 'codemode-how-to-author-story', kind: 'skill' } });
    expect(entry.guide.path).toMatch(/src\/prompts\/codemode-how-to-author-story\/SKILL\.md$/u);
    await expect(entry.guide.read()).resolves.toContain('name: codemode-how-to-author-story');
    for (const path of ['Button.stories.tsx', 'a/B.stories.ts', 'C.STORIES.JSX', 'd.stories.js']) {
      expect(entry.match(path)).toBe(true);
    }
    for (const path of ['Button.tsx', 'stories.tsx', 'Button.stories.mdx', 'Button.stories.tsx.bak']) {
      expect(entry.match(path)).toBe(false);
    }
    expect(dispose).not.toHaveBeenCalled();
    expect(mounted.session.resolve(PO_PAGE_CAPTURE_CONTRACT)).toMatchObject({ abiVersion: 1 });
    await mounted.close();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('mounts without Author and registers on hosts outside a session', async () => {
    const mounted = await mount();
    await expect(mounted.bind().members.componentVisual(input)).resolves.toMatchObject({ images: rendered.images });
    await mounted.close();
    const registerCanvasType = vi.fn(() => ({ dispose: vi.fn() }));
    mocks.acquire = vi.fn();
    const outside = await installSession({
      context: { scope: 'global', onNotice: vi.fn() },
      fs: {},
      bind: (scope) =>
        scope.bind(PO_AUTHOR_CONTRACT, { registerCanvasType } as unknown as PoAuthorService).then(() => undefined),
    });
    expect(registerCanvasType).toHaveBeenCalledOnce();
    await outside.dispose();
  });
});
