import type { WebPluginRuntime } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { voice } from '../generated/client';
import type { RealtimeBrowserSessionFactory } from '../src/dataTypes/voiceMediaClient';
import { acquireBrowserMic } from '../src/extensions/workspaces/sessions/(frontend)/_lib/browserMicArbiter';
import { voiceDictationChannel } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceDictation';
import {
  activeVoiceSession,
  voiceArmedApproval,
  voiceMediaBrowserState,
  voiceMediaHandoff,
  voiceMediaPageRuntime,
  voiceRealtimeBrowserControls,
  voiceWebGlobal,
  voiceWebSession,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';
import { startVoiceMediaRuntime } from '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_components/VoiceMediaRuntime';
import type { RealtimeBrowserState } from '../src/types/realtime';

const { clients, deviceClose, capturePlayback } = vi.hoisted(() => ({
  capturePlayback: vi.fn(),
  deviceClose: vi.fn(async () => undefined),
  clients: [] as Array<{
    capture: boolean;
    factory: RealtimeBrowserSessionFactory;
    relay: Relay;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    endRealtime: ReturnType<typeof vi.fn>;
    interruptRealtime: ReturnType<typeof vi.fn>;
    approvalChanged?: () => void;
    onConnection: (phase: 'connected' | 'disconnected') => void;
    onRealtime: (state: RealtimeBrowserState | undefined) => void;
  }>,
}));

type Relay = (binding?: { id: string; connectionId: string; expiresAt: number }) => void;
const control = vi.fn(async () => ({ outputSuppressed: true }));
const ack = vi.fn(async () => {});
const resume = vi.fn(async () => {});
vi.mock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/clientMediaTransport', () => ({
  BrowserVoiceMediaTransport: class {
    constructor(
      _id: string,
      _claim: boolean,
      _generation: number,
      readonly relay: Relay,
    ) {}
    control = control;
    dictationAck = ack;
  },
}));
vi.mock('@agimon-ai/po-core/web', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/web')>()),
  BrowserRealtimeSession: class {
    constructor(
      readonly options: { onAutoplayBlocked(value: boolean): void; onOutputSuppressed(value: boolean): void },
      _constraints: unknown,
      _browser: unknown,
      _output: unknown,
      readonly acquire: () => ReturnType<typeof acquireBrowserMic>,
    ) {}
    resumeAudio = resume;
    async start() {
      const lease = this.acquire();
      try {
        expect(lease.owner).toBe('live');
        expect(() => acquireBrowserMic('manual')).toThrow('already in use');
      } finally {
        await lease.release();
      }
      this.options.onAutoplayBlocked(true);
    }
    setOutputSuppressed(value: boolean) {
      this.options.onOutputSuppressed(value);
    }
  },
}));
vi.mock('../generated/client', () => ({
  voice: {
    host: {
      liveStatus: vi.fn(async () => ({ ok: true, data: { version: 1 } })),
      liveControl: vi.fn(async () => ({ ok: true, data: { version: 1 } })),
    },
  },
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaDevice', () => ({
  BrowserVoiceMediaDevice: class {
    public readonly capabilities = { capture: true };
    public armUserGesture(): void {}
    public async close(): Promise<void> {
      await deviceClose();
    }
  },
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaIdentity', () => ({
  browserVoiceMediaClientId: () => 'browser',
}));
vi.mock('../src/dataTypes/voiceMediaClient', () => ({
  VoiceMediaClient: class {
    public readonly registrationGeneration = 7;
    public readonly negotiation = {
      registrationGeneration: 7,
      capabilities: { controlV2: true, outputSuppressionControl: true },
    };
    public readonly capturePlayback = capturePlayback;
    public readonly start = vi.fn();
    public async waitForConnection() {
      return { clientId: 'browser', connectionId: 'connection' };
    }
    public readonly stop = vi.fn(async () => undefined);
    public readonly endRealtime = vi.fn();
    public readonly interruptRealtime = vi.fn();
    public constructor(
      _clientId: string,
      _connectionId: string,
      transport: { relay: Relay },
      device: { capabilities: { capture: boolean } },
      onConnection: (phase: 'connected' | 'disconnected') => void,
      onRealtime: (state: RealtimeBrowserState | undefined) => void,
      factory: RealtimeBrowserSessionFactory,
      _open: unknown,
      approvalChanged?: () => void,
    ) {
      clients.push({
        capture: device.capabilities.capture,
        factory,
        relay: transport.relay,
        start: this.start,
        stop: this.stop,
        endRealtime: this.endRealtime,
        interruptRealtime: this.interruptRealtime,
        onConnection,
        onRealtime,
        approvalChanged,
      });
    }
  },
}));

