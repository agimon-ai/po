import { PoComputerUseHostError, type PoHubChannelHost, type PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { createComputerUseChannel } from '../../src/services/webComputerUseChannel';
import { COMPUTER_USE_ROUTES, type ComputerUseSessionView } from '../../src/types/computerUseApi';

const scope: PoHubSessionScope = { sessionId: 'session-1', cwd: '/repo' };
const DESKTOP_UNAVAILABLE = 'Po Desktop computer use is unavailable.';

function state(
  phase: ComputerUseSessionView['phase'],
  extra: Partial<ComputerUseSessionView> = {},
): ComputerUseSessionView {
  return { sessionId: scope.sessionId, revision: 1, wake: 1, phase, ...extra };
}

function fixture(initial: ComputerUseSessionView = state('inactive'), desktop = true) {
  let current = initial;
  let activation: unknown = null;
  let authorization: unknown = null;
  let pending: unknown = null;
  let listener: ((payload: unknown) => void) | undefined;
  const failures = new Map<string, { status: number; error: string; remaining: number }>();
  const publish = vi.fn();
  const publishToConnection = vi.fn();
  const onNotice = vi.fn();
  const unsubscribe = vi.fn();
  const desktopRequest = vi.fn(async (_scope: PoHubSessionScope, request: { operation: string }): Promise<unknown> => {
    if (request.operation === 'activate') return { grantId: 'grant-1' };
    if (request.operation === 'status') return { ownedBySession: true };
    if (request.operation === 'stop')
      return { stopped: true, artifact: { artifactId: 'artifact-1', status: 'ready', sizeBytes: 10 } };
    return { ok: true };
  });
  const requestSessionApi = vi.fn(async (_scope: PoHubSessionScope, request: { path: string; body?: string }) => {
    const failure = failures.get(request.path);
    if (failure !== undefined && failure.remaining-- > 0)
      return Response.json({ error: failure.error }, { status: failure.status });
    switch (request.path) {
      case COMPUTER_USE_ROUTES.hubState:
        return Response.json(current);
      case COMPUTER_USE_ROUTES.hubActivation:
        return Response.json(activation);
      case COMPUTER_USE_ROUTES.hubAuthorization:
        return Response.json(authorization);
      case COMPUTER_USE_ROUTES.hubNext: {
        const result = pending;
        pending = null;
        return Response.json(result);
      }
      case COMPUTER_USE_ROUTES.hubRequestStop:
        current = state('stopping');
        return Response.json(current);
      case COMPUTER_USE_ROUTES.hubStop:
        current = request.body && JSON.parse(request.body).host ? state('active') : state('inactive');
        return Response.json(current);
      default:
        return Response.json({ ok: true });
    }
  });
  const host = {
    directEvents: {
      publish: vi.fn(),
      subscribe: vi.fn((_type: string, _sessionId: string, callback: (payload: unknown) => void) => {
        listener = callback;
        return unsubscribe;
      }),
      close: vi.fn(),
    },
    publish,
    publishToConnection,
    onNotice,
    requestSessionApi,
    ...(desktop ? { computerUse: { available: true, request: desktopRequest } } : {}),
  } as unknown as PoHubChannelHost;
  const channel = createComputerUseChannel();
  const source = channel.start(host);
  return {
    channel,
    source,
    host,
    publish,
    publishToConnection,
    onNotice,
    unsubscribe,
    desktopRequest,
    requestSessionApi,
    failRequests: (path: string, status: number, error: string, remaining = 1) =>
      failures.set(path, { status, error, remaining }),
    announce: (payload: unknown) => listener?.(payload),
    setState: (value: ComputerUseSessionView) => (current = value),
    setActivation: (value: unknown) => (activation = value),
    setAuthorization: (value: unknown) => (authorization = value),
    setPending: (value: unknown) => (pending = value),
  };
}

describe('computer-use hub channel', () => {
  it('admits separate background sessions without admitting exclusive control, then releases them independently', async () => {
    const test = fixture();
    const sessions = new Map<string, ComputerUseSessionView>();
    test.requestSessionApi.mockImplementation(async ({ sessionId }, request) => {
      const current = sessions.get(sessionId)!;
      if (request.path === COMPUTER_USE_ROUTES.hubState) return Response.json(current);
      if (request.path === COMPUTER_USE_ROUTES.hubActivation) return Response.json({ execution: current.execution });
      if (request.path === COMPUTER_USE_ROUTES.hubStop) {
        sessions.set(sessionId, {
          ...current,
          revision: current.revision + 1,
          phase: JSON.parse(request.body!).host ? 'active' : 'failed',
        });
        return Response.json(sessions.get(sessionId));
      }
      return Response.json(null);
    });
    test.desktopRequest.mockImplementation(async ({ sessionId }, request) =>
      request.operation === 'activate' ? { grantId: `grant-${sessionId}` } : { ownedBySession: true },
    );
    const add = async (sessionId: string, background: boolean, success: boolean) => {
      sessions.set(
        sessionId,
        state('awaiting_confirmation', { sessionId, ...(background ? { execution: 'background' as const } : {}) }),
      );
      test.source.sessionAdded?.({ ...scope, sessionId });
      await vi.waitFor(() => expect(sessions.get(sessionId)?.phase).toBe(success ? 'active' : 'failed'));
    };
    try {
      await add('a', true, true);
      await add('b', true, true);
      await add('c', false, false);
      test.source.sessionRemoved?.('a');
      await add('d', false, false);
      test.source.sessionRemoved?.('b');
      await add('e', false, true);
      await add('f', true, false);
      expect(
        test.desktopRequest.mock.calls.filter(([, op]) => op.operation === 'activate').map(([s]) => s.sessionId),
      ).toEqual(['a', 'b', 'e']);
    } finally {
      test.source.close();
    }
  });

  it('publishes session state, ignores legacy and unknown commands, and releases a removed session', async () => {
    const test = fixture();
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() =>
      expect(test.publish).toHaveBeenCalledWith(scope.sessionId, { state: state('inactive'), targets: [] }),
    );
    test.channel.receive?.({ ...scope }, { action: 'targets' }, { connectionId: 'c1', desktopAuthorized: true });
    expect(test.desktopRequest).not.toHaveBeenCalled();
    test.channel.receive?.(scope, { action: 'unknown' }, { connectionId: 'c1', desktopAuthorized: true });
    test.announce({ sessionId: 'other', revision: 2, wake: 2, phase: 'active' });
    expect(test.source.payloadFor(scope)).toEqual({ state: state('inactive'), targets: [] });
    test.source.sessionRemoved?.(scope.sessionId);
    expect(test.unsubscribe).toHaveBeenCalledOnce();
    expect(test.source.payloadFor(scope)).toBeUndefined();
    test.source.close();
  });

  it('activates a pending grant, handles a broker action, and stops on removal', async () => {
    const test = fixture(state('awaiting_confirmation'));
    test.setActivation({ requestId: 'request-1' });
    test.setAuthorization({ grantId: 'grant-1' });
    test.setPending({ id: 'pending-1', operation: 'act', grantId: 'grant-1', sequence: 2, payload: { click: true } });
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() =>
      expect(test.desktopRequest).toHaveBeenCalledWith(scope, expect.objectContaining({ operation: 'act' })),
    );
    expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' }, targets: [] });
    expect(test.requestSessionApi).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ path: COMPUTER_USE_ROUTES.hubComplete, method: 'POST' }),
    );
    test.source.sessionRemoved?.(scope.sessionId);
    await vi.waitFor(() =>
      expect(test.desktopRequest).toHaveBeenCalledWith(scope, { operation: 'stop', payload: { grantId: 'grant-1' } }),
    );
    test.source.close();
  });

  it('retries only pre-dispatch readiness failures without repeating native activation or broker actions', async () => {
    const test = fixture(state('awaiting_confirmation'));
    test.setActivation({ requestId: 'request-1' });
    test.setPending({ id: 'pending-1', operation: 'act', grantId: 'grant-1', sequence: 2, payload: { click: true } });
    for (const path of [
      COMPUTER_USE_ROUTES.hubState,
      COMPUTER_USE_ROUTES.hubActivation,
      COMPUTER_USE_ROUTES.hubStop,
      COMPUTER_USE_ROUTES.hubComplete,
    ])
      test.failRequests(path, 503, 'Session selection is not ready.');
    test.source.sessionAdded?.(scope);
    await vi.waitFor(
      () => {
        expect(
          test.requestSessionApi.mock.calls.filter(([, request]) => request.path === COMPUTER_USE_ROUTES.hubComplete),
        ).toHaveLength(2);
      },
      { timeout: 2_000 },
    );
    expect(test.desktopRequest.mock.calls.filter(([, request]) => request.operation === 'activate')).toHaveLength(1);
    expect(test.desktopRequest.mock.calls.filter(([, request]) => request.operation === 'act')).toHaveLength(1);
    const completions = test.requestSessionApi.mock.calls.filter(
      ([, request]) => request.path === COMPUTER_USE_ROUTES.hubComplete,
    );
    expect(completions[0]?.[1].body).toBe(JSON.stringify({ id: 'pending-1', result: { ok: true } }));
    expect(completions[1]?.[1].body).toBe(completions[0]?.[1].body);
    expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } });
    expect(test.onNotice).not.toHaveBeenCalled();
    test.source.close();
  });

  it('completes automatic expiry after transient readiness failure without stopping the host twice', async () => {
    const test = fixture(state('active', { expiresAt: Date.now() - 1 }));
    test.setAuthorization({ grantId: 'grant-1' });
    test.failRequests(COMPUTER_USE_ROUTES.hubStop, 503, 'Session selection is not ready.');
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
    expect(test.desktopRequest.mock.calls.filter(([, request]) => request.operation === 'stop')).toHaveLength(1);
    expect(
      test.requestSessionApi.mock.calls.filter(([, request]) => request.path === COMPUTER_USE_ROUTES.hubStop),
    ).toHaveLength(2);
    expect(test.onNotice).not.toHaveBeenCalled();
    test.source.close();
  });

  it.each([
    [503, 'Service unavailable.'],
    [503, 'Session selection changed before dispatch.'],
    [403, 'Session selection is not ready.'],
    [403, 'Forbidden.'],
  ])('does not retry HTTP %i with error %s', async (status, error) => {
    const test = fixture();
    test.failRequests(COMPUTER_USE_ROUTES.hubState, status, error);
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining(error)));
    expect(test.requestSessionApi).toHaveBeenCalledTimes(1);
    expect(test.desktopRequest).not.toHaveBeenCalled();
    test.source.close();
  });

  it.each([503, 403])('does not replay a stop POST after HTTP %i', async (status) => {
    const test = fixture(state('stopping'));
    test.setAuthorization({ grantId: 'grant-1' });
    test.failRequests(COMPUTER_USE_ROUTES.hubStop, status, 'Stop denied.');
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('Stop denied.')));
    expect(
      test.requestSessionApi.mock.calls.filter(([, request]) => request.path === COMPUTER_USE_ROUTES.hubStop),
    ).toHaveLength(1);
    expect(test.desktopRequest.mock.calls.filter(([, request]) => request.operation === 'stop')).toHaveLength(1);
    test.source.close();
  });

  it('bounds readiness retries when the gate remains unavailable', async () => {
    const test = fixture();
    test.failRequests(COMPUTER_USE_ROUTES.hubState, 503, 'Session selection is not ready.', 10);
    test.source.sessionAdded?.(scope);
    await vi.waitFor(
      () => expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('Session selection is not ready.')),
      { timeout: 2_000 },
    );
    expect(test.requestSessionApi).toHaveBeenCalledTimes(5);
    test.source.close();
  });

  it.each(['close', 'remove'])('stops readiness retries on %s', async (action) => {
    const test = fixture();
    test.failRequests(COMPUTER_USE_ROUTES.hubState, 503, 'Session selection is not ready.', 10);
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.requestSessionApi).toHaveBeenCalledTimes(1));
    if (action === 'close') test.source.close();
    else test.source.sessionRemoved?.(scope.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(test.requestSessionApi).toHaveBeenCalledTimes(1);
    expect(test.desktopRequest).not.toHaveBeenCalled();
    expect(test.source.payloadFor(scope)).toBeUndefined();
    test.source.close();
  });

  it('expires an active grant and processes explicit stop commands', async () => {
    const test = fixture(state('active', { expiresAt: Date.now() - 1 }));
    test.setAuthorization({ grantId: 'grant-1' });
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
    expect(test.requestSessionApi).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        path: COMPUTER_USE_ROUTES.hubStop,
        body: JSON.stringify({
          stoppedGrantId: 'grant-1',
          artifact: { artifactId: 'artifact-1', status: 'ready', sizeBytes: 10 },
        }),
      }),
    );
    test.setState(state('stopping'));
    test.channel.receive?.(scope, { action: 'stop' }, { connectionId: 'c1', desktopAuthorized: true });
    await vi.waitFor(() =>
      expect(test.requestSessionApi).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ path: COMPUTER_USE_ROUTES.hubStop, method: 'POST' }),
      ),
    );
    test.source.close();
  });

  it('declines a pending activation and lists no targets without a Desktop host', async () => {
    const test = fixture(state('awaiting_confirmation'), false);
    test.setActivation({ requestId: 'request-1' });
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() =>
      expect(test.requestSessionApi).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          path: COMPUTER_USE_ROUTES.hubStop,
          method: 'POST',
          body: JSON.stringify({ error: DESKTOP_UNAVAILABLE }),
        }),
      ),
    );
    expect(test.desktopRequest).not.toHaveBeenCalled();
    expect(test.onNotice).not.toHaveBeenCalled();

    test.channel.receive?.(scope, { action: 'targets' }, { connectionId: 'c1', desktopAuthorized: true });
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toEqual({ state: state('inactive'), targets: [] }));
    expect(test.onNotice).not.toHaveBeenCalled();
    test.source.close();
  });

  it('carries a typed Desktop error across the channel to the broker completion', async () => {
    const test = fixture(state('active'));
    test.setAuthorization({ grantId: 'grant-1' });
    test.setPending({ id: 'pending-1', operation: 'act', grantId: 'grant-1', sequence: 2, payload: { click: true } });
    const details = { preExecution: true, authoritativeNextSequence: 2 } as const;
    const typed = new PoComputerUseHostError({ code: 'stale_request', message: 'Fence refused.', details });
    test.desktopRequest.mockImplementation(async (_scope, request) => {
      if (request.operation === 'status') return { ownedBySession: true };
      throw typed;
    });
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() =>
      expect(test.requestSessionApi).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ path: COMPUTER_USE_ROUTES.hubComplete, method: 'POST' }),
      ),
    );
    const completion = test.requestSessionApi.mock.calls.find(
      ([, request]) => request.path === COMPUTER_USE_ROUTES.hubComplete,
    )?.[1];
    expect(JSON.parse(completion?.body ?? '{}')).toMatchObject({
      id: 'pending-1',
      error: 'Fence refused.',
      details,
    });
    expect(JSON.parse(completion?.body ?? '{}')).toMatchObject({ code: 'stale_request' });
    test.source.close();
  });

  it('serves status and Stop to an ordinary session-authenticated connection through /hub/request-stop', async () => {
    const test = fixture(state('active'));
    test.setAuthorization({ grantId: 'grant-1' });
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } }));
    const connection = { connectionId: 'c2', computerUseAuthorized: true };
    test.channel.receive?.(scope, { action: 'status' }, connection);
    test.channel.receive?.(scope, { action: 'stop' }, connection);
    await vi.waitFor(() =>
      expect(test.requestSessionApi).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ path: '/hub/request-stop', method: 'POST' }),
      ),
    );
    await vi.waitFor(() =>
      expect(test.requestSessionApi).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ path: COMPUTER_USE_ROUTES.hubStop, method: 'POST' }),
      ),
    );
    expect(test.desktopRequest).toHaveBeenCalledWith(scope, { operation: 'stop', payload: { grantId: 'grant-1' } });
    expect(test.onNotice).not.toHaveBeenCalled();
    test.source.close();
  });

  it('leaves non-interactive and viewer frames gated by the core protocol', async () => {
    const test = fixture(state('active'));
    test.setAuthorization({ grantId: 'grant-1' });
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } }));
    const before = test.requestSessionApi.mock.calls.length;
    for (const action of ['status', 'stop'])
      test.channel.receive?.(scope, { action }, { connectionId: 'viewer', sessionOwner: false } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(test.requestSessionApi.mock.calls.length).toBe(before);
    expect(test.desktopRequest.mock.calls.filter(([, request]) => request.operation === 'stop')).toHaveLength(0);
    test.source.close();
  });

  it('rejects the legacy targets channel command and exposes no public setup command', async () => {
    const test = fixture();
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toBeDefined());
    const connection = { connectionId: 'c1', desktopAuthorized: true, computerUseAuthorized: true };
    test.channel.receive?.(scope, { action: 'targets' }, connection);
    test.channel.receive?.(scope, { action: 'setup' }, connection);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(test.desktopRequest).not.toHaveBeenCalled();
    expect(test.source.payloadFor(scope)).toEqual({ state: state('inactive'), targets: [] });
    test.source.close();
  });

  it('cancels an in-flight activation when the session is removed', async () => {
    const test = fixture(state('awaiting_confirmation'));
    test.setActivation({ requestId: 'request-1' });
    let signal: AbortSignal | undefined;
    test.desktopRequest.mockImplementation(
      (_scope, request) =>
        new Promise((_resolve, reject) => {
          signal = (request as { signal?: AbortSignal }).signal;
          signal?.addEventListener('abort', () => reject(new Error('Activation cancelled.')));
        }),
    );
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(signal).toBeDefined());
    test.source.sessionRemoved?.(scope.sessionId);
    expect(signal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(test.source.payloadFor(scope)).toBeUndefined();
    expect(
      test.requestSessionApi.mock.calls.filter(([, request]) => request.path === COMPUTER_USE_ROUTES.hubStop),
    ).toHaveLength(0);
    test.source.close();
  });

  it('stops a late non-cooperative grant after removal without publishing it into a remount', async () => {
    const test = fixture(state('awaiting_confirmation'));
    test.setActivation({ requestId: 'late' });
    let release!: () => void;
    test.desktopRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ grantId: 'late-grant' });
        }),
    );
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.desktopRequest).toHaveBeenCalledOnce());
    test.source.sessionRemoved?.(scope.sessionId);
    test.setState(state('inactive'));
    test.source.sessionAdded?.({ ...scope });
    release();
    await vi.waitFor(() =>
      expect(test.desktopRequest).toHaveBeenCalledWith(scope, {
        operation: 'stop',
        payload: { grantId: 'late-grant' },
      }),
    );
    expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } });
    expect(
      test.requestSessionApi.mock.calls.filter(([, request]) => request.path === COMPUTER_USE_ROUTES.hubStop),
    ).toHaveLength(0);
    test.source.close();
  });
  it('stops a known local grant even when broker authorization is missing', async () => {
    const test = fixture(state('awaiting_confirmation'));
    test.setActivation({ requestId: 'request-1' });
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } }));
    test.announce(state('stopping'));
    await vi.waitFor(() => expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
    test.source.close();
    expect(test.desktopRequest).toHaveBeenCalledTimes(2);
    expect(test.desktopRequest).toHaveBeenLastCalledWith(scope, { operation: 'stop', payload: { grantId: 'grant-1' } });
  });

  it.each(['missing', 'committed', 'delayed'])(
    'reconciles an uncertain activation receipt before Stop (%s)',
    async (outcome) => {
      const test = fixture(state('awaiting_confirmation'));
      test.setActivation({ requestId: 'request-1' });
      if (outcome === 'committed') test.setAuthorization({ grantId: 'grant-1' });
      test.failRequests(COMPUTER_USE_ROUTES.hubStop, 503, 'Receipt unavailable.');
      test.source.sessionAdded?.(scope);
      await vi.waitFor(() =>
        expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('Receipt unavailable.')),
      );
      const beforeStop = test.desktopRequest.mock.calls.length;
      if (outcome === 'delayed') test.setAuthorization({ grantId: 'grant-1' });
      test.channel.receive?.(scope, { action: 'stop' }, { connectionId: 'c1', computerUseAuthorized: true });
      await vi.waitFor(() => expect(test.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
      test.source.sessionRemoved?.(scope.sessionId);
      test.source.close();
      expect(test.desktopRequest.mock.calls.map(([, request]) => request.operation)).toEqual(['activate', 'stop']);
      expect(test.desktopRequest).toHaveBeenLastCalledWith(scope, {
        operation: 'stop',
        payload: { grantId: 'grant-1' },
      });
      expect(beforeStop).toBe(outcome === 'committed' ? 1 : 2);
      expect(
        test.requestSessionApi.mock.calls.filter(
          ([, request]) => request.path === COMPUTER_USE_ROUTES.hubStop && JSON.parse(request.body ?? '{}').host,
        ),
      ).toHaveLength(1);
    },
  );
  it('does not send a second completion when the first receipt is uncertain', async () => {
    const test = fixture(state('active'));
    test.setAuthorization({ grantId: 'grant-1' });
    test.setPending({ id: 'pending-1', operation: 'act', grantId: 'grant-1', sequence: 1, payload: {} });
    test.failRequests(COMPUTER_USE_ROUTES.hubComplete, 503, 'Receipt unavailable.');
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('Receipt unavailable.')));
    expect(
      test.requestSessionApi.mock.calls.filter(([, request]) => request.path === COMPUTER_USE_ROUTES.hubComplete),
    ).toHaveLength(1);
    expect(test.desktopRequest.mock.calls.filter(([, request]) => request.operation === 'act')).toHaveLength(1);
    test.source.close();
  });
  it('reports an invalid state and ignores events after closing', async () => {
    const test = fixture();
    test.setState({} as ComputerUseSessionView);
    test.source.sessionAdded?.(scope);
    await vi.waitFor(() =>
      expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('invalid session state')),
    );
    test.source.close();
    expect(test.source.payloadFor(scope)).toBeUndefined();
  });
});

