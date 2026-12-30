import {
  createLiveValue,
  PoSessionCollaborationDataContract,
  PoSessionCollaborationSummaryContract,
  PoSessionCollaborationAddressedContract,
  PoSessionCollaborationContract,
  PoSessionCollaborationDeliveryContract,
  PoSessionConsultContract,
  PoSessionPromptReceiptContract,
  PoProtocolError,
  UPDATE_REQUIRED,
  type SessionServiceState,
} from '@agimon-ai/po-core/sessionProtocol';
import { PO_CLOUD_HOST_ID, bindPanelReads, watchPanelReads } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  connected: false,
  openLink: undefined as (() => unknown) | undefined,
  commands: vi.fn(),
  lookup: undefined as undefined | ((clientRequestId: string) => Promise<unknown>),
  settings: vi.fn(),
  get: undefined as undefined | ReturnType<typeof vi.fn>,
  connectionChanged: (_change: { state: string }): void => {},
  updateRequired: false,
  connect: vi.fn<() => Promise<void>>(),
  probe: undefined as (() => Promise<boolean>) | undefined,
  /** Each `host.hold` call; `refs` keeps the references it returned. */
  hold: vi.fn<(...args: unknown[]) => void>(),
  refs: [] as Array<{ error: unknown; status(status: string): void; release: ReturnType<typeof vi.fn> }>,
  /** What the next held references' `ready` settles to, in order; empty means ready at once. */
  nextReady: [] as Array<Promise<void>>,
  makeRef: undefined as unknown as (ready: Promise<void>) => {
    error: unknown;
    status(status: string): void;
    release: ReturnType<typeof vi.fn>;
  },
  dispose: vi.fn(),
  publish: vi.fn(),
  applyFrame: vi.fn(),
  applyQueue: vi.fn(),
  applySettingsSwitch: vi.fn(),
  reset: vi.fn(),
  refresh: vi.fn(),
  order: [] as string[],
  release: vi.fn(),
}));

vi.mock('@agimon-ai/po-core/protocolTransport', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/protocolTransport')>()),
  createProtocolClient: ({ openLink }: { openLink: () => unknown }) => {
    fake.openLink = openLink;
    return {
      hold: (...args: unknown[]) => {
        fake.hold(...args);
        const ref = fake.makeRef(fake.nextReady.shift() ?? Promise.resolve());
        fake.refs.push(ref);
        return ref;
      },
      get: fake.get,
      get connected() {
        return fake.connected;
      },
      get updateRequired() {
        return fake.updateRequired;
      },
      connect: fake.connect,
      disconnect: vi.fn(),
      reportError: (error: unknown) => {
        if (fake.updateRequired || !(error instanceof PoProtocolError)) return;
        fake.updateRequired = true;
        fake.connectionChanged({ state: 'update_required' });
        fake.connected = false;
        fake.connectionChanged({ state: 'disconnected' });
      },
      dispose: fake.dispose,
      onConnectionStateChange(listener: typeof fake.connectionChanged) {
        fake.connectionChanged = listener;
        return () => undefined;
      },
    };
  },
}));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/piTransport', () => ({
  protocolSocketUrl: () => 'ws://test/api/ws',
  createProtocolLink: (_url: unknown, _channel: unknown, options?: { probe?: () => Promise<boolean> }) => {
    fake.probe = options?.probe;
    return async () => ({});
  },
}));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/sessionProtocolCommands', () => ({
  bindSessionProtocol: (id: string, _ref: unknown, _receive: unknown, lookup: typeof fake.lookup) => {
    fake.lookup = lookup;
    fake.commands(id);
    return fake.release;
  },
  hasSessionProtocol: () => true,
}));
const recorded = vi.hoisted(() => [] as unknown[]);
vi.mock('../../../../core/po-web-dashboard/src/web/lib/browserTelemetry', () => ({
  recordBrowserPerformance: (event: unknown) => recorded.push(event),
}));
vi.mock('../../../../core/po-web-dashboard/src/web/stores/sessionStore', () => ({
  applySettingsSwitch: fake.applySettingsSwitch,
  bindSettingClient: fake.settings,
  applyProtocolTranscript: (...args: unknown[]) => {
    fake.order.push('transcript');
    fake.publish(...args);
  },
  applyProtocolQueue: (...args: unknown[]) => {
    fake.order.push('queue');
    fake.applyQueue(...args);
  },
  applySessionFrame: (...args: unknown[]) => {
    fake.order.push('frame');
    fake.applyFrame(...args);
  },
  beginSessionReplay: () => fake.order.push('begin'),
  endSessionReplay: () => fake.order.push('end'),
  resetSessionStore: () => {
    fake.order.push('reset');
    fake.reset();
  },
  commitDurableWindow: () => {
    fake.order.push('reset');
    fake.reset();
  },
  releaseProtocolTranscript: fake.release,
  refreshSessionFacts: fake.refresh,
  refreshSessionSelection: vi.fn(),
  bindHistoryReader: () => () => {},
  setHasNewerHistory: () => {},
  setPagedOlderHistory: () => {},
  clearPagedOlderHistory: () => {},
  setPagedHistory: () => {},
  applySessionLifecycle: () => {},
  setSessionStreamed: () => {},
  setSessionCompacting: () => {},
}));

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  modelMissingSessions,
  observeTranscriptViewport,
  applySessionsSnapshot,
  composerAccess,
  bindDashboardReadOnlyTranscriptWatcher,
  enqueueOfflinePrompt,
  offlineOutboxStore,
  watchDashboardTranscriptReadOnly,
  rememberHostChannelKey,
  resetSealedSessions,
  restoreSealedSession,
  sealedHttpSession,
  onSealedSignInRequired,
} from '@agimon-ai/po-web-dashboard';
import { bindComposerActor, appendComposerDraft, notifyHubConnected, sessionsStore } from '@agimon-ai/po-web-dashboard';
import { pauseReconnects, resumeReconnects } from '@agimon-ai/po-web-dashboard/core';
import { createHostHandshake } from '@agimon-ai/po-web-security/node';

