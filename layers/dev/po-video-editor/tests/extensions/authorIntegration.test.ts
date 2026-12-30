import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_AUTHOR_CONTRACT, type PoAuthorService } from '@agimon-ai/po-author';
import { PO_CODEMODE_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessActivity, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_REGISTRY_CONTRACT, type PoWorkspaceRegistry } from '@agimon-ai/po-core/workspaceRegistry';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect, Exit, Logger, Path, Scope, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { buildVideoEditor } from '../../src/extensions/workspaces/sessions/(backend)/_lib/videoEditorRoot';
import { isHyperframesPath, PO_VIDEO_EDITOR_CONTRACT } from '../../src/services/videoEditorService/contract';

const openTemplate = vi.hoisted(() => vi.fn());
vi.mock(import('@agimon-ai/po-scaffold'), async (original) => ({
  ...(await original()),
  scaffoldLibraryFor: vi.fn().mockReturnValue({ library: { openTemplate } }),
}));

const scopes: PoServerScope[] = [];
let workspace = '';
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'po-video-author-'));
});
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) await scope.dispose();
  rmSync(workspace, { recursive: true, force: true });
});

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

function sessionHost(apis: MountedApi[] = []): PoServerHostService {
  return {
    scope: 'session',
    context: {
      scope: 'session',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      cwd: workspace,
      environment: { HOME: workspace },
      onNotice() {},
    },
    registerApi: (api: MountedApi) => {
      apis.push(api);
      return { mounted: true, dispose() {} };
    },
    registerChannel: () => ({ dispose() {} }),
    registerMethod: () => ({ dispose() {} }),
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
}

function testNodePlatform(): Parameters<PoServerScope['serve']>[0]['platform'] {
  const platform = createNodePlatform({ homeDirectory: tmpdir() });
  return {
    ...platform,
    hostRuntime: {
      kind: 'node',
      homeDirectory: platform.homeDirectory,
      temporaryDirectory: platform.temporaryDirectory,
      spawnExtendedProcess: platform.spawnExtendedProcess,
    },
  };
}

/** A host scope and a served session scope below it, with an agent that is always active. */
async function sessionScope(platform: Parameters<PoServerScope['serve']>[0]['platform'] = testNodePlatform()) {
  const host = await PoServerScope.open('host');
  scopes.push(host);
  const session = await PoServerScope.open('session', host);
  scopes.push(session);
  const apis: MountedApi[] = [];
  await session.serve({ host: sessionHost(apis), platform });
  await session.bind(PoHeadlessHost, {
    context: { cwd: workspace },
    assertActive: () => undefined,
    registerActivity: (activity: PoHeadlessActivity) => {
      const stop = Promise.resolve(activity.start({} as never));
      return { dispose: () => void stop.then((cleanup) => cleanup?.()) };
    },
    registerResource: () => ({ dispose() {} }),
  } as unknown as PoHeadlessHostService);
  return { host, session, apis };
}

describe('po-video-editor Author integration', () => {
  it('matches .hyperframes.html case-insensitively and ignores plain html and raw video files', () => {
    expect(isHyperframesPath('videos/launch.hyperframes.html')).toBe(true);
    expect(isHyperframesPath('videos/Launch.HYPERFRAMES.HTML')).toBe(true);
    expect(isHyperframesPath('videos/index.html')).toBe(false);
    expect(isHyperframesPath('videos/final.mp4')).toBe(false);
    expect(isHyperframesPath('videos/final.mov')).toBe(false);
  });

  it('distinguishes a disabled scaffold from a failed read', async () => {
    const { session } = await sessionScope();
    await session.install([serverPlugin]);
    await vi.waitFor(() => expect(session.resolve(PO_VIDEO_EDITOR_CONTRACT)).toBeDefined());
    const service = session.resolve(PO_VIDEO_EDITOR_CONTRACT)!;
    const failure = new Error('scaffold_set_unreadable: invalid document');
    openTemplate.mockRejectedValueOnce(new Error('scaffold_set_off: disabled')).mockRejectedValueOnce(failure);
    await expect(service.createProject({ title: 'Launch' })).rejects.toMatchObject({ code: 'scaffold_disabled' });
    await expect(service.createProject({ title: 'Launch' })).rejects.toMatchObject({ cause: failure });
  });
  it('mounts and disposes cleanly without Author', async () => {
    const { session } = await sessionScope();
    await session.install([serverPlugin]);
    await vi.waitFor(() => expect(session.resolve(PO_VIDEO_EDITOR_CONTRACT)?.status().sessionId).toBe('sess-1'));
    await session.uninstall([serverPlugin.name]);
    expect(session.resolve(PO_VIDEO_EDITOR_CONTRACT)).toBeUndefined();
  });

  it('reports only the settled render response status through the borrowed tracer', async () => {
    const spans: Tracer.Span[] = [];
    const flush = vi.fn(async () => undefined);
    let failTracing = false;
    const { session, apis } = await sessionScope({
      ...testNodePlatform(),
      telemetry: {
        tracer: Tracer.make({
          span(options) {
            if (failTracing) throw new Error('tracer unavailable');
            const span = Tracer.nativeTracer.span(options);
            spans.push(span);
            return span;
          },
        }),
        logger: Logger.make(() => undefined),
        endpointSource: 'none',
        flush,
      },
    });
    await session.install([serverPlugin]);
    await vi.waitFor(() => expect(apis.some(({ basePath }) => basePath === 'video-editor')).toBe(true));
    const api = apis
      .find(({ basePath }) => basePath === 'video-editor')!
      .start({ scope: 'session', sessionId: 'sess-1', onNotice() {} });
    const call = async () => {
      const request = new Request('http://video.test/render?path=private-path-sentinel', {
        method: 'POST',
        body: '{private-body-sentinel',
      });
      const read = vi.spyOn(request, 'text');
      const response = await api.fetch(request);
      expect(read).toHaveBeenCalledOnce();
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'The request body must be JSON.' });
    };
    try {
      await call();
      await vi.waitFor(() => expect(spans.filter((span) => span.name === 'po_video_editor.request')).toHaveLength(1));
      expect([...spans.find((span) => span.name === 'po_video_editor.request')!.attributes]).toEqual([
        ['video_editor.outcome', 400],
      ]);
      failTracing = true;
      await call();
    } finally {
      api.close();
      await session.uninstall([serverPlugin.name]);
    }
    expect(flush).not.toHaveBeenCalled();
  });

  it('registers hyperframes canvas type with Author, codemode namespace, and disposes cleanly', async () => {
    const disposeAuthor = vi.fn();
    const registerCanvasType = vi.fn((_input: unknown) => ({ dispose: disposeAuthor }));
    const author: Partial<PoAuthorService> = { registerCanvasType: registerCanvasType as never };
    const disposeCodemode = vi.fn();
    const registerCodemode = vi.fn((_source: string, _ns: unknown) => ({ dispose: disposeCodemode }));

    const { session } = await sessionScope();
    await session.bind(PO_AUTHOR_CONTRACT, author as PoAuthorService);
    await session.bind(PO_CODEMODE_CONTRACT, { register: registerCodemode } as unknown as PoCodemodeService);
    await session.install([serverPlugin]);

    await vi.waitFor(() => expect(registerCanvasType).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(registerCodemode).toHaveBeenCalledTimes(1));
    const arg = registerCanvasType.mock.calls[0]?.[0] as {
      type: string;
      match(path: string): boolean;
      guide?: { name: string };
    };
    expect(arg.type).toBe('hyperframes');
    expect(arg.match('demo/Test.HYPERFRAMES.HTML')).toBe(true);
    expect(arg.match('demo/index.html')).toBe(false);
    expect(arg.guide?.name).toBe('codemode-how-to-author-hyperframes');

    await session.uninstall([serverPlugin.name]);
    expect(disposeAuthor).toHaveBeenCalledTimes(1);
    expect(disposeCodemode).toHaveBeenCalledTimes(1);
  });

  it('attempts code-mode withdrawal even if Author cleanup fails', async () => {
    const onNotice = vi.fn();
    const { session } = await sessionScope();
    const disposeCodemode = vi.fn();
    const disposeAuthor = vi.fn(() => {
      throw new Error('Author cleanup failed');
    });
    await session.bind(PO_AUTHOR_CONTRACT, {
      registerCanvasType: () => ({ dispose: disposeAuthor }),
    } as unknown as PoAuthorService);
    await session.bind(PO_CODEMODE_CONTRACT, {
      register: () => ({ dispose: disposeCodemode }),
    } as unknown as PoCodemodeService);
    await session.install([serverPlugin], { onNotice });
    await vi.waitFor(() => expect(session.resolve(PO_VIDEO_EDITOR_CONTRACT)).toBeDefined());
    expect(await session.uninstall([serverPlugin.name])).toEqual([]);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Author cleanup failed'));
    expect(disposeAuthor).toHaveBeenCalledOnce();
    expect(disposeCodemode).toHaveBeenCalledOnce();
  });
  it('refuses non-session scopes and resolves workspace theme metadata via server scope', async () => {
    const { host, session } = await sessionScope();
    const workspaceHost = { ...sessionHost(), scope: 'workspace', context: { scope: 'workspace' } };
    const lifetime = Effect.runSync(Scope.make());
    await expect(
      Effect.runPromise(
        buildVideoEditor.pipe(
          Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
          Effect.provide(Path.layer),
          Effect.provideService(PO_SERVER_HOST_CONTRACT, workspaceHost as unknown as PoServerHostService),
          Effect.provideService(PO_HOST_PROCESS_CONTRACT, createNodePlatform().hostProcess),
          Effect.provideService(PO_HOST_NETWORK_CONTRACT, createNodePlatform().hostNetwork),
          Effect.provideService(PO_HOST_RUNTIME_CONTRACT, {
            kind: 'node',
            spawnExtendedProcess: createNodePlatform().spawnExtendedProcess,
          }),
          Effect.provideService(PO_SERVER_SCOPE_CONTRACT, session.service()),
          Effect.provideService(PoHeadlessHost, {} as PoHeadlessHostService),
          Effect.provideService(PO_FS_CONTRACT, createNodePlatform().env(tmpdir())),
          Effect.provideService(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
          Effect.provideService(Scope.Scope, lifetime),
        ),
      ),
    ).rejects.toThrow(/session scope/);
    await Effect.runPromise(Scope.close(lifetime, Exit.void));

    const resolveWorkspace = vi.fn(async () => ({
      status: 'found',
      workspace: { metadata: { videoEditor: { theme: '/invalid.css' } } },
    }));
    writeFileSync(join(workspace, 'a.hyperframes.html'), '');
    await host.bind(PO_WORKSPACE_REGISTRY_CONTRACT, { resolve: resolveWorkspace } as unknown as PoWorkspaceRegistry);
    await session.install([serverPlugin]);
    await vi.waitFor(() => expect(session.resolve(PO_VIDEO_EDITOR_CONTRACT)).toBeDefined());
    await expect(session.resolve(PO_VIDEO_EDITOR_CONTRACT)?.theme({ path: 'a.hyperframes.html' })).rejects.toThrow(
      /workspace-relative/,
    );
    await session.uninstall([serverPlugin.name]);
  });
});