const owner = {
  connectionId: 'verified',
  desktopAuthorized: true,
  hostOwnerVerified: true,
  interactiveChannel: 'web',
} as const;
const policy = {
  enabled: true,
  liveDesktop: {
    enabled: true,
    control: true,
    hybridInput: false,
    vision: true,
    defaultRetention: 'ephemeral',
    cursorSpeed: 'normal',
  },
} as const;
const proposal = {
  target: { scope: 'window', windowId: '42' },
  durationMinutes: 5,
  reason: 'Review one document',
  capabilities: { vision: true, control: false, hybridInput: false },
  retention: 'ephemeral',
};

const liveActivation = (activationAttemptId: string) => ({
  caller: { locality: 'approval', approvalId: 'owner-approval' },
  requestId: 'request',
  activationAttemptId,
  activationGeneration: 1,
  grantMode: 'live_desktop',
  target: { windowId: '42', windowTitle: 'window', bundleId: 'app', processId: 1, applicationName: 'App' },
  createdAt: Date.now(),
  expiresAt: Date.now() + 60000,
  durationSeconds: 300,
  retention: 'ephemeral',
  recordingAudio: 'none',
  capabilities: proposal.capabilities,
  cursorSpeed: 'normal',
  keepTrace: false,
});

describe('private desktop channel', () => {
  it.each([
    { target: { scope: 'desktop' } },
    { activationGeneration: 0 },
    { caller: { locality: 'browser' } },
    { keepTrace: true },
    { recordingAudio: 'system' },
    { capabilities: { vision: true, control: true, hybridInput: true } },
    { expiresAt: 1 },
  ])('rejects invalid or out-of-policy frozen Live requests: %j', async (extra) => {
    const t = fixture(state('awaiting_confirmation'));
    Object.assign(t.host.computerUse!, { policy });
    t.setActivation({ ...liveActivation('attempt'), ...extra });
    t.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(t.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
    expect(t.desktopRequest).not.toHaveBeenCalled();
    t.source.close();
  });
  it('redacts cached and broadcast updates; never puts private activation identity on a wire', async () => {
    const target = { windowTitle: 'private', displayName: 'secret', windowId: '42' };
    const initial = { ...state('inactive', { target }), liveActivationIdentity: { secret: true } };
    const t = fixture(initial);
    expect(t.channel.perConnection).toBe(true);
    t.source.sessionAdded?.(scope);
    await vi.waitFor(() =>
      expect(t.source.payloadFor(scope, owner)).toEqual({
        owner: true,
        state: state('inactive', { target }),
        targets: [],
      }),
    );
    t.announce({ ...initial, revision: 2 });
    const safe = { state: state('inactive', { revision: 2, target: { windowId: '42' } }), targets: [] };
    expect(t.publish).toHaveBeenLastCalledWith(scope.sessionId, safe);
    expect(
      t.source.payloadFor(scope, { connectionId: 'unverified', isHostOwner: true, desktopAuthorized: true }),
    ).toEqual(safe);
    expect(t.source.payloadFor(scope, owner)).toEqual({
      owner: true,
      state: state('inactive', { target, revision: 2 }),
      targets: [],
    });
    t.source.close();
  });
  it('delivers inventory only by targeted publish, and forwards a valid interactive proposal only to the approval route', async () => {
    const t = fixture();
    t.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(t.source.payloadFor(scope)).toBeDefined());
    const target = { windowId: '42', windowTitle: 'private', bundleId: 'com.apple.Safari' };
    const own = { windowId: '43', windowTitle: 'Keys', bundleId: 'com.apple.Passwords' };
    t.desktopRequest.mockResolvedValueOnce([target, own, null, { scope: 'desktop' }]);
    const command = { action: 'request_live_activation', proposal };
    for (const connection of [
      { connectionId: 'unverified', isHostOwner: true, computerUseAuthorized: true },
      { connectionId: 'no-ui', hostOwnerVerified: true },
    ]) {
      t.channel.receive?.(scope, command, connection);
      t.channel.receive?.(scope, { action: 'targets' }, connection);
    }
    t.channel.receive?.(scope, { ...command, proposal: { ...proposal, target: { scope: 'desktop' } } }, owner);
    t.channel.receive?.(scope, { ...command, hostOwnerVerified: true }, owner);
    t.channel.receive?.(scope, { action: 'targets' }, owner);
    t.channel.receive?.(scope, command, { ...owner, interactiveChannel: 'phone' });
    await vi.waitFor(() =>
      expect(t.publishToConnection).toHaveBeenCalledExactlyOnceWith(owner.connectionId, scope.sessionId, {
        state: state('inactive'),
        owner: true,
        targets: [target],
      }),
    );
    expect(t.desktopRequest).toHaveBeenCalledTimes(1);
    expect(t.source.payloadFor(scope, owner)).toEqual({ owner: true, state: state('inactive'), targets: [] });
    expect(t.requestSessionApi.mock.calls.filter(([, req]) => req.body)).toEqual([
      [
        scope,
        expect.objectContaining({ path: COMPUTER_USE_ROUTES.hubRequestLiveActivation, body: JSON.stringify(proposal) }),
      ],
    ]);
    t.source.close();
  });
  it('checks a recovered v2 lease once, not on every dispatch', async () => {
    const t = fixture(state('active'));
    Object.assign(t.host.computerUse!, { policy });
    t.setAuthorization({ grantId: 'grant-1' });
    t.desktopRequest.mockResolvedValueOnce({ ownedBySession: true, grantId: 'grant-1' });
    t.source.sessionAdded?.(scope);
    await vi.waitFor(() =>
      expect(t.desktopRequest).toHaveBeenCalledWith(scope, {
        operation: 'lease_status',
        payload: { grantId: 'grant-1' },
      }),
    );
    t.announce(state('active', { revision: 2 }));
    await vi.waitFor(() =>
      expect(t.requestSessionApi.mock.calls.filter(([, r]) => r.path === COMPUTER_USE_ROUTES.hubNext)).toHaveLength(2),
    );
    expect(t.desktopRequest).toHaveBeenCalledTimes(1);
    t.source.close();
  });
  it('immediately preempts a hung Live activation without awaiting a grant or a broker round trip', async () => {
    const t = fixture(state('awaiting_confirmation'));
    Object.assign(t.host.computerUse!, { policy });
    t.setActivation(liveActivation('attempt-1'));
    t.desktopRequest
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ status: 'no_grant_created' });
    t.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(t.desktopRequest).toHaveBeenCalledTimes(1));
    t.announce(state('stopping'));
    expect(t.desktopRequest).toHaveBeenLastCalledWith(scope, {
      operation: 'emergency_stop',
      payload: { sessionId: scope.sessionId, activationAttemptId: 'attempt-1', revocationGeneration: 1 },
    });
    t.source.close();
    expect(t.desktopRequest).toHaveBeenCalledTimes(2);
  });
  it.each(['confirmed_revoked', 'quarantined'])('handles an active Live stop receipt: %s', async (status) => {
    const t = fixture(state('awaiting_confirmation'));
    Object.assign(t.host.computerUse!, { policy });
    t.setActivation(liveActivation('attempt-2'));
    t.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(t.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } }));
    t.desktopRequest.mockResolvedValueOnce({ status });
    t.announce(state('stopping'));
    expect(t.desktopRequest).toHaveBeenLastCalledWith(scope, {
      operation: 'emergency_stop',
      payload: {
        sessionId: scope.sessionId,
        activationAttemptId: 'attempt-2',
        grantId: 'grant-1',
        revocationGeneration: 1,
      },
    });
    if (status === 'confirmed_revoked')
      await vi.waitFor(() => expect(t.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
    else await vi.waitFor(() => expect(t.onNotice).toHaveBeenCalledWith(expect.stringContaining('quarantined')));
    t.source.close();
    expect(t.desktopRequest).toHaveBeenCalledTimes(2);
  });
});
it('routes conditional resume only from a verified owner Web or phone UI', async () => {
  const t = fixture(state('paused_takeover', { epoch: 2, requestId: 'request' }));
  t.source.sessionAdded?.(scope);
  const resume = { action: 'resume', expectedEpoch: 2, expectedPhase: 'paused_takeover', expectedRequestId: 'request' };
  for (const connection of [
    { connectionId: 'device', desktopAuthorized: true },
    { connectionId: 'no-ui', hostOwnerVerified: true },
  ])
    t.channel.receive?.(scope, resume, connection);
  t.channel.receive?.(scope, { ...resume, voice: true }, owner);
  t.channel.receive?.(scope, resume, { ...owner, interactiveChannel: 'phone' });
  await vi.waitFor(() =>
    expect(t.requestSessionApi.mock.calls.filter(([, req]) => req.path === COMPUTER_USE_ROUTES.hubResume)).toHaveLength(
      1,
    ),
  );
  t.source.close();
});
it('sends priority pause while a claimed annotation is stalled on the host', async () => {
  const t = fixture(state('awaiting_confirmation'));
  Object.assign(t.host.computerUse!, { policy });
  t.setActivation(liveActivation('attempt'));
  t.setAuthorization({ grantId: 'grant-1' });
  t.setPending({
    id: 'data',
    operation: 'annotate',
    grantId: 'grant-1',
    payload: { epoch: 1, annotation: { text: 'offline' } },
  });
  const api = t.requestSessionApi.getMockImplementation()!;
  t.requestSessionApi.mockImplementation((address, request) =>
    request.path === COMPUTER_USE_ROUTES.hubControlNext
      ? Promise.resolve(Response.json({ id: 'control', operation: 'pause', grantId: 'grant-1', payload: {} }))
      : api(address, request),
  );
  const native = t.desktopRequest.getMockImplementation()!;
  let unblock!: () => void;
  const stalled = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  t.desktopRequest.mockImplementation(async (address, request) => {
    if (request.operation === 'annotate') await stalled;
    if (request.operation === 'pause') return { epoch: 2 };
    return native(address, request);
  });
  t.source.sessionAdded?.(scope);
  try {
    await vi.waitFor(() =>
      expect(t.desktopRequest).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          operation: 'annotate',
          payload: { epoch: 1, grantId: 'grant-1', annotation: { text: 'offline' } },
        }),
      ),
    );
    t.announce(state('paused_takeover', { epoch: 2, controlPending: true }));
    await vi.waitFor(() =>
      expect(t.requestSessionApi).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          path: COMPUTER_USE_ROUTES.hubControlComplete,
          body: JSON.stringify({ id: 'control', result: { epoch: 2 } }),
        }),
      ),
    );
    expect(t.requestSessionApi.mock.calls.some(([, r]) => r.path === COMPUTER_USE_ROUTES.hubComplete)).toBe(false);
  } finally {
    unblock();
    t.source.close();
  }
});
it('revokes by attempt instead of assuming a failed Live activation created no grant', async () => {
  const t = fixture(state('awaiting_confirmation'));
  Object.assign(t.host.computerUse!, { policy });
  t.setActivation(liveActivation('lost-attempt'));
  t.desktopRequest
    .mockRejectedValueOnce(new Error('Lost reply.'))
    .mockResolvedValueOnce({ status: 'confirmed_revoked' });
  t.source.sessionAdded?.(scope);
  try {
    await vi.waitFor(() =>
      expect(t.requestSessionApi).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          path: COMPUTER_USE_ROUTES.hubStop,
          body: JSON.stringify({ revokedAttempt: 'lost-attempt' }),
        }),
      ),
    );
    expect(t.desktopRequest.mock.calls.map(([, r]) => r.operation)).toEqual(['activate', 'emergency_stop']);
  } finally {
    t.source.close();
  }
});

