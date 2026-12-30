import { readFile } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import type { PoApi, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import {
  buildContribution,
  defineEffectServerPlugin,
  defineRoot,
  defineRoute,
  PoInvocation,
  type PoEffectServerPlugin,
} from '@agimon-ai/po-core/pluginAbi';
import {
  createPoServerHost,
  loadServerPackages,
  PO_FS_CONTRACT,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Layer } from 'effect';
import { expect, it, vi } from 'vitest';

import { handlePluginRoutes } from '../../src/builders/server/headlessHostRoutes';

const name = '@agimon-ai/po-voice';
const sessionId = 'one';
const dir = new URL('../../../../modes/po-voice/', import.meta.url);
async function loadVoice() {
  const manifest = JSON.parse(await readFile(new URL('package.json', dir), 'utf8')).poServer;
  const entry = new URL(manifest.dist, dir);
  const { packages } = await loadServerPackages('session', {
    preset: 'default',
    activeLayers: [],
    importer: (url) => import(url),
    entries: [
      {
        packageName: name,
        entry: manifest.entry,
        module: fileURLToPath(entry),
        url: entry.href,
        owners: [{ preset: 'default', layer: 'default' }],
        required: true,
        scopes: manifest.scopes,
        serverGraph: JSON.parse(await readFile(new URL('dist/po-server-graph.json', dir), 'utf8')),
      },
    ],
  });
  return packages[0]!.plugin;
}

// Build both executable layers inside the installed generation. Only expose the pre-retire API surface.
function legacy(server: PoEffectServerPlugin) {
  const root = defineRoot(
    Effect.gen(function* () {
      const host = yield* PO_SERVER_HOST_CONTRACT;
      const agent = {
        context: {
          sessionId,
          environment: {},
          repoRoot: '/repo',
          cwd: '/repo',
          client: { setStatus() {}, notify() {} },
          selection: { state: {} },
        },
        assertActive() {},
        registerResource: () => ({ mounted: true, dispose() {} }),
      };
      const services = {
        resolve: (tag: { name: string }) => (tag.name === PO_FS_CONTRACT.name ? {} : undefined),
        provide: async () => async () => undefined,
        follow(tag: { name: string }, attach: (value: unknown) => unknown) {
          if (tag.name === PO_CONFIG_CONTRACT.name)
            attach({ getSnapshot: () => ({ settings: { voice: { adapters: {}, recorder: { device: 'browser' } } } }) });
          return () => undefined;
        },
      };
      let base = Context.make(PO_SERVER_HOST_CONTRACT, host).pipe(
        Context.add(PO_SERVER_SCOPE_CONTRACT, services as never),
        Context.add(PoHeadlessHost, agent as never),
        Context.add(PoInvocation, { runExit: (program) => Effect.runPromiseExit(program) }),
      );
      for (const tag of server.injects.session!) {
        if (tag.key !== PoHeadlessHost.key) base = Context.add(base, tag, { status: () => [], blocked: () => false });
      }
      const layer = (level: 'host' | 'session') =>
        server[level]!.roots[0]!.layer as Layer.Layer<unknown, unknown, unknown>;
      return yield* Layer.build(Layer.provideMerge(layer('session'), layer('host'))).pipe(
        Effect.provideContext(base as Context.Context<unknown>),
      );
    }),
    { exclusive: true },
  );
  const api = server.session!.contributions.api!.map((route) =>
    defineRoute(
      Effect.gen(function* () {
        const context = yield* root.tag;
        const api = (yield* buildContribution(route, context)) as PoApi;
        return {
          basePath: api.basePath,
          start(context) {
            const handler = api.start(context);
            return { fetch: handler.fetch.bind(handler), close: handler.close.bind(handler) };
          },
        } satisfies PoApi;
      }),
    ),
  );
  return defineEffectServerPlugin({ name, session: { roots: [root], contributions: { api } } });
}

const registration = {
  registrationId: 'reg',
  registrationGeneration: 1,
  verifiedPrincipal: 'owner',
  originHostId: 'host',
  logicalDeviceId: 'device',
  instanceId: 'tab',
  hubConnectionId: 'hub',
  mediaConnectionId: 'media',
};
async function request(scope: PoServerScope, path: string, body?: object) {
  const headlessHub = {
    workspaces: () => [{ id: 'ws' }],
    session: () => ({ workspaceId: 'ws' }),
    requestApi: (_mount: unknown, base: string, incoming: Request, transport: Parameters<PoApiHandler['fetch']>[2]) =>
      scope.apiHandler(base)!.fetch(incoming, undefined, transport),
  };
  const headers = {
    [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
      version: 1,
      deviceId: 'device',
      instanceId: 'tab',
      clientKind: 'web',
      deviceName: 'Browser',
      nameUpdatedAt: 0,
    }),
    'content-type': 'application/json',
  };
  const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method: body ? 'POST' : 'GET',
    headers,
  });
  const response = Object.assign(new PassThrough(), { writeHead: vi.fn() });
  let text = '';
  response.on('data', (chunk) => {
    text += chunk;
  });
  const url = new URL('http://local/api/workspaces/ws/sessions/one/plugins/' + path);
  await handlePluginRoutes(
    {
      options: { headlessHub },
      actorBinding: () => ({ mediaIdentity: 'owner', current: () => true }),
      sessionAccess: { permits: () => true },
      protocol: { resolveMediaRegistration: () => registration },
    } as never,
    { request, response, url, actor: { kind: 'host' } } as never,
  );
  expect(response.writeHead.mock.calls[0]?.[0], text).toBe(path.endsWith('disconnect') ? 204 : 200);
}