import {
  computeRetryDelayMs,
  PROTOCOL_RECONNECT_BASE_MS,
  PROTOCOL_RECONNECT_MAX_MS,
  startProtocolRuntime,
  type ProtocolRuntime,
  type TranscriptHandoff,
} from '../../src/web/app/protocolRuntime';
import { watchLocalTranscriptReadOnly } from '../../src/web/app/sessionTranscriptWatch';
import { scheduleTail } from '../../src/web/app/tailScheduler';
import { attachTranscriptHistory } from '../../src/web/app/transcriptHistory';

/** The options every live frame reaches the session store with. */
const liveFrame = { replay: false, scheduleTail };

function sessionState() {
  return createLiveValue<SessionServiceState>({
    snapshot: { fastMode: false, locked: false },
    presentation: { revision: 0, dropped: 0, events: [], projections: [] },
  });
}

const historyRead = vi.fn<typeof import('@agimon-ai/po-web-dashboard').readDormantTranscriptItems>(async () =>
  sessionRef(Promise.resolve()).readTranscriptPage(),
);
const viewports: Array<() => void> = [];
let runtime: ProtocolRuntime | undefined;
let state: ReturnType<typeof sessionState>;

/** A held `po.session` reference whose status the test drives. */
function sessionRef(ready: Promise<void>) {
  const statusListeners = new Set<(status: string) => void>();
  return {
    ready,
    error: undefined as unknown,
    state,
    alive: { value: true, subscribe: () => () => undefined },
    readTranscriptPage: async () => ({
      entries: [],
      context: [],
      olderCursor: null,
      newerCursor: null,
      startCursor: null,
      endCursor: null,
      generation: 0,
      revision: state.value.presentation?.revision ?? 0,
    }),
    onStatus(listener: (status: string) => void) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    status(status: string) {
      for (const listener of statusListeners) listener(status);
    },
    release: vi.fn(),
  };
}

/** The server forced the current reference away (its session runtime is gone). */
const lose = () => fake.refs.at(-1)!.status('gone');

beforeEach(async () => {
  const api = await import('@agimon-ai/po-web-dashboard');
  vi.spyOn(api, 'readDormantTranscriptItems').mockImplementation(historyRead);
  vi.useFakeTimers();
  vi.clearAllMocks();
  fake.connected = false;
  fake.updateRequired = false;
  fake.connect.mockImplementation(async () => {
    fake.connected = true;
  });
  state = sessionState();
  fake.order = [];
  fake.refs = [];
  fake.nextReady = [];
  fake.makeRef = sessionRef;
});

afterEach(async () => {
  runtime?.stop();
  viewports.splice(0).forEach((hide) => hide());
  vi.restoreAllMocks();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
});

async function start() {
  viewports.push(observeTranscriptViewport('session-1', {} as Element));
  runtime = startProtocolRuntime({ reload: vi.fn() } as unknown as Location);
  runtime.focus('session-1');
  await vi.advanceTimersByTimeAsync(0);
}