it('isolates Live billing and speed controls to verified interactive owners', async () => {
  const vision = { provider: 'local', model: 'fixture', billingSource: 'private' };
  const t = fixture({ ...state('inactive'), vision } as ComputerUseSessionView);
  Object.assign(t.host.computerUse!, { policy });
  t.source.sessionAdded?.(scope);
  await vi.waitFor(() =>
    expect(t.source.payloadFor(scope, owner)).toMatchObject({ owner: true, vision, liveEnabled: true }),
  );
  const speed = { action: 'set_cursor_speed', expectedRequestId: 'attempt', expectedEpoch: 1, cursorSpeed: 'slow' };
  for (const connection of [
    { connectionId: 'device', desktopAuthorized: true },
    { connectionId: 'no-ui', hostOwnerVerified: true },
  ]) {
    expect(t.source.payloadFor(scope, connection)).toEqual({ state: state('inactive'), targets: [] });
    t.channel.receive?.(scope, speed, connection);
  }
  t.channel.receive?.(scope, { ...speed, cursorSpeed: 'unknown' }, owner);
  t.channel.receive?.(scope, speed, owner);
  await vi.waitFor(() =>
    expect(t.requestSessionApi.mock.calls.filter(([, req]) => req.path === COMPUTER_USE_ROUTES.hubSpeed)).toHaveLength(
      1,
    ),
  );
  t.source.close();
});