it.each(['idle', 'active', 'previously connected'])('guards a built pre-hook Voice upgrade: %s', async (state) => {
  const server = await loadVoice();
  const policy = new URL('../../../../core/po-core/src/server/headlessHubPolicy.ts', import.meta.url);
  const { createHubPolicy } = await import(policy.href);
  const directEvents: PoDirectEventBus = createHubPolicy({
    directEventLatest: new Map(),
    directEventListeners: new Map(),
    maxDirectEventLatest: 32,
    deliver: vi.fn(),
  }).directEvents;
  const publish = vi.spyOn(directEvents, 'publish');
  const host = createPoServerHost({
    scope: 'session',
    context: {
      scope: 'session',
      sessionId,
      cwd: '/repo',
      homeDirectory: '/home',
      environment: {},
      directEvents,
      onNotice: vi.fn(),
    },
  });
  const scope = await PoServerScope.open('session');
  const timer = vi.spyOn(globalThis, 'setTimeout');
  try {
    await scope.serve({ host, platform: createNodePlatform() });
    const store = scope.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT)!;
    expect(await scope.install([legacy(server)])).toEqual([name]);
    await vi.waitFor(() => expect(timer.mock.calls.filter(([, delay]) => delay === 250).length).toBeGreaterThan(1));
    expect(publish).toHaveBeenCalledWith('voice_ownership', sessionId, expect.anything());
    expect(publish).toHaveBeenCalledWith('voice_media_wake', sessionId, expect.anything());
    await request(scope, 'voice/status');
    if (state !== 'idle') {
      const client = { clientId: 'tab', connectionId: 'media' };
      await request(scope, 'voice-media/client/connect', {
        ...client,
        version: 7,
        clientKind: 'browser',
        controlLocation: 'local',
        capabilities: { capture: true, playback: true, captureActivity: true, autonomousOrchestration: true },
      });
      if (state === 'previously connected') await request(scope, 'voice-media/client/disconnect', client);
    }
    expect(store.status(sessionId)).toEqual([]);
    const previous = scope.apiHandler('voice');
    const onNotice = vi.fn();
    const installed = await scope.install([legacy(server)], { onNotice });
    expect(installed).toEqual(state === 'idle' ? [name] : []);
    if (state !== 'idle')
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('media_release_obligation_barrier'));
    expect(scope.apiHandler('voice')).not.toBe(previous);
    expect(store.blocked({ sessionId })).toBe(state !== 'idle');
    expect(store.status(sessionId)).toEqual(
      state === 'idle' ? [] : [expect.objectContaining({ obligations: ['device'] })],
    );
    expect(!!scope.apiHandler('voice')).toBe(state === 'idle');
  } finally {
    timer.mockRestore();
    await scope.dispose();
    host.dispose();
    directEvents.close();
  }
});
