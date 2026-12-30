import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import {
  buildContribution,
  type PoEffectServerLevel,
  type PoEffectServerPlugin,
  PoInvocation,
} from '@agimon-ai/po-core/pluginAbi';
import {
  type DesktopRevocationCoordinator,
  type HostMediaReleaseStore,
  type LiveServerPackageEntry,
  type LoadedServerPackage,
  type PoServerMethod,
  loadServerPackages,
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Context, Effect, Exit, Layer, Logger, Path, References, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { VoiceDeviceRelease, VoiceMediaConnectResult } from '../../src/types/clientMedia';
import { testClientMetadataHeaders, testMediaRegistration } from '../support';

const hookNames = {
  agent_settled: 'drain-voice-agent-response',
  agent_start: 'track-voice-agent-run',
  message_update: 'forward-voice-message-updates',
  person_input: 'share-typed-words-with-fast',
  provider_request_observed: 'trace-main-voice-context',
  tool_execution_start: 'track-voice-narration-tool',
  turn_end: 'capture-voice-final-response',
};
const voice = '@agimon-ai/po-voice';
const dir = new URL('../../', import.meta.url);
// The host store is deliberately not a public package export.
const {
  createHostMediaReleaseStore,
}: {
  createHostMediaReleaseStore(desktop: DesktopRevocationCoordinator): HostMediaReleaseStore;
} = await import(new URL('../../core/po-core/src/services/hostMediaRelease/index.ts', dir).href);
const manifest = JSON.parse(await readFile(new URL('package.json', dir), 'utf8')).poServer;
const nodeEntry = new URL(manifest.dist, dir);
const graph: NonNullable<LiveServerPackageEntry['serverGraph']> = JSON.parse(
  await readFile(new URL('dist/po-server-graph.json', dir), 'utf8'),
);
const declaration: LiveServerPackageEntry = {
  packageName: voice,
  entry: manifest.entry,
  module: fileURLToPath(nodeEntry),
  url: nodeEntry.href,
  owners: [{ preset: 'default', layer: 'default' }],
  required: true,
  scopes: manifest.scopes,
};
const load = (entry: LiveServerPackageEntry, importer: (url: string) => Promise<unknown>) =>
  loadServerPackages('session', { entries: [entry], preset: 'default', activeLayers: [], importer });
const importNode = (url: string) => import(url);

it('checks Node graph identity before import and cumulative contracts after import', async () => {
  const importer = vi.fn(importNode);
  expect(graph.entry).toBe(manifest.dist.slice(2));
  await expect(load({ ...declaration, serverGraph: { ...graph, modules: {} } }, importer)).rejects.toThrow(
    'Invalid server graph identity',
  );
  expect(importer).not.toHaveBeenCalled();
  for (const field of ['injects', 'provides'] as const) {
    const scopes = { ...graph.scopes, session: { ...graph.scopes.session!, [field]: [] } };
    await expect(load({ ...declaration, serverGraph: { ...graph, scopes } }, importer)).rejects.toThrow(
      'session.' + field + ' mismatch',
    );
    expect(importer).toHaveBeenCalledExactlyOnceWith(nodeEntry.href);
    importer.mockClear();
  }
  const { packages } = await load({ ...declaration, serverGraph: graph }, importer);
  const { plugin } = packages[0]!;
  expect(graph.scopes.session!.hooks).toEqual(Object.keys(hookNames));
  for (const scope of ['host', 'workspace', 'session'] as const) {
    const injects = plugin.injects[scope]!.map((tag) => tag.key).sort();
    const provides = [...(plugin.provides?.[scope] ?? []), ...(plugin.publishes?.[scope] ?? [])]
      .map((tag) => tag.key)
      .sort();
    expect(graph.scopes[scope]).toMatchObject({ injects, provides });
    expect([...manifest.injects[scope]].sort((a, b) => a.localeCompare(b))).toEqual(injects);
    expect(manifest.provides[scope] ?? []).toEqual(provides);
  }
});

// Follow the Worker entry's static mapping, not a glob that might pick up a stale chunk or the Node export.
async function edgePlugin() {
  const worker = new URL('../../cli/po-cloudflare/dist/worker.js', dir);
  const source = await readFile(worker, 'utf8');
  const match = /"@agimon-ai\/po-voice":\s*\(\) => import\("(\.\/server-[\w-]+\.js)"\)/u.exec(source);
  if (!match) throw new Error('Worker has no static Voice importer');
  const importer = vi.fn(() => import(new URL(match[1]!, worker).href));
  // Only the virtual module is supplied by the Worker bundler. Use Cloudflare's real
  // inventory and loader to select and admit the emitted module without a Node graph.
  vi.doMock('virtual:po-server-packages', () => ({
    default: { [voice]: importer },
    contentRevisions: {},
    localePacks: {},
    packageLocales: {},
  }));
  const composition = new URL('../src/composition/serverPackages.ts', worker);
  const { loadEdgePackages, EDGE_PACKAGE_ENTRIES } = await import(composition.href);
  const packages: LoadedServerPackage[] = await loadEdgePackages('session', vi.fn(), EDGE_PACKAGE_ENTRIES);
  expect(importer).toHaveBeenCalledOnce();
  expect(packages).toHaveLength(1);
  expect(packages[0]!.declaration.serverGraph).toBeUndefined();
  expect(packages[0]!.plugin.name).toBe(voice);
  return packages[0]!.plugin;
}

function routes(level: PoEffectServerLevel, surface: string, value: unknown) {
  const context = Context.make(level.roots[0]!.tag, value);
  return level.contributions[surface]!.map((route) => Effect.runSync(buildContribution(route, context)));
}

it('omits optional Computer Use hooks until the root supplies them', async () => {
  const url = new URL('../po-computer-use/dist/extensions/server.mjs', dir);
  const plugin: PoEffectServerPlugin = (await import(url.href)).default;
  const session = plugin.session!;
  expect(routes(session, 'hooks', {})).toEqual([undefined, undefined]);
  const hooks = ['before_agent_start', 'session_shutdown'].map((event) => ({ event, handler: vi.fn() }));
  expect(routes(session, 'hooks', { hooks })).toMatchObject(hooks);
});

describe.each(['Node', 'Edge'])('built %s Voice', (platform) => {
  const edge = platform === 'Edge';
  const path = edge ? Effect.runSync(Effect.provide(Path.Path, Path.layer)) : createNodePlatform().path;
  let loaded: Promise<PoEffectServerPlugin> | undefined;
  const plugin = async () =>
    edge
      ? (loaded ??= edgePlugin())
      : (await load({ ...declaration, serverGraph: graph }, importNode)).packages[0]!.plugin;

  it('selects each optional host API independently', async () => {
    const host = (await plugin()).host!;
    const voiceApi = { name: 'voice' };
    const mediaApi = { name: 'voice-media' };
    expect(routes(host, 'api', {})).toEqual([undefined, undefined]);
    for (const root of [{ voiceApi }, { mediaApi }, { voiceApi, mediaApi }]) {
      expect(routes(host, 'api', root).filter(Boolean)).toEqual(expect.arrayContaining(Object.values(root)));
      expect(routes(host, 'api', root).filter(Boolean)).toHaveLength(Object.keys(root).length);
    }
  });
  it.each(['host', 'session'] as const)(
    'validates the %s flag independently of graph and exclusive handoff',
    async (level) => {
      const server = await plugin();
      const { enforcesMediaReleaseObligations, ...legacy } = server[level]!.roots[0]!;
      expect(enforcesMediaReleaseObligations).toBe(true);
      const candidate = (root: unknown) =>
        load(edge ? { ...declaration, module: voice, url: voice } : declaration, async () => ({
          default: { ...server, [level]: { ...server[level], roots: [root] } },
        }));
      for (const flag of [1, 'true', null]) {
        await expect(candidate({ ...legacy, enforcesMediaReleaseObligations: flag })).rejects.toThrow(
          'enforcesMediaReleaseObligations',
        );
      }
      const { packages } = await candidate(legacy);
      const admitted = packages[0]!.plugin[level]!.roots[0]!;
      expect(admitted.exclusive).toBe(true);
      expect(admitted).not.toHaveProperty('enforcesMediaReleaseObligations');
    },
  );

  it('retains root identity, release support, Live service and platform dependencies', async () => {
    const server = await plugin();
    const host = edge
      ? ['po/host-media-release']
      : ['po/host-crypto', 'po/host-runtime', 'po/host-media-release', 'po/desktop-revocation'];
    const session = edge
      ? ['po/headless-host', 'po/host-media-release', 'po/voice-speech']
      : ['po/headless-host', 'po/host-crypto', 'po/host-runtime', 'po/host-media-release', 'po/worker-threads'];
    for (const level of ['host', 'session'] as const) {
      const roots = server[level]!.roots;
      expect(roots).toHaveLength(1);
      expect(roots[0]).toMatchObject({
        exclusive: true,
        handoffMode: 'exclusive',
        enforcesMediaReleaseObligations: true,
      });
      expect(roots[0]!.tag.key).toBe(voice + (level === 'host' ? '/global' : '/session'));
      expect(roots[0]!.inject.map((tag) => tag.key)).toEqual(level === 'host' ? host : session);
    }
    // Edge has no Live companion, so it must not declare the Live contract.
    expect(server.provides?.host?.map((tag) => tag.key) ?? []).toEqual([]);
    expect(server.publishes?.host?.map((tag) => tag.key) ?? []).toEqual(edge ? [] : ['po/voice-live']);
    expect(server.publishes?.session?.map((tag) => tag.key) ?? []).toEqual(edge ? [] : ['po/live-activation-context']);
    expect(server.injects.session!.map((tag) => tag.key)).toEqual([...new Set([...host, ...session])]);
  });

  it('supplies the Live companion from the host root only where one exists', async () => {
    const server = await plugin();
    const root = server.host!.roots[0]!;
    const homeDirectory = await mkdtemp(tmpdir() + '/voice-host-root-');
    const withdraw = vi.fn(async () => undefined);
    const provide = vi.fn(async (_tag: { key: string }, _value: unknown) => withdraw);
    const scopeServices = {
      resolve: (tag: { name: string }) => (tag.name === PO_FS_CONTRACT.name ? {} : undefined),
      provide,
      follow: () => () => undefined,
    };
    let base = Context.make(PO_SERVER_HOST_CONTRACT, {
      scope: 'host',
      context: { homeDirectory, environment: {}, onNotice() {} },
      registerChannel: () => ({ mounted: true, dispose() {} }),
    } as never).pipe(
      Context.add(Path.Path, path),
      Context.add(PO_SERVER_SCOPE_CONTRACT, scopeServices as never),
      Context.add(PoInvocation, { runExit: (program) => Effect.runPromiseExit(program) }),
    );
    const desktop = { stopGrant: vi.fn(async () => true), verifyRevoked: vi.fn(async () => true) };
    const store = createHostMediaReleaseStore(desktop);
    for (const tag of server.injects.host!)
      base = Context.add(base, tag, tag.key === 'po/host-media-release' ? store : desktop);
    const scope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(
        Layer.buildWithScope(root.layer as Layer.Layer<unknown, unknown, unknown>, scope).pipe(
          Effect.provideContext(base as Context.Context<unknown>),
        ),
      );
      expect(provide.mock.calls.map(([tag]) => tag.key)).toEqual(edge ? [] : ['po/voice-live']);
      if (!edge) expect(provide.mock.calls[0]![1]).toMatchObject({ attach: expect.any(Function) });
      expect(withdraw).not.toHaveBeenCalled();
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await rm(homeDirectory, { recursive: true, force: true });
    }
    expect(withdraw).toHaveBeenCalledTimes(edge ? 0 : 1);
  });

  it.each([false, true])('routes hooks, RPCs and dictation and retires with telemetry %s', async (telemetry) => {
    const server = await plugin();
    const host = server.host!;
    const session = server.session!;
    const scope = Scope.makeUnsafe();
    const homeDirectory = await mkdtemp(tmpdir() + '/voice-root-');
    const agent = {
      context: {
        sessionId: 'test',
        environment: {},
        repoRoot: '/repo',
        cwd: '/repo',
        client: { setStatus() {}, notify() {} },
        selection: { state: {} },
      },
      assertActive() {},
      registerResource: () => ({ mounted: true, dispose() {} }),
    };
    const directEvents = { publish() {}, subscribe: () => () => undefined };
    const nodeContext = edge
      ? undefined
      : await Effect.runPromise(Effect.scoped(Layer.build(createNodePlatformBaseLayer())));
    const hostRuntime = nodeContext
      ? Context.getUnsafe(nodeContext as Context.Context<never>, PO_HOST_RUNTIME_CONTRACT)
      : undefined;
    const workerThreads = nodeContext
      ? Context.getUnsafe(nodeContext as Context.Context<never>, PO_WORKER_THREADS_CONTRACT)
      : undefined;
    const services = {
      resolve: (tag: { name: string }) => {
        if (tag.name === PO_FS_CONTRACT.name) return {};
        if (tag.name === PO_HOST_RUNTIME_CONTRACT.name) return hostRuntime;
        if (tag.name === PO_WORKER_THREADS_CONTRACT.name) return workerThreads;
        return undefined;
      },
      provide: async () => async () => undefined,
      follow(tag: { name: string }, attach: (value: unknown) => unknown) {
        if (tag.name === PO_CONFIG_CONTRACT.name)
          attach({
            getSnapshot: () => ({
              settings: {
                voice: {
                  // Satisfy executable preflight only. No audio is submitted for transcription.
                  adapters: { 'openai-whisper': { binary: process.execPath, model: { id: 'turbo' } } },
                  recorder: { device: 'browser' },
                },
              },
            }),
          });
        return () => undefined;
      },
    };
    let base = Context.make(PO_SERVER_HOST_CONTRACT, {
      scope: 'session',
      context: { sessionId: 'test', homeDirectory, environment: {}, directEvents },
    } as never).pipe(
      Context.add(Path.Path, path),
      Context.add(PO_SERVER_SCOPE_CONTRACT, services as never),
      Context.add(PoHeadlessHost, agent as never),
      Context.add(PoInvocation, { runExit: (program) => Effect.runPromiseExit(program) }),
    );
    const desktop = { stopGrant: vi.fn(async () => true), verifyRevoked: vi.fn(async () => true) };
    const store = createHostMediaReleaseStore(desktop);
    const recover = vi.spyOn(store, 'recover');
    for (const tag of server.injects.session!) {
      if (tag.key === 'po/host-media-release') {
        base = Context.add(base, tag, store);
        continue;
      }
      if (tag.key !== PoHeadlessHost.key)
        base = Context.add(base, tag, { status: () => [], blocked: () => false, transcription: {}, narration: {} });
    }
    let closeHandlers: (() => void) | undefined;
    try {
      const logs = vi.fn();
      const logger = Logger.make(({ message }) => logs(String(message)));
      const rootLayer = (level: PoEffectServerLevel) => level.roots[0]!.layer as Layer.Layer<unknown, unknown, unknown>;
      const layer = Layer.provideMerge(rootLayer(session), rootLayer(host));
      const context = await Effect.runPromise(
        Layer.buildWithScope(layer, scope).pipe(
          Effect.provideContext(base as Context.Context<unknown>),
          Effect.provideService(Logger.CurrentLoggers, new Set(telemetry ? [logger] : [])),
          Effect.provideService(References.MinimumLogLevel, telemetry ? 'Debug' : 'Info'),
        ),
      );
      expect(routes(host, 'api', Context.get(context, host.roots[0]!.tag))).toEqual([undefined, undefined]);
      const value = Context.get(context, session.roots[0]!.tag);
      expect(routes(session, 'hooks', value)).toMatchObject(
        Object.entries(hookNames).map(([event, name]) => ({
          event,
          name,
          description: expect.stringMatching(/.+/u),
          ...(event === 'turn_end' || event === 'agent_settled' ? { stage: 'settle' } : {}),
        })),
      );
      expect(() => routes(session, 'hooks', { hooks: [] })).toThrow('Voice server has no');
      const registerMethod = vi.fn();
      for (const method of routes(session, 'methods', value) as PoServerMethod[])
        method.register({ registerMethod } as never);
      const registered = registerMethod.mock.calls.map(([method]) => method.service + '.' + method.method);
      expect(registered.filter((name) => name.startsWith('voice.control')).sort()).toEqual([
        'voice.control',
        'voice.controlV2',
      ]);
      expect(routes(session, 'channels', value)).toMatchObject([{ frameType: 'voice_dictation' }]);
      const apis = routes(session, 'api', value) as PoApi[];
      const start = (path: string) => apis.find((api) => api.basePath === path)!.start({} as never);
      const control = start('voice');
      const media = start('voice-media');
      closeHandlers = () => {
        media.close();
        control.close();
      };
      const status = new Request('http://voice/status');
      expect((await control.fetch(status)).status).toBe(426);
      expect(logs.mock.calls.filter(([event]) => event === 'po_voice.http')).toHaveLength(telemetry ? 1 : 0);
      const registration = testMediaRegistration('owner');
      const headers = testClientMetadataHeaders(registration.instanceId);
      const transport = { resolveMediaRegistration: () => registration };
      const post = (path: string, body: object) =>
        new Request('http://voice' + path, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
      const clientId = registration.instanceId;
      const connectionId = registration.mediaConnectionId;
      const connected = await media.fetch(
        post('/client/connect', {
          clientId,
          connectionId,
          version: 7,
          clientKind: 'browser',
          controlLocation: 'remote',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: false,
            autonomousOrchestration: true,
            terminalDeviceRelease: true,
          },
        }),
        undefined,
        transport,
      );
      expect(connected.status).toBe(200);
      const handshake = (await connected.json()) as VoiceMediaConnectResult;
      expect(handshake.acquisitionToken).toEqual(expect.any(String));
      const manual = await control.fetch(post('/control', { action: 'manual' }), undefined, transport);
      expect(await manual.json()).toMatchObject({ manual: 'recording' });
      const events = new URL('http://voice/client/events');
      events.search = new URLSearchParams({ clientId, connectionId, after: '0' }).toString();
      const capture = await media.fetch(new Request(events, { headers }), undefined, transport);
      expect(capture.status).toBe(200);
      const started = (await capture.json()) as Pick<VoiceDeviceRelease, 'acquisitionToken' | 'retirementGeneration'>;
      expect(started).toMatchObject({
        type: 'capture-start',
        acquisitionToken: expect.any(String),
        retirementGeneration: expect.any(Number),
      });
      const { acquisitionToken, retirementGeneration } = started;
      expect(acquisitionToken).not.toBe(handshake.acquisitionToken);
      const key = { sessionId: 'test', retirementGeneration };
      // A separate Desktop obligation must survive even a valid browser acknowledgement.
      const desktopTarget = { sessionId: 'test', activationAttemptId: 'attempt', grantId: 'grant' };
      store.require({ ...key, obligation: 'desktop', desktopTarget });
      const retirement = { deadlineAtMs: Date.now() + 1000, reason: 'replacement' };
      const retiring = media.retire!(retirement);
      const joined = control.retire!(retirement);
      expect(joined).toBe(retiring);
      const settled = vi.fn();
      const completion = retiring.then(settled);
      expect((await media.fetch(new Request('http://voice/client/events'))).status).toBe(503);
      // Cleanup remains reachable, but does not bypass client authentication.
      for (const path of ['/client/device-released', '/client/realtime/state']) {
        const request = new Request('http://voice' + path, { method: 'POST' });
        expect((await media.fetch(request)).status).toBe(426);
      }
      expect((await control.fetch(status)).status).toBe(503);
      const release = (override = {}, source = registration) =>
        media.fetch(
          post('/client/device-released', {
            clientId,
            connectionId,
            acquisitionToken,
            retirementGeneration,
            hardwareReleased: true,
            ...override,
          }),
          undefined,
          { resolveMediaRegistration: () => source },
        );
      expect((await release({ acquisitionToken: 'wrong' })).status).toBe(409);
      expect((await release({}, { ...registration, verifiedPrincipal: 'other' })).status).toBe(409);
      expect((await release({}, { ...registration, registrationGeneration: 2 })).status).toBe(409);
      expect((await release({ retirementGeneration: retirementGeneration + 1 })).status).toBe(409);
      expect((await release({ acquisitionToken: handshake.acquisitionToken })).status).toBe(409);
      expect(settled).not.toHaveBeenCalled();
      expect(store.status('test')[0]?.obligations).toContain('device');
      expect((await release()).status).toBe(204);
      await completion;
      expect(media.retire!(retirement)).toBe(retiring);
      expect(recover.mock.calls.filter(([proof]) => proof.obligation === 'sessionRevocation')).toHaveLength(1);
      expect((await release()).status).toBe(409);
      expect(store.status('test')).toEqual([{ ...key, obligations: ['desktop'] }]);
      expect(await store.recover({ ...key, obligation: 'desktop', provenance: registration })).toBe(true);
      expect(desktop.stopGrant).toHaveBeenCalledExactlyOnceWith(desktopTarget);
      expect(desktop.verifyRevoked).toHaveBeenCalledExactlyOnceWith(desktopTarget);
      expect(store.status('test')).toEqual([]);
    } finally {
      try {
        // Let the Node worker finish aborting its capture before closing the media transport.
        await Effect.runPromise(Scope.close(scope, Exit.void));
      } finally {
        closeHandlers?.();
        await rm(homeDirectory, { recursive: true, force: true });
      }
    }
  });
});