it('allows a manual Stop retry after quarantine without repeating the data action', async () => {
  const t = fixture(state('awaiting_confirmation'));
  Object.assign(t.host.computerUse!, { policy });
  t.setActivation(liveActivation('attempt-retry'));
  t.source.sessionAdded?.(scope);
  await vi.waitFor(() => expect(t.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } }));
  t.desktopRequest.mockResolvedValueOnce({ status: 'quarantined' });
  t.announce(state('stopping'));
  await vi.waitFor(() => expect(t.onNotice).toHaveBeenCalledWith(expect.stringContaining('quarantined')));
  expect(t.desktopRequest).toHaveBeenCalledTimes(2);
  t.desktopRequest.mockResolvedValueOnce({ status: 'confirmed_revoked' });
  t.channel.receive?.(scope, { action: 'stop' }, owner);
  await vi.waitFor(() => expect(t.source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
  expect(t.desktopRequest.mock.calls.map(([, request]) => request.operation)).toEqual([
    'activate',
    'emergency_stop',
    'emergency_stop',
  ]);
  t.source.close();
});

it('retries a quarantined host attempt on reattach without stopping an unrelated broker grant', async () => {
  const t = fixture();
  const pending = { activationAttemptId: 'retiring-attempt', grantId: 'retiring-grant' };
  const stopGrant = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const verifyRevoked = vi.fn(async () => true);
  Object.assign(t.host.computerUse!, { pendingRevocation: () => pending, stopGrant, verifyRevoked });
  t.source.sessionAdded?.(scope);
  await vi.waitFor(() => expect(t.onNotice).toHaveBeenCalledWith(expect.stringContaining('quarantined')));
  t.source.sessionRemoved?.(scope.sessionId);
  t.source.close();
  const replacement = createComputerUseChannel().start(t.host);
  replacement.sessionAdded?.(scope);
  await vi.waitFor(() => expect(stopGrant).toHaveBeenCalledTimes(2));
  expect(stopGrant).toHaveBeenLastCalledWith({ sessionId: scope.sessionId, ...pending });
  expect(verifyRevoked).toHaveBeenCalledWith({ sessionId: scope.sessionId, ...pending });
  expect(t.desktopRequest).not.toHaveBeenCalled();
  expect(t.requestSessionApi.mock.calls.every(([, request]) => request.path !== COMPUTER_USE_ROUTES.hubStop)).toBe(
    true,
  );
  replacement.close();
});

