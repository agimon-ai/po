import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import nativePath, { join } from 'node:path';

import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { createScaffoldRegistry, createScaffoldTemplates } from '@agimon-ai/po-scaffold';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createVideoTemplatesRoot } from '../../src/extensions/(backend)/_lib/videoTemplatesRoot';
import { videoProjectSlug } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoSlug';
import { VIDEO_SCAFFOLD_REGISTRY_CONTRACT } from '../../src/schemas/contracts';
import { createStudioManager, type StudioHandle, type StudioManager } from '../../src/services/hyperframesStudio';
import { createNodeFileGuard, createStudioProcessLauncher } from '../../src/services/studioHost';
import { createVideoEditorService, type VideoEditorFiles } from '../../src/services/videoEditorService';

const COMP_HTML = `<div data-composition-id="demo" data-duration="2" data-fps="10" data-width="1280" data-height="720">
  <section id="s1" data-start="0" data-duration="2" data-label="Intro"></section>
</div>`;

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function localFiles(): VideoEditorFiles {
  return {
    canonicalPath: (filePath) => realpath(filePath),
    async fileInfo(filePath) {
      const info = await stat(filePath);
      return { isFile: info.isFile(), size: info.size };
    },
    readTextFile: (filePath) => readFile(filePath, 'utf8'),
  };
}

function fakeStudioManager(): {
  manager: StudioManager;
  ensure: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
} {
  const handles = new Map<string, StudioHandle>();
  const ensure = vi.fn(async (dir: string) => {
    const handle: StudioHandle = { dir, port: 4312, projectId: 'demo', origin: 'http://127.0.0.1:4312' };
    handles.set(dir, handle);
    return handle;
  });
  const stop = vi.fn((dir: string) => handles.delete(dir));
  const dispose = vi.fn(() => handles.clear());
  return {
    ensure,
    stop,
    dispose,
    manager: {
      ensure,
      stop,
      running: () => [...handles.values()],
      dispose,
    },
  };
}

/** Builds the host templates root against a host scope carrying `registry`; the result closes it. */
async function mountTemplatesRoot(registry: ReturnType<typeof createScaffoldRegistry>) {
  const scope = await PoServerScope.open('host');
  await scope.bind(VIDEO_SCAFFOLD_REGISTRY_CONTRACT, registry);
  const lifetime = Effect.runSync(Scope.make());
  await Effect.runPromise(
    createVideoTemplatesRoot.pipe(
      Effect.provideService(PO_SERVER_HOST_CONTRACT, { scope: 'host' } as PoServerHostService),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope.service()),
      Effect.provideService(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
      Effect.provideService(Scope.Scope, lifetime),
    ),
  );
  return {
    dispose: async () => {
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      await scope.dispose();
    },
  };
}

