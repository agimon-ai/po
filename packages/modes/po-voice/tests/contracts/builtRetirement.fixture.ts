import { fileURLToPath } from 'node:url';

import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { PoPeerAgentRegistry } from '@agimon-ai/po-core/packageApi';
import type { PoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import {
  createPoServerHost,
  loadServerPackages,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Context, Effect, Layer } from 'effect';
import { vi } from 'vitest';

export const voice = '@agimon-ai/po-voice';
const url = new URL('../../dist/extensions/server.mjs', import.meta.url);
const pin = { module: fileURLToPath(url), url: url.href };
export const selection = { preset: 'coding', activeLayers: ['tools'] };

export async function candidate(
  revision: string,
  options: { blind?: boolean; mount?: () => void; startup?: Promise<void>; stop?: () => Promise<void> } = {},
) {
  const built: PoEffectServerPlugin = (await import(url.href)).default;
  const session = built.session!;
  const root = session.roots[0]!;
  // Keep the executable layer and routed contributions. Only add lifecycle probes.
  const layer = Layer.tap(root.layer as Layer.Layer<unknown, unknown, unknown>, () =>
    Effect.gen(function* () {
      const stop = options.stop;
      if (stop) yield* Effect.addFinalizer(() => Effect.promise(stop));
      options.mount?.();
      const startup = options.startup;
      if (startup) yield* Effect.promise(() => startup);
    }),
  );
  const plugin = {
    ...built,
    session: {
      ...session,
      roots: [{ ...root, layer, ...(options.blind ? { enforcesMediaReleaseObligations: false } : {}) }],
    },
  };
  const loaded = await loadServerPackages('session', {
    ...selection,
    entries: [
      {
        ...pin,
        packageName: voice,
        entry: './server.ts',
        scopes: ['host', 'workspace', 'session'],
        owners: [{ preset: 'coding', layer: 'tools' }],
        required: false,
        contentRevision: '.po-snapshots/' + revision,
      },
    ],
    importer: async () => ({ default: plugin }),
    trustedParticipantSources: new Map([[voice, pin]]),
  });
  return loaded.packages[0]!;
}

export async function served(
  sessionId = 'one',
  mediaReleaseOwner = {},
  computerUse?: Parameters<PoServerScope['serve']>[0]['computerUse'],
) {
  const directEvents = { publish: vi.fn(), subscribe: () => () => undefined, close() {} };
  // Match the CLI host's single registration and identity-checked withdrawal.
  const peers = new Map<string, NonNullable<ReturnType<PoPeerAgentRegistry['get']>>>();
  const duplicate: (id: string) => void = vi.fn();
  const peerAgents: PoPeerAgentRegistry = {
    get: (id) => peers.get(id),
    register(id, agent, hubToken) {
      if (peers.has(id)) {
        duplicate(id);
        throw new Error('Voice peer agent is already registered.');
      }
      const entry = { fetch: (request: Request) => agent.fetch(request), hubToken };
      peers.set(id, entry);
      return () => {
        if (peers.get(id) === entry) peers.delete(id);
      };
    },
  };
  const context = {
    hubToken: 'fixture',
    peerAgents,
    scope: 'session',
    internalToken: 'secret',
    sessionId,
    cwd: '/repo',
    repoRoot: '/repo',
    homeDirectory: '/home',
    environment: {},
    directEvents,
    onNotice: vi.fn(),
  };
  const host = createPoServerHost({
    scope: 'session',
    context: context as never,
    mountChannel: () => ({ mounted: true, dispose() {} }),
    pluginRegistry: { register: () => () => undefined } as never,
  });
  const scope = await PoServerScope.open('session');
  const nodeContext = await Effect.runPromise(Effect.scoped(Layer.build(createNodePlatformBaseLayer())));
  const workerThreads = Context.getUnsafe(nodeContext as Context.Context<never>, PO_WORKER_THREADS_CONTRACT);
  await scope.serve({
    host,
    mediaReleaseOwner,
    computerUse,
    platform: { ...createNodePlatform(), workerThreads },
  });
  const register = () => ({ mounted: true, dispose() {} });
  const activities = new Map<string, () => void>();
  const agent = {
    context: { ...context, client: { setStatus() {}, notify() {} }, selection: { state: {} } },
    forOwner() {
      return this;
    },
    assertActive() {},
    registerResource: register,
    registerActivity: ({ name, start }: { name: string; start: () => () => void }) => {
      const dispose = start();
      activities.set(name, dispose);
      return { dispose };
    },
    registerHook: register,
    registerTool: register,
    registerCommand: register,
  };
  const detach = await scope.bind(PoHeadlessHost, agent as never);
  await scope.bind(PO_CONFIG_CONTRACT, {
    getSnapshot: () => ({ settings: { voice: { adapters: {}, recorder: { device: 'browser' } } } }),
  } as never);
  const store = scope.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT)!;
  const target = () => ({ sessionId, retirementGeneration: store.begin({ sessionId }), obligation: 'device' as const });
  return {
    scope,
    activities,
    peerAgents,
    duplicate,
    store,
    async rebind() {
      await detach();
      await scope.bind(PoHeadlessHost, { ...agent } as never);
    },
    block() {
      const key = target();
      store.require(key);
      return key;
    },
    async dispose() {
      await scope.dispose();
      host.dispose();
    },
  };
}

export function browserMedia(scope: PoServerScope) {
  const registration = {
    registrationId: crypto.randomUUID(),
    registrationGeneration: 1,
    logicalDeviceId: 'device',
    instanceId: 'browser',
    originHostId: 'host',
    verifiedPrincipal: 'owner',
    hubConnectionId: 'hub',
    mediaConnectionId: 'connection',
  };
  return (path: string, body?: object) =>
    scope.apiHandler('voice-media')!.fetch(
      new Request('http://voice/client/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          'content-type': 'application/json',
          [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
            version: 1,
            deviceId: 'device',
            instanceId: 'browser',
            clientKind: 'web',
            deviceName: 'device',
            nameUpdatedAt: 0,
          }),
        },
        body: JSON.stringify(body),
      }),
      undefined,
      { resolveMediaRegistration: () => registration },
    );
}

export async function connect(scope: PoServerScope, client = browserMedia(scope)) {
  return client('connect', {
    clientId: 'browser',
    connectionId: 'connection',
    version: 7,
    clientKind: 'browser',
    controlLocation: 'remote',
    capabilities: {
      capture: true,
      playback: true,
      captureActivity: false,
      autonomousOrchestration: true,
      terminalDeviceRelease: true,
      realtime: false,
    },
  });
}

export function capture(scope: PoServerScope) {
  return scope.apiHandler('voice-media')!.fetch(
    new Request('http://voice/host/capture/start', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ captureId: 'test' }),
    }),
  );
}