it('requires host verification and retries an uncertain stop on the next broker request', async () => {
  const t = fixture(state('awaiting_confirmation'));
  const stopGrant = vi.fn(async () => true);
  const verifyRevoked = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  Object.assign(t.host.computerUse!, { policy, stopGrant, verifyRevoked });
  t.setActivation(liveActivation('scoped'));
  t.source.sessionAdded?.(scope);
  try {
    await vi.waitFor(() => expect(t.source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } }));
    t.announce(state('stopping', { revision: 2 }));
    await vi.waitFor(() => expect(t.onNotice).toHaveBeenCalledWith(expect.stringContaining('quarantined')));
    const key = { sessionId: scope.sessionId, activationAttemptId: 'scoped', grantId: 'grant-1' };
    expect(stopGrant).toHaveBeenCalledWith(key);
    expect(verifyRevoked).toHaveBeenCalledWith(key);
    expect(t.source.payloadFor(scope)).toMatchObject({ state: { phase: 'stopping' } });
    const receipt = expect.objectContaining({
      path: COMPUTER_USE_ROUTES.hubStop,
      body: JSON.stringify({ revokedAttempt: 'scoped' }),
    });
    expect(t.requestSessionApi).not.toHaveBeenCalledWith(scope, receipt);
    t.announce(state('stopping', { revision: 3 }));
    await vi.waitFor(() => expect(t.requestSessionApi).toHaveBeenCalledWith(scope, receipt));
    expect(stopGrant).toHaveBeenCalledTimes(2);
    expect(t.desktopRequest.mock.calls.map(([, request]) => request.operation)).toEqual(['activate']);
  } finally {
    t.source.close();
  }
});