function webRuntime(overrides: Partial<WebPluginRuntime> = {}): WebPluginRuntime {
  return { invokeServerMethod: vi.fn(async () => undefined), ...overrides } as WebPluginRuntime;
}

function eventually(assertion: () => void): Promise<void> {
  return vi.waitFor(assertion, { interval: 1 });
}

afterEach(() => {
  (voiceMediaPageRuntime.store.state as { close(): void } | undefined)?.close();
  voiceMediaPageRuntime.update(() => undefined);
  activeVoiceSession.update(() => null);
  voiceMediaHandoff.update(() => undefined);
  clients.length = 0;
  voiceMediaBrowserState.reset();
  voiceRealtimeBrowserControls.reset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('page-global live media lifetime', () => {
  it('binds negotiated controls, promoted relay and ephemeral dictation only to the connected lease', async () => {
    vi.stubGlobal('window', new EventTarget());
    startVoiceMediaRuntime(webRuntime());
    activeVoiceSession.update(() => 'source');
    await eventually(() => expect(clients).toHaveLength(1));
    const client = clients[0]!;
    const binding = { id: 'private', connectionId: 'issued', expiresAt: 1000 };
    client.relay(binding);
    client.onConnection('connected');
    expect(voiceWebSession.store.state?.relayBinding).toEqual({ connectionId: 'issued', expiresAt: 1000 });
    client.relay({ ...binding, expiresAt: 2000 });
    expect(voiceWebSession.store.state?.relayBinding?.expiresAt).toBe(2000);
    const actions = voiceWebSession.store.state!.actions;
    await actions.control({ action: 'silenceOutput' });
    expect(control).toHaveBeenCalledWith({ action: 'silenceOutput' }, 2);
    const frame = { id: 'one', registrationGeneration: 7, seq: 1, text: 'test' };
    voiceDictationChannel.apply('source', frame);
    expect(ack).toHaveBeenCalledWith({ id: 'one', registrationGeneration: 7, delivered: false });
    client.relay(undefined);
    voiceDictationChannel.apply('source', { ...frame, id: 'two', seq: 2 });
    expect(ack).toHaveBeenCalledOnce();
    expect(voiceWebSession.store.state).toBeUndefined();
    await expect(actions.control({ action: 'unsilenceOutput' })).rejects.toThrow('expired');
  });
  it('shares Live arbitration, gates autoplay on suppression and drops retries on watchdog abort', async () => {
    vi.stubGlobal('window', new EventTarget());
    startVoiceMediaRuntime(webRuntime());
    await (voiceMediaPageRuntime.store.state as { prepareLiveActivation(): Promise<unknown> }).prepareLiveActivation();
    const client = clients[0]!;
    client.onConnection('connected');
    const controller = new AbortController();
    const peer = client.factory({
      signal: controller.signal,
      outputSuppressed: true,
      negotiate: async () => '',
      onEvent: vi.fn(),
      onState: vi.fn(),
    });
    await peer.start();
    const actions = voiceWebGlobal.store.state!.actions;
    await actions.resumeAudio();
    expect(resume).not.toHaveBeenCalled();
    peer.setOutputSuppressed!(false);
    await actions.resumeAudio();
    expect(resume).toHaveBeenCalledOnce();
    await peer.start();
    expect(voiceWebGlobal.store.state?.autoplayBlocked).toBe(true);
    controller.abort();
    await actions.resumeAudio();
    expect(resume).toHaveBeenCalledOnce();
    expect(voiceWebGlobal.store.state?.autoplayBlocked).toBe(false);
  });
  it('prepares a session lease before backend ownership selection without an anonymous reservation', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    startVoiceMediaRuntime(webRuntime());
    expect(activeVoiceSession.store.state).toBeNull();
    const runtime = voiceMediaPageRuntime.store.state as {
      prepareSessionActivation(sessionId: string): Promise<{ clientId: string; connectionId: string }>;
    };
    await expect(runtime.prepareSessionActivation('target')).resolves.toEqual({
      clientId: 'browser',
      connectionId: 'connection',
    });
    expect(clients).toHaveLength(1);
    expect(clients[0]!.capture).toBe(true);
    expect(clients[0]!.start).toHaveBeenCalledOnce();
    expect(activeVoiceSession.store.state).toBeNull();
    activeVoiceSession.update(() => 'target');
    await eventually(() => expect(clients).toHaveLength(1));
    expect(clients[0]!.stop).not.toHaveBeenCalled();
  });
  it('fences web acknowledgements against a selection change before replacement finishes', async () => {
    vi.stubGlobal('window', { sessionStorage: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const stop = vi.fn();
    capturePlayback.mockReturnValue(stop);
    const subscribe = vi.fn<NonNullable<WebPluginRuntime['onBeforeComposerSubmit']>>(() => vi.fn());
    let binding = { actorId: 'person' };
    const unmount = startVoiceMediaRuntime({
      ...webRuntime({ mount: { scope: 'session', workspaceId: 'workspace', sessionId: 'source' } }),
      onBeforeComposerSubmit: subscribe,
      composerSubmitBinding: () => binding,
    } as unknown as WebPluginRuntime);
    activeVoiceSession.update(() => 'source');
    await eventually(() => expect(clients).toHaveLength(1));
    const [capture] = subscribe.mock.calls[0]!;
    const input = {
      sessionId: 'source',
      actorId: 'person',
      clientRequestId: 'request',
      submissionKind: 'ordinary_submit' as const,
    };
    const accepted = capture(input);
    expect(stop).not.toHaveBeenCalled();
    accepted?.();
    expect(stop).toHaveBeenCalledOnce();
    const previous = capture({ ...input, clientRequestId: 'previous' });
    binding = { ...binding };
    previous?.();
    expect(stop).toHaveBeenCalledOnce();
    const stale = capture({ ...input, clientRequestId: 'next' });
    activeVoiceSession.update(() => 'target');
    stale?.();
    expect(capture(input)).toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
    unmount();
  });

  it('keeps its single live browser client through session focus and agent ownership changes', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('window', {
      sessionStorage: {},
      addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
      removeEventListener: (event: string) => listeners.delete(event),
    });
    const mount = (sessionId: string): WebPluginRuntime =>
      webRuntime({ mount: { scope: 'session', workspaceId: 'workspace', sessionId } });
    startVoiceMediaRuntime(mount('source'));
    expect(clients).toHaveLength(0);
    await (voiceMediaPageRuntime.store.state as { prepareLiveActivation(): Promise<unknown> }).prepareLiveActivation();
    await eventually(() => expect(clients).toHaveLength(1));
    const live = clients.find((client) => !client.capture);
    expect(live?.start).toHaveBeenCalledOnce();

    activeVoiceSession.update(() => 'source');
    startVoiceMediaRuntime(mount('target'));
    activeVoiceSession.update(() => 'target');
    await eventually(() =>
      expect(clients.some((client) => client.capture && client.start.mock.calls.length > 0)).toBe(true),
    );
    expect(clients.filter((client) => !client.capture)).toHaveLength(1);
    expect(live?.stop).not.toHaveBeenCalled();
    expect(live?.endRealtime).not.toHaveBeenCalled();

    listeners.get('pagehide')?.();
    await eventually(() => expect(live?.stop).toHaveBeenCalledOnce());
  });
  it('keeps global browser controls pinned to the companion while a session mounts', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('window', {
      sessionStorage: {},
      addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
      removeEventListener: (event: string) => listeners.delete(event),
    });
    startVoiceMediaRuntime(webRuntime());
    expect(clients).toHaveLength(0);
    await (voiceMediaPageRuntime.store.state as { prepareLiveActivation(): Promise<unknown> }).prepareLiveActivation();
    await eventually(() => expect(clients).toHaveLength(1));
    const live = clients[0]!;
    live.onRealtime({ connection: 'connected', listening: true, speaking: false, muted: false });
    expect(voiceMediaBrowserState.store.state?.sessionId).toBeNull();
    const controls = voiceRealtimeBrowserControls.store.state;
    expect(controls?.sessionId).toBeNull();
    controls?.mute(true);
    controls?.interrupt();
    await eventually(() => expect(voice.host.liveControl).toHaveBeenCalledTimes(2));
    expect(voice.host.liveControl).toHaveBeenNthCalledWith(1, { body: { action: 'mute' } });
    expect(voice.host.liveControl).toHaveBeenNthCalledWith(2, { body: { action: 'interrupt' } });
    vi.mocked(voice.host.liveControl).mockResolvedValueOnce({ ok: false, error: 'Control refused' } as never);
    controls?.mute(false);
    await vi.waitFor(() => expect(voiceMediaBrowserState.store.state?.realtime?.error).toBe('Control refused'));
    live.onConnection('disconnected');
    expect(voiceMediaBrowserState.store.state?.phase).toBe('conflict');
    startVoiceMediaRuntime(webRuntime({ mount: { scope: 'session', workspaceId: 'workspace', sessionId: 'target' } }));
    await eventually(() => expect(clients).toHaveLength(1));
    expect(voiceRealtimeBrowserControls.store.state?.sessionId).toBeNull();
    controls?.end();
    await eventually(() => expect(voice.host.liveControl).toHaveBeenCalledWith({ body: { action: 'end' } }));
    expect(live.endRealtime).toHaveBeenCalledOnce();
    live.onRealtime(undefined);
    expect(voiceRealtimeBrowserControls.store.state?.sessionId).not.toBeNull();
    listeners.get('pagehide')?.();
    await eventually(() => expect(live.stop).toHaveBeenCalledOnce());
  });
  it('waits for source release before a paired rebind even if ownership still names the source', async () => {
    vi.stubGlobal('window', new EventTarget());
    startVoiceMediaRuntime(webRuntime());
    activeVoiceSession.update(() => 'source');
    await eventually(() => expect(clients).toHaveLength(1));
    const source = clients[0]!;
    let release!: () => void;
    source.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const target = 'peer/host/target';
    voiceMediaHandoff.update(() => ({
      id: 'move',
      phase: 'rebinding',
      sourceSessionId: 'source',
      targetSessionId: target,
    }));
    await eventually(() => expect(source.stop).toHaveBeenCalledOnce());
    expect(clients).toHaveLength(1);
    release();
    await eventually(() => expect(clients).toHaveLength(2));
    clients[1]!.onConnection('connected');
    expect(voiceWebSession.store.state?.sessionId).toBe(target);
    source.onConnection('disconnected');
    expect(voiceWebSession.store.state?.sessionId).toBe(target);
  });
  it('keeps the shared audio device through handoff but stops the source media client', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('window', {
      sessionStorage: {},
      addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
      removeEventListener: (event: string) => listeners.delete(event),
    });
    startVoiceMediaRuntime(webRuntime({ mount: { scope: 'session', workspaceId: 'workspace', sessionId: 'source' } }));
    activeVoiceSession.update(() => 'source');
    await eventually(() => expect(clients).toHaveLength(1));
    const source = clients.find((client) => client.capture)!;
    voiceMediaHandoff.update(() => ({
      id: 'transfer',
      phase: 'preparing',
      sourceSessionId: 'source',
      targetSessionId: 'target',
    }));
    activeVoiceSession.update(() => null);
    await eventually(() => expect(clients).toHaveLength(1));
    expect(source.stop).not.toHaveBeenCalled();
    expect(deviceClose).not.toHaveBeenCalled();
    voiceMediaHandoff.update(() => ({
      id: 'transfer',
      phase: 'rebinding',
      sourceSessionId: 'source',
      targetSessionId: 'target',
    }));
    await eventually(() => expect(clients).toHaveLength(2));
    expect(source.stop).toHaveBeenCalledOnce();
    expect(deviceClose).not.toHaveBeenCalled();
    activeVoiceSession.update(() => 'target');
    voiceMediaHandoff.update(() => undefined);
    await vi.waitFor(() =>
      expect((voiceMediaPageRuntime.store.state as unknown as { ownedSessionId: string | null }).ownedSessionId).toBe(
        'target',
      ),
    );
    expect(deviceClose).not.toHaveBeenCalled();
    activeVoiceSession.update(() => null);
    await vi.waitFor(() => expect(deviceClose).toHaveBeenCalledOnce());
    listeners.get('pagehide')?.();
  });
  it('projects only the exact card after invalidation, clears immediately and fences delayed reads', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    startVoiceMediaRuntime(webRuntime());
    await (voiceMediaPageRuntime.store.state as { prepareLiveActivation(): Promise<unknown> }).prepareLiveActivation();
    const peer = clients[0]!;
    const card = { hostId: 'host', sessionId: 'work', approvalId: 'request', revision: 2 };
    const source = voiceArmedApproval.source;
    const status = {
      ok: true,
      status: 200,
      response: new Response(),
      data: {
        version: 1,
        state: 'active',
        activeSessionId: 'work',
        media: { client: true, realtime: true },
        muted: false,
        armedApproval: { ...card, expiresAt: Date.now() + 30_000 },
      },
    } as const;
    peer.onRealtime({ connection: 'connected', muted: false, speaking: false, listening: true });
    expect(source.isActive(card)).toBe(false);
    vi.mocked(voice.host.liveStatus).mockResolvedValueOnce(status);
    peer.approvalChanged?.();
    await eventually(() => expect(source.isActive(card)).toBe(true));
    for (const mismatch of [{ hostId: 'other' }, { sessionId: 'other' }, { approvalId: 'other' }, { revision: 1 }])
      expect(source.isActive({ ...card, ...mismatch })).toBe(false);
    vi.mocked(voice.host.liveStatus).mockResolvedValueOnce(status);
    peer.approvalChanged?.();
    expect(source.isActive(card)).toBe(false);
    peer.onConnection('disconnected');
    await Promise.resolve();
    await Promise.resolve();
    expect(source.isActive(card)).toBe(false);
    expect(voice.host.liveStatus).toHaveBeenCalledTimes(2);
  });
  it('rejects missing, malformed, outdated and superseded approval status', async () => {
    const card = { hostId: 'host', sessionId: 'work', approvalId: 'request', revision: 2 };
    const armedApproval = { ...card, expiresAt: Date.now() + 30_000 };
    const data = {
      version: 1,
      state: 'active',
      activeSessionId: 'work',
      media: { client: true, realtime: true },
      muted: false,
      armedApproval,
    } as const;
    const { refresh, source } = voiceArmedApproval;
    for (const invalid of [
      { ...data, armedApproval: undefined },
      { ...data, activeSessionId: 'other' },
      { ...data, armedApproval: { ...armedApproval, expiresAt: Date.now() } },
      { ...data, armedApproval: { ...armedApproval, expiresAt: Date.now() + 60_000 } },
      { ...data, armedApproval: { ...armedApproval, revision: 1.5 } },
    ]) {
      await refresh(async () => ({ ok: true, data: invalid }));
      expect(source.isActive(invalid.armedApproval ?? card)).toBe(false);
    }
    const stale = refresh(async () => ({ ok: true, data }));
    await refresh(async () => ({ ok: false }));
    await stale;
    expect(source.isActive(card)).toBe(false);
  });
  it('starts the retrying lease client without a one-shot status prerequisite', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('window', {
      sessionStorage: {},
      addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
      removeEventListener: (event: string) => listeners.delete(event),
    });
    vi.mocked(voice.host.liveStatus).mockResolvedValueOnce({ ok: false, error: 'unsupported' } as never);
    startVoiceMediaRuntime(webRuntime());
    expect(voice.host.liveStatus).not.toHaveBeenCalled();
    expect(clients).toHaveLength(0);
    await (voiceMediaPageRuntime.store.state as { prepareLiveActivation(): Promise<unknown> }).prepareLiveActivation();
    expect(clients).toHaveLength(1);
    expect(voiceMediaBrowserState.store.state?.realtime).toBeUndefined();
    expect(voiceRealtimeBrowserControls.store.state).toBeUndefined();
    listeners.get('pagehide')?.();
  });
  it('keeps microphone consent untouched when host status cannot be reached', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('window', {
      sessionStorage: {},
      addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
      removeEventListener: (event: string) => listeners.delete(event),
    });
    vi.mocked(voice.host.liveStatus).mockRejectedValueOnce('network offline');
    startVoiceMediaRuntime(webRuntime());
    expect(voice.host.liveStatus).not.toHaveBeenCalled();
    expect(clients).toHaveLength(0);
    await (voiceMediaPageRuntime.store.state as { prepareLiveActivation(): Promise<unknown> }).prepareLiveActivation();
    expect(clients).toHaveLength(1);
    expect(voiceMediaBrowserState.store.state?.realtime).toBeUndefined();
    listeners.get('pagehide')?.();
  });
});