describe('protocol attachment recovery', () => {
  it('records a transient dial failure without the error payload and retries', async () => {
    recorded.length = 0;
    fake.connect.mockRejectedValueOnce(new Error('private transport details'));
    await start();
    expect(recorded).toContainEqual({ name: 'web.browser.reconnect' });
    await vi.advanceTimersByTimeAsync(6000);
    expect(fake.connect).toHaveBeenCalledTimes(2);
  });

  it('reports an incompatible dial instead of retrying it', async () => {
    fake.connect.mockRejectedValueOnce(new PoProtocolError({ code: UPDATE_REQUIRED, message: 'incompatible' }));
    await start();
    await vi.advanceTimersByTimeAsync(6000);
    expect(fake.updateRequired).toBe(true);
    expect(fake.connect).toHaveBeenCalledOnce();
  });

  it('releases partial collaboration bindings without dropping the session or logging private errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const release = vi.fn();
    fake.get = vi.fn(async (contract: unknown) => {
      if (contract === PoSessionCollaborationSummaryContract)
        return {
          readSummary: async () => ({ hostMode: 'personal', activeActorIds: [], presentActorIds: [], attention: [] }),
          release: vi.fn(),
        };
      if (contract === PoSessionCollaborationDataContract) return { release };
      if (contract === PoSessionCollaborationContract) throw new Error('private journal details');
      return { release: vi.fn() };
    });
    try {
      await start();
      expect(release).toHaveBeenCalledOnce();
      expect(fake.refs[0]!.release).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([['Optional session collaboration is unavailable.']]);
    } finally {
      fake.get = undefined;
    }
  });
  it('forwards a settings projection to the qualified session store on the live binding', async () => {
    await start();
    const settingsSwitch = { id: 'switch', phase: 'waiting', from: {}, to: { thinking: ['high'] }, retryable: false };
    state.change((draft) => {
      draft.presentation = {
        revision: 1,
        dropped: 0,
        events: [],
        projections: [{ sequence: 1, frame: { type: 'settings_switch', settingsSwitch } }],
      };
    });
    expect(fake.applySettingsSwitch).toHaveBeenLastCalledWith('session-1', settingsSwitch);
  });
  it('retries a restarting session and publishes subsequent updates without reconnecting the hub socket', async () => {
    await start();
    const unregistered = Promise.reject(new Error('replacement is not registered yet'));
    // Prevent an unhandled rejection until the runtime consumes the original promise on retry.
    unregistered.catch(() => undefined);
    fake.nextReady.push(unregistered);
    lose();
    expect(fake.release).not.toHaveBeenCalledWith('session-1');
    expect(fake.refs[0]!.release).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(700);
    expect(fake.hold).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1400);
    expect(fake.hold).toHaveBeenCalledTimes(3);
    expect(fake.connect).toHaveBeenCalledTimes(1);

    const frame = {
      type: 'entry_appended' as const,
      entry: { type: 'message', id: 'new', message: { role: 'user', content: 'live again' } },
    };
    state.change((draft) => {
      draft.presentation = { revision: 1, dropped: 0, events: [{ sequence: 1, frame }], projections: [] };
    });
    expect(fake.applyFrame).toHaveBeenLastCalledWith('session-1', frame, liveFrame);
  });

  it('cancels attachment retries when the page stops focusing the session', async () => {
    await start();
    lose();
    runtime!.focus(null);
    await vi.advanceTimersByTimeAsync(1400);
    expect(fake.hold).toHaveBeenCalledTimes(1);
  });

  it('reloads once per tab when the server needs newer code, saving drafts, and stops redialing', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal('window', { sessionStorage });
    try {
      bindComposerActor('session-1', 'person');
      appendComposerDraft('session-1', 'half a thought');
      const reload = vi.fn(() => expect(storage.get('po:composer-drafts')).toContain('half a thought'));
      runtime = startProtocolRuntime({ reload } as unknown as Location);
      runtime.focus('session-1');
      await vi.advanceTimersByTimeAsync(0);
      // The server refuses the session contract this code was built against.
      const ref = fake.refs[0]!;
      ref.error = new PoProtocolError({ code: UPDATE_REQUIRED, message: 'po.session does not cover the consumer' });
      ref.status('gone');
      await vi.advanceTimersByTimeAsync(1400);
      expect(reload).toHaveBeenCalledOnce();
      expect(recorded).toContainEqual({ name: 'web.browser.update_required' });
      expect(fake.connect).toHaveBeenCalledOnce();
      expect(fake.hold).toHaveBeenCalledOnce();
      runtime.stop();

      // The reloaded page still meets the newer server: it must not reload again or re-open.
      fake.updateRequired = false;
      runtime = startProtocolRuntime({ reload } as unknown as Location);
      runtime.focus('session-1');
      await vi.advanceTimersByTimeAsync(0);
      fake.refs[1]!.error = new PoProtocolError({
        code: UPDATE_REQUIRED,
        message: 'po.session does not cover the consumer',
      });
      fake.refs[1]!.status('gone');
      await vi.advanceTimersByTimeAsync(1400);
      expect(reload).toHaveBeenCalledOnce();
      expect(fake.hold).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets a later update reload again once the hub has gone live', async () => {
    const storage = new Map<string, string>([['po.protocol-mismatch-reload', '1']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    try {
      const reload = vi.fn();
      runtime = startProtocolRuntime({ reload } as unknown as Location);
      await vi.advanceTimersByTimeAsync(0);
      notifyHubConnected();
      expect(storage.has('po.protocol-mismatch-reload')).toBe(false);
      fake.connectionChanged({ state: 'update_required' });
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([200, 401, 403, 404, 500])(
    'preserves startup channels and handles capability probe %i without relaxing authentication',
    async (probeStatus) => {
      const storage = new Map<string, string>();
      vi.stubGlobal('window', {
        sessionStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
          removeItem: (key: string) => storage.delete(key),
        },
      });
      const registrations: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: unknown, init?: RequestInit) => {
          const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as { scope: string };
          registrations.push(body.scope);
          return new Response('{"ok":true}');
        }),
      );
      const http = vi
        .spyOn(sealedHttpSession, 'fetch')
        .mockResolvedValue(Response.json({ devices: [] }, { status: probeStatus }));
      try {
        rememberHostChannelKey(createHostHandshake(NodeWebSecurityCryptoLive).publicKey);
        await expect(restoreSealedSession()).resolves.toBe(true);
        expect(registrations).toEqual(['session', 'protocol', 'http']);
        runtime = startProtocolRuntime({} as Location);
        await vi.waitFor(() => expect(fake.connect).toHaveBeenCalledOnce());
        expect(registrations).toEqual(['session', 'protocol', 'http']);
        expect(fake.probe).toBeTypeOf('function');
        if (probeStatus === 200 || probeStatus === 403) await expect(fake.probe!()).resolves.toBe(true);
        else if (probeStatus === 404) await expect(fake.probe!()).resolves.toBe(false);
        else await expect(fake.probe!()).rejects.toThrow(`Client device probe failed (${probeStatus}).`);
        fake.connected = false;
        fake.connectionChanged({ state: 'disconnected' });
        await vi.advanceTimersByTimeAsync(700);
        await vi.waitFor(() => expect(fake.connect).toHaveBeenCalledTimes(2));
        expect(registrations).toEqual(['session', 'protocol', 'http', 'session', 'protocol', 'http']);
      } finally {
        http.mockRestore();
        runtime?.stop();
        rememberHostChannelKey('');
        resetSealedSessions();
        vi.unstubAllGlobals();
      }
    },
  );

  it('stops reconnecting after restore is refused and hands off to the existing sign-in flow', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 })),
    );
    const signIn = vi.fn();
    const stop = onSealedSignInRequired(signIn);
    try {
      rememberHostChannelKey(createHostHandshake(NodeWebSecurityCryptoLive).publicKey);
      runtime = startProtocolRuntime({} as Location);
      await vi.waitFor(() => expect(signIn).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.connect).not.toHaveBeenCalled();
      expect(fake.dispose).toHaveBeenCalled();
      expect(storage.has('po.channelKey')).toBe(false);
    } finally {
      stop();
      rememberHostChannelKey('');
      resetSealedSessions();
      vi.unstubAllGlobals();
    }
  });

  it('says a model is missing while the host refuses the session, and clears it once connected', async () => {
    const key = PO_CLOUD_HOST_ID + '/no-model';
    const modelMissing = vi.fn(async () => true);
    fake.connect.mockRejectedValueOnce(new Error('refused')).mockRejectedValueOnce(new Error('refused'));
    runtime = startProtocolRuntime({} as Location, undefined, undefined, {
      hostId: PO_CLOUD_HOST_ID,
      restore: async () => true,
      onSignInRequired: () => () => {},
      openLink: () => Promise.reject(new Error('test link')),
      modelMissing,
    });
    runtime.focus('no-model');
    await vi.waitFor(() => expect(modelMissingSessions.state.has(key)).toBe(true));
    // The person connects a model, and the scheduled retry gets in without a reload.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(modelMissingSessions.state.has(key)).toBe(false);
  });

  it('redacts only on a confirmed protocol revocation and terminates the binding', async () => {
    let close!: (code: number) => void;
    const id = 'revoked-test';
    runtime = startProtocolRuntime({} as Location, undefined, undefined, {
      hostId: '00000000-0000-4000-8000-0000000c10d0',
      restore: async () => true,
      onSignInRequired: () => () => {},
      openLink: (listener) => {
        close = listener!;
        return Promise.reject(new Error('test link'));
      },
    });
    runtime.focus(id);
    await vi.advanceTimersByTimeAsync(0);
    const key = '00000000-0000-4000-8000-0000000c10d0/' + id;
    await expect(fake.openLink!()).rejects.toThrow('test link');
    close(4401);
    expect(composerAccess(key).writeAuthority).not.toBe('revoked');
    close(4403);
    expect(composerAccess(key)).toMatchObject({ readAccess: 'redacted_revoked', writeAuthority: 'revoked' });
    expect(fake.dispose).toHaveBeenCalledOnce();
    expect(fake.refs[0]!.release).toHaveBeenCalledOnce();
  });

  it('finishes an in-flight history page on wake and aborts the same reader on refocus', async () => {
    const sessionId = 'session-1';
    const handoff: TranscriptHandoff = { sessionId };
    const page = await sessionRef(Promise.resolve()).readTranscriptPage();
    let finish!: () => void;
    historyRead.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(page);
      }),
    );
    viewports.push(observeTranscriptViewport(sessionId, {} as Element));
    handoff.detach = attachTranscriptHistory(handoff, fake.applyFrame);
    const original = handoff.transcript;
    const signal = historyRead.mock.calls[0]![2]!;
    runtime = startProtocolRuntime({} as Location);
    runtime.focus(sessionId, handoff);
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.reset).toHaveBeenCalledOnce();
    runtime.focus(null, handoff);
    expect(handoff.transcript).toBe(original);
    runtime.focus(sessionId, handoff);
    await vi.advanceTimersByTimeAsync(0);
    expect(historyRead).toHaveBeenCalledOnce();
    runtime.focus('another');
    expect(signal.aborted).toBe(true);
  });

  it('keeps the HTTP reader across reconnect without replaying a detached window', async () => {
    historyRead.mockResolvedValueOnce({
      ...(await sessionRef(Promise.resolve()).readTranscriptPage()),
      newerCursor: 'forward',
    });
    await start();
    expect(fake.reset).toHaveBeenCalledOnce();
    fake.connected = false;
    fake.connectionChanged({ state: 'disconnected' });
    await vi.advanceTimersByTimeAsync(700);
    expect(fake.hold).toHaveBeenCalledTimes(2);
    expect(fake.reset).toHaveBeenCalledOnce();
    expect(historyRead).toHaveBeenCalledOnce();
    expect(historyRead.mock.calls[0]![2]!.aborted).toBe(false);
  });

  it('recovers a disconnected hub and releases the lost binding', async () => {
    await start();
    fake.refs[0]!.status('live');
    // A dropped link turns a live reference back to loading, and the client reports the disconnect.
    fake.connected = false;
    fake.refs[0]!.status('loading');
    fake.connectionChanged({ state: 'disconnected' });
    expect(fake.refs[0]!.release).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(700);
    expect(fake.connect).toHaveBeenCalledTimes(2);
    expect(fake.hold).toHaveBeenCalledTimes(2);
    expect(fake.release).not.toHaveBeenCalledWith('session-1');
    runtime?.focus(null);
    expect(fake.release).toHaveBeenCalledWith('session-1');
  });

  it('does not publish a binding that finishes opening after shutdown', async () => {
    let ready!: () => void;
    fake.nextReady.push(
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
    );
    await start();
    fake.publish.mockClear();
    runtime!.stop();
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.publish).not.toHaveBeenCalled();
    expect(fake.refs[0]!.release).toHaveBeenCalledTimes(1);
  });
  it('reloads history after branch navigation', async () => {
    await start();
    fake.reset.mockClear();
    state.change((draft) => {
      draft.presentation = {
        revision: 1,
        dropped: 0,
        projections: [],
        events: [{ sequence: 1, frame: { type: 'navigation_end' } }],
      };
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.reset).toHaveBeenCalledOnce();
  });
  it('delivers changed presentation projections without requiring a replay', async () => {
    await start();
    state.change((draft) => {
      draft.presentation = {
        revision: 1,
        dropped: 0,
        projections: [],
        events: [{ sequence: 1, frame: { type: 'agent_start' } }],
      };
    });
    fake.order = [];
    fake.applyFrame.mockClear();
    const frame = {
      type: 'extension_ui_request' as const,
      method: 'setStatus' as const,
      statusKey: 'po-profile',
      statusText: 'reviewer',
    };
    state.change((draft) => {
      draft.presentation = {
        revision: 2,
        dropped: 0,
        projections: [{ sequence: 2, frame }],
        events: [{ sequence: 2, frame }],
      };
    });
    expect(fake.order).toEqual(['frame']);
    expect(fake.applyFrame).toHaveBeenCalledExactlyOnceWith('session-1', frame, liveFrame);
  });

  it('replays when the presentation revision regresses even without a ring gap', async () => {
    await start();
    state.change((draft) => {
      draft.presentation = {
        revision: 2,
        dropped: 0,
        projections: [],
        events: [{ sequence: 2, frame: { type: 'agent_start' } }],
      };
    });
    fake.order = [];
    state.change((draft) => {
      draft.presentation = { revision: 1, dropped: 0, projections: [], events: [] };
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.order[0]).toBe('begin');
    expect(fake.order[1]).toBe('reset');
  });
  it('computes jittered exponential backoff delays bounded by 30s', () => {
    expect(PROTOCOL_RECONNECT_BASE_MS).toBe(700);
    expect(PROTOCOL_RECONNECT_MAX_MS).toBe(30_000);
    expect(computeRetryDelayMs(0, { random: () => 0 })).toBe(350);
    expect(computeRetryDelayMs(0, { random: () => 0.5 })).toBe(525);
    expect(computeRetryDelayMs(0, { random: () => 1 })).toBe(700);
    expect(computeRetryDelayMs(1, { random: () => 1 })).toBe(1400);
    expect(computeRetryDelayMs(2, { random: () => 1 })).toBe(2800);
    expect(computeRetryDelayMs(6, { random: () => 1 })).toBe(30_000);
    expect(computeRetryDelayMs(12, { random: () => 0 })).toBe(15_000);
    expect(computeRetryDelayMs(12, { random: () => 1 })).toBe(30_000);
    expect(computeRetryDelayMs(1, { baseMs: 100, maxMs: 250, jitterRatio: 0 })).toBe(200);
    expect(computeRetryDelayMs(3, { baseMs: 100, maxMs: 250, jitterRatio: 0 })).toBe(250);
  });

  it('backs off socket reconnects exponentially with injected budget and resets after success', async () => {
    fake.connect
      .mockRejectedValueOnce(new Error('offline-1'))
      .mockRejectedValueOnce(new Error('offline-2'))
      .mockRejectedValueOnce(new Error('offline-3'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('offline-after-reset'))
      .mockResolvedValue(undefined);
    runtime = startProtocolRuntime({} as Location, undefined, undefined, undefined, 'interactive', {
      reconnect: { minMs: 100, maxMs: 250, random: () => 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.connect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(99);
    expect(fake.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.connect).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(199);
    expect(fake.connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.connect).toHaveBeenCalledTimes(3);

    // Capped at maxMs (250) on attempt 2.
    await vi.advanceTimersByTimeAsync(249);
    expect(fake.connect).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.connect).toHaveBeenCalledTimes(4);

    // Disconnect after a successful connect starts fresh from baseMs (100).
    fake.connected = false;
    fake.connectionChanged({ state: 'disconnected' });
    await vi.advanceTimersByTimeAsync(99);
    expect(fake.connect).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.connect).toHaveBeenCalledTimes(5);
  });

  it('redials once, at once, when the page returns to the foreground during backoff', async () => {
    fake.connect.mockRejectedValueOnce(new Error('offline-1')).mockRejectedValueOnce(new Error('offline-2'));
    await start();
    await vi.advanceTimersByTimeAsync(700);
    expect(fake.connect).toHaveBeenCalledTimes(2);

    // The second failure waits at least 1.1s; both foreground signals arrive long before that.
    await vi.advanceTimersByTimeAsync(100);
    resumeReconnects();
    resumeReconnects();
    expect(fake.connect).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.connect).toHaveBeenCalledTimes(3);
  });

  it('holds a redial while the page is hidden and runs it once in the foreground', async () => {
    await start();
    try {
      pauseReconnects();
      fake.connected = false;
      fake.connectionChanged({ state: 'disconnected' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.connect).toHaveBeenCalledOnce();
    } finally {
      resumeReconnects();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.connect).toHaveBeenCalledTimes(2);
  });

  it.each(['sign-in', 'update', 'stop'] as const)('never redials after %s, even in the foreground', async (halt) => {
    let requireSignIn!: () => void;
    fake.connect.mockRejectedValueOnce(new Error('offline'));
    runtime = startProtocolRuntime({} as Location, undefined, undefined, {
      hostId: PO_CLOUD_HOST_ID,
      restore: async () => true,
      onSignInRequired: (listener) => {
        requireSignIn = listener;
        return () => {};
      },
      openLink: () => Promise.reject(new Error('test link')),
    });
    await vi.advanceTimersByTimeAsync(0);
    const previous = sessionsStore.state;
    try {
      if (halt === 'sign-in') requireSignIn();
      else if (halt === 'update') fake.connectionChanged({ state: 'update_required' });
      else runtime.stop();
      fake.connectionChanged({ state: 'disconnected' });
      resumeReconnects();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.connect).toHaveBeenCalledOnce();
    } finally {
      sessionsStore.setState(() => previous);
    }
  });

  it('paces session registration retries independently of socket reconnect count', async () => {
    runtime = startProtocolRuntime({} as Location, undefined, undefined, undefined, 'interactive', {
      reconnect: { minMs: 100, maxMs: 500, random: () => 0 },
      registration: { baseMs: 400, maxMs: 2000, jitterRatio: 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    runtime.focus('session-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.hold).toHaveBeenCalledTimes(1);

    // Repeated socket disconnects advance reconnect backoff without inflating registration backoff.
    fake.connected = false;
    fake.connectionChanged({ state: 'disconnected' });
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.connect).toHaveBeenCalledTimes(2);
    expect(fake.hold).toHaveBeenCalledTimes(2);

    // Session registration retry uses its own baseMs (400), not reconnect baseMs (100).
    const unregistered = Promise.reject(new Error('not registered'));
    unregistered.catch(() => undefined);
    fake.nextReady.push(unregistered);
    fake.refs[1]!.status('gone');
    await vi.advanceTimersByTimeAsync(399);
    expect(fake.hold).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.hold).toHaveBeenCalledTimes(3);

    // Second registration failure backs off to 800ms independently of socket connect count.
    await vi.advanceTimersByTimeAsync(799);
    expect(fake.hold).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.hold).toHaveBeenCalledTimes(4);
    expect(fake.connect).toHaveBeenCalledTimes(2);
  });

  it('reconciles state on reconnect without auto-submitting uncertain mutations', async () => {
    const submit = vi.fn();
    const lookupReceipt = vi.fn();
    const readTranscriptItems = vi.fn(sessionRef(Promise.resolve()).readTranscriptPage);
    fake.get = vi.fn(async () => ({
      submit,
      lookupReceipt,
      readTranscriptItems,
      release: vi.fn(),
    }));
    viewports.push(observeTranscriptViewport('session-1', {} as Element));
    runtime = startProtocolRuntime({} as Location, undefined, undefined, undefined, 'interactive', {
      reconnect: { minMs: 100, maxMs: 500, random: () => 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    runtime.focus('session-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.reset).toHaveBeenCalledTimes(1);

    fake.connected = false;
    fake.connectionChanged({ state: 'disconnected' });
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.connect).toHaveBeenCalledTimes(2);
    expect(fake.hold).toHaveBeenCalledTimes(2);
    expect(fake.reset).toHaveBeenCalledTimes(2);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('explicit host protocol ownership', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const foreignId = '22222222-2222-4222-8222-222222222222';
  const host = () => ({
    hostId,
    openLink: async () => {
      throw new Error('The protocol client is mocked in this fixture.');
    },
    restore: vi.fn(async () => true),
    onSignInRequired: vi.fn(() => vi.fn()),
  });

  it('opens a read-only prompt receipt only for reconciliation and releases it', async () => {
    const lookupReceipt = vi.fn(async () => ({ status: 'not_seen' }));
    const release = vi.fn();
    fake.lookup = undefined;
    fake.get = vi.fn(async (contract: unknown) =>
      contract === PoSessionPromptReceiptContract ? { lookupReceipt, release } : { release: vi.fn() },
    );
    try {
      runtime = startProtocolRuntime({} as Location, undefined, undefined, host());
      runtime.focus('session-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.get).not.toHaveBeenCalledWith(PoSessionPromptReceiptContract, expect.anything());
      const lookup = () => fake.lookup?.('client:1');
      await expect(lookup()).resolves.toEqual({ status: 'not_seen' });
      expect(fake.get).toHaveBeenCalledWith(PoSessionPromptReceiptContract, { sessionId: 'session-1' });
      expect(lookupReceipt).toHaveBeenCalledWith({ clientRequestId: 'client:1' }, { signal: expect.anything() });
      expect(release).toHaveBeenCalledOnce();
    } finally {
      fake.get = undefined;
    }
  });

  it.each([
    [hostId, 5],
    [PO_CLOUD_HOST_ID, 4],
  ] as const)('binds focused sidecars and excludes Cloud consult on %s', async (route, count) => {
    const readRoom = vi.fn(async () => ({
      actorId: 'person',
      state: 'on',
      audienceRevision: 1,
      participationRevision: 1,
      canInteract: true,
      canOwnSession: false,
    }));
    const readPeopleJournalPage = vi.fn(async () => ({ events: [] }));
    const release = vi.fn();
    const readTranscriptItems = vi.fn(sessionRef(Promise.resolve()).readTranscriptPage);
    fake.get = vi.fn(async (contract: unknown) =>
      [
        PoSessionCollaborationAddressedContract,
        PoSessionCollaborationDataContract,
        PoSessionCollaborationContract,
        PoSessionCollaborationDeliveryContract,
        PoSessionConsultContract,
      ].some((sidecar) => sidecar === contract)
        ? { readRoom, readPeopleJournalPage, release }
        : { readTranscriptItems, release: vi.fn() },
    );
    try {
      runtime = startProtocolRuntime({} as Location, undefined, undefined, { ...host(), hostId: route });
      runtime.focus('session-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.get).toHaveBeenCalledWith(PoSessionCollaborationDataContract, { sessionId: 'session-1' });
      expect(readRoom).toHaveBeenCalledOnce();
      expect(readPeopleJournalPage).toHaveBeenCalledOnce();
      runtime.focus(null);
      await vi.advanceTimersByTimeAsync(6000);
      expect(release).toHaveBeenCalledTimes(count);
      if (route !== hostId) expect(fake.get).not.toHaveBeenCalledWith(PoSessionConsultContract, expect.anything());
      expect(readPeopleJournalPage).toHaveBeenCalledOnce();
    } finally {
      fake.get = undefined;
    }
  });

  it('holds only a local wire identity while retaining a qualified presentation identity', async () => {
    const selected = host();
    runtime = startProtocolRuntime({} as Location, undefined, undefined, selected);
    runtime.focus('session-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.hold).toHaveBeenCalledWith(expect.anything(), { sessionId: 'session-1' });
    expect(fake.applyFrame).toHaveBeenCalledWith(
      `${hostId}/session-1`,
      { type: 'bridge_status', state: 'attached' },
      liveFrame,
    );
    expect(selected.restore).toHaveBeenCalledExactlyOnceWith(false);
    expect(selected.onSignInRequired).toHaveBeenCalledOnce();
    expect(() => runtime!.focus(`${foreignId}/session-1`)).toThrow('another host');
  });

  it('marks only its host update-required instead of reloading the cockpit', async () => {
    const reload = vi.fn();
    runtime = startProtocolRuntime({ reload } as unknown as Location, undefined, undefined, host());
    runtime.focus(`${hostId}/session-1`);
    await vi.advanceTimersByTimeAsync(0);
    const previous = sessionsStore.state;
    try {
      fake.connectionChanged({ state: 'update_required' });
      expect(reload).not.toHaveBeenCalled();
      expect(sessionsStore.state.updateRequired).toBe(previous.updateRequired);
      expect(sessionsStore.state.updateRequiredHosts).toEqual({ ...previous.updateRequiredHosts, [hostId]: true });
    } finally {
      sessionsStore.setState(() => previous);
    }
  });

  it('does not connect when this host cannot restore its own channel', async () => {
    const selected = host();
    selected.restore.mockResolvedValue(false);
    runtime = startProtocolRuntime({} as Location, undefined, undefined, selected);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.connect).not.toHaveBeenCalled();
    runtime.stop();
    await vi.advanceTimersByTimeAsync(1400);
    expect(selected.restore).toHaveBeenCalledOnce();
  });
});

describe('public read-only transcript watcher', () => {
  const previous = sessionsStore.state;
  const stops: Array<() => void> = [];
  function pin(id: string) {
    viewports.push(observeTranscriptViewport(id, {} as Element));
    const stop = watchDashboardTranscriptReadOnly(id);
    stops.push(stop);
    return stop;
  }
  beforeEach(() => {
    vi.stubGlobal('window', { location: {} });
    bindDashboardReadOnlyTranscriptWatcher(watchLocalTranscriptReadOnly);
    applySessionsSnapshot({
      sessions: ['C', 'D', 'E', '00000000-0000-4000-8000-0000000c10d0/session'].map((id) => ({
        id,
        createdAt: '2026-01-01',
      })),
    });
  });
  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
    sessionsStore.setState(() => previous);
    offlineOutboxStore.setState(() => []);
    fake.get = undefined;
    vi.unstubAllGlobals();
  });
  it('keeps one visible HTTP read through stop, wake and removal', async () => {
    const stop = watchDashboardTranscriptReadOnly('C');
    stops.push(stop);
    await vi.advanceTimersByTimeAsync(0);
    expect(historyRead).not.toHaveBeenCalled();
    const setDormant = (dormant: boolean) =>
      applySessionsSnapshot({ sessions: [{ id: 'C', createdAt: '2026-01-01', dormant }] });
    setDormant(true);
    expect(fake.refs[0]!.release).toHaveBeenCalledOnce();
    viewports.push(observeTranscriptViewport('C', {} as Element));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.reset).toHaveBeenCalledOnce();
    const signal = historyRead.mock.calls[0]![2]!;
    setDormant(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.hold).toHaveBeenCalledTimes(2);
    expect(historyRead).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    setDormant(true);
    expect(signal.aborted).toBe(false);
    stop();
    expect(signal.aborted).toBe(true);
  });

  it('streams transcript entries without forwarding controls and stops on removal', async () => {
    pin('C');
    await vi.advanceTimersByTimeAsync(0);
    const frame = {
      type: 'entry_appended' as const,
      entry: { type: 'message', id: 'new', message: { role: 'user', content: 'hello' } },
    };
    state.change((draft) => {
      draft.presentation = { revision: 1, dropped: 0, events: [{ sequence: 1, frame }], projections: [] };
    });
    expect(fake.applyFrame.mock.calls).toEqual([['C', frame, liveFrame]]);
    applySessionsSnapshot({ sessions: [] });
    expect(fake.refs[0]!.release).toHaveBeenCalledOnce();
  });
  it('shares two admitted local readers and ignores remote, missing and excess sessions', () => {
    pin('00000000-0000-4000-8000-0000000c10d0/session');
    pin('missing');
    const first = pin('C');
    const last = pin('C');
    pin('D');
    pin('E');
    expect(fake.hold).toHaveBeenCalledTimes(2);
    first();
    first();
    expect(fake.refs[0]!.release).not.toHaveBeenCalled();
    last();
    expect(fake.refs[0]!.release).toHaveBeenCalledOnce();
    pin('E');
    expect(fake.hold).toHaveBeenCalledTimes(3);
  });
  it('releases each previous reader synchronously before promotion or demotion', async () => {
    await start();
    pin('C');
    runtime!.focus('C');
    expect(fake.refs[1]!.release.mock.invocationCallOrder[0]).toBeLessThan(fake.hold.mock.invocationCallOrder[2]!);
    runtime!.focus('session-1');
    expect(fake.refs[2]!.release.mock.invocationCallOrder[0]).toBeLessThan(fake.hold.mock.invocationCallOrder[3]!);
    expect(fake.hold.mock.calls.slice(1).map((call) => call[1])).toEqual(
      ['C', 'C', 'C', 'session-1'].map((sessionId) => ({ sessionId })),
    );
    expect(fake.commands.mock.calls).toEqual([['session-1'], ['C'], ['session-1']]);
  });
  it('reconnects without touching the focused binding or delivering queued prompts', async () => {
    await start();
    const submit = vi.fn();
    const readTranscriptItems = vi.fn(sessionRef(Promise.resolve()).readTranscriptPage);
    fake.get = vi.fn(async () => ({ readTranscriptItems, submit, release: vi.fn() }));
    bindComposerActor('C', 'person');
    expect((await enqueueOfflinePrompt({ authority: 'local', sessionId: 'C', message: 'queued' })).ok).toBe(true);
    const queued = offlineOutboxStore.state;
    const stop = pin('C');
    fake.refs[1]!.status('live');
    await vi.advanceTimersByTimeAsync(0);
    lose();
    await vi.advanceTimersByTimeAsync(700);
    fake.refs[2]!.status('live');
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(readTranscriptItems).not.toHaveBeenCalled();
    expect(fake.get).not.toHaveBeenCalled();
    expect(historyRead.mock.calls.filter(([id]) => id === 'C')).toHaveLength(2);
    expect(fake.settings).not.toHaveBeenCalled();
    expect(fake.commands.mock.calls).toEqual([['session-1']]);
    expect(fake.refs[0]!.release).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(offlineOutboxStore.state).toBe(queued);
  });
});

it('subscribes before revalidation and isolates replacement bindings and hidden panels', () => {
  const order: string[] = [];
  const signals: AbortSignal[] = [];
  const stop = watchPanelReads(
    'host/s',
    () => {
      order.push('subscribe');
      return () => order.push('unsubscribe');
    },
    (signal, live) => {
      signals.push(signal);
      order.push(live ? 'live' : 'saved');
    },
  );
  const other = bindPanelReads('other/s');
  const first = bindPanelReads('host/s');
  expect(signals[0]?.aborted).toBe(true);
  const second = bindPanelReads('host/s');
  first();
  expect(signals[1]?.aborted).toBe(true);
  expect(signals[2]?.aborted).toBe(false);
  second();
  expect(signals[2]?.aborted).toBe(true);
  stop();
  other();
  bindPanelReads('host/s')();
  expect(order).toEqual(['saved', 'subscribe', 'live', 'unsubscribe', 'subscribe', 'live', 'unsubscribe']);
});