it('keeps an unavailable Desktop quarantined through reattachment until revocation is verified', async () => {
  const t = fixture();
  const pending = { activationAttemptId: 'retiring', grantId: 'old' };
  const stopGrant = vi.fn(async () => true);
  const verifyRevoked = vi.fn(async () => false);
  Object.assign(t.host.computerUse!, { available: false, pendingRevocation: () => pending, stopGrant, verifyRevoked });
  try {
    t.source.sessionAdded?.(scope);
    expect(stopGrant).not.toHaveBeenCalled();
    expect(t.onNotice).toHaveBeenCalledWith(expect.stringContaining('quarantined'));
    t.source.sessionRemoved?.(scope.sessionId);
    Object.assign(t.host.computerUse!, { available: true });
    t.onNotice.mockClear();
    t.source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(t.onNotice).toHaveBeenCalledWith(expect.stringContaining('quarantined')));
    expect(verifyRevoked).toHaveBeenCalledWith({ sessionId: scope.sessionId, ...pending });
  } finally {
    t.source.close();
  }
});

it('sends private approval details only to verified Desktop or phone owners, never the shared cache', async () => {
  const f = fixture();
  f.source.sessionAdded?.(scope);
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalled());
  const cmd = { action: 'live_details', approvalId: 'id' };
  const owner = { hostOwnerVerified: true, interactiveChannel: 'web' as const, connectionId: 'renderer' };
  f.channel.receive?.(scope, cmd, owner);
  f.channel.receive?.(scope, cmd, { ...owner, hostOwnerVerified: false, desktopAuthorized: true });
  for (const connection of [
    { ...owner, desktopAuthorized: true },
    { ...owner, interactiveChannel: 'phone' as const, connectionId: 'phone' },
  ])
    f.channel.receive?.(scope, cmd, connection);
  await vi.waitFor(() => expect(f.publishToConnection).toHaveBeenCalledTimes(2));
  expect(f.publishToConnection.mock.calls.map(([id]) => id)).toEqual(['renderer', 'phone']);
  expect(f.source.payloadFor(scope, owner)).not.toHaveProperty('liveDetails');
  expect(JSON.stringify(f.publish.mock.calls)).not.toContain('liveDetails');
  f.source.close();
});