describe('videoEditorService', () => {
  let root: string;
  let outside: string;
  const testFileGuard = () => {
    const nodePlatform = createNodePlatform();
    return createNodeFileGuard({
      path: nodePlatform.path,
      fs: nodePlatform.env(root),
      platform: nodePlatform.hostProcess.platform,
      guardedFiles: nodePlatform.guardedFiles,
    });
  };

  let jobScope: Scope.Closeable;
  beforeEach(async () => {
    jobScope = Scope.makeUnsafe();
    root = await realpath(await mkdtemp(join(tmpdir(), 'po-video-editor-ws-')));
    outside = await realpath(await mkdtemp(join(tmpdir(), 'po-video-editor-out-')));
    await mkdir(join(root, 'videos'), { recursive: true });
    await writeFile(join(root, 'videos', 'Demo.HYPERFRAMES.HTML'), COMP_HTML);
  });

  afterEach(async () => {
    await Effect.runPromise(Scope.close(jobScope, Exit.void));
    // HyperFrames may flush the Node compile cache while Studio exits.
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    await rm(outside, { recursive: true, force: true, maxRetries: 3 });
  });

  it('registers the video template and opens the generated artifact in Studio', async () => {
    const registry = createScaffoldRegistry();
    const controller = new AbortController();
    const fork = await mountTemplatesRoot(registry);
    const studios = createStudioManager(
      { runExit: Effect.runPromiseExit },
      createStudioProcessLauncher({
        path: createNodePlatform().path,
        hostProcess: createNodePlatform().hostProcess,
        hostNetwork: createNodePlatform().hostNetwork,
        hostRuntime: createNodePlatform(),
        moduleLoader: { resolve: (specifier, parent) => createRequire(parent).resolve(specifier) },
        homeDirectory: outside,
      }),
    );
    try {
      await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
      const [{ source, owner }] = registry.list();
      expect(source.id).toBe('video-editor');
      expect(owner).toBe('@agimon-ai/po-video-editor');
      const templates = createScaffoldTemplates({
        path: createNodePlatform().path,
        fs: createNodePlatform().env(root),
        confinedWrite: {
          async write() {
            throw new Error('Unexpected workspace write');
          },
        },
        readTemplate: source.readTemplate,
        workspaceRoot: root,
        artifactRoot: outside,
      });
      const input = { boilerplate: 'video', variables: { title: '<Launch & Learn>' } };
      const folder = 'videos/launch-learn';
      const file = 'launch-learn.hyperframes.html';
      const path = `artifact:${folder}/${file}`;
      await expect(templates.preview(input, controller.signal)).resolves.toMatchObject({
        files: [`${folder}/${file}`, `${folder}/index.html`],
      });
      await expect(templates.create({ ...input, destination: 'artifact' }, controller.signal)).resolves.toMatchObject({
        createdFiles: [path, `artifact:${folder}/index.html`],
        incomplete: false,
      });
      const service = createVideoEditorService({
        jobScope,
        invocation: { runExit: Effect.runPromiseExit },
        path: nativePath,
        fileGuard: testFileGuard(),
        sessionId: 'sess-1',
        signal: controller.signal,
        assertAvailable: () => undefined,
        workspaceRoot: () => root,
        artifactRoot: () => outside,
        files: localFiles(),
        studios,
      });
      const opened = await service.context({ path });
      expect(opened.timeline).toMatchObject({ durationSeconds: 5, width: 1920, height: 1080 });
      const preview = await fetch(opened.previewUrl, { signal: AbortSignal.timeout(5_000) });
      expect(preview.status).toBe(200);
      expect(await preview.text()).toContain('&lt;Launch &amp; Learn&gt;');
      const index = await fetch(opened.previewUrl.split('/comp/')[0], { signal: AbortSignal.timeout(5_000) });
      expect(index.status).toBe(200);
      expect(await index.text()).toContain('&lt;Launch &amp; Learn&gt;');
    } finally {
      controller.abort();
      studios.dispose();
      await fork.dispose();
    }
    expect(registry.list()).toEqual([]);
  }, 20_000);

  it('keeps lint, context, and frame strictly read-only when index.html is missing', async () => {
    const studios = fakeStudioManager();
    const controller = new AbortController();
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: controller.signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: vi.fn() as typeof fetch,
    });

    await expect(service.lint({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/requires an index\.html/);
    await expect(service.context({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/requires an index\.html/);
    await expect(service.frame({ path: 'videos/Demo.HYPERFRAMES.HTML', timeSeconds: 0 })).rejects.toThrow(
      /requires an index\.html/,
    );
    await expect(stat(join(root, 'videos', 'index.html'))).rejects.toThrow();
    expect(studios.ensure).not.toHaveBeenCalled();
  });

  it('rejects symlinked index.html and symlinked output directories before writing or rendering', async () => {
    await writeFile(join(outside, 'index.html'), '<html></html>');
    await symlink(join(outside, 'index.html'), join(root, 'videos', 'index.html'));
    const studios = fakeStudioManager();
    const fetcher = vi.fn() as typeof fetch;
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });

    await expect(service.lint({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/regular file/);

    // Replace index.html with a regular file, then test symlinked renders/, stills/, and theme/.
    await rm(join(root, 'videos', 'index.html'));
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    await symlink(outside, join(root, 'videos', 'renders'));
    await expect(service.render({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/regular directory/);
    expect(fetcher).not.toHaveBeenCalled();

    await symlink(outside, join(root, 'videos', 'stills'));
    await expect(service.stills({ path: 'videos/Demo.HYPERFRAMES.HTML', frames: [0] })).rejects.toThrow(
      /regular directory/,
    );
    expect(fetcher).not.toHaveBeenCalled();

    await writeFile(join(root, 'brand.css'), ':root { --brand: #111; }');
    await symlink(outside, join(root, 'videos', 'theme'));
    const themed = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      themeSetting: async () => 'brand.css',
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });
    await expect(themed.theme({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/regular directory/);
  });

  it('rejects leaf symlinks inside stills/ and theme/', async () => {
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    await mkdir(join(root, 'videos', 'stills'), { recursive: true });
    await writeFile(join(outside, 'victim.png'), 'secret');
    await symlink(join(outside, 'victim.png'), join(root, 'videos', 'stills', 'frame-000000.png'));

    const studios = fakeStudioManager();
    const fetcher = vi.fn(
      async () => new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } }),
    ) as typeof fetch;
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });

    await expect(service.stills({ path: 'videos/Demo.HYPERFRAMES.HTML', frames: [0] })).rejects.toThrow(/symlink/);
    expect(await readFile(join(outside, 'victim.png'), 'utf8')).toBe('secret');
  });

  it('supports context, frame, lint, stills, theme, render, and stop without killing Studio on single caller abort', async () => {
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    await writeFile(join(root, 'brand.css'), ':root { --accent: #fa003f; }');
    const studios = fakeStudioManager();
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/signature')) return Response.json({ signature: 'sig-1' });
      if (url.endsWith('/selection'))
        return Response.json({ selection: { id: 's1' }, updatedAt: '2026-01-01T00:00:00Z' });
      if (url.endsWith('/lint'))
        return Response.json({
          findings: [{ code: 'w1', severity: 'warning', message: 'Check audio', file: 'Demo.HYPERFRAMES.HTML' }],
        });
      if (url.includes('/thumbnail/')) return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
      if (url.endsWith('/render')) {
        await writeFile(join(root, 'videos', 'renders', 'job-1.mp4'), 'mp4-data');
        return Response.json({ jobId: 'job-1' });
      }
      if (url.endsWith('/progress'))
        return new Response('data: {"status":"complete","audioLoweredDb":-1.5}\n', { status: 200 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      themeSetting: async () => 'brand.css',
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });

    const ctx = await service.context({ path: 'videos/Demo.HYPERFRAMES.HTML' });
    expect(ctx.path).toBe('videos/Demo.HYPERFRAMES.HTML');
    expect(ctx.timeline.shots).toHaveLength(1);
    expect(ctx.signature).toMatch(/^sig-1\.[0-9a-f]{16}$/u);

    const frame = await service.frame({ path: 'videos/Demo.HYPERFRAMES.HTML', timeSeconds: 0 });
    expect(frame.contentType).toBe('image/png');
    expect(frame.data.byteLength).toBe(PNG_BYTES.byteLength);

    const lint = await service.lint({ path: 'videos/Demo.HYPERFRAMES.HTML' });
    expect(lint).toEqual({
      errors: 0,
      warnings: 1,
      findings: [
        { code: 'w1', severity: 'warning', message: 'Check audio', fixHint: null, file: 'Demo.HYPERFRAMES.HTML' },
      ],
    });

    const stills = await service.stills({ path: 'videos/Demo.HYPERFRAMES.HTML', frames: [0, 5] });
    expect(stills.stills).toHaveLength(2);
    expect(stills.stills[0]?.path).toBe('videos/stills/frame-000000.png');

    const theme = await service.theme({ path: 'videos/Demo.HYPERFRAMES.HTML' });
    expect(theme).toEqual({
      source: 'brand.css',
      path: 'videos/theme/theme.css',
      href: 'theme/theme.css',
      variables: { '--accent': '#fa003f' },
    });

    const render = await service.render({ path: 'videos/Demo.HYPERFRAMES.HTML', quality: 'draft' });
    expect(render.path).toBe('videos/renders/job-1.mp4');
    expect(render.audioLoweredDb).toBe(-1.5);

    // One caller aborting must not stop the shared Studio.
    const callerAbort = new AbortController();
    callerAbort.abort();
    await expect(service.context({ path: 'videos/Demo.HYPERFRAMES.HTML' }, callerAbort.signal)).rejects.toThrow();
    expect(studios.stop).not.toHaveBeenCalled();

    expect(await service.stop({ path: 'videos/Demo.HYPERFRAMES.HTML' })).toEqual({ stopped: true });
    expect(studios.stop).toHaveBeenCalledTimes(1);
  });

  it('interrupts one waiter while the shared Studio is still starting', async () => {
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    const studios = fakeStudioManager();
    let ready!: (handle: StudioHandle) => void;
    const startup = new Promise<StudioHandle>((resolve) => {
      ready = resolve;
    });
    studios.ensure.mockReturnValue(startup);
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: async () => Response.json({ findings: [] }),
    });
    const input = { path: 'videos/Demo.HYPERFRAMES.HTML' };
    const caller = new AbortController();
    const cancelled = service.lint(input, caller.signal);
    const surviving = service.lint(input);
    await vi.waitFor(() => expect(studios.ensure).toHaveBeenCalledTimes(2));
    caller.abort(new Error('caller stopped'));
    await expect(cancelled).rejects.toThrow('caller stopped');
    expect(studios.stop).not.toHaveBeenCalled();
    expect(studios.dispose).not.toHaveBeenCalled();
    ready({ dir: join(root, 'videos'), port: 4312, projectId: 'demo', origin: 'http://127.0.0.1:4312' });
    await expect(surviving).resolves.toMatchObject({ findings: [] });
  });

  it.each(['complete', 'abort', 'unmount'])('releases an open render stream on %s', async (mode) => {
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    const caller = new AbortController();
    const lifetime = new AbortController();
    const studios = fakeStudioManager();
    const cancelled = vi.fn();
    const released = vi.fn();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"status":"rendering"}\r\n\r\nda'));
        if (mode === 'complete') controller.enqueue(encoder.encode('ta: {"status":"complete","audioLoweredDb":-3}\n'));
        // Deliberately never close, including after the terminal event.
      },
      cancel: released,
    });
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: lifetime.signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/render')) {
          await writeFile(join(root, 'videos', 'renders', 'stream.mp4'), 'mp4');
          return Response.json({ jobId: 'stream' });
        }
        if (url.endsWith('/progress')) return new Response(body);
        cancelled();
        return Response.json({ status: 'cancelled' });
      },
    });
    const path = 'videos/Demo.HYPERFRAMES.HTML';
    if (mode === 'unmount') {
      await service.startRender({ path, jobId: '00000000-0000-4000-8000-000000000001' });
      await vi.waitFor(() => expect(body.locked).toBe(true));
      lifetime.abort();
      await Effect.runPromise(Scope.close(jobScope, Exit.void));
      expect(studios.dispose).toHaveBeenCalledTimes(1);
    } else {
      const result = service.render({ path }, caller.signal);
      if (mode === 'abort') {
        await vi.waitFor(() => expect(body.locked).toBe(true));
        caller.abort(new Error('cancel now'));
        await expect(result).rejects.toThrow('cancel now');
      } else await expect(result).resolves.toMatchObject({ audioLoweredDb: -3 });
    }
    expect(cancelled).toHaveBeenCalledTimes(mode === 'abort' ? 1 : 0);
    expect(released).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('validates inputs, handles render failure/cancellation, and rejects missing workspace or bad themes', async () => {
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    const studios = fakeStudioManager();
    let mode: 'fail' | 'abort' | 'missing-mp4' | 'bad-start' = 'fail';
    const cancelled = vi.fn();
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/render')) {
        if (mode === 'bad-start') return Response.json({ error: 'busy' }, { status: 503 });
        return Response.json({ jobId: 'job-2' });
      }
      if (url.endsWith('/progress')) {
        if (mode === 'abort') throw new Error('network lost');
        if (mode === 'missing-mp4') return new Response('data: {"status":"complete"}\n', { status: 200 });
        return new Response('data: {"status":"failed","error":"bad audio"}\n', { status: 200 });
      }
      if (url.endsWith('/cancel')) {
        cancelled();
        return new Response(null, { status: 200 });
      }
      if (url.endsWith('/lint')) return Response.json({});
      return new Response(null, { status: 500 });
    }) as typeof fetch;

    const noWs = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => undefined,
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });
    await expect(noWs.context({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/no workspace/);

    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      themeSetting: async () => '/abs/bad.css',
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });

    await expect(service.context({ path: '' })).rejects.toThrow(/nonempty/);
    await expect(service.context({ path: 'videos/plain.html' })).rejects.toThrow(/Only \.hyperframes\.html/);
    await expect(service.context({ path: 'videos/missing.hyperframes.html' })).rejects.toThrow(/does not exist/);
    await expect(service.frame({ path: 'videos/Demo.HYPERFRAMES.HTML', timeSeconds: -1 })).rejects.toThrow(
      /finite number/,
    );
    await expect(service.stills({ path: 'videos/Demo.HYPERFRAMES.HTML', frames: [] })).rejects.toThrow(/1 to 24/);
    await expect(service.stills({ path: 'videos/Demo.HYPERFRAMES.HTML', frames: [999] })).rejects.toThrow(
      /whole frame/,
    );
    await expect(service.render({ path: 'videos/Demo.HYPERFRAMES.HTML', quality: 'ultra' as never })).rejects.toThrow(
      /quality/,
    );
    await expect(service.theme({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/workspace-relative/);
    await expect(service.lint({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/no lint findings/);

    await expect(service.render({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/Render failed: bad audio/);
    mode = 'bad-start';
    await expect(service.render({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/did not start.*busy/);
    mode = 'abort';
    await expect(service.render({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/network lost/);
    expect(cancelled).toHaveBeenCalledTimes(1);
    mode = 'missing-mp4';
    await expect(service.render({ path: 'videos/Demo.HYPERFRAMES.HTML' })).rejects.toThrow(/missing or unsafe/);
  });

  it('gives an artifact composition one identity under both spellings and refuses unsafe ones', async () => {
    const artifacts = join(root, '.po', 'artifacts');
    await mkdir(join(artifacts, 'promo'), { recursive: true });
    await mkdir(join(artifacts, 'host', 'promo'), { recursive: true });
    await writeFile(join(artifacts, 'promo', 'Promo.hyperframes.html'), COMP_HTML);
    await writeFile(join(artifacts, 'promo', 'index.html'), '<html></html>');
    await writeFile(join(artifacts, 'Loose.hyperframes.html'), COMP_HTML);
    await writeFile(join(artifacts, 'host', 'promo', 'Shared.hyperframes.html'), COMP_HTML);
    await writeFile(join(outside, 'Escape.hyperframes.html'), COMP_HTML);
    await symlink(join(outside, 'Escape.hyperframes.html'), join(artifacts, 'promo', 'Escape.hyperframes.html'));
    await symlink(join(artifacts, 'promo', 'Promo.hyperframes.html'), join(root, 'videos', 'Link.hyperframes.html'));
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/signature') ? Response.json({ signature: 'sig-1' }) : Response.json({ selection: null }),
    ) as unknown as typeof fetch;
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      artifactRoot: () => artifacts,
      files: localFiles(),
      studios: fakeStudioManager().manager,
      fetch: fetcher,
    });

    const viaArtifact = await service.context({ path: 'artifact:promo/Promo.hyperframes.html' });
    const viaWorkspace = await service.context({ path: '.po/artifacts/promo/Promo.hyperframes.html' });
    expect(viaArtifact.path).toBe('artifact:promo/Promo.hyperframes.html');
    expect(viaWorkspace.path).toBe(viaArtifact.path);
    expect(viaArtifact.sourceSha256).toMatch(/^[0-9a-f]{64}$/);

    const code = (path: string) =>
      service.context({ path }).then(
        () => 'ok',
        (error: { code?: string; status?: number }) => error.code ?? error.status,
      );
    expect(await code('artifact:Loose.hyperframes.html')).toBe('composition_at_root');
    expect(await code('artifact:host/promo/Shared.hyperframes.html')).toBe('not_available');
    expect(await code('artifact:promo/Escape.hyperframes.html')).toBe('not_available');
    expect(await code('artifact:promo/Missing.hyperframes.html')).toBe('not_found');
    expect(await code('artifact:../videos/Demo.HYPERFRAMES.HTML')).not.toBe('ok');
    expect(await code('videos/Link.hyperframes.html')).toBe('not_available');
  });

  it('runs one host-owned render job per video, named in any letters, and cancels it cleanly', async () => {
    const artifacts = join(root, '.po', 'artifacts');
    const folder = join(artifacts, 'videos', 'Ra mắt sản phẩm');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'Ra mắt sản phẩm.hyperframes.html'), COMP_HTML);
    await writeFile(join(folder, 'index.html'), '<html></html>');
    const studioJob = 'Ra mắt sản phẩm_2026-12-06_14-32-10';
    const studios = fakeStudioManager();
    const changed = vi.fn();
    let finish: (event: string) => void = () => undefined;
    let cancelReply: 'cancelled' | 'complete' | 'none' = 'cancelled';
    const urls: string[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      urls.push(url);
      if (url.endsWith('/render')) return Response.json({ jobId: studioJob });
      if (url.endsWith('/progress'))
        return new Promise<Response>((resolve, reject) => {
          finish = (event) => resolve(new Response(`data: ${event}\n`));
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      if (url.endsWith('/cancel')) {
        if (cancelReply === 'none') throw new Error('no reply');
        if (cancelReply === 'complete') await writeFile(join(folder, 'renders', `${studioJob}.mp4`), 'mp4');
        return Response.json({ status: cancelReply });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      artifactRoot: () => artifacts,
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
      onArtifactChanged: changed,
    });
    const path = 'artifact:videos/Ra mắt sản phẩm/Ra mắt sản phẩm.hyperframes.html';
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    const settled = async () => {
      await vi.waitFor(async () => expect((await service.renderStatus({ path }))?.finishedAt).toBeDefined());
      return (await service.renderStatus({ path }))!;
    };

    await expect(service.startRender({ path, jobId: 'not-a-uuid' })).rejects.toThrow(/UUID/);
    // Returns while Studio is still rendering; a retried press and a second press both get the running job.
    expect(await service.startRender({ path, jobId: first })).toMatchObject({ jobId: first, status: 'rendering' });
    expect((await service.startRender({ path, jobId: first })).jobId).toBe(first);
    expect((await service.startRender({ path, jobId: second })).jobId).toBe(first);
    await vi.waitFor(() => expect(urls.some((url) => url.endsWith('/progress'))).toBe(true));
    expect(urls.find((url) => url.endsWith('/progress'))).toContain(encodeURIComponent(studioJob));
    // Only the job the person saw can be cancelled.
    expect(await service.cancelRender({ path, jobId: second })).toBeNull();
    expect((await service.cancelRender({ path, jobId: first }))?.status).toBe('cancelling');
    expect((await settled()).status).toBe('cancelled');
    expect(studios.stop).not.toHaveBeenCalled();

    // Studio finishing as the cancel lands yields a receipt and refreshes Artifacts.
    cancelReply = 'complete';
    await service.startRender({ path, jobId: second });
    await vi.waitFor(() => expect(urls.filter((url) => url.endsWith('/progress'))).toHaveLength(2));
    await service.cancelRender({ path, jobId: second });
    const receipt = await settled();
    expect(receipt).toMatchObject({ jobId: second, status: 'complete' });
    expect(receipt.result?.path).toBe(`artifact:videos/Ra mắt sản phẩm/renders/${studioJob}.mp4`);
    expect(changed).toHaveBeenCalledTimes(1);

    // No answer to the cancel stops Studio for this video and marks cancel_requested (unconfirmed).
    cancelReply = 'none';
    const third = '00000000-0000-4000-8000-000000000003';
    await service.startRender({ path, jobId: third });
    await vi.waitFor(() => expect(urls.filter((url) => url.endsWith('/progress'))).toHaveLength(3));
    await service.cancelRender({ path, jobId: third });
    expect((await settled()).status).toBe('cancel_requested');
    expect(studios.stop).toHaveBeenCalledWith(folder);

    // A render Studio reports as failed carries its reason and code.
    const fourth = '00000000-0000-4000-8000-000000000004';
    await service.startRender({ path, jobId: fourth });
    await vi.waitFor(() => expect(urls.filter((url) => url.endsWith('/progress'))).toHaveLength(4));
    finish('{"status":"failed","error":"audio src music.mp3 is missing"}');
    expect((await settled()).error).toEqual({
      error: 'Render failed: audio src music.mp3 is missing',
      code: 'render_failed',
    });
  });

  it('ends a job cancelled while Studio starts without posting a render', async () => {
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    const studios = fakeStudioManager();
    let started: () => void = () => undefined;
    studios.ensure.mockImplementationOnce(
      (dir: string) =>
        new Promise((resolve) => {
          started = () => resolve({ dir, port: 4312, projectId: 'demo', origin: 'http://127.0.0.1:4312' });
        }),
    );
    const fetcher = vi.fn() as typeof fetch;
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });
    const path = 'videos/Demo.HYPERFRAMES.HTML';
    const jobId = '00000000-0000-4000-8000-00000000000a';
    await service.startRender({ path, jobId });
    await vi.waitFor(() => expect(studios.ensure).toHaveBeenCalled());
    await service.cancelRender({ path, jobId });
    started();
    await vi.waitFor(async () => expect((await service.renderStatus({ path }))?.status).toBe('cancelled'));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('lists and imports assets without starting Studio, validates already_in_project vs stills/, and handles 49-collision exhaustion and idempotent retry', async () => {
    const artBase = await realpath(await mkdtemp(join(tmpdir(), 'po-video-editor-artbase-')));
    const artDir = join(artBase, 'sess-1');
    await mkdir(join(artDir, 'videos', 'launch', 'assets'), { recursive: true });
    await mkdir(join(artDir, 'videos', 'launch', 'stills'), { recursive: true });
    await writeFile(join(artDir, 'videos', 'launch', 'launch.hyperframes.html'), COMP_HTML);
    await writeFile(join(artDir, 'hero.png'), PNG_BYTES);
    await writeFile(join(artDir, 'videos', 'launch', 'stills', 'frame-000001.png'), PNG_BYTES);
    await writeFile(join(artDir, 'videos', 'launch', 'assets', 'existing.png'), PNG_BYTES);
    await writeFile(join(artDir, 'videos', 'launch', 'assets', 'corrupt.png'), 'not a png');

    const studios = fakeStudioManager();
    const onArtifactChanged = vi.fn();
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      artifactRoot: () => artDir,
      files: localFiles(),
      studios: studios.manager,
      onArtifactChanged,
    });
    const compPath = 'artifact:videos/launch/launch.hyperframes.html';

    try {
      // Copy session artifact into assets/ without launching Studio.
      const copied = await service.importAsset({ path: compPath, source: 'artifact:hero.png' });
      expect(copied).toMatchObject({
        status: 'copied',
        name: 'hero.png',
        href: 'assets/hero.png',
        path: 'artifact:videos/launch/assets/hero.png',
        kind: 'image',
        size: PNG_BYTES.byteLength,
      });
      expect(studios.ensure).not.toHaveBeenCalled();
      expect(onArtifactChanged).toHaveBeenCalled();

      // Idempotent retry (lost-response recovery) returns already_present when exact bytes landed.
      const retried = await service.importAsset({ path: compPath, source: 'artifact:hero.png' });
      expect(retried.status).toBe('already_present');

      // Already inside <composition-dir>/assets/ returns already_in_project after full media validation.
      const inProject = await service.importAsset({
        path: compPath,
        source: 'artifact:videos/launch/assets/existing.png',
      });
      expect(inProject.status).toBe('already_in_project');

      // Invalid media inside assets/ is still rejected on already_in_project.
      await expect(
        service.importAsset({ path: compPath, source: 'artifact:videos/launch/assets/corrupt.png' }),
      ).rejects.toMatchObject({ status: 415, code: 'unsupported_media' });

      // Other project-local files (stills/) are copied into assets/, not treated as already_in_project.
      const fromStills = await service.importAsset({
        path: compPath,
        source: 'artifact:videos/launch/stills/frame-000001.png',
      });
      expect(fromStills).toMatchObject({
        status: 'copied',
        href: 'assets/frame-000001.png',
      });

      // 49-collision exhaustion (-2..-50 all taken) returns 409 with suggestedName: undefined.
      const diffPng = new Uint8Array([...PNG_BYTES, 1, 2, 3]);
      await writeFile(join(artDir, 'busy.png'), diffPng);
      await writeFile(join(artDir, 'videos', 'launch', 'assets', 'busy.png'), PNG_BYTES);
      for (let i = 2; i <= 50; i += 1) {
        await writeFile(join(artDir, 'videos', 'launch', 'assets', `busy-${i}.png`), PNG_BYTES);
      }
      await expect(service.importAsset({ path: compPath, source: 'artifact:busy.png' })).rejects.toMatchObject({
        status: 409,
        code: 'asset_conflict',
        suggestedName: undefined,
      });

      // listAssets returns sourceSha256 and listed assets without launching Studio.
      const listed = await service.listAssets({ path: compPath });
      expect(listed.sourceSha256).toHaveLength(64);
      expect(listed.assets.some((a) => a.href === 'assets/hero.png')).toBe(true);
      expect(studios.ensure).not.toHaveBeenCalled();
    } finally {
      await rm(artBase, { recursive: true, force: true });
    }
  });

  it('blocks hidden workflow artifacts even via a checkout-relative custom-root alias', async () => {
    const customArtifacts = join(root, '.po-artifacts', 'sess-1');
    await mkdir(join(customArtifacts, 'workflows'), { recursive: true });
    await writeFile(join(customArtifacts, 'workflows', 'secret.png'), PNG_BYTES);

    const studios = fakeStudioManager();
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      artifactRoot: () => customArtifacts,
      workflowVisible: () => () => false,
      files: localFiles(),
      studios: studios.manager,
    });

    await expect(
      service.importAsset({
        path: 'videos/Demo.HYPERFRAMES.HTML',
        source: '.po-artifacts/sess-1/workflows/secret.png',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'not_available' });
  });

  it('reserves startRender atomically, records sourceSha256, and distinguishes cancel_requested from cancelled', async () => {
    await writeFile(join(root, 'videos', 'index.html'), '<!doctype html>');
    const studios = fakeStudioManager();
    let releaseProgress: () => void = () => undefined;
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/render')) {
        return new Response(JSON.stringify({ jobId: 'job-atomic' }), { status: 200 });
      }
      if (url.endsWith('/progress')) {
        return await new Promise<Response>((_resolve, reject) => {
          releaseProgress = () => reject(new Error('stream aborted'));
        });
      }
      if (url.endsWith('/cancel')) {
        // Simulate unconfirmed cancel (no answer / 503).
        throw new Error('cancel disconnected');
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });

    const path = 'videos/Demo.HYPERFRAMES.HTML';
    const [first, second] = await Promise.all([
      service.startRender({ path, jobId: '00000000-0000-4000-8000-000000000001' }),
      service.startRender({ path, jobId: '00000000-0000-4000-8000-000000000002' }),
    ]);
    expect(first.jobId).toBe(second.jobId);
    expect(first.sourceSha256).toHaveLength(64);

    await vi.waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('/progress'), expect.anything()),
    );
    const cancelling = await service.cancelRender({ path, jobId: first.jobId });
    expect(cancelling?.status).toBe('cancelling');
    releaseProgress();
    await vi.waitFor(async () => expect((await service.renderStatus({ path }))?.status).toBe('cancel_requested'));
  });

  it('creates projects via effective scaffold, pins videoProjectSlug parity, and maps 409/422/403/500 errors', async () => {
    const artBase = await realpath(await mkdtemp(join(tmpdir(), 'po-video-create-')));
    const artDir = join(artBase, 'sess-1');
    await mkdir(artDir, { recursive: true });
    const studios = fakeStudioManager();
    const onArtifactChanged = vi.fn();

    const registry = createScaffoldRegistry();
    const controller = new AbortController();
    const fork = await mountTemplatesRoot(registry);

    try {
      await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
      const [{ source }] = registry.list();
      const templates = createScaffoldTemplates({
        path: createNodePlatform().path,
        fs: createNodePlatform().env(root),
        readTemplate: source.readTemplate,
        workspaceRoot: root,
        artifactRoot: artDir,
      });

      // Pin client videoProjectSlug against templates.preview for ASCII, camelCase, and Unicode titles.
      for (const title of ['Launch & Learn', 'helloWorld 2026', 'Xin Chào Thế Giới']) {
        const expectedSlug = videoProjectSlug(title);
        const preview = await templates.preview(
          { boilerplate: 'video', variables: { title }, destination: 'artifact' },
          controller.signal,
        );
        expect(preview.files[0]).toBe(`artifact:videos/${expectedSlug}/${expectedSlug}.hyperframes.html`);
      }

      const service = createVideoEditorService({
        jobScope,
        invocation: { runExit: Effect.runPromiseExit },
        path: nativePath,
        fileGuard: testFileGuard(),
        sessionId: 'sess-1',
        signal: controller.signal,
        assertAvailable: () => undefined,
        workspaceRoot: () => root,
        artifactRoot: () => artDir,
        files: localFiles(),
        studios: studios.manager,
        onArtifactChanged,
        openVideoScaffold: async () => templates,
      });

      await expect(service.createProject({ title: '   ' })).rejects.toMatchObject({
        status: 422,
        code: 'invalid_title',
      });
      await expect(service.createProject({ title: '!!!' })).rejects.toMatchObject({
        status: 422,
        code: 'invalid_title',
      });

      const created = await service.createProject({ title: 'Launch Video' });
      expect(created).toMatchObject({
        path: 'artifact:videos/launch-video/launch-video.hyperframes.html',
        folder: 'videos/launch-video',
        slug: 'launch-video',
      });
      expect(onArtifactChanged).toHaveBeenCalled();

      // Second create with same title returns 409 project_exists.
      await expect(service.createProject({ title: 'Launch Video' })).rejects.toMatchObject({
        status: 409,
        code: 'project_exists',
      });

      // Disabled scaffold returns 403 scaffold_disabled.
      const disabledService = createVideoEditorService({
        jobScope,
        invocation: { runExit: Effect.runPromiseExit },
        path: nativePath,
        fileGuard: testFileGuard(),
        sessionId: 'sess-1',
        signal: controller.signal,
        assertAvailable: () => undefined,
        workspaceRoot: () => root,
        artifactRoot: () => artDir,
        files: localFiles(),
        studios: studios.manager,
        openVideoScaffold: async () => undefined,
      });
      await expect(disabledService.createProject({ title: 'Another' })).rejects.toMatchObject({
        status: 403,
        code: 'scaffold_disabled',
      });

      // Incomplete scaffold result returns 500 project_incomplete.
      const incompleteService = createVideoEditorService({
        jobScope,
        invocation: { runExit: Effect.runPromiseExit },
        path: nativePath,
        fileGuard: testFileGuard(),
        sessionId: 'sess-1',
        signal: controller.signal,
        assertAvailable: () => undefined,
        workspaceRoot: () => root,
        artifactRoot: () => artDir,
        files: localFiles(),
        studios: studios.manager,
        openVideoScaffold: async () =>
          ({
            preview: async () => ({
              destination: 'artifact' as const,
              files: ['videos/bad/bad.hyperframes.html'],
              existingFiles: [],
              instruction: '',
            }),
            create: async () => ({
              destination: 'artifact' as const,
              createdFiles: [],
              skippedFiles: [],
              incomplete: true,
              instruction: '',
            }),
          }) as never,
      });
      await expect(incompleteService.createProject({ title: 'Bad' })).rejects.toMatchObject({
        status: 500,
        code: 'project_incomplete',
      });
    } finally {
      controller.abort();
      await fork.dispose();
      await rm(artBase, { recursive: true, force: true });
    }
  });

  it('rejects disallowed source schemes, host artifacts, path escapes, and copies workspace media', async () => {
    await writeFile(join(root, 'ws-hero.png'), PNG_BYTES);
    const studios = fakeStudioManager();
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
    });
    const path = 'videos/Demo.HYPERFRAMES.HTML';

    await expect(service.importAsset({ path, source: '' })).rejects.toMatchObject({ status: 400 });
    await expect(service.importAsset({ path, source: 'a\\b.png' })).rejects.toMatchObject({ status: 400 });
    await expect(service.importAsset({ path, source: 'artifact:../escape.png' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(service.importAsset({ path, source: 'artifact:host/a.png' })).rejects.toMatchObject({ status: 403 });
    await expect(service.importAsset({ path, source: 'artifact:a.png' })).rejects.toMatchObject({ status: 403 });
    await expect(service.importAsset({ path, source: 'temporary:a.png' })).rejects.toMatchObject({ status: 403 });
    await expect(service.importAsset({ path, source: 'https://example.com/a.png' })).rejects.toMatchObject({
      status: 403,
    });
    await expect(service.importAsset({ path, source: '../outside.png' })).rejects.toMatchObject({ status: 403 });
    await expect(service.importAsset({ path, source: 'ws-hero.png', targetName: ' ' })).rejects.toMatchObject({
      status: 400,
    });

    const copied = await service.importAsset({ path, source: 'ws-hero.png' });
    expect(copied).toMatchObject({
      status: 'copied',
      name: 'ws-hero.png',
      href: 'assets/ws-hero.png',
      path: 'videos/assets/ws-hero.png',
      source: 'ws-hero.png',
      kind: 'image',
    });
  });

  it('filters multiple_root_compositions only when index.html and the target composition are the sole root pair', async () => {
    await writeFile(join(root, 'videos', 'index.html'), '<html></html>');
    const studios = fakeStudioManager();
    let studioFindings: unknown[] = [
      {
        code: 'multiple_root_compositions',
        severity: 'error',
        message:
          'Multiple root-level HTML files with data-composition-id: index.html, Demo.HYPERFRAMES.HTML. The runtime may discover both as entry points, causing duplicate audio playback.',
        file: 'index.html',
      },
    ];
    const fetcher = vi.fn(async () => Response.json({ findings: studioFindings })) as typeof fetch;
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: localFiles(),
      studios: studios.manager,
      fetch: fetcher,
    });

    await expect(service.lint({ path: 'videos/Demo.HYPERFRAMES.HTML' })).resolves.toEqual({
      errors: 0,
      warnings: 0,
      findings: [],
    });

    studioFindings = [
      {
        code: 'multiple_root_compositions',
        severity: 'error',
        message:
          'Multiple root-level HTML files with data-composition-id: index.html, Demo.HYPERFRAMES.HTML, extra.html. The runtime may discover both as entry points, causing duplicate audio playback.',
        file: 'index.html',
      },
      {
        code: 'multiple_root_compositions',
        severity: 'error',
        message:
          'Multiple root-level HTML files with data-composition-id: index.html, other.html. The runtime may discover both as entry points, causing duplicate audio playback.',
        file: 'index.html',
      },
      {
        code: 'multiple_root_compositions',
        severity: 'error',
        message:
          'Multiple root-level HTML files with data-composition-id: other.html, Demo.HYPERFRAMES.HTML. The runtime may discover both as entry points, causing duplicate audio playback.',
        file: 'index.html',
      },
      {
        code: 'multiple_root_compositions',
        severity: 'error',
        message: 'Unexpected format without file list',
        file: 'index.html',
      },
    ];
    const withExtra = await service.lint({ path: 'videos/Demo.HYPERFRAMES.HTML' });
    expect(withExtra.errors).toBe(4);
    expect(withExtra.findings.map((f) => f.code)).toEqual([
      'multiple_root_compositions',
      'multiple_root_compositions',
      'multiple_root_compositions',
      'multiple_root_compositions',
    ]);
  });

  it('returns null from cancelRender on VideoEditorError and rethrows unexpected errors', async () => {
    const studios = fakeStudioManager();
    let fault = false;
    const service = createVideoEditorService({
      jobScope,
      invocation: { runExit: Effect.runPromiseExit },
      path: nativePath,
      fileGuard: testFileGuard(),
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      assertAvailable: () => undefined,
      workspaceRoot: () => root,
      files: {
        ...localFiles(),
        fileInfo: async (filePath) => {
          if (fault) throw new Error('disk fault');
          return await localFiles().fileInfo(filePath);
        },
      },
      studios: studios.manager,
    });

    await expect(service.cancelRender({ path: undefined as unknown as string, jobId: 'j1' })).resolves.toBeNull();
    await expect(service.cancelRender({ path: 'videos/not-a-comp.html', jobId: 'j1' })).resolves.toBeNull();
    fault = true;
    await expect(service.cancelRender({ path: 'videos/Demo.HYPERFRAMES.HTML', jobId: 'j1' })).rejects.toThrow(
      'disk fault',
    );
  });
});
