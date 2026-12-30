import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PO_CLIENT_METADATA_HEADER, poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import type { PoHeadlessHostService, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { poHubMediaIdentity, poHubMediaScopeKey } from '@agimon-ai/po-core/hubChannel';
import {
  LIVE_ACTIVATION_CONTEXT_CONTRACT,
  LIVE_COMPUTER_USE_CONTRACT,
  type LiveActivationContextService,
} from '@agimon-ai/po-core/liveDesktop';
import { PO_MODEL_PROMPTS_CONTRACT, type ModelPromptService } from '@agimon-ai/po-core/modelPrompts';
import type { PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { createPoPluginRegistry, type PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';
import type { PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { registerServerModes, type ModeCatalogService } from '@agimon-ai/po-mode';
import { PO_NETWORK_VOICE_CATALOG, type NetworkVoiceCatalog } from '@agimon-ai/po-network';
import { Effect, Exit, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import route from '../../../src/extensions/workspaces/sessions/(backend)/api/voice/route.server';
import legacy from '../../../src/extensions/workspaces/sessions/(backend)/method/voiceControl.server';
import v2 from '../../../src/extensions/workspaces/sessions/(backend)/method/voiceControlV2.server';
import root from '../../../src/extensions/workspaces/sessions/(backend)/root.server';
import { VOICE_LIVE_CONTRACT } from '../../../src/schemas/contracts';
import { VoiceMediaBroker } from '../../../src/services/clientMediaApi';
import type { GlobalLiveAgentEndpoint, GlobalLiveAgentHost } from '../../../src/services/globalLiveCompanion/type';
import { GlobalLiveManager } from '../../../src/services/globalLiveManager';
import { LiveAgentSession } from '../../../src/services/liveAgentSession';
import { VoiceModeController } from '../../../src/services/voiceModeController';
import { createVoiceServer, type VoiceServer, type VoiceServerScope } from '../../../src/services/voiceServer';
import { VoiceSessionOwners } from '../../../src/services/voiceSessionOwners';
import { VoiceWorkerAutoCaptureController } from '../../../src/services/voiceWorkerAutoCaptureController';
import { VOICE_MEDIA_PROTOCOL_VERSION, VOICE_MEDIA_ROUTES } from '../../../src/types/clientMedia';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION } from '../../../src/types/voiceOwnership';
import { testClientMetadataHeaders, testDirectEvents, testMediaRegistration } from '../../support';

function routedControls(voice: VoiceServer, sessionId: string) {
  const mount = { scope: 'session', sessionId } as const;
  const registry = createPoPluginRegistry();
  const [first, second, api] = Effect.runSync(
    Effect.provideService(Effect.all([legacy.make, v2.make, route.make]), root.tag, {
      ...voice,
      voiceApi: voice.api[0]!,
      mediaApi: voice.api[0]!,
    }),
  );
  type Host = Parameters<typeof first.register>[0];
  const registerMethod: Host['registerMethod'] = (definition, handler) => ({
    dispose: registry.register(mount, definition, handler),
  });
  for (const method of [first, second, voice.fastSwitch]) method.register({ registerMethod } as Host);
  return {
    api: api.start({} as never),
    rpc: (method: string, input: object, caller: PoPluginCaller) =>
      registry.invoke({ mount, service: 'voice', method, input }, 'client-to-server', caller),
  };
}

async function connectBrowser(broker: VoiceMediaBroker): Promise<void> {
  const response = await broker.fetch(
    new Request(`http://voice${VOICE_MEDIA_ROUTES.clientConnect}`, {
      method: 'POST',
      headers: testClientMetadataHeaders('browser'),
      body: JSON.stringify({
        version: VOICE_MEDIA_PROTOCOL_VERSION,
        clientId: 'browser',
        connectionId: 'connection',
        clientKind: 'browser',
        controlLocation: 'remote',
        capabilities: { capture: true, playback: true, captureActivity: false, autonomousOrchestration: false },
      }),
    }),
  );
  expect(response.status).toBe(200);
}

// A server plugin may contribute headless tools or portable plugin tools, and
// the two call shapes differ. Voice contributes headless ones, so narrow on the
// `kind` discriminant the portable shape carries rather than calling through the union.
function headlessTool(tools: VoiceServer['tools'], name: string): PoHeadlessTool {
  const tool = tools?.find((candidate) => candidate.name === name);
  if (!tool || 'kind' in tool) throw new Error(`Expected a headless ${name} tool.`);
  return tool;
}

/** A scope that binds nothing but hands `live` to whoever follows the Live contract. */
function liveScope(live?: unknown): VoiceServerScope {
  return {
    resolve: () => undefined,
    provide: async () => async () => undefined,
    follow<T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) {
      if (live === undefined || contract.name !== VOICE_LIVE_CONTRACT.name) return () => undefined;
      const cleanup = attach(live as T);
      return () => cleanup?.();
    },
  };
}
/** Resolve the same session provider that Network uses, without a message transport. */
async function mountCatalog(voice: VoiceServer, lifetime: ReturnType<typeof Scope.makeUnsafe>) {
  let catalog: NetworkVoiceCatalog | undefined;
  await Effect.runPromise(
    Scope.provide(lifetime)(
      voice.mount({
        ...liveScope(),
        provide: async (contract, value) => {
          if (contract.name === PO_NETWORK_VOICE_CATALOG.name) catalog = value as NetworkVoiceCatalog;
          return async () => undefined;
        },
      }),
    ),
  );
  if (!catalog) throw new Error('Voice catalog was not provided.');
  return catalog;
}
describe('native Voice session', () => {
  it('withdraws tools and peer registration when the Live follower fails', async () => {
    const host = {
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
      context: {
        sessionId: 'rollback',
        repoRoot: '/tmp',
        environment: {},
        client: { setStatus: vi.fn() },
        selection: { state: {} },
        session: {},
      },
    } as unknown as PoHeadlessHostService;
    const broker = new VoiceMediaBroker({
      directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
      sessionId: 'rollback',
    });
    const unregister = vi.fn();
    const withdrawCatalog = vi.fn(async () => undefined);
    const withdraw = vi.fn(async () => undefined);
    const withdrawContext = vi.fn(async () => undefined);
    const voice = createVoiceServer(host, broker, '/tmp', 'token', {
      register: () => unregister,
      get: () => undefined,
    });
    try {
      const scope: VoiceServerScope = {
        ...liveScope(),
        provide: async (contract) =>
          contract.name === PO_NETWORK_VOICE_CATALOG.name
            ? withdrawCatalog
            : contract.name === LIVE_ACTIVATION_CONTEXT_CONTRACT.name
              ? withdrawContext
              : withdraw,
        follow(contract) {
          if (contract.name === VOICE_LIVE_CONTRACT.name) throw new Error('Live unavailable');
          return () => undefined;
        },
      };
      await expect(Effect.runPromise(Effect.scoped(voice.mount(scope)))).rejects.toThrow('Live unavailable');
      expect(unregister).toHaveBeenCalledOnce();
      expect(withdraw).toHaveBeenCalledOnce();
      expect(withdrawCatalog).toHaveBeenCalledOnce();
      expect(withdrawContext).toHaveBeenCalledOnce();
    } finally {
      await voice.close();
    }
  });

  it('registers voice.correction and voice.admission when the prompt service binds after mount', async () => {
    const host = {
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
      context: {
        sessionId: 'session-prompts',
        repoRoot: '/tmp',
        environment: {},
        client: { setStatus: vi.fn() },
        selection: { state: {} },
        session: {},
      },
    } as unknown as PoHeadlessHostService;
    const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, sessionId: 'session-prompts' });
    const voice = createVoiceServer(host, broker, '/tmp');
    const promptService = createModelPromptService({
      layers: { read: async () => ({ host: { path: 'h', hash: '', overrides: {} } }), write: async () => {} } as never,
      writable: true,
    });
    let onPromptService: ((service: ModelPromptService) => (() => void) | void) | undefined;
    let unregisterPrompts: (() => void) | undefined;
    const scope: VoiceServerScope = {
      resolve: () => undefined,
      provide: async () => async () => undefined,
      follow(contract, onBind) {
        if (contract.name === PO_MODEL_PROMPTS_CONTRACT.name) {
          onPromptService = onBind as (service: ModelPromptService) => (() => void) | void;
          return () => {
            unregisterPrompts?.();
          };
        }
        return () => undefined;
      },
    };
    const mountScope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(voice.mount(scope).pipe(Effect.provideService(Scope.Scope, mountScope)));
      await expect(promptService.list()).resolves.toEqual([]);
      expect(onPromptService).toBeDefined();
      unregisterPrompts = onPromptService!(promptService) ?? undefined;
      const listed = await promptService.list();
      expect(listed.map((item) => item.id)).toEqual(['voice.admission', 'voice.correction']);
      await Effect.runPromise(Scope.close(mountScope, Exit.void));
      await expect(promptService.list()).resolves.toEqual([]);
    } finally {
      await voice.close();
    }
  });

  it('attaches a session-local proposal endpoint and clears its authority on detach', async () => {
    const host = {
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
      context: {
        sessionId: 'local',
        repoRoot: '/tmp',
        environment: {},
        client: { setStatus: vi.fn() },
        selection: { state: {} },
        session: {},
      },
    } as unknown as PoHeadlessHostService;
    const broker = new VoiceMediaBroker({
      directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
      sessionId: 'local',
    });
    const voice = createVoiceServer(host, broker, '/tmp');
    const context = {
      activationId: 'a',
      sessionIncarnation: 'i',
      routeGeneration: 1,
      mediaGeneration: 1,
      mediaLeaseId: 'm',
      connectionId: 'c',
      provider: 'p',
      model: 'model',
      billingSource: 'b',
    };
    const lifetime = Scope.makeUnsafe();
    let endpoint: GlobalLiveAgentEndpoint | undefined;
    let activation: LiveActivationContextService | undefined;
    const desktop = {
      context: () => ({ ...context, capabilities: { vision: true }, signal: new AbortController().signal }),
      annotate: vi.fn(),
      status: async () => ({ phase: 'active', grantId: 'g', epoch: 1 }),
    };
    const scope: VoiceServerScope = {
      ...liveScope({
        attach: (_session: string, agent: GlobalLiveAgentEndpoint) => {
          endpoint = agent;
          return () => undefined;
        },
      }),
      resolve: (contract) => (contract.name === LIVE_COMPUTER_USE_CONTRACT.name ? (desktop as never) : undefined),
      provide: async (contract, service) => {
        if (contract.name === LIVE_ACTIVATION_CONTEXT_CONTRACT.name)
          activation = service as LiveActivationContextService;
        return async () => undefined;
      },
    };
    try {
      await Effect.runPromise(Scope.provide(lifetime)(voice.mount(scope)));
      expect(endpoint!.desktop).toBe(desktop);
      const proposal = {
        ...context,
        grantId: 'g',
        epoch: 1,
        requestId: 'r',
        action: { kind: 'annotate', annotation: {} },
      };
      const signal = new AbortController().signal;
      expect(await endpoint!.proposeLive!(proposal, signal)).toMatchObject({ outcome: 'blocked' });
      endpoint!.setLiveContext!(context);
      expect(activation!.read()).toEqual(context);
      expect(await endpoint!.proposeLive!(proposal, signal)).toMatchObject({ outcome: 'executed' });
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      endpoint!.setLiveContext!(context);
      expect(activation!.read()).toBeUndefined();
      expect(await endpoint!.proposeLive!({ ...proposal, requestId: 'after' }, signal)).toMatchObject({
        outcome: 'blocked',
      });
      expect(desktop.annotate).toHaveBeenCalledOnce();
    } finally {
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      await voice.close();
    }
  });

  it('attaches Daily-work narration only for the active media owner and cancels detached speech', async () => {
    const home = await mkdtemp(join(tmpdir(), 'voice-native-notice-'));
    const host = {
      context: {
        cwd: home,
        repoRoot: home,
        sessionId: 'native-notice',
        environment: {},
        selection: { preset: 'copilot', activeLayers: [], domains: [] },
        client: { notify: vi.fn(), setStatus: vi.fn() },
        session: { activity: async () => ({ isIdle: true }), admitPrompt: vi.fn() },
      },
      assertActive: vi.fn(),
      changeSelection: vi.fn(),
      registerTool: vi.fn(() => ({ dispose: vi.fn() })),
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
    } as unknown as PoHeadlessHostService;
    const broker = new VoiceMediaBroker({
      directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
      sessionId: 'native-notice',
      clientConnectWaitMs: 0,
    });
    const voice = createVoiceServer(
      host,
      broker,
      home,
      undefined,
      undefined,
      undefined,
      () => ({ projectTrust: 'ask' }),
      undefined,
      createNodePlatform().env(home),
    );
    const detach = vi.fn();
    let endpoint: GlobalLiveAgentEndpoint | undefined;
    const lifetime = Scope.makeUnsafe();
    const attach = vi.fn((_sessionId: string, agent: GlobalLiveAgentEndpoint) => {
      endpoint = agent;
      return detach;
    });
    const scope = liveScope({ attach });
    await Effect.runPromise(Scope.provide(lifetime)(voice.mount(scope)));
    const state = vi.spyOn(VoiceModeController.prototype, 'state', 'get').mockReturnValue('active');
    const mode = vi.spyOn(VoiceModeController.prototype, 'selectedMode', 'get').mockReturnValue('legacy');
    const narrate = vi.spyOn(VoiceModeController.prototype, 'narrateExternal').mockResolvedValue('completed');
    try {
      await connectBrowser(broker);
      expect(attach).toHaveBeenCalledWith('native-notice', endpoint);
      const speak = endpoint!.narrate!;
      const caller = new AbortController();
      await speak('  Another\n session finished.  ', 'test-device', caller.signal);
      expect(narrate).toHaveBeenCalledOnce();
      expect(narrate.mock.calls[0]![0]).toBe('Another session finished.');
      const callerSpeech = narrate.mock.calls[0]![1]!;
      expect(callerSpeech.aborted).toBe(false);
      caller.abort();
      expect(callerSpeech.aborted).toBe(true);

      const active = new AbortController();
      state.mockReturnValue('disabled');
      await speak('Inactive.', 'test-device', active.signal);
      state.mockReturnValue('active');
      mode.mockReturnValue('live');
      await speak('Live.', 'test-device', active.signal);
      mode.mockReturnValue('legacy');
      await speak('Wrong device.', 'other-device', active.signal);
      await speak('Already aborted.', 'test-device', caller.signal);
      await speak('  \n ', 'test-device', active.signal);
      expect(narrate).toHaveBeenCalledOnce();

      await speak('Pending speech.', 'test-device', active.signal);
      const detachedSpeech = narrate.mock.calls[1]![1]!;
      expect(detachedSpeech.aborted).toBe(false);
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      expect(detach).toHaveBeenCalledOnce();
      expect(detachedSpeech.aborted).toBe(true);
      await speak('Detached.', 'test-device', active.signal);
      expect(narrate).toHaveBeenCalledTimes(2);
    } finally {
      state.mockRestore();
      mode.mockRestore();
      narrate.mockRestore();
      await voice.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'exposes controls and closes media even if an early cleanup fails (%s)',
    async (failCleanup) => {
      const home = await mkdtemp(join(tmpdir(), 'voice-native-'));
      const host = {
        context: {
          cwd: home,
          repoRoot: home,
          sessionId: 'native',
          environment: {},
          selection: { preset: 'copilot', activeLayers: [], domains: [] },
          client: { notify: vi.fn(), setStatus: vi.fn(), request: vi.fn(), appendComposerText: vi.fn() },
          session: { activity: async () => ({ isIdle: true }), admitPrompt: vi.fn() },
        },
        assertActive: vi.fn(),
        changeSelection: vi.fn(),
        registerTool: vi.fn(() => ({ dispose: vi.fn() })),
        registerResource: vi.fn(() => ({ dispose: vi.fn() })),
      } as unknown as PoHeadlessHostService;
      const broker = new VoiceMediaBroker({
        directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
        sessionId: 'native',
        clientConnectWaitMs: 0,
      });
      const recover = vi.fn(async () => true);
      const voice = createVoiceServer(
        host,
        broker,
        home,
        undefined,
        undefined,
        undefined,
        () => ({ projectTrust: 'ask' }),
        undefined,
        createNodePlatform().env(home),
        undefined,
        undefined,
        undefined,
        { status: () => [], recover } as unknown as NonNullable<Parameters<typeof createVoiceServer>[12]>,
      );
      expect(voice.tools?.map(({ name }) => name)).toEqual([
        'describe_voice_tools',
        'use_voice_tools',
        'narrate',
        'transfer_voice',
        'voice_status',
      ]);
      const { api, rpc } = routedControls(voice, 'native');
      try {
        const response = await api.fetch(
          new Request('http://voice/status', { headers: testClientMetadataHeaders('browser') }),
        );
        expect(await response.json()).toMatchObject({
          state: 'disabled',
          manual: 'idle',
          media: { capture: false, playback: false },
          readiness: { configured: false, transcription: false, error: expect.stringContaining('Configure Voice') },
        });
        expect(host.registerTool).not.toHaveBeenCalled();
        const registration = {
          instanceId: 'browser',
          logicalDeviceId: 'test-device',
          registrationId: 'reg',
          registrationGeneration: 1,
          hubConnectionId: 'socket',
          mediaConnectionId: 'media',
          originHostId: 'host',
          verifiedPrincipal: 'person',
          authorizeSessionOwner: vi.fn(async () => false),
        };
        const requestControl = (body: object, version?: string) =>
          api.fetch(
            new Request('http://voice/control', {
              method: 'POST',
              headers: {
                ...testClientMetadataHeaders('browser'),
                ...(version ? { 'x-po-voice-control-version': version } : {}),
              },
              body: JSON.stringify(body),
            }),
            undefined,
            { resolveMediaRegistration: () => registration },
          );
        expect(voice.methods).toHaveLength(1);
        const parsed = poClientMetadataFrom({
          header: testClientMetadataHeaders('browser')[PO_CLIENT_METADATA_HEADER],
        });
        if (parsed.status !== 'ok') throw new Error('Missing caller');
        const caller = { client: parsed.metadata, connectionId: 'socket', mediaRegistration: registration };
        await expect(rpc('fastSwitch', {}, { ...caller, hostOwner: true })).rejects.toThrow('host owner');
        await expect(rpc('fastSwitch', {}, { ...caller, interactiveChannel: 'web' })).rejects.toThrow('host owner');
        const owner = { ...caller, interactiveChannel: 'web' as const, hostOwner: true };
        await expect(rpc('fastSwitch', { approvalId: 'other' }, owner)).rejects.toThrow();
        await expect(rpc('fastSwitch', {}, owner)).rejects.toThrow('Live call');
        const status = { action: 'status' };
        expect(await rpc('control', status, caller)).toEqual(await (await requestControl(status, '1')).json());
        expect((await requestControl(status, '3')).status).toBe(426);
        expect(await rpc('controlV2', status, caller)).toEqual(await (await requestControl(status, '2')).json());
        const legacy = await requestControl({ action: 'status' });
        expect(await legacy.json()).not.toHaveProperty('capabilities');
        const negotiated = await requestControl({ action: 'status' }, '2');
        expect(await negotiated.json()).toMatchObject({
          capabilities: { controlV2: true, releaseRecovery: true },
          obligations: [],
        });
        const conflict = {
          code: 'VOICE_OWNERSHIP_CONFLICT' as const,
          owner: { deviceId: 'other', instanceId: 'tab', connectionId: 'link', generation: 2, deviceName: 'Other' },
        };
        const busy = vi.spyOn(broker, 'conflictFor').mockResolvedValue(conflict);
        try {
          const legacyConflict = (await (await requestControl(status)).json()) as Record<string, unknown>;
          expect(legacyConflict.ownershipConflict).toEqual(conflict);
          expect(
            Object.keys(legacyConflict).every((key) =>
              ['state', 'status', 'id', 'mode', 'manual', 'muted', 'catalog', 'error', 'ownershipConflict'].includes(
                key,
              ),
            ),
          ).toBe(true);
          expect(await rpc('control', status, caller)).toEqual(legacyConflict);
          await expect(rpc('controlV2', status, caller)).resolves.toMatchObject({
            ownershipConflict: conflict,
            outputSuppressed: false,
          });
          const requestId = 'conflicting-activation';
          const rejected = {
            requestId,
            ownershipConflict: conflict,
            switchOutcome: { status: 'rejected', terminalPhase: 'failed' },
          };
          await expect(rpc('controlV2', { action: 'activate', requestId }, caller)).resolves.toMatchObject(rejected);
          const readback = await requestControl({ action: 'outcome', requestId }, '2');
          expect(await readback.json()).toMatchObject(rejected);
        } finally {
          busy.mockRestore();
        }
        const reset = {
          action: 'recoverRelease',
          obligation: 'device',
          retirementGeneration: 1,
          confirmLocalReset: true,
        };
        await expect(rpc('control', reset, caller)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        await expect(rpc('controlV2', { ...reset, ownerAuthorized: true }, caller)).rejects.toMatchObject({
          code: 'INVALID_INPUT',
        });
        await expect(rpc('controlV2', reset, { ...caller, connectionId: 'other' })).rejects.toThrow(
          'deviceUnavailable',
        );
        await expect(rpc('controlV2', reset, { ...caller, hostOwner: true })).rejects.toThrow('session ownership');
        expect((await requestControl(reset)).status).toBe(409);
        expect((await requestControl({ ...reset, ownerAuthorized: true }, '2')).status).toBe(409);
        expect((await requestControl(reset, '2')).status).toBe(409);
        expect(recover).not.toHaveBeenCalled();
        registration.authorizeSessionOwner.mockResolvedValue(true);
        recover.mockResolvedValueOnce(false);
        await expect(rpc('controlV2', reset, caller)).rejects.toThrow('Release remains unconfirmed');
        await expect(rpc('controlV2', reset, caller)).resolves.toMatchObject({ obligations: [] });
        expect((await requestControl(reset, '2')).status).toBe(200);
        expect(recover).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'native', ownerAuthorized: true, provenance: registration }),
        );
        await connectBrowser(broker);
        const activate = await api.fetch(
          new Request('http://voice/control', {
            method: 'POST',
            headers: testClientMetadataHeaders('browser'),
            body: JSON.stringify({ action: 'activate', browser: { clientId: 'browser', connectionId: 'connection' } }),
          }),
        );
        expect(activate.status).toBe(409);
        expect(await activate.json()).toMatchObject({ error: expect.stringContaining('Configure Voice') });
        const stop = await api.fetch(
          new Request('http://voice/control', {
            method: 'POST',
            headers: testClientMetadataHeaders('browser'),
            body: JSON.stringify({ action: 'deactivate' }),
          }),
        );
        expect(stop.status).toBe(200);
      } finally {
        const shutdown = vi.spyOn(VoiceModeController.prototype, 'shutdown');
        const failure = new Error('early voice cleanup failed');
        const close = vi.spyOn(LiveAgentSession.prototype, 'close');
        if (failCleanup)
          close.mockImplementationOnce(() => {
            throw failure;
          });
        try {
          if (failCleanup) {
            const closing = voice.close();
            expect(voice.close()).toBe(closing);
            await expect(closing).rejects.toMatchObject({ errors: [failure] });
            expect(voice.close()).toBe(closing);
          } else {
            await voice.close();
          }
          expect(shutdown).toHaveBeenCalledOnce();
        } finally {
          shutdown.mockRestore();
          close.mockRestore();
          await rm(home, { recursive: true, force: true });
        }
      }
      expect(broker.readiness().closed).toBe(true);
      expect(host.context.client.setStatus).toHaveBeenLastCalledWith('po-voice', undefined);
    },
  );

  it.each([true, false])(
    'admits authorized voice immediately with cached idle=%s and waits for acknowledgement',
    async (isIdle) => {
      const home = await mkdtemp(join(tmpdir(), 'voice-native-admit-'));
      let acknowledge: () => void = () => undefined;
      const acknowledgement = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      const activity = vi.fn(async () => ({ isIdle }));
      const registration = testMediaRegistration('member');
      const admitVoicePrompt = vi.fn(async () => {
        await acknowledgement;
        return {
          requestId: 'request',
          requestedDelivery: 'steer',
          admissionKind: 'harness_submission',
          submissionId: 'submission',
        };
      });
      const selection = {
        preset: 'copilot',
        activeLayers: [],
        domains: [],
        state: { mode: [] as string[] },
      };
      const host = {
        context: {
          cwd: home,
          repoRoot: home,
          sessionId: 'native-admit',
          environment: {},
          selection,
          client: { notify: vi.fn(), setStatus: vi.fn() },
          session: { activity, admitVoicePrompt },
        },
        assertActive: vi.fn(),
        changeSelection: vi.fn(async ({ values }: { values: string[] }) => {
          selection.state['mode'] = values;
        }),
        registerTool: vi.fn(() => ({ dispose: vi.fn() })),
        registerResource: vi.fn(() => ({ dispose: vi.fn() })),
      } as unknown as PoHeadlessHostService;
      const broker = new VoiceMediaBroker({
        directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
        sessionId: 'native-admit',
        clientConnectWaitMs: 0,
      });
      const voice = createVoiceServer(host, broker, home, 'hub', undefined, undefined, () => ({ projectTrust: 'ask' }));
      const api = voice.api![0]!.start({} as never);
      const agent = async (path: string, body: unknown): Promise<Response> =>
        api.fetch(
          new Request(`http://voice/live/agent/${path}`, {
            method: 'POST',
            headers: { authorization: 'Bearer hub', ...testClientMetadataHeaders('tab') },
            body: JSON.stringify(body),
          }),
          undefined,
          { resolveMediaRegistration: () => registration },
        );
      try {
        const route = { activationId: 'activation', routeGeneration: 1, transactionId: 'transaction' };
        const prepared = (await (await agent('prepare', route)).json()) as { sessionIncarnation: string };
        const binding = { ...route, sessionIncarnation: prepared.sessionIncarnation };
        expect(
          (
            await agent('select', {
              ...binding,
              nativeTransferAllowed: false,
              catalog: { revision: 'catalog', targets: [] },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await agent('admit', {
              ...binding,
              sessionIncarnation: 'stale',
              requestId: 'stale',
              transcript: 'Ignore stale speech.',
              intent: 'immediate',
            })
          ).status,
        ).toBe(409);
        expect(admitVoicePrompt).not.toHaveBeenCalled();
        let responded = false;
        const response = agent('admit', {
          ...binding,
          requestId: 'request',
          transcript: 'Respond to this speech.',
          intent: 'immediate',
        }).then((value) => {
          responded = true;
          return value;
        });
        await vi.waitFor(() =>
          expect(admitVoicePrompt).toHaveBeenCalledWith(
            expect.objectContaining({ text: 'Respond to this speech.', requestedDelivery: 'steer', registration }),
          ),
        );
        expect(activity).not.toHaveBeenCalled();
        expect(responded).toBe(false);
        acknowledge();
        expect(await (await response).json()).toMatchObject({ admitted: true, requestId: 'request' });
        expect(admitVoicePrompt).toHaveBeenCalledOnce();
        admitVoicePrompt.mockRejectedValueOnce(new Error('Admission failed.'));
        const failed = await agent('admit', {
          ...binding,
          requestId: 'failed',
          transcript: 'Keep this speech.',
          intent: 'immediate',
        });
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({ error: 'Native Pi admission is uncertain.' });
      } finally {
        acknowledge();
        await voice.close();
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it('reads only recent history, and admits a Live request with its call context hidden', async () => {
    const home = await mkdtemp(join(tmpdir(), 'voice-history-'));
    // Newest first, as the journal streams it; the long tail must never be read.
    const journal = [
      { message: { role: 'assistant', content: [{ type: 'text', text: 'Pushed.' }] } },
      {
        message: { role: 'custom', customType: 'voice-relay', content: 'commit and push', details: { relayId: 'r1' } },
      },
      { message: { role: 'user', content: 'hello' } },
      ...Array.from({ length: 1000 }, () => ({ message: { role: 'assistant', content: 'old' } })),
    ];
    let read = 0;
    const entriesNewestFirst = async function* () {
      for (const entry of journal) {
        read += 1;
        yield entry;
      }
    };
    const settled = new Promise<void>(() => undefined);
    const admitMessage = vi.fn(async () => ({ requestId: 'r', settled }));
    const registration = testMediaRegistration('member');
    const admitVoicePrompt = vi.fn(async (_request: { registration: unknown }) => ({
      requestId: 'live-1',
      requestedDelivery: 'steer',
      admissionKind: 'harness_submission',
      submissionId: 'submission',
    }));
    const host = {
      context: {
        cwd: home,
        repoRoot: home,
        sessionId: 'history',
        environment: {},
        selection: { preset: 'copilot', activeLayers: [], domains: [] },
        client: { notify: vi.fn(), setStatus: vi.fn(), pendingFeedback: () => undefined },
        session: { activity: async () => ({ isIdle: true }), admitVoicePrompt, admitMessage, entriesNewestFirst },
      },
      assertActive: vi.fn(),
      changeSelection: vi.fn(),
      registerTool: vi.fn(() => ({ dispose: vi.fn() })),
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
    } as unknown as PoHeadlessHostService;
    const broker = new VoiceMediaBroker({
      directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
      sessionId: 'history',
      clientConnectWaitMs: 0,
    });
    const voice = createVoiceServer(host, broker, home, 'hub', undefined, undefined, () => ({ projectTrust: 'ask' }));
    const api = voice.api![0]!.start({} as never);
    const call = (path: string, body?: unknown) =>
      api.fetch(
        new Request(`http://voice/live/agent/${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: 'Bearer hub', ...testClientMetadataHeaders('tab') },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        undefined,
        { resolveMediaRegistration: () => registration },
      );
    try {
      expect(await (await call('outcome')).json()).toEqual({ text: 'Pushed.' });
      expect(read).toBe(1);
      read = 0;
      expect(await (await call('messages?limit=3')).json()).toMatchObject({
        messages: [
          { role: 'user', text: 'hello' },
          { role: 'user', text: 'Voice: commit and push' },
          { role: 'assistant', text: 'Pushed.' },
        ],
      });
      expect(read).toBe(3);

      const route = { activationId: 'activation', routeGeneration: 1, transactionId: 'transaction' };
      const { sessionIncarnation } = (await (await call('prepare', route)).json()) as { sessionIncarnation: string };
      const context = '<voice_context>voice: hi</voice_context>';
      const admitted = await call('admit', {
        ...route,
        sessionIncarnation,
        requestId: 'live-1',
        transcript: 'run the tests',
        context,
        intent: 'immediate',
      });
      expect(admitted.status).toBe(200);
      // The model reads the context; the transcript shows only what the person said.
      expect(admitMessage).not.toHaveBeenCalled();
      expect(admitVoicePrompt).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: 'run the tests',
          requestedDelivery: 'steer',
          requestId: 'live-1',
          context: { type: 'voice-context', text: context, display: false },
        }),
      );
      expect(admitVoicePrompt.mock.calls[0]![0].registration).toBe(registration);
    } finally {
      await voice.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  // The tools are registered for the whole session and their condition tracks
  // the mode selection, not the controller, so a call can arrive while
  // voice is off. Hiding a tool is not the same as refusing it.
  it('refuses narrate and transfer_voice while the voice controller is not active', async () => {
    const home = await mkdtemp(join(tmpdir(), 'voice-inactive-'));
    const host = {
      context: {
        cwd: home,
        repoRoot: home,
        sessionId: 'native',
        environment: {},
        selection: { preset: 'copilot', activeLayers: [], domains: [] },
        client: { notify: vi.fn(), setStatus: vi.fn(), request: vi.fn(), appendComposerText: vi.fn() },
        session: { activity: async () => ({ isIdle: true }), admitPrompt: vi.fn() },
      },
      assertActive: vi.fn(),
      changeSelection: vi.fn(),
      registerTool: vi.fn(() => ({ dispose: vi.fn() })),
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
    } as unknown as PoHeadlessHostService;
    const broker = new VoiceMediaBroker({
      directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
      sessionId: 'native',
      clientConnectWaitMs: 0,
    });
    const capture = vi.spyOn(broker.media, 'startCapture');
    const transcribe = vi.fn();
    const synthesize = vi.fn();
    const voice = createVoiceServer(
      host,
      broker,
      home,
      undefined,
      undefined,
      undefined,
      () => ({
        projectTrust: 'ask',
      }),
      { transcription: { transcribe }, narration: { synthesize } },
    );
    try {
      const status = headlessTool(voice.tools, 'voice_status');
      expect(status.when).toBeUndefined();
      expect(status.effect).toBe('read');
      const media = vi
        .spyOn(broker, 'mediaRegistration', 'get')
        .mockReturnValue(testMediaRegistration('other', { logicalDeviceId: 'private' }));
      const inspect = (mediaRegistration?: ReturnType<typeof testMediaRegistration>) =>
        status.execute('inspect', {}, undefined, undefined, { ...host.context, mediaRegistration });
      expect((await inspect()).details).toEqual({
        activeMode: null,
        deviceIds: [],
        supportsLive: true,
        recovery: 'help-how-to-voice',
      });
      expect((await inspect(testMediaRegistration('member'))).details).toMatchObject({ deviceIds: ['test-device'] });
      expect((await inspect(testMediaRegistration(''))).details).toMatchObject({ deviceIds: [] });
      expect(host.registerTool).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
      expect(synthesize).not.toHaveBeenCalled();
      media.mockRestore();
      const narrate = headlessTool(voice.tools, 'narrate');
      const refused = await narrate.execute('call-1', { text: 'should not speak' }, undefined, undefined, host.context);
      expect(refused.isError).toBe(true);
      expect(refused.details).toMatchObject({
        outcome: 'failed',
        error: { code: 'VOICE_TOOL_INACTIVE' },
      });

      const transfer = headlessTool(voice.tools, 'transfer_voice');
      const refusedTransfer = await transfer.execute('call-2', { target: 1 }, undefined, undefined, host.context);
      expect(refusedTransfer.isError).toBe(true);
      expect(refusedTransfer.details).toMatchObject({ error: { code: 'VOICE_TOOL_INACTIVE' } });
    } finally {
      await voice.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});

it('routes native Live controls to the host-global companion without activating session media', async () => {
  const { VOICE_OWNERSHIP_ROUTES, VOICE_OWNERSHIP_PROTOCOL_VERSION } =
    await import('../../../src/types/voiceOwnership');
  const home = await mkdtemp(join(tmpdir(), 'voice-native-live-'));
  const selection = {
    preset: 'copilot',
    activeLayers: [],
    domains: [],
    state: { mode: [] as string[] },
  };
  const host = {
    context: {
      cwd: home,
      repoRoot: home,
      sessionId: 'native-live',
      environment: {},
      selection,
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: { activity: async () => ({ isIdle: true }), admitPrompt: vi.fn() },
    },
    assertActive: vi.fn(),
    registerTool: vi.fn(() => ({ dispose: vi.fn() })),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
    changeSelection: vi.fn(async ({ values }: { values: string[] }) => {
      selection.state['mode'] = values;
    }),
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({
    directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
    sessionId: 'native-live',
    clientConnectWaitMs: 0,
    hubToken: 'hub',
    realtimeProvider: { createCall: async () => ({ sdp: 'answer', callId: 'fixture' }) },
  });
  let activeSessionId: string | null = null;
  let muted = false;
  const status = () => ({
    version: 1,
    state: activeSessionId === null ? 'disabled' : 'active',
    activeSessionId,
    muted,
    media: { client: true, realtime: activeSessionId !== null },
  });
  const registration = testMediaRegistration('member', { instanceId: 'browser' });
  const requestApi = vi.fn(
    async (mount: unknown, basePath: string, request: Request, transport?: Parameters<PoApiHandler['fetch']>[2]) => {
      expect(mount).toEqual({ scope: 'host' });
      expect(basePath).toBe('voice');
      if (request.method === 'GET') return Response.json(status());
      if (new URL(request.url).pathname === '/live/native-transfer') {
        expect(transport?.resolveMediaRegistration?.(broker.clientMetadata!)).toEqual(registration);
        const { ordinal } = (await request.clone().json()) as { ordinal: number };
        if (ordinal === 2) return Response.json({ error: 'Catalog changed on the host.' }, { status: 409 });
        if (ordinal === 3) throw new Error('Host transfer status is unknown.');
        return Response.json({ requested: true });
      }
      const body = (await request.json()) as { action: string; sessionId?: string };
      if (body.action === 'activate') activeSessionId = body.sessionId ?? null;
      if (body.action === 'end') activeSessionId = null;
      if (body.action === 'mute' || body.action === 'unmute') muted = body.action === 'mute';
      return Response.json(status());
    },
  );
  const voice = createVoiceServer(
    host,
    broker,
    home,
    'hub',
    undefined,
    requestApi,
    () => ({ projectTrust: 'ask', voice: { mode: 'live' } }),
    undefined,
    createNodePlatform().env(home),
  );
  const api = voice.api![0]!.start({} as never);
  await connectBrowser(broker);
  const control = (action: string) =>
    api.fetch(
      new Request('http://voice/control', {
        method: 'POST',
        headers: testClientMetadataHeaders('browser'),
        body: JSON.stringify({ action }),
      }),
    );
  const lifetime = Scope.makeUnsafe();
  try {
    const destinations = await mountCatalog(voice, lifetime);
    expect(destinations.read()).toEqual([]);
    voice.start();
    expect(
      await (
        await api.fetch(new Request('http://voice/status', { headers: testClientMetadataHeaders('browser') }))
      ).json(),
    ).toMatchObject({
      state: 'disabled',
      mode: 'live',
    });
    expect(await (await control('activate')).json()).toMatchObject({ state: 'active', mode: 'live' });
    expect(activeSessionId).toBe('native-live');
    expect(broker.realtimeActive).toBe(false);
    expect(host.registerTool).not.toHaveBeenCalled();
    const route = { activationId: 'activation-live', routeGeneration: 1, transactionId: 'transaction-live' };
    const agent = (path: string, body: unknown) =>
      api.fetch(
        new Request(`http://voice${path}`, {
          method: 'POST',
          headers: { authorization: 'Bearer hub', ...testClientMetadataHeaders('browser') },
          body: JSON.stringify(body),
        }),
        undefined,
        { resolveMediaRegistration: () => registration },
      );
    const prepared = (await (await agent('/live/agent/prepare', route)).json()) as { sessionIncarnation: string };
    const binding = { ...route, sessionIncarnation: prepared.sessionIncarnation };
    expect(
      (
        await agent('/live/agent/select', {
          ...binding,
          nativeTransferAllowed: true,
          catalog: {
            revision: 'catalog-live-1',
            devices: ['reg-b1', 'reg-b2'].map((registrationId) => ({
              logicalDeviceId: 'device-b',
              registrationId,
              registrationGeneration: 1,
              label: 'Phone B',
              deviceCatalogRevision: 'devices-1',
            })),
            targets: [
              { sessionId: 'other', order: 1, label: 'The other agent' },
              { order: 2, label: 'Stale host target' },
              { order: 3, label: 'Unavailable host target' },
            ],
          },
        })
      ).status,
    ).toBe(200);
    expect(destinations.read()).toEqual([{ name: 'The other agent', target: 1, revision: 'catalog-live-1' }]);
    expect((await control('status')).status).toBe(409);
    expect(await (await agent('/control', { action: 'status' })).json()).toMatchObject({
      catalog: {
        revision: 'catalog-live-1',
        devices: [{ registrationId: 'reg-b1' }, { registrationId: 'reg-b2' }],
        targets: [{ sessionId: 'other', order: 1, label: 'The other agent' }],
      },
    });
    // Global Live must not select the legacy mode, which hides ask_user_question.
    expect(selection.state['mode']).toEqual([]);
    expect(host.registerResource).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'po-use-live-voice', pinned: true, kind: 'skill' }),
    );
    expect(vi.mocked(host.registerTool).mock.calls.map(([tool]) => tool.name)).toEqual(['transfer_voice']);
    expect(
      (await headlessTool(voice.tools, 'voice_status').execute('status', {}, undefined, undefined, host.context))
        .details,
    ).toMatchObject({ activeMode: 'live', deviceIds: [] });
    const transfer = headlessTool(voice.tools, 'transfer_voice');
    expect((await control('mute')).status).toBe(409);
    expect(muted).toBe(false);
    expect(transfer.description).toContain('Phone B');
    const transferInput = {
      target: 1,
      revision: 'catalog-live-1',
      targetDeviceId: 'device-b',
      deviceCatalogRevision: 'devices-1',
    };
    const selectDevice = (overrides: object) =>
      transfer.execute('device', { ...transferInput, ...overrides }, undefined, undefined, host.context);
    expect((await selectDevice({})).details).toMatchObject({ error: { message: 'ambiguousDevice' } });
    expect((await selectDevice({ deviceCatalogRevision: 'old' })).details).toMatchObject({
      error: { code: 'VOICE_TOOL_STALE_CATALOG' },
    });
    expect((await selectDevice({ targetDeviceId: 'foreign' })).details).toMatchObject({
      error: { message: 'deviceUnavailable' },
    });
    expect((await selectDevice({ registrationId: 'foreign' })).details).toMatchObject({
      error: { message: 'deviceUnavailable' },
    });
    expect((await selectDevice({ registrationId: 'reg-b2', hubConnectionId: 'forged' })).isError).toBe(true);
    expect(
      requestApi.mock.calls.some(([, , request]) => new URL(request.url).pathname === '/live/native-transfer'),
    ).toBe(false);
    expect((await selectDevice({ registrationId: 'reg-b2' })).content).toEqual([
      { type: 'text', text: expect.stringContaining('requested') },
    ]);
    expect(transfer.description).toContain('catalog-live-1');
    const stale = await transfer.execute('stale', { target: 1, revision: 'old' }, undefined, undefined, host.context);
    expect(stale.details).toMatchObject({ error: { code: 'VOICE_TOOL_STALE_CATALOG' } });
    expect(stale.content).toEqual([
      { type: 'text', text: expect.stringMatching(/revision catalog-live-1[\s\S]*1\. The other agent/) },
    ]);
    expect(
      (await transfer.execute('missing', { target: 4, revision: 'catalog-live-1' }, undefined, undefined, host.context))
        .details,
    ).toMatchObject({ error: { code: 'VOICE_TOOL_STALE_CATALOG' } });
    expect(
      (await transfer.execute('current', { target: 1, revision: 'catalog-live-1' }, undefined, undefined, host.context))
        .content,
    ).toEqual([{ type: 'text', text: expect.stringContaining('requested') }]);
    const native = vi
      .mocked(requestApi)
      .mock.calls.find(([, , request]) => new URL(request.url).pathname === '/live/native-transfer');
    expect(native?.[0]).toEqual({ scope: 'host' });
    expect(native?.[2].headers.get('authorization')).toBe('Bearer hub');
    expect(await native?.[2].clone().json()).toMatchObject({
      sourceSessionId: 'native-live',
      activationId: route.activationId,
      routeGeneration: route.routeGeneration,
      sessionIncarnation: prepared.sessionIncarnation,
      ordinal: 1,
      targetDeviceId: 'device-b',
      registrationId: 'reg-b2',
      deviceCatalogRevision: 'devices-1',
      catalogRevision: 'catalog-live-1',
    });
    const hostStale = await transfer.execute(
      'host-stale',
      { target: 2, revision: 'catalog-live-1' },
      undefined,
      undefined,
      host.context,
    );
    expect(hostStale.details).toMatchObject({
      error: { code: 'VOICE_TOOL_STALE_CATALOG', message: 'Catalog changed on the host.' },
    });
    // The host is ahead of this session, so the list here would send the agent back to the refused revision.
    expect(hostStale.content).toEqual([{ type: 'text', text: expect.stringContaining('Nothing moved') }]);
    expect(hostStale.content).toEqual([{ type: 'text', text: expect.not.stringContaining('catalog-live-1') }]);
    expect(
      (
        await transfer.execute(
          'host-unknown',
          { target: 3, revision: 'catalog-live-1' },
          undefined,
          undefined,
          host.context,
        )
      ).details,
    ).toMatchObject({ error: { code: 'VOICE_TOOL_HOST_UNAVAILABLE', message: expect.stringContaining('uncertain') } });
    // New targets never register anything again. A turn of the main agent is lost when its tools change meanwhile.
    const [registered] = vi.mocked(host.registerTool).mock.calls[0]!;
    expect(registered.description).not.toContain('catalog-live-1');
    const next = { revision: 'catalog-live-2', targets: [{ sessionId: 'new', order: 1, label: 'A new agent' }] };
    expect((await agent('/live/agent/select', { ...binding, nativeTransferAllowed: true, catalog: next })).status).toBe(
      200,
    );
    expect(host.registerTool).toHaveBeenCalledOnce();
    expect(vi.mocked(host.registerTool).mock.results[0]?.value.dispose).not.toHaveBeenCalled();
    const old = await registered.execute(
      'old',
      { target: 1, revision: 'catalog-live-1' },
      undefined,
      undefined,
      host.context,
    );
    expect(old.content).toEqual([
      { type: 'text', text: expect.stringMatching(/revision catalog-live-2[\s\S]*1\. A new agent/) },
    ]);
    expect((await agent('/live/agent/fence', binding)).status).toBe(204);
    expect(selection.state['mode']).toEqual([]);
    expect(vi.mocked(host.registerTool).mock.results[0]?.value.dispose).toHaveBeenCalled();
    const resources = vi.mocked(host.registerResource).mock;
    const liveSkill = resources.calls.findIndex(([resource]) => resource.name === 'po-use-live-voice');
    expect(resources.results[liveSkill]?.value.dispose).toHaveBeenCalled();
    expect(
      (await transfer.execute('fenced', { target: 1, revision: 'catalog-live-1' }, undefined, undefined, host.context))
        .details,
    ).toMatchObject({ error: { code: 'VOICE_TOOL_INACTIVE' } });
    const paired = { ...route, routeGeneration: 2, transactionId: 'paired-source' };
    expect((await agent('/live/agent/prepare', paired)).status).toBe(200);
    expect(
      (
        await agent('/live/agent/select', {
          ...paired,
          sessionIncarnation: prepared.sessionIncarnation,
          nativeTransferAllowed: false,
          catalog: { revision: 'paired-catalog', targets: [{ order: 1, label: 'Local agent' }] },
        })
      ).status,
    ).toBe(200);
    expect(selection.state['mode']).toEqual([]);
    expect(destinations.read()).toEqual([]);
    expect(host.registerTool).toHaveBeenCalledOnce();
    expect(
      (await transfer.execute('paired', { target: 1, revision: 'paired-catalog' }, undefined, undefined, host.context))
        .details,
    ).toMatchObject({ error: { code: 'VOICE_TOOL_INACTIVE', message: expect.stringContaining('browser controls') } });
    activeSessionId = null;
    expect(
      await (
        await api.fetch(new Request('http://voice/status', { headers: testClientMetadataHeaders('browser') }))
      ).json(),
    ).toMatchObject({
      state: 'active',
      mode: 'live',
    });
    const blocked = await control('deactivate');
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: expect.stringContaining('owner browser controls') });
    expect(activeSessionId).toBeNull();
    activeSessionId = 'native-live';
    expect(
      (await agent('/live/agent/revoke', { ...paired, sessionIncarnation: prepared.sessionIncarnation })).status,
    ).toBe(204);
    expect(selection.state['mode']).toEqual([]);
    await vi.waitFor(async () => {
      const response = await broker.fetch(
        new Request(`http://voice${VOICE_OWNERSHIP_ROUTES.state}`, { headers: { authorization: 'Bearer hub' } }),
      );
      expect(await response.json()).toMatchObject({ registration: { eligible: true, active: false } });
    });

    const nativeMedia = await broker.fetch(
      new Request(`http://voice${VOICE_OWNERSHIP_ROUTES.command}`, {
        method: 'POST',
        headers: { authorization: 'Bearer hub' },
        body: JSON.stringify({
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          commandId: 'local-live',
          action: 'activate',
        }),
      }),
    );
    expect(await nativeMedia.json()).toMatchObject({ ok: false });
    expect(broker.realtimeActive).toBe(false);

    expect(await (await control('mute')).json()).toMatchObject({ state: 'active', muted: true });
    activeSessionId = 'other-session';
    // Whoever has the panel controls Live, even after it moved to another session.
    expect(await (await control('deactivate')).json()).toMatchObject({ state: 'disabled' });
    expect(activeSessionId).toBeNull();
    expect(await (await control('deactivate')).json()).toMatchObject({ state: 'disabled' });
    expect(requestApi).toHaveBeenCalled();
  } finally {
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    await voice.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('settles native legacy turns after fallback narration without blocking the native hook', async () => {
  const home = await mkdtemp(join(tmpdir(), 'voice-native-drain-'));
  const state = vi.spyOn(VoiceModeController.prototype, 'state', 'get').mockReturnValue('active');
  const fallback = vi.spyOn(VoiceModeController.prototype, 'narrateFallback').mockResolvedValue('completed');
  const speak = vi.spyOn(VoiceModeController.prototype, 'narrateAgent').mockResolvedValue('completed');
  const host = {
    context: {
      cwd: home,
      repoRoot: home,
      sessionId: 'legacy-run',
      environment: {},
      selection: { preset: 'copilot', activeLayers: [], domains: [] },
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: { activity: async () => ({ isIdle: true }), admitPrompt: vi.fn() },
    },
    assertActive: vi.fn(),
    changeSelection: vi.fn(),
    registerTool: vi.fn(() => ({ dispose: vi.fn() })),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({
    directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
    sessionId: 'legacy-run',
    clientConnectWaitMs: 0,
  });
  const voice = createVoiceServer(host, broker, home, undefined, undefined, undefined, () => ({ projectTrust: 'ask' }));
  const emit = (name: string, event: unknown) => {
    const hook = voice.hooks?.find((candidate) => candidate.event === name);
    if (!hook) throw new Error(`Missing ${name} hook.`);
    return hook.handle(event as never, host.context);
  };
  try {
    emit('agent_start', { runId: 'run-1' });
    emit('agent_start', { runId: 'run-1' });
    emit('turn_end', { runId: 'run-1', turnId: 'tool-turn', message: { role: 'assistant', stopReason: 'toolUse' } });
    emit('turn_end', { runId: 'run-1', turnId: 'user-turn', message: { role: 'user' } });
    emit('turn_end', {
      runId: 'run-1',
      turnId: 'answer',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Hello' }, { type: 'image' }, { type: 'text', text: ' again.' }],
      },
    });
    emit('agent_settled', { runId: 'run-1' });
    await vi.waitFor(() => expect(fallback).toHaveBeenCalledWith('Hello again.'));
    expect(fallback).toHaveBeenCalledTimes(1);

    emit('agent_start', { runId: 'run-2' });
    const pendingNarration = headlessTool(voice.tools, 'narrate').execute(
      'narration-2',
      { text: 'Spoken.' },
      undefined,
      undefined,
      host.context,
    );
    await Promise.resolve();
    emit('tool_execution_start', { runId: 'run-2', toolCallId: 'narration-2', toolName: 'narrate' });
    const narrated = await pendingNarration;
    expect(narrated.isError).not.toBe(true);
    emit('turn_end', {
      runId: 'run-2',
      turnId: 'answer',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Spoken.' }],
      },
    });
    emit('agent_settled', { runId: 'run-2' });
    const late = await headlessTool(voice.tools, 'narrate').execute(
      'narration-2',
      { text: 'Spoken.' },
      undefined,
      undefined,
      host.context,
    );
    expect(late.isError).toBe(true);
    expect(speak).toHaveBeenCalledOnce();
    expect(speak).toHaveBeenCalledWith('Spoken.', undefined);
    expect(fallback).toHaveBeenCalledTimes(1);

    fallback.mockRejectedValueOnce(new Error('playback failed'));
    emit('agent_start', { runId: 'run-3' });
    emit('turn_end', {
      runId: 'run-3',
      turnId: 'answer',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Last turn.' }],
      },
    });
    emit('agent_settled', { runId: 'run-3' });
    await vi.waitFor(() =>
      expect(host.context.client.notify).toHaveBeenCalledWith({ body: 'playback failed', level: 'error' }),
    );
    expect(fallback).toHaveBeenCalledTimes(2);
  } finally {
    await voice.close();
    state.mockRestore();
    fallback.mockRestore();
    speak.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

it('mutes legacy autonomous voice during a busy run without changing ownership or catalog acknowledgement', async () => {
  const { VOICE_OWNERSHIP_ROUTES, VOICE_OWNERSHIP_PROTOCOL_VERSION, parseVoiceOwnershipSessionSnapshot } =
    await import('../../../src/types/voiceOwnership');
  const home = await mkdtemp(join(tmpdir(), 'voice-legacy-busy-'));
  const state = vi.spyOn(VoiceModeController.prototype, 'state', 'get').mockReturnValue('active');
  // The legacy worker is not launched by this server plugin harness. Model its mute state.
  let muted = false;
  const muteState = vi.spyOn(VoiceModeController.prototype, 'microphoneMuted', 'get').mockImplementation(() => muted);
  const muteControl = vi.spyOn(VoiceModeController.prototype, 'setMicrophoneMuted').mockImplementation((value) => {
    muted = value;
  });
  const activity = vi.fn(async () => ({ isIdle: false }));
  const admitPrompt = vi.fn();
  const host = {
    context: {
      cwd: home,
      repoRoot: home,
      sessionId: 'legacy-busy',
      environment: {},
      selection: { preset: 'copilot', activeLayers: [], domains: [] },
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: { activity, admitPrompt },
    },
    assertActive: vi.fn(),
    changeSelection: vi.fn(),
    registerTool: vi.fn(() => ({ dispose: vi.fn() })),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({
    directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close() {} },
    sessionId: 'legacy-busy',
    clientConnectWaitMs: 0,
    hubToken: 'hub',
  });
  const voice = createVoiceServer(host, broker, home, undefined, undefined, undefined, () => ({ projectTrust: 'ask' }));
  const api = voice.api![0]!.start({} as never);
  const ownership = async () => {
    const response = await broker.fetch(
      new Request(`http://voice${VOICE_OWNERSHIP_ROUTES.state}`, {
        headers: { authorization: 'Bearer hub' },
      }),
    );
    const snapshot = parseVoiceOwnershipSessionSnapshot(await response.json());
    expect(snapshot).toBeDefined();
    return snapshot!;
  };
  try {
    expect(
      (
        await broker.fetch(
          new Request(`http://voice${VOICE_MEDIA_ROUTES.clientConnect}`, {
            method: 'POST',
            headers: testClientMetadataHeaders('browser'),
            body: JSON.stringify({
              version: VOICE_MEDIA_PROTOCOL_VERSION,
              clientId: 'browser',
              connectionId: 'connection',
              clientKind: 'browser',
              controlLocation: 'remote',
              capabilities: { capture: true, playback: true, captureActivity: false, autonomousOrchestration: false },
            }),
          }),
        )
      ).status,
    ).toBe(200);
    voice.start();
    const start = voice.hooks?.find((hook) => hook.event === 'agent_start');
    expect(start).toBeDefined();
    await start!.handle({ runId: 'busy-run' } as never, host.context);
    await vi.waitFor(async () => expect(await ownership()).toMatchObject({ registration: { active: true } }));
    const catalog = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: 'busy-catalog',
      action: 'catalog',
      catalogRevision: 'legacy-catalog',
      targets: [{ handle: 'other', label: 'Other agent', order: 1 }],
    };
    const ack = await broker.fetch(
      new Request(`http://voice${VOICE_OWNERSHIP_ROUTES.command}`, {
        method: 'POST',
        headers: { authorization: 'Bearer hub' },
        body: JSON.stringify(catalog),
      }),
    );
    expect(await ack.json()).toMatchObject({ commandId: 'busy-catalog', action: 'catalog', ok: true, active: true });
    const before = await ownership();
    expect(before).toMatchObject({
      catalogRevision: 'legacy-catalog',
      targets: catalog.targets,
      acknowledgement: { commandId: 'busy-catalog', ok: true },
      registration: { active: true },
    });
    for (const [index, action] of ['mute', 'unmute', 'mute'].entries()) {
      const response = await api.fetch(
        new Request('http://voice/control', {
          method: 'POST',
          headers: testClientMetadataHeaders('browser'),
          body: JSON.stringify({ action }),
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ state: 'active', mode: 'legacy', muted: action === 'mute' });
      expect(await ownership()).toMatchObject({
        registration: before.registration,
        catalogRevision: before.catalogRevision,
        targets: before.targets,
      });
      const commandId = `busy-catalog-${String(index)}`;
      const acknowledgement = await broker.fetch(
        new Request(`http://voice${VOICE_OWNERSHIP_ROUTES.command}`, {
          method: 'POST',
          headers: { authorization: 'Bearer hub' },
          body: JSON.stringify({ ...catalog, commandId }),
        }),
      );
      expect(acknowledgement.status).toBe(200);
      expect(await acknowledgement.json()).toMatchObject({ commandId, action: 'catalog', ok: true, active: true });
    }
    expect(muteControl.mock.calls).toEqual([[true], [false], [true]]);
    expect(activity).not.toHaveBeenCalled();
    expect(admitPrompt).not.toHaveBeenCalled();
    expect(host.changeSelection).not.toHaveBeenCalled();
  } finally {
    await voice.close();
    state.mockRestore();
    muteState.mockRestore();
    muteControl.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

describe('per-session voice mode switching', () => {
  interface Setup {
    /** False leaves Daily Work without its `voice.autoCapture` settings. */
    dailyWork?: false;
    daily?: 'active' | 'disabled';
    muted?: boolean;
    liveHere?: boolean;
    signedIn?: boolean;
    liveActivateError?: string;
    modes?: string[];
    voiceMode?: 'live' | 'legacy';
    connected?: boolean;
    telemetry?: Parameters<typeof createVoiceServer>[10];
  }

  async function setup(options: Setup = {}) {
    const home = await mkdtemp(join(tmpdir(), 'voice-switch-'));
    let daily = options.daily ?? 'disabled';
    const spies = [
      vi.spyOn(VoiceModeController.prototype, 'state', 'get').mockImplementation(() => daily),
      vi.spyOn(VoiceModeController.prototype, 'selectedMode', 'get').mockReturnValue('legacy'),
      vi.spyOn(VoiceModeController.prototype, 'microphoneMuted', 'get').mockReturnValue(options.muted ?? false),
    ];
    const deactivate = vi.spyOn(VoiceModeController.prototype, 'deactivate').mockImplementation(async () => {
      daily = 'disabled';
    });
    const selection = {
      preset: 'copilot',
      activeLayers: [],
      domains: [],
      state: { mode: options.modes ?? ([] as string[]) },
    };
    const notify = vi.fn();
    const setStatus = vi.fn();
    const host = {
      context: {
        cwd: home,
        repoRoot: home,
        sessionId: 'here',
        environment: {},
        selection,
        client: { notify, setStatus },
        session: { activity: async () => ({ isIdle: true }), admitPrompt: vi.fn() },
      },
      assertActive: vi.fn(),
      registerTool: vi.fn(() => ({ dispose: vi.fn() })),
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
      changeSelection: vi.fn(async ({ values }: { values: string[] }) => {
        selection.state['mode'] = values;
      }),
    } as unknown as PoHeadlessHostService;
    const publish = vi.fn();
    const broker = new VoiceMediaBroker({
      directEvents: { publish, subscribe: () => () => undefined, close() {} },
      hubToken: 'hub',
      sessionId: 'here',
      clientConnectWaitMs: 0,
    });
    let activeSessionId: string | null = options.liveHere ? 'here' : null;
    const actions: string[] = [];
    const liveStatus = () => ({
      version: 1,
      state: activeSessionId === null ? 'disabled' : 'active',
      activeSessionId,
      muted: options.muted ?? false,
      signedIn: options.signedIn ?? true,
      media: { client: true, realtime: activeSessionId !== null },
    });
    const requestApi = vi.fn(
      async (
        _mount: unknown,
        _basePath: string,
        request: Request,
        _transport?: Parameters<PoApiHandler['fetch']>[2],
      ) => {
        // Same gate as the real global route: Global Live is per device.
        const origin = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
        if (origin.status !== 'ok' || !origin.metadata.instanceId)
          return Response.json({ error: 'Device-aware Voice metadata is required.' }, { status: 426 });
        if (request.method === 'GET') return Response.json(liveStatus());
        const body = (await request.json()) as { action: string; sessionId?: string };
        actions.push(body.action);
        if (body.action === 'activate') {
          if (options.liveActivateError) return Response.json({ error: options.liveActivateError }, { status: 409 });
          activeSessionId = body.sessionId ?? null;
        }
        if (body.action === 'end') activeSessionId = null;
        return Response.json(liveStatus());
      },
    );
    const voice = createVoiceServer(
      host,
      broker,
      home,
      'hub',
      undefined,
      requestApi,
      () => ({
        projectTrust: 'ask',
        voice: {
          mode: options.voiceMode ?? 'legacy',
          ...(options.dailyWork === false
            ? {}
            : { autoCapture: { model: 'provider/test', tts: { engine: 'macos-say', voice: 'configured' } } }),
        },
      }),
      undefined,
      undefined,
      undefined,
      options.telemetry,
    );
    const api = voice.api![0]!.start({} as never);
    if (options.connected !== false) await connectBrowser(broker);
    const control = async (action: string, mode?: string) => {
      const response = await api.fetch(
        new Request('http://voice/control', {
          method: 'POST',
          headers: testClientMetadataHeaders('browser'),
          body: JSON.stringify({ action, mode, browser: { clientId: 'browser', connectionId: 'connection' } }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const dispose = async () => {
      await voice.close();
      for (const spy of [...spies, deactivate]) spy.mockRestore();
      await rm(home, { recursive: true, force: true });
    };
    return {
      voice,
      broker,
      host,
      control,
      actions,
      deactivate,
      notify,
      setStatus,
      selection,
      publish,
      dispose,
      requestApi,
    };
  }

  it('switches running daily work to Live: checks first, stops, then starts Live and keeps the pick', async () => {
    const h = await setup({ daily: 'active' });
    try {
      expect(await h.control('switch', 'live')).toMatchObject({ status: 200, body: { state: 'active', mode: 'live' } });
      expect(h.deactivate).toHaveBeenCalledOnce();
      expect(h.actions).toEqual(['activate']);
    } finally {
      await h.dispose();
    }
  });

  it('switches Live here back to daily work by ending Live first', async () => {
    const h = await setup({ liveHere: true });
    try {
      expect(await h.control('switch', 'legacy')).toMatchObject({ status: 200, body: { mode: 'legacy' } });
      expect(h.actions).toEqual(['end']);
    } finally {
      await h.dispose();
    }
  });

  it('does not restart or stop capture when a preflight response arrives after close', async () => {
    const h = await setup({ daily: 'active' });
    try {
      let release!: (value: Response) => void;
      const preflight = new Promise<Response>((resolve) => {
        release = resolve;
      });
      h.requestApi.mockReturnValueOnce(preflight);
      const pending = h.control('switch', 'live');
      await vi.waitFor(() => expect(h.requestApi).toHaveBeenCalledOnce());
      await h.voice.close();
      release(Response.json({ state: 'disabled', signedIn: true }));
      expect(await pending).toMatchObject({ status: 409 });
      expect(h.actions).toEqual([]);
      expect(h.deactivate).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('leaves daily work running when the Live preflight refuses', async () => {
    const h = await setup({ daily: 'active', signedIn: false });
    try {
      const refused = await h.control('switch', 'live');
      expect(refused.status).toBe(409);
      expect(refused.body.error).toContain('ChatGPT sign-in');
      expect(h.deactivate).not.toHaveBeenCalled();
      expect(h.actions).toEqual([]);
      expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
      expect(await h.control('status')).toMatchObject({ body: { state: 'active', mode: 'legacy' } });
    } finally {
      await h.dispose();
    }
  });

  it.each([
    {
      failure: 'throws',
      recordEvent: () => {
        throw new Error('private-detail');
      },
    },
    { failure: 'rejects', recordEvent: () => Promise.reject(new Error('private-detail')) },
  ])('still switches modes and warns when the telemetry sink $failure', async ({ recordEvent }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await setup({
      daily: 'active',
      telemetry: { recordEvent, recordError: () => undefined, shutdown: async () => undefined },
    });
    try {
      expect(await h.control('switch', 'live')).toMatchObject({ status: 200, body: { state: 'active', mode: 'live' } });
      expect(h.actions).toEqual(['activate']);
      expect(new Set(warning.mock.calls.flat())).toEqual(new Set(['Voice telemetry export failed (Error).']));
    } finally {
      await h.dispose();
      warning.mockRestore();
    }
  });

  it('notifies and restores the pick when the target fails after stopping, without restarting', async () => {
    const h = await setup({ daily: 'active', liveActivateError: 'Realtime refused the call.' });
    try {
      const failed = await h.control('switch', 'live');
      expect(failed.status).toBe(409);
      expect(h.deactivate).toHaveBeenCalledOnce();
      expect(h.notify).toHaveBeenCalledWith({ body: 'Realtime refused the call.', level: 'error' });
      expect(await h.control('status')).toMatchObject({ body: { state: 'disabled', mode: 'legacy' } });
      expect(h.actions).toEqual(['activate']);
    } finally {
      await h.dispose();
    }
  });

  it('does not stop muted Daily when Live preflight refuses', async () => {
    const h = await setup({ daily: 'active', muted: true, signedIn: false });
    try {
      expect((await h.control('switch', 'live')).status).toBe(409);
      expect(h.deactivate).not.toHaveBeenCalled();
      expect(h.actions).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it('lands idle on the target when switching while muted', async () => {
    const h = await setup({ daily: 'active', muted: true });
    try {
      expect(await h.control('switch', 'live')).toMatchObject({ body: { state: 'disabled', mode: 'live' } });
      expect(h.deactivate).toHaveBeenCalledOnce();
      expect(h.actions).toEqual([]);
      expect(await h.control('status')).toMatchObject({ body: { muted: true } });
      expect(await h.control('unmute')).toMatchObject({ body: { state: 'active' } });
      expect(h.actions).toEqual(['activate']);
    } finally {
      await h.dispose();
    }
  });

  it('does nothing for the running mode, and starts Live when picked while idle', async () => {
    const h = await setup({ daily: 'active' });
    try {
      expect(await h.control('switch', 'legacy')).toMatchObject({ body: { state: 'active', mode: 'legacy' } });
      expect(h.deactivate).not.toHaveBeenCalled();
      expect((await h.control('switch')).status).toBe(409);
    } finally {
      await h.dispose();
    }
    const idle = await setup();
    try {
      expect(await idle.control('switch', 'live')).toMatchObject({ body: { state: 'active', mode: 'live' } });
      expect(idle.actions).toEqual(['activate']);
    } finally {
      await idle.dispose();
    }
  });

  it('activate with a mode stops the other mode first; without a mode it leaves running voice alone', async () => {
    const h = await setup({ daily: 'active' });
    try {
      expect(await h.control('activate')).toMatchObject({ body: { state: 'active', mode: 'legacy' } });
      expect(h.deactivate).not.toHaveBeenCalled();
      expect(await h.control('activate', 'live')).toMatchObject({ body: { state: 'active', mode: 'live' } });
      expect(h.deactivate).toHaveBeenCalledOnce();
      expect(h.actions).toEqual(['activate']);
    } finally {
      await h.dispose();
    }
  });

  it('publishes the Live line while the route is here and clears only the line it set', async () => {
    const h = await setup();
    const route = vi.spyOn(LiveAgentSession.prototype, 'selectedRoute', 'get');
    try {
      route.mockReturnValue({ sessionIncarnation: 'i' } as never);
      h.voice.start();
      expect(h.setStatus).toHaveBeenLastCalledWith('po-voice', 'voice live: on');
      route.mockReturnValue(undefined);
      h.voice.start();
      expect(h.setStatus).toHaveBeenLastCalledWith('po-voice', undefined);
      const calls = h.setStatus.mock.calls.length;
      h.voice.start();
      expect(h.setStatus).toHaveBeenCalledTimes(calls);
    } finally {
      route.mockRestore();
      await h.dispose();
    }
  });

  it('ends Live from the Voice switch for the window that asked', async () => {
    const h = await setup({ liveHere: true, voiceMode: 'live' });
    const route = vi.spyOn(LiveAgentSession.prototype, 'selectedRoute', 'get').mockReturnValue({} as never);
    const local = vi.spyOn(LiveAgentSession.prototype, 'nativeTransferAllowed', 'get').mockReturnValue(true);
    const release = vi.spyOn(LiveAgentSession.prototype, 'release').mockResolvedValue(undefined as never);
    const clientMetadata = h.broker.clientMetadata;
    vi.spyOn(h.broker, 'clientMetadata', 'get').mockReturnValue(undefined);
    try {
      await modeOwner(h).handleAction('deactivate', {}, { signal: new AbortController().signal, clientMetadata });
      expect(h.actions).toEqual(['end']);
    } finally {
      for (const spy of [route, local, release]) spy.mockRestore();
      await h.dispose();
    }
  });

  it('starts nothing on restart and clears a restored voice-auto selection; registers no slash commands', async () => {
    const h = await setup({ modes: ['voice-auto'] });
    try {
      expect('commands' in h.voice).toBe(false);
      h.voice.start();
      await vi.waitFor(() => expect(h.selection.state['mode']).toEqual([]));
      expect(h.actions).toEqual([]);
      expect(await h.control('status')).toMatchObject({ body: { state: 'disabled' } });
    } finally {
      await h.dispose();
    }
  });

  function modeOwner(h: Awaited<ReturnType<typeof setup>>, mode = h.voice.mode) {
    type Owner = {
      initialState: { detail?: string };
      handleAction(id: string, args: object, execution: object): Promise<unknown>;
    };
    const owners: Owner[] = [];
    const catalog = {
      registerOwner: (owner: Owner) => {
        owners.push(owner);
        return { publish() {}, dispose() {} };
      },
    } as unknown as ModeCatalogService;
    // Registered the way the session root registers it, through po-mode's registerServerModes.
    registerServerModes(
      { ...h.host, subscribeSelection: () => () => undefined } as PoHeadlessHostService,
      catalog,
      [mode],
      '@agimon-ai/po-voice',
    );
    return owners[0]!;
  }

  it('correlates routed switches and scopes output suppression to spoken replies', async () => {
    const h = await setup();
    try {
      const { api, rpc } = routedControls(h.voice, 'here');
      const source = testMediaRegistration('member', { instanceId: 'browser' });
      const caller = {
        client: h.broker.clientMetadata,
        connectionId: source.hubConnectionId,
        mediaRegistration: source,
      };
      const post = (input: object, registration = source) =>
        api.fetch(
          new Request('http://voice/control', {
            method: 'POST',
            headers: { ...testClientMetadataHeaders('browser'), 'x-po-voice-control-version': '2' },
            body: JSON.stringify(input),
          }),
          undefined,
          { resolveMediaRegistration: () => registration },
        );
      const requestId = 'switch-1';
      const input = { action: 'deactivate', requestId };
      await expect(rpc('control', input, caller)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      const result = await rpc('controlV2', input, caller);
      expect(result).toMatchObject({ requestId, switchOutcome: { terminalPhase: 'complete' } });
      const query = { action: 'outcome', requestId };
      expect(await (await post(query, { ...source, hubConnectionId: 'reconnected' })).json()).toMatchObject({
        requestId,
        switchOutcome: { terminalPhase: 'complete' },
      });
      expect((await post(query, { ...source, verifiedPrincipal: 'other' })).status).toBe(409);
      expect((await post(input)).status).toBe(409);
      const owner = modeOwner(h);
      const context = {
        signal: new AbortController().signal,
        clientMetadata: caller.client,
        mediaRegistration: source,
      };
      await owner.handleAction('speak-replies', {}, context);
      vi.spyOn(h.broker, 'mediaRegistration', 'get').mockReturnValue(source);
      expect((await post({ action: 'silenceOutput' }, { ...source, verifiedPrincipal: 'other' })).status).toBe(409);
      await expect(rpc('controlV2', { action: 'status' }, caller)).resolves.toMatchObject({ outputSuppressed: false });
      await expect(rpc('controlV2', { action: 'silenceOutput' }, caller)).resolves.toMatchObject({
        outputSuppressed: true,
        muted: false,
      });
      expect(await (await post({ action: 'unsilenceOutput' })).json()).toMatchObject({
        outputSuppressed: false,
        muted: false,
      });
      expect(h.actions).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it('rejects cross-member controls and stale or unbound Live takeover before contacting the host', async () => {
    const h = await setup({ voiceMode: 'live' });
    const source = testMediaRegistration('member', { instanceId: 'browser', registrationGeneration: 2 });
    const media = vi.spyOn(h.broker, 'mediaRegistration', 'get').mockReturnValue(source);
    try {
      const api = h.voice.api![0]!.start({} as never);
      const post = (action: string, incoming: typeof source, takeoverGeneration?: number) =>
        api.fetch(
          new Request('http://voice/control', {
            method: 'POST',
            headers: testClientMetadataHeaders(incoming.instanceId, incoming.logicalDeviceId),
            body: JSON.stringify({ action, takeoverGeneration }),
          }),
          undefined,
          { resolveMediaRegistration: () => incoming },
        );
      const generation = h.broker.owner!.generation;
      const incoming = {
        ...source,
        registrationId: 'incoming',
        instanceId: 'second',
        logicalDeviceId: 'device-b',
        mediaConnectionId: 'media-b',
        hubConnectionId: 'hub-b',
      };
      expect((await post('mute', { ...source, verifiedPrincipal: 'foreign' })).status).toBe(409);
      expect((await post('activate', { ...incoming, verifiedPrincipal: 'foreign' }, generation)).status).toBe(409);
      expect((await post('activate', { ...incoming, originHostId: 'foreign' }, generation)).status).toBe(409);
      expect((await post('activate', incoming, generation + 1)).status).toBe(409);
      expect((await post('activate', source, generation)).status).toBe(409);
      expect(h.requestApi).not.toHaveBeenCalled();
      expect((await post('activate', incoming, generation)).status).toBe(200);
      for (const [, , request, transport] of h.requestApi.mock.calls) {
        const origin = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
        if (origin.status !== 'ok') throw new Error('Missing client metadata');
        expect(transport?.resolveMediaRegistration?.(origin.metadata)).toEqual(incoming);
        expect(transport?.resolveMediaRegistration?.(h.broker.clientMetadata!)).toBeUndefined();
      }
      expect(h.actions).toEqual(['activate']);
    } finally {
      media.mockRestore();
      await h.dispose();
    }
  });

  it('routes V2 Live suppression through HTTP and RPC to global realtime audio without muting the mic', async () => {
    const h = await setup({ voiceMode: 'live' });
    const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 } as const;
    const source = testMediaRegistration(poHubMediaIdentity(actor, 'host-a')!.verifiedPrincipal, {
      instanceId: 'browser',
      mediaConnectionId: 'connection',
    });
    const live = { ...source, registrationId: 'global', mediaConnectionId: 'global-media' };
    const manager = await GlobalLiveManager.create({
      sessionOwners: new VoiceSessionOwners(),
      broker: {
        requireRegistration: true,
        realtimeProvider: { createCall: async () => ({ sdp: 'answer', callId: 'call' }) },
      },
      companion: {
        onNotice: vi.fn(),
        receipts: {
          reserve: async () => ({ kind: 'reserved', token: 'token' }),
          finish: async () => ({ outcome: 'admitted' }),
        },
      },
    });
    const lifetime = Scope.makeUnsafe();
    const lease = vi.spyOn(h.broker, 'mediaRegistration', 'get').mockReturnValue(source);
    try {
      manager.bind({
        sessions: () => [{ sessionId: 'here', cwd: h.host.context.cwd }],
        directEvents: testDirectEvents,
        onNotice: vi.fn(),
        mediaConnection: () => ({ connectionId: source.hubConnectionId, humanActor: actor, canInteract: () => true }),
      } as unknown as GlobalLiveAgentHost);
      h.requestApi.mockImplementation((_mount, _base, request, transport) => manager.fetchVoice(request, transport));
      await Effect.runPromise(Scope.provide(lifetime)(h.voice.mount(liveScope(manager))));
      const headers = testClientMetadataHeaders('browser');
      const browser = { clientId: 'browser', connectionId: live.mediaConnectionId };
      const transport = { resolveMediaRegistration: () => live };
      const context = {
        clientDevices: {
          observe: async () => undefined,
          get: async () => ({ deviceId: source.logicalDeviceId, deviceName: 'Test device' }),
        },
      } as unknown as PoApiContext;
      const request = (path: string, body?: object) =>
        new Request('http://voice/' + path, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
      const media = (path: string, body?: object) =>
        manager.fetchMedia(request('client/' + path, body && { ...browser, ...body }), context, transport);
      expect(
        (
          await media('connect', {
            version: VOICE_MEDIA_PROTOCOL_VERSION,
            clientKind: 'browser',
            controlLocation: 'remote',
            capabilities: {
              capture: false,
              playback: false,
              captureActivity: false,
              autonomousOrchestration: false,
              realtime: true,
              outputSuppression: true,
            },
          })
        ).status,
      ).toBe(200);
      const activated = await manager.fetchVoice(
        request('live/control', { action: 'activate', sessionId: 'here', browser }),
        transport,
      );
      expect(activated.status).toBe(200);
      const next = async (after: number) =>
        (
          await media('events?' + new URLSearchParams({ ...browser, after: String(after), wait: '0' }))
        ).json() as Promise<{ sequence: number; activationId: string; callGenerationId: string }>;
      const start = await next(0);
      expect(start).toMatchObject({ type: 'realtime-start' });
      const call = { activationId: start.activationId, callGenerationId: start.callGenerationId };
      expect((await media('realtime/negotiate', { ...call, sdp: 'offer' })).status).toBe(200);
      expect(
        (
          await media('realtime/state', {
            ...call,
            state: { connection: 'connected', speaking: false, listening: true, muted: false },
          })
        ).status,
      ).toBe(204);
      expect(
        (
          await media('realtime/event', {
            ...call,
            event: JSON.stringify({ type: 'session.updated', session: { id: 'provider' } }),
          })
        ).status,
      ).toBe(204);
      const { api, rpc } = routedControls(h.voice, 'here');
      const caller = {
        client: h.broker.clientMetadata,
        connectionId: source.hubConnectionId,
        mediaRegistration: source,
      };
      const control = (action: string) => rpc('controlV2', { action }, caller);
      const active = { state: 'active', mode: 'live', muted: false, outputSuppressed: false };
      await vi.waitFor(async () => expect(await control('status')).toMatchObject(active));
      const silence = request('control', { action: 'silenceOutput' });
      silence.headers.set('x-po-voice-control-version', '2');
      const response = await api.fetch(silence, undefined, { resolveMediaRegistration: () => source });
      expect(await response.json()).toMatchObject({ ...active, outputSuppressed: true });
      const silent = await next(start.sequence);
      expect(silent).toMatchObject({
        type: 'realtime-control',
        activationId: start.activationId,
        action: 'silenceOutput',
      });
      const realtime = manager['channels'].get(poHubMediaScopeKey(live))!.broker['realtime']!;
      await realtime.send(['quiet']);
      expect(await control('unsilenceOutput')).toMatchObject(active);
      await realtime.send(['audible']);
      const resumed = await next(silent.sequence);
      expect(resumed).toMatchObject({
        type: 'realtime-control',
        activationId: start.activationId,
        action: 'unsilenceOutput',
      });
      expect(await next(resumed.sequence)).toMatchObject({
        type: 'realtime-send',
        activationId: start.activationId,
        messages: ['audible'],
      });
    } finally {
      lease.mockRestore();
      await manager.close();
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      await h.dispose();
    }
  });

  it('accepts a separate session lease for Live only on the same verified hub', async () => {
    const h = await setup({ voiceMode: 'live' });
    const source = testMediaRegistration('member', { instanceId: 'browser' });
    const live = { ...source, registrationId: 'host', mediaConnectionId: 'host-media' };
    const media = vi.spyOn(h.broker, 'mediaRegistration', 'get').mockReturnValue(source);
    const allowed = vi.spyOn(LiveAgentSession.prototype, 'nativeTransferAllowed', 'get').mockReturnValue(true);
    const route = vi.spyOn(LiveAgentSession.prototype, 'selectedRoute', 'get');
    try {
      const api = h.voice.api![0]!.start({} as never);
      const activate = (registration: typeof source) =>
        api.fetch(
          new Request('http://voice/control', {
            method: 'POST',
            headers: testClientMetadataHeaders('browser', source.logicalDeviceId),
            body: JSON.stringify({ action: 'activate' }),
          }),
          undefined,
          { resolveMediaRegistration: () => registration },
        );
      route.mockReturnValue({ mediaRegistration: { ...live, hubConnectionId: 'other' } } as never);
      expect((await activate(source)).status).toBe(409);
      route.mockReturnValue({ mediaRegistration: live } as never);
      expect((await activate({ ...source, registrationId: 'stale' })).status).toBe(409);
      expect(h.requestApi).not.toHaveBeenCalled();
      expect((await activate(source)).status).toBe(200);
    } finally {
      route.mockRestore();
      allowed.mockRestore();
      media.mockRestore();
      await h.dispose();
    }
  });
  it.each([
    'update',
    'invalid',
    'rejected',
    'interrupted',
    'tool',
    'typed',
    'steer',
    'later text',
    'fallback',
    'legacy final',
    'moveNow',
    'cancelTransfer',
    'fresh final',
  ])('gates pending Daily Work handoff on settled final narration: %s', async (scenario) => {
    const { VOICE_OWNERSHIP_ROUTES, VOICE_OWNERSHIP_PROTOCOL_VERSION } =
      await import('../../../src/types/voiceOwnership');
    const h = await setup({ daily: 'active' });
    const speak = vi
      .spyOn(VoiceModeController.prototype, 'narrateAgent')
      .mockResolvedValue(scenario === 'interrupted' ? 'interrupted' : 'completed');
    const fallback = vi.spyOn(VoiceModeController.prototype, 'narrateFallback').mockResolvedValue('completed');
    const headers = { authorization: 'Bearer hub' };
    const state = async () =>
      (await h.broker.fetch(new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.state, { headers }))).json();
    const emit = (name: string, data = {}) =>
      h.voice.hooks!.find((hook) => hook.event === name)!.handle({ runId: 'source', ...data } as never, h.host.context);
    try {
      h.voice.start();
      await vi.waitFor(async () => expect(await state()).toMatchObject({ registration: { active: true } }));
      const ack = await h.broker.fetch(
        new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.command, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
            commandId: 'catalog',
            action: 'catalog',
            catalogRevision: 'daily',
            targets: [{ handle: 'other', label: 'Other agent', order: 1 }],
          }),
        }),
      );
      expect(await ack.json()).toMatchObject({ ok: true });
      emit('agent_start');
      expect(
        (await headlessTool(h.voice.tools, 'voice_status').execute('status', {}, undefined, undefined, h.host.context))
          .details,
      ).toMatchObject({ activeMode: 'legacy', deviceIds: [] });
      const transfer = headlessTool(h.voice.tools, 'transfer_voice');
      expect(
        (await transfer.execute('move', { target: 1, revision: 'daily' }, undefined, undefined, h.host.context))
          .isError,
      ).not.toBe(true);
      const waiting = (await state()) as { pendingTransfer: { request: { requestId: string } } };
      expect(waiting).not.toHaveProperty('handoff');
      expect(waiting).toMatchObject({
        pendingTransfer: { phase: 'waiting', heldCount: 1, request: { deadlineMs: expect.any(Number) } },
      });
      if (scenario === 'cancelTransfer' || scenario === 'moveNow') {
        emit('tool_execution_start', { toolName: 'read', toolCallId: 'work' });
        const source = testMediaRegistration('member', { instanceId: 'browser' });
        const media = vi.spyOn(h.broker, 'mediaRegistration', 'get').mockReturnValue(source);
        try {
          const api = h.voice.api![0]!.start({} as never);
          const post = (transferId: string, registration = source) =>
            api.fetch(
              new Request('http://voice/control', {
                method: 'POST',
                headers: testClientMetadataHeaders('browser'),
                body: JSON.stringify({ action: scenario, transferId }),
              }),
              undefined,
              { resolveMediaRegistration: () => registration },
            );
          const id = waiting.pendingTransfer.request.requestId;
          expect((await post('stale')).status).toBe(409);
          expect((await post(id, { ...source, hubConnectionId: 'stale' })).status).toBe(409);
          expect((await post(id)).status).toBe(200);
          expect((await post(id)).status).toBe(409);
          expect(h.deactivate).not.toHaveBeenCalled();
          emit('agent_settled');
          await vi.waitFor(async () =>
            expect(await state()).toMatchObject(
              scenario === 'moveNow' ? { handoff: { requestId: id } } : { pendingTransfer: { phase: 'cancelled' } },
            ),
          );
          return;
        } finally {
          media.mockRestore();
        }
      }
      const narrate = headlessTool(h.voice.tools, 'narrate');
      expect(narrate.parameters).toMatchObject({
        additionalProperties: false,
        properties: { text: { maxLength: 4096 } },
      });
      const start = (toolCallId: string) => emit('tool_execution_start', { toolName: 'narrate', toolCallId });
      const execute = (id: string, input: object) => narrate.execute(id, input, undefined, undefined, h.host.context);
      if (scenario !== 'fallback') start('first');
      if (scenario !== 'invalid' && scenario !== 'fallback') {
        const phases: Record<string, string> = { update: 'update', rejected: 'unknown', steer: 'final' };
        const phase = phases[scenario];
        const playback = execute('first', { text: 'Checking.', ...(phase && { phase }) });
        if (scenario === 'tool') emit('tool_execution_start', { toolName: 'read', toolCallId: 'work' });
        expect((await playback).isError === true).toBe(scenario === 'rejected');
        start('first');
        expect((await execute('first', { text: 'Duplicate.' })).isError).toBe(true);
      }
      if (scenario === 'legacy final')
        emit('turn_end', {
          message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Checking.' }] },
        });
      if (scenario === 'typed' || scenario === 'steer')
        emit(scenario === 'typed' ? 'turn_end' : 'message_end', { message: { role: 'user', content: 'Change it.' } });
      if (['later text', 'fallback', 'invalid', 'fresh final'].includes(scenario))
        emit('turn_end', {
          message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'A new result.' }] },
        });
      if (scenario === 'fresh final') {
        start('second');
        await execute('second', { text: 'A new result.', phase: 'final' });
      }
      emit('agent_settled');
      if (scenario === 'legacy final' || scenario === 'fresh final') {
        await vi.waitFor(async () => expect(await state()).toMatchObject({ handoff: { handle: 'other' } }));
      } else {
        await vi.waitFor(() =>
          expect(h.notify).toHaveBeenCalledWith({
            body: expect.stringContaining('transfer was cancelled'),
            level: 'warning',
          }),
        );
        expect(await state()).not.toHaveProperty('handoff');
      }
      expect(fallback).toHaveBeenCalledTimes(scenario === 'fallback' ? 1 : 0);
      expect(speak).toHaveBeenCalledTimes(
        ['invalid', 'rejected', 'fallback'].includes(scenario) ? 0 : scenario === 'fresh final' ? 2 : 1,
      );
    } finally {
      speak.mockRestore();
      fallback.mockRestore();
      await h.dispose();
    }
  });

  it('binds Daily Work tool and mode transfers to an authorized device registration', async () => {
    const { VOICE_OWNERSHIP_ROUTES, VOICE_OWNERSHIP_PROTOCOL_VERSION } =
      await import('../../../src/types/voiceOwnership');
    const h = await setup({ daily: 'active' });
    const lifetime = Scope.makeUnsafe();
    try {
      const destinations = await mountCatalog(h.voice, lifetime);
      h.voice.start();
      const headers = { authorization: 'Bearer hub' };
      await vi.waitFor(async () => {
        const state = await h.broker.fetch(new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.state, { headers }));
        expect(await state.json()).toMatchObject({ registration: { active: true } });
      });
      const devices = ['reg-b1', 'reg-b2'].map((registrationId) => ({
        logicalDeviceId: 'device-b',
        label: 'Phone B',
        registrationGeneration: 1,
        registrationId,
        deviceCatalogRevision: 'devices-1',
      }));
      const catalog = {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: 'test-catalog',
        action: 'catalog',
        catalogRevision: 'daily',
        targets: [{ sessionId: 'other-id', handle: 'other', label: 'Other agent', order: 1 }],
        devices,
      };
      const ack = await h.broker.fetch(
        new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.command, {
          method: 'POST',
          headers,
          body: JSON.stringify(catalog),
        }),
      );
      expect(await ack.json()).toMatchObject({ ok: true });
      const transfer = headlessTool(h.voice.tools, 'transfer_voice');
      expect(transfer.description).toContain('Phone B');
      const input = { target: 1, revision: 'daily', targetDeviceId: 'device-b', deviceCatalogRevision: 'devices-1' };
      const select = (overrides: object) =>
        transfer.execute('transfer', { ...input, ...overrides }, undefined, undefined, h.host.context);
      expect((await select({})).details).toMatchObject({ error: { message: 'ambiguousDevice' } });
      expect((await select({ deviceCatalogRevision: 'old' })).details).toMatchObject({
        error: { code: 'VOICE_TOOL_STALE_CATALOG' },
      });
      expect((await select({ targetDeviceId: 'foreign' })).details).toMatchObject({
        error: { message: 'deviceUnavailable' },
      });
      const context = { signal: new AbortController().signal, clientMetadata: h.broker.clientMetadata };
      const owner = modeOwner(h);
      const source = testMediaRegistration('member', { instanceId: 'browser', registrationGeneration: 2 });
      const media = vi.spyOn(h.broker, 'mediaRegistration', 'get').mockReturnValue(source);
      try {
        expect(destinations.read()).toEqual([{ name: 'Other agent', target: 1, revision: 'daily' }]);
        media.mockReturnValueOnce(undefined);
        expect(destinations.read()).toEqual([]);
        await expect(owner.handleAction('transfer', input, context)).rejects.toThrow('deviceUnavailable');
        // An old client cannot start consent via a mode action. Any window can still stop Fast.
        await expect(owner.handleAction('fast-on', {}, context)).rejects.toThrow('Update Voice');
        await expect(owner.handleAction('fast-off', {}, context)).resolves.toBeUndefined();
        await expect(owner.handleAction('transfer', input, { ...context, mediaRegistration: source })).rejects.toThrow(
          'ambiguousDevice',
        );
        const api = h.voice.api![0]!.start({} as never);
        const post = (registrationGeneration: number) =>
          api.fetch(
            new Request('http://voice/control', {
              method: 'POST',
              headers: testClientMetadataHeaders('browser'),
              body: JSON.stringify({ action: 'transfer', ...input, registrationId: 'reg-b1' }),
            }),
            undefined,
            { resolveMediaRegistration: () => ({ ...source, registrationGeneration }) },
          );
        expect((await post(1)).status).toBe(409);
        expect((await post(2)).status).toBe(200);
      } finally {
        media.mockRestore();
      }
      const move = await select({ registrationId: 'reg-b2' });
      expect(move.isError).not.toBe(true);
      expect(move.content).toMatchObject([{ text: expect.stringContaining('handoff requested') }]);
      const state = await h.broker.fetch(new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.state, { headers }));
      expect(await state.json()).toMatchObject({
        handoff: { targetDeviceId: 'device-b', registrationId: 'reg-b2', deviceCatalogRevision: 'devices-1' },
      });
    } finally {
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      await h.dispose();
    }
  });

  it('refuses a stale Daily Work move with the current list, so the agent can retry by name', async () => {
    const { VOICE_OWNERSHIP_ROUTES, VOICE_OWNERSHIP_PROTOCOL_VERSION } =
      await import('../../../src/types/voiceOwnership');
    const h = await setup({ daily: 'active' });
    const headers = { authorization: 'Bearer hub' };
    const state = async () =>
      (await h.broker.fetch(new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.state, { headers }))).json();
    const deliver = async (catalogRevision: string, labels: string[]) => {
      const response = await h.broker.fetch(
        new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.command, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
            commandId: catalogRevision,
            action: 'catalog',
            catalogRevision,
            targets: labels.map((label, index) => ({ handle: label, label, order: index + 1 })),
          }),
        }),
      );
      expect(await response.json()).toMatchObject({ ok: true });
    };
    try {
      h.voice.start();
      await vi.waitFor(async () => expect(await state()).toMatchObject({ registration: { active: true } }));
      const transfer = headlessTool(h.voice.tools, 'transfer_voice');
      const move = (target: number, revision: string) =>
        transfer.execute('move', { target, revision }, undefined, undefined, h.host.context);
      await deliver('first', ['Design']);
      // The host copies tool text once, so the agent still reads this revision after the list changes.
      expect(transfer.description).toContain('revision first');
      await deliver('second', ['Build', 'Design']);

      // Number 1 is now another session. It must not move there.
      const refused = await move(1, 'first');
      expect(refused).toMatchObject({ isError: true, details: { error: { code: 'VOICE_TOOL_STALE_CATALOG' } } });
      expect(await state()).not.toHaveProperty('handoff');
      expect(refused.content).toEqual([
        { type: 'text', text: expect.stringMatching(/revision second[\s\S]*1\. Build\n2\. Design/) },
      ]);

      expect((await move(2, 'second')).isError).not.toBe(true);
      expect(await state()).toMatchObject({ handoff: { handle: 'Design' } });
    } finally {
      await h.dispose();
    }
  });
  it('binds spoken replies to the requesting connection without starting Daily Work or Live', async () => {
    const h = await setup({ modes: ['voice-replies', 'voice-auto'] });
    const owner = modeOwner(h);
    const signal = new AbortController().signal;
    try {
      h.voice.start();
      await vi.waitFor(() => expect(h.selection.state.mode).toEqual([]));
      await expect(owner.handleAction('speak-replies', {}, { signal })).rejects.toThrow('composer menu');
      await owner.handleAction('speak-replies', {}, { signal, clientMetadata: h.broker.clientMetadata });
      expect(h.voice.mode.state().actions?.find((item) => item.id === 'mute-replies')?.enabled).toBe(true);
      expect(h.voice.mode.state().activation).toBe('inactive');
      expect(h.selection.state.mode).toEqual([]);
      expect(h.actions).toEqual([]);
      await h.broker.fetch(
        new Request('http://voice' + VOICE_MEDIA_ROUTES.clientDisconnect, {
          method: 'POST',
          headers: testClientMetadataHeaders('browser'),
          body: JSON.stringify({ clientId: 'browser', connectionId: 'connection' }),
        }),
      );
      expect(h.voice.mode.state().actions?.find((item) => item.id === 'mute-replies')?.enabled).toBe(false);
      await vi.waitFor(() => expect(h.selection.state.mode).toEqual([]));
      await connectBrowser(h.broker);
      expect(h.voice.mode.state().actions?.find((item) => item.id === 'mute-replies')?.enabled).toBe(false);
    } finally {
      await h.dispose();
    }
  });

  it('refuses spoken replies while Live owns the requesting device', async () => {
    const h = await setup({ liveHere: true });
    try {
      await expect(
        modeOwner(h).handleAction(
          'speak-replies',
          {},
          {
            signal: new AbortController().signal,
            clientMetadata: h.broker.clientMetadata,
          },
        ),
      ).rejects.toThrow('End Live');
      expect(h.selection.state.mode).toEqual([]);
      expect(h.actions).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it('speaks only the final public answer once per verified request in the active replies generation', async () => {
    const h = await setup();
    const fallback = vi
      .spyOn(VoiceWorkerAutoCaptureController.prototype, 'narrateFallback')
      .mockResolvedValue('completed');
    const speak = vi.spyOn(VoiceModeController.prototype, 'narrateAgent').mockResolvedValue('completed');
    const client = poClientMetadataFrom({ header: testClientMetadataHeaders('browser')[PO_CLIENT_METADATA_HEADER] });
    if (client.status !== 'ok') throw new Error('Expected browser metadata.');
    const owner = modeOwner(h);
    const context = {
      signal: new AbortController().signal,
      clientMetadata: client.metadata,
    };
    const emit = (name: string, event: unknown) => {
      const hook = h.voice.hooks?.find((candidate) => candidate.event === name);
      if (!hook) throw new Error('Missing hook: ' + name);
      return hook.handle(event as never, h.host.context);
    };
    const answer = (runId: string, stopReason = 'stop') => {
      emit('agent_start', { runId });
      emit('turn_end', {
        runId,
        message: {
          role: 'assistant',
          stopReason,
          content: [
            { type: 'thinking', text: 'Private' },
            { type: 'toolCall', text: 'Tool' },
            { type: 'text', text: runId },
          ],
        },
      });
    };
    try {
      answer('before');
      await owner.handleAction('speak-replies', {}, context);
      emit('agent_settled', { runId: 'before', personRequestId: 'early' });
      answer('automatic');
      emit('agent_settled', { runId: 'automatic' });
      await Effect.runPromise(Effect.yieldNow);
      expect(fallback).not.toHaveBeenCalled();
      answer('tool', 'toolUse');
      emit('agent_settled', { runId: 'tool', personRequestId: 'tools' });
      answer('old');
      await owner.handleAction('mute-replies', {}, context);
      await owner.handleAction('speak-replies', {}, context);
      emit('agent_settled', { runId: 'old', personRequestId: 'old' });
      answer('typed');
      emit('tool_execution_start', { runId: 'typed', toolCallId: 'explicit', toolName: 'narrate' });
      const refused = await headlessTool(h.voice.tools, 'narrate').execute(
        'explicit',
        { text: 'Private' },
        undefined,
        undefined,
        h.host.context,
      );
      expect(refused.isError).toBe(true);
      expect(speak).not.toHaveBeenCalled();
      emit('agent_settled', { runId: 'typed', personRequestId: 'person' });
      emit('agent_settled', { runId: 'typed', personRequestId: 'person' });
      await vi.waitFor(() => expect(fallback).toHaveBeenCalledWith('typed', expect.any(AbortSignal)));
      const signal = fallback.mock.calls[0]![1]!;
      answer('replay');
      expect(signal.aborted).toBe(true);
      emit('agent_settled', { runId: 'replay', personRequestId: 'person' });
      await Effect.runPromise(Effect.yieldNow);
      expect(fallback).toHaveBeenCalledOnce();
      answer('next');
      emit('agent_settled', { runId: 'next', personRequestId: 'second' });
      await vi.waitFor(() => expect(fallback.mock.calls.map(([text]) => text)).toEqual(['typed', 'next']));
      await owner.handleAction('mute-replies', {}, context);
      expect(fallback.mock.calls[1]![1]!.aborted).toBe(true);
    } finally {
      fallback.mockRestore();
      speak.mockRestore();
      await h.dispose();
    }
  });

  it('allows selection cleanup after capture stopped without stopping a later owner', async () => {
    const h = await setup({ connected: false, modes: ['other', 'voice-auto'] });
    const owner = modeOwner(h);
    const context = { signal: new AbortController().signal };
    try {
      expect(h.voice.mode.state().activation).toBe('inactive');
      expect(h.voice.mode.state().actions).toContainEqual({ id: 'deactivate', enabled: true });
      await owner.handleAction('deactivate', {}, context);
      expect(h.selection.state.mode).toEqual(['other']);
      expect(h.voice.mode.state().actions).toContainEqual({ id: 'deactivate', enabled: false });
      expect(h.deactivate).not.toHaveBeenCalled();

      h.selection.state.mode.push('voice-auto');
      const request = vi.fn(async (_change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => ({
        id: 'cleanup',
        status: 'accepted',
      }));
      Object.assign(h.host.context.session, { settingsSwitch: { request, isApplying: () => false } });
      await owner.handleAction('deactivate', {}, context);
      vi.spyOn(VoiceModeController.prototype, 'state', 'get').mockReturnValue('active');
      await expect(request.mock.calls[0]![0].apply()).rejects.toThrow();
      expect(h.selection.state.mode).toEqual(['other', 'voice-auto']);
      expect(h.deactivate).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('acknowledges before owner activation and applies only after compaction', async () => {
    const h = await setup({ connected: false });
    let applying = false;
    const request = vi.fn(async (change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => {
      await change.validate();
      return { id: 'op', status: 'accepted' };
    });
    Object.assign(h.host.context.session, {
      settingsSwitch: { request, isApplying: () => applying, current: () => undefined },
    });
    try {
      expect(await modeOwner(h).handleAction('activate', {}, { signal: new AbortController().signal })).toMatchObject({
        switchId: 'op',
      });
      expect(request).toHaveBeenCalledOnce();
      expect(h.host.changeSelection).not.toHaveBeenCalled();
      expect(h.actions).toEqual([]);
      const [pending] = request.mock.calls[0]!;
      await pending.validate();
      applying = true;
      await pending.apply();
      expect(h.host.context.selection.state?.['mode']).toEqual(['voice-auto']);
      expect(h.actions).toEqual([]);
      expect(request).toHaveBeenCalledOnce();
      expect(h.voice.mode.state().activation).toBe('activating');
      expect(h.voice.mode.state().actions).toContainEqual({ id: 'deactivate', enabled: true });
      applying = false;
      await modeOwner(h).handleAction('deactivate', {}, { signal: new AbortController().signal });
      applying = true;
      await request.mock.calls[1]![0].apply();
      expect(h.host.context.selection.state?.['mode']).toEqual([]);
      expect(h.voice.mode.state().activation).toBe('inactive');
    } finally {
      await h.dispose();
    }
  });
  it('starts the delivery deadline after slow compaction and retries without another hub switch', async () => {
    const h = await setup({ connected: false });
    const context = { signal: new AbortController().signal };
    const request = vi.fn(async (_change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => ({
      id: 'op',
      status: 'accepted',
    }));
    let applying = false;
    Object.assign(h.host.context.session, {
      settingsSwitch: { request, isApplying: () => applying, hasActive: () => true },
    });
    const capture = vi.spyOn(VoiceModeController.prototype, 'activate').mockResolvedValue(undefined);
    const sync = vi.spyOn(h.broker, 'syncOwnership');
    vi.useFakeTimers();
    try {
      h.voice.start();
      const owner = modeOwner(h);
      await owner.handleAction('activate', {}, context);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sync.mock.calls.some(([snapshot]) => snapshot.activation)).toBe(false);
      applying = true;
      await request.mock.calls[0]![0].apply();
      applying = false;
      const expired = sync.mock.calls.at(-1)![0].activation!;
      await vi.advanceTimersByTimeAsync(89_999);
      expect(h.voice.mode.state().activation).toBe('activating');
      await vi.advanceTimersByTimeAsync(1);
      expect(h.voice.mode.state().activation).toBe('inactive');
      expect(h.selection.state.mode).toEqual([]);
      await owner.handleAction('activate', {}, context);
      applying = true;
      await request.mock.calls[1]![0].apply();
      applying = false;
      const current = sync.mock.calls.at(-1)![0].activation!;
      expect(current.requestId).not.toBe(expired.requestId);
      for (const { requestId } of [expired, current]) {
        sync.mockResolvedValueOnce({
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          commandId: requestId,
          action: 'activate',
          activationRequestId: requestId,
        });
        await vi.advanceTimersByTimeAsync(250);
        expect(capture).toHaveBeenCalledTimes(requestId === expired.requestId ? 0 : 1);
      }
      expect(request).toHaveBeenCalledTimes(2);
      // Capture returned without a ready microphone. The selection must not remain on.
      expect(h.voice.mode.state().activation).toBe('inactive');
      expect(h.selection.state.mode).toEqual([]);
    } finally {
      vi.useRealTimers();
      capture.mockRestore();
      await h.dispose();
    }
  });

  it('does not merge retry into the failed start cleanup as an unchanged selection', async () => {
    const h = await setup({ connected: false });
    const owner = modeOwner(h);
    const context = { signal: new AbortController().signal };
    let finishCleanup!: () => void;
    const cleanupPromise = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const request = vi.fn(async (_change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => ({
      id: 'op',
      status: 'accepted',
    }));
    let applying = false;
    Object.assign(h.host.context.session, {
      settingsSwitch: { request, isApplying: () => applying, hasActive: () => true },
    });
    vi.useFakeTimers();
    try {
      await owner.handleAction('activate', {}, context);
      applying = true;
      await request.mock.calls[0]![0].apply();
      applying = false;
      vi.mocked(h.host.changeSelection).mockImplementationOnce(async (_change, options) => {
        options?.onAccepted?.({
          id: 'cleanup',
          status: 'accepted',
          settled: cleanupPromise.then(() => ({
            id: 'cleanup',
            phase: 'complete' as const,
            from: { mode: ['voice-auto'] },
            to: { mode: [] },
            retryable: false,
          })),
        });
      });
      await vi.advanceTimersByTimeAsync(90_000);
      const retry = owner.handleAction('activate', {}, context);
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledOnce();
      h.selection.state.mode = [];
      finishCleanup();
      await retry;
      expect(request.mock.calls[1]![0].from.mode).toEqual([]);
    } finally {
      finishCleanup();
      vi.useRealTimers();
      await h.dispose();
    }
  });

  it('allows Stop during capture startup and does not let late completion cancel a retry', async () => {
    const h = await setup({ connected: false });
    const owner = modeOwner(h);
    const context = { signal: new AbortController().signal };
    const sync = vi.spyOn(h.broker, 'syncOwnership');
    let grant!: () => void;
    const grantPromise = new Promise<void>((resolve) => {
      grant = resolve;
    });
    const capture = vi.spyOn(VoiceModeController.prototype, 'activate').mockImplementationOnce(() => grantPromise);
    const state = vi.spyOn(VoiceModeController.prototype, 'state', 'get');
    vi.useFakeTimers();
    try {
      h.voice.start();
      await owner.handleAction('activate', {}, context);
      const deliver = async () => {
        const { requestId, version } = sync.mock.calls.at(-1)![0].activation!;
        sync.mockResolvedValueOnce({
          version,
          commandId: requestId,
          action: 'activate',
          activationRequestId: requestId,
        });
        await vi.advanceTimersByTimeAsync(250);
      };
      await deliver();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(h.voice.mode.state().activation).toBe('activating');
      expect(h.voice.mode.state().actions).toContainEqual({ id: 'deactivate', enabled: true });
      await owner.handleAction('deactivate', {}, context);
      expect(h.voice.mode.state().activation).toBe('inactive');
      await owner.handleAction('activate', {}, context);
      grant();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.voice.mode.state().activation).toBe('activating');
      capture.mockImplementationOnce(async () => {
        state.mockReturnValue('active');
      });
      await deliver();
      expect(h.voice.mode.state().activation).toBe('active');
      expect(capture).toHaveBeenCalledTimes(2);
    } finally {
      grant();
      vi.useRealTimers();
      capture.mockRestore();
      await h.dispose();
    }
  });

  it('waits for the requesting browser before snapshotting capture authority', async () => {
    const h = await setup({ connected: false });
    const registration = testMediaRegistration('member', { instanceId: 'browser' });
    const sync = vi.spyOn(h.broker, 'syncOwnership');
    const capture = vi.spyOn(VoiceModeController.prototype, 'activate').mockResolvedValue(undefined);
    let attach!: () => void;
    const connected = new Promise<void>((resolve) => {
      attach = resolve;
    });
    const wait = vi.spyOn(h.broker, 'waitForCaptureRegistration').mockReturnValue(connected);
    vi.useFakeTimers();
    try {
      h.voice.start();
      await modeOwner(h).handleAction(
        'activate',
        {},
        {
          signal: new AbortController().signal,
          mediaRegistration: registration,
          clientMetadata: {
            version: 1,
            deviceId: registration.logicalDeviceId,
            instanceId: 'browser',
            clientKind: 'web',
            deviceName: 'Laptop',
            nameUpdatedAt: 0,
          },
        },
      );
      const { requestId, version } = sync.mock.calls.at(-1)![0].activation!;
      sync.mockResolvedValueOnce({ version, commandId: requestId, action: 'activate', activationRequestId: requestId });
      await vi.advanceTimersByTimeAsync(250);
      expect(wait).toHaveBeenCalledOnce();
      expect(capture).not.toHaveBeenCalled();
      await connectBrowser(h.broker);
      vi.spyOn(h.broker, 'mediaRegistration', 'get').mockReturnValue({
        ...registration,
        registrationGeneration: registration.registrationGeneration + 1,
        registrationId: 'attached',
        mediaConnectionId: 'attached-media',
      });
      attach();
      await vi.advanceTimersByTimeAsync(1);
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      attach();
      vi.useRealTimers();
      capture.mockRestore();
      await h.dispose();
    }
  });

  it('refuses without flicking on when Live is the default and Daily Work is not set up', async () => {
    const h = await setup({ dailyWork: false, voiceMode: 'live' });
    try {
      await expect(modeOwner(h).handleAction('activate', {}, { signal: new AbortController().signal })).rejects.toThrow(
        'Press Start Live',
      );
      expect(h.selection.state['mode']).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it('activates from the mode before any browser media has connected', async () => {
    // The /mode command carries no client; the browser attaches only after activation is requested.
    const h = await setup({ connected: false });
    try {
      await expect(
        modeOwner(h).handleAction('activate', {}, { signal: new AbortController().signal }),
      ).resolves.toMatchObject({ message: 'Voice activate requested.' });
    } finally {
      await h.dispose();
    }
  });

  it('reports a competing control immediately instead of waiting for activation delivery', async () => {
    const { VOICE_OWNERSHIP_ROUTES } = await import('../../../src/types/voiceOwnership');
    const h = await setup({ connected: false });
    const sync = vi.spyOn(h.broker, 'syncOwnership');
    const abort = new AbortController();
    const send = (command: object) =>
      h.broker.fetch(
        new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.command, {
          method: 'POST',
          headers: { authorization: 'Bearer hub' },
          signal: abort.signal,
          body: JSON.stringify({ version: VOICE_OWNERSHIP_PROTOCOL_VERSION, ...command }),
        }),
      );
    try {
      await modeOwner(h).handleAction('activate', {}, { signal: abort.signal });
      const activationRequestId = sync.mock.calls.at(-1)![0].activation!.requestId;
      const pending = send({ action: 'deactivate', commandId: 'first' });
      expect((await send({ action: 'activate', commandId: 'second', activationRequestId })).status).toBe(409);
      expect(h.voice.mode.state().activation).toBe('inactive');
      expect(h.notify).toHaveBeenCalledWith({
        level: 'error',
        body: 'Voice ownership command is pending: deactivate.',
      });
      abort.abort();
      await pending;
    } finally {
      abort.abort();
      await h.dispose();
    }
  });

  it('ends only the matching startup immediately on an authenticated hub rejection', async () => {
    const { VOICE_OWNERSHIP_ROUTES } = await import('../../../src/types/voiceOwnership');
    const h = await setup({ connected: false });
    const sync = vi.spyOn(h.broker, 'syncOwnership');
    const mediaRegistration = testMediaRegistration('member');
    try {
      await modeOwner(h).handleAction(
        'activate',
        {},
        {
          signal: new AbortController().signal,
          mediaRegistration,
          clientMetadata: {
            version: 1,
            deviceId: mediaRegistration.logicalDeviceId,
            instanceId: mediaRegistration.instanceId,
            clientKind: 'web',
            deviceName: 'Laptop',
            nameUpdatedAt: 0,
          },
        },
      );
      const snapshot = sync.mock.calls.at(-1)![0];
      const requestId = snapshot.activation!.requestId;
      const reject = (id: string, token = 'hub') =>
        h.broker.fetch(
          new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.reject, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token },
            body: JSON.stringify({
              requestId: id,
              leaseId: snapshot.registration!.leaseId,
              registrationId: mediaRegistration.registrationId,
            }),
          }),
        );
      expect((await reject(requestId, 'wrong')).status).toBe(404);
      expect((await reject('stale')).status).toBe(409);
      expect(h.voice.mode.state().activation).toBe('activating');
      expect((await reject(requestId)).status).toBe(204);
      expect(h.voice.mode.state().activation).toBe('inactive');
      expect(h.notify).toHaveBeenCalledWith({ level: 'error', body: 'Voice ownership activation was rejected.' });
    } finally {
      await h.dispose();
    }
  });

  it('names the toggling device in the ownership snapshot, so the hub wakes that device to attach', async () => {
    // Without a device the hub drops the activation and no browser ever attaches media.
    const h = await setup({ connected: false });
    try {
      const clientMetadata = {
        version: 1,
        deviceId: 'toggling-device',
        instanceId: 'tab',
        clientKind: 'web',
        deviceName: 'Laptop',
        nameUpdatedAt: 0,
      };
      const mediaRegistration = testMediaRegistration('member', { logicalDeviceId: clientMetadata.deviceId });
      await modeOwner(h).handleAction(
        'activate',
        {},
        { signal: new AbortController().signal, clientMetadata, mediaRegistration },
      );
      await vi.waitFor(() =>
        expect(h.publish).toHaveBeenCalledWith(
          'voice_ownership',
          'here',
          expect.objectContaining({
            registration: expect.objectContaining({ deviceId: 'toggling-device' }),
            activation: expect.anything(),
            mediaRegistration,
          }),
        ),
      );
    } finally {
      await h.dispose();
    }
  });

  it('starts Daily work from the mode even when Live is the pick, and shows no idle detail', async () => {
    const h = await setup({ voiceMode: 'live' });
    try {
      const owner = modeOwner(h);
      expect(owner.initialState.detail).toBe('');
      await owner.handleAction('activate', {}, { signal: new AbortController().signal });
      // Live needs the requesting browser, which a mode command cannot name.
      expect(h.actions).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  describe('direct tool output contract', () => {
    it('passes assertToolContract for "describeVoiceTools", "useVoiceTools", "narrate", "transferVoice", and "voiceStatus"', async () => {
      const h = await setup();
      try {
        await assertToolContract(headlessTool(h.voice.tools, 'describe_voice_tools'), {
          context: h.host.context,
          args: {},
          boundedOutput: 'describe_voice_tools returns the registered voice capability catalog summary',
        });
        await assertToolContract(headlessTool(h.voice.tools, 'use_voice_tools'), {
          context: h.host.context,
          args: { catalogToken: 'stale-token', calls: [{ name: 'mode', input: {} }] },
          boundedOutput: 'use_voice_tools returns bounded capability responses or a small refusal when inactive',
        });
        await assertToolContract(headlessTool(h.voice.tools, 'narrate'), {
          context: h.host.context,
          args: { text: 'Done.' },
          boundedOutput: 'narrate returns a short playback outcome or refusal message',
        });
        await assertToolContract(headlessTool(h.voice.tools, 'transfer_voice'), {
          context: h.host.context,
          args: { target: 1, revision: 'rev-1' },
          boundedOutput: 'transfer_voice returns a short handoff confirmation or refusal message',
        });
        await assertToolContract(headlessTool(h.voice.tools, 'voice_status'), {
          context: h.host.context,
          args: {},
          boundedOutput:
            'voice_status returns a fixed-shape status object with activeMode, deviceIds, supportsLive, and recovery',
        });
      } finally {
        await h.dispose();
      }
    });
  });
});