it.each([true, false])(
  'confirms ownership and the consumed sequence after an app timeout: %s',
  async (ownedBySession) => {
    const f = fixture(state('active'));
    const grantId = 'grant-1';
    f.setAuthorization({ grantId });
    f.setPending({ id: 'pending', grantId, sequence: 2, operation: 'act', executionFence: { epoch: 1 } });
    f.desktopRequest.mockImplementation(async (_, request) => {
      if (request.operation === 'status') return { ownedBySession: true };
      if (request.operation === 'lease_status')
        return { ownedBySession, grantId, epoch: 1, nextSequence: 3, paused: false, expiresAt: Date.now() + 10000 };
      throw new PoComputerUseHostError({
        code: 'app_reply_timeout',
        message: 'Timed out',
        details: { sequence: 2, authoritativeNextSequence: 3 },
      });
    });
    f.source.sessionAdded?.(scope);
    await vi.waitFor(() => {
      const receipt = f.requestSessionApi.mock.calls.find(([, r]) => r.path === COMPUTER_USE_ROUTES.hubComplete)?.[1];
      expect(JSON.parse(receipt?.body ?? '{}')).toMatchObject({
        code: ownedBySession ? 'app_reply_timeout' : 'outcome_uncertain',
      });
    });
    expect(f.desktopRequest.mock.calls.filter(([, r]) => r.operation === 'act')).toHaveLength(1);
    f.source.close();
  },
);
