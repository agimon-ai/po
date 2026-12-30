import { EventEmitter } from 'node:events';

import type { PoComputerUseControlEvent, PoComputerUseFrame, PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import type { LiveActivationContextService } from '@agimon-ai/po-core/liveDesktop';
import { it, expect, vi } from 'vitest';

import { createComputerUseApi } from '../../src/services/computerUseApi';
import { createComputerUseChannel } from '../../src/services/webComputerUseChannel';
import { COMPUTER_USE_ROUTES as routes } from '../../src/types/computerUseApi';

const grantId = 'grant';
const lease = { grantId, epoch: 1, requestId: 'proposal' };
const routed = { ...lease, liveFenceId: 'fence' };
const action = { kind: 'press', elementRef: 'item', snapshotId: 'snap' };
const target = {
  windowId: '42',
  processId: 42,
  bundleId: 'com.google.Chrome',
  applicationName: 'App',
  windowTitle: 'Window',
};
const context = {
  sessionIncarnation: 'session',
  activationId: 'activation',
  routeGeneration: 1,
  connectionId: 'c',
  mediaLeaseId: 'media',
  mediaGeneration: 1,
  provider: 'local',
  model: 'fixture',
  billingSource: 'none',
};
const signal = new AbortController().signal;
async function awaitingActivation(
  control = true,
  resolveBillingSource?: (provider: string, model: string) => string | undefined,
  vision = true,
  binding?: PoHubChannelHost['computerUse'],
) {
  let frame!: (value: PoComputerUseFrame) => void;
  let event!: (value: PoComputerUseControlEvent) => void;
  const verify = vi.fn(async () => {});
  const verifyWindow = vi.fn(async () => 42);
  const controller = new AbortController();
  const capabilities = { control, vision, hybridInput: false };
  const service: LiveActivationContextService = {
    read: () => context,
    subscribe: () => () => {},
    settle: async (bound, _action, _signal, dispatch) => {
      expect(bound).toEqual({ ...lease, targetRole: 'AXButton', targetLabel: 'Trusted' });
      const fence = {
        ...lease,
        approvedFenceId: routed.liveFenceId,
        authorizedAt: Date.now(),
        expiresAt: Date.now() + 1000,
      };
      try {
        await dispatch(fence);
      } catch {
        return 'uncertain';
      }
      await expect(dispatch(fence)).rejects.toThrow('Stale approval');
      return 'executed';
    },
  };
  const events = new EventEmitter();
  const broker = createComputerUseApi({
    sessionId: 'session',
    internalToken: 'agent',
    hubToken: 'hub',
    getLiveContext: () => service,
    privateDetails: async (id, actionDetails) => actionDetails(id),
    resolveBillingSource,
    directEvents: {
      publish: (type, _id, state) => {
        events.emit(type, state);
      },
      subscribe: () => () => {},
      close: () => {},
    },
    desktop: {
      available: true,
      verifyWindow,
      policy: {
        enabled: true,
        liveDesktop: { ...capabilities, enabled: true, defaultRetention: 'ephemeral', cursorSpeed: 'normal' },
      },
      claim: () => {},
      claimApproved: (id) => binding?.claimApproved?.('session', id),
      releaseApproved: (id) => binding?.releaseApproved?.('session', id),
      authorize: () => false,
      subscribe: () => () => {},
      subscribeFrames: (_g, _e, cb) => {
        frame = cb;
        return () => {};
      },
      subscribeControlEvents: (_g, _e, cb) => {
        event = cb;
        return () => {};
      },
    },
  });
  const call = (path: string, body?: unknown, token = 'hub') =>
    broker.fetch(
      new Request('https://local' + path, {
        headers: { authorization: 'Bearer ' + token },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      }),
    );
  const next = async (priority = false) => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return (await call(priority ? routes.hubControlNext : routes.hubNext)).json() as Promise<{
      id: string;
      operation: string;
      payload: Record<string, unknown>;
    }>;
  };
  await broker.activateLive({
    signal: controller.signal,
    verify,
    approvalId: 'approval',
    request: {
      ...context,
      consentId: 'consent',
      capabilities,
      target,
      requestedAt: Date.now(),
      activationExpiresAt: Date.now() + 60000,
      cursorSpeed: 'normal',
      durationMinutes: 5,
      reason: 'fixture',
      retention: 'ephemeral',
      recordingAudio: 'none',
      keepTrace: false,
    },
  });
  return {
    broker,
    events,
    call,
    next,
    event: () => event,
    frame: () => frame,
    controller,
    verifyWindow,
    service,
    verify,
  };
}
async function fixture(
  control = true,
  duration = 60000,
  resolveBillingSource?: (provider: string, model: string) => string | undefined,
  vision = true,
) {
  const { broker, call, next, event, frame, controller, verifyWindow, service, verify } = await awaitingActivation(
    control,
    resolveBillingSource,
    vision,
  );
  expect(await (await call(routes.hubActivation)).json()).toMatchObject({
    grantMode: 'live_desktop',
    keepTrace: false,
    recordingAudio: 'none',
  });
  expect(
    (await call(routes.hubStop, { host: { grantId, epoch: 1, target, expiresAt: Date.now() + duration } })).ok,
  ).toBe(true);
  expect(verify).toHaveBeenCalledTimes(3);
  const annotation = async (clear = false) => {
    const request = await next();
    expect(request.operation).toBe('annotate');
    expect(request.payload).toEqual({
      epoch: 1,
      annotation: clear ? { clear: true } : { rect: button.bounds, pendingApproval: true },
    });
    await call(routes.hubComplete, { id: request.id, result: { epoch: 1 } });
  };
  return {
    broker,
    live: broker.live,
    call,
    next,
    annotation,
    event: event(),
    frame: frame(),
    controller,
    verifyWindow,
    service,
  };
}
it('requires independent current reviewer billing evidence for the exact active grant', async () => {
  const missing = await fixture();
  expect(missing.live.context?.(lease)?.resolveBillingSource?.('local', 'fixture')).toBeUndefined();
  missing.broker.close();
  const resolve = vi.fn(() => 'none');
  const { live, broker } = await fixture(true, 60000, resolve);
  const check = live.context?.(lease)?.resolveBillingSource;
  expect(check?.('other', 'fixture')).toBeUndefined();
  expect(check?.('local', 'other')).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
  expect(check?.('local', 'fixture')).toBe('none');
  expect(resolve).toHaveBeenCalledWith('local', 'fixture');
  resolve.mockReturnValueOnce('changed').mockImplementationOnce(() => {
    throw new Error('unavailable');
  });
  expect(check?.('local', 'fixture')).toBeUndefined();
  expect(check?.('local', 'fixture')).toBeUndefined();
  broker.close();
  expect(check?.('local', 'fixture')).toBeUndefined();
});
it('filters by epoch, copies frames and preempts claimed data independently of the data lane', async () => {
  const { broker, live, call, next, frame } = await fixture();
  const seen = vi.fn();
  await live.subscribeFrames(seen);
  const bytes = new Uint8Array([1]);
  frame({ ...lease, bytes });
  bytes.fill(0);
  expect(seen.mock.calls[0]?.[0].bytes[0]).toBe(1);
  const lifetime = live.context?.(lease)?.signal;
  const pending = live.annotate(lease, { text: 'fixture' }, signal);
  const data = await next();
  expect(data.operation).toBe('annotate');
  const failure = expect(pending).rejects.toThrow();
  const pause = live.pause(lease);
  expect(lifetime?.aborted).toBe(true);
  const control = await next(true);
  expect(control.operation).toBe('pause');
  expect(await next(true)).toBeNull();
  await call(routes.hubControlComplete, { id: control.id, result: { epoch: 2 } });
  await pause;
  await failure;
  expect((await call(routes.hubComplete, { id: data.id, result: {} })).status).toBe(409);
  const resume = {
    action: 'resume',
    expectedEpoch: 2,
    expectedPhase: 'paused_takeover',
    expectedRequestId: broker.state().requestId,
  };
  expect((await call(routes.hubResume, { ...resume, expectedEpoch: 1 })).status).toBe(409);
  expect((await call(routes.hubResume, resume, 'agent')).status).toBe(404);
  const resuming = call(routes.hubResume, resume);
  const request = await next(true);
  expect(request.operation).toBe('resume');
  expect(request.payload.expectedRequestId).toBe(resume.expectedRequestId);
  await call(routes.hubControlComplete, { id: request.id, result: { epoch: 3 } });
  expect((await resuming).ok).toBe(true);
  frame({ ...lease, bytes });
  frame({ ...lease, epoch: 3, bytes });
  expect(seen).toHaveBeenCalledTimes(2);
  broker.close();
});
it('keeps takeover sealed until the new epoch has matching seal acknowledgments', async () => {
  const { broker, live, event, call, next } = await fixture();
  const participant = vi.fn(async (value) => value);
  await live.registerSealParticipant(participant);
  const seal = live.seal(lease);
  const request = await next(true);
  event({ grantId, event: 'seal_ack', epoch: 2 });
  await call(routes.hubControlComplete, { id: request.id, result: { epoch: 2 } });
  await seal;
  event({ grantId, event: 'takeover', epoch: 3 });
  expect(broker.state()).toMatchObject({ phase: 'sealed', epoch: 3 });
  const resume = {
    action: 'resume',
    expectedEpoch: 3,
    expectedPhase: 'sealed',
    expectedRequestId: broker.state().requestId,
  };
  await vi.waitFor(() => expect(participant).toHaveBeenCalledWith({ grantId, epoch: 3 }));
  expect((await call(routes.hubResume, resume)).status).toBe(409);
  event({ grantId, event: 'seal_ack', epoch: 3 });
  const resuming = call(routes.hubResume, resume);
  const control = await next(true);
  expect(control.payload).toMatchObject({ expectedPhase: 'sealed', verifyUnsealed: true });
  await call(routes.hubControlComplete, { id: control.id, result: { epoch: 4 } });
  expect((await resuming).ok).toBe(true);
  broker.close();
});
it.each([true, false])('requires the seal event and matching participant acknowledgments: %s', async (ack) => {
  const { broker, live, event, call, next } = await fixture();
  const participant = vi.fn(async (value) => value);
  await live.registerSealParticipant(participant);
  const seal = live.seal(lease);
  const request = await next(true);
  expect(request.operation).toBe('seal');
  if (ack) event({ grantId, event: 'seal_ack', epoch: 2 });
  await call(routes.hubControlComplete, { id: request.id, result: { epoch: 2 } });
  if (ack) await seal;
  else await expect(seal).rejects.toThrow();
  expect(participant).toHaveBeenCalledWith({ grantId, epoch: 2 });
  expect(broker.state().phase).toBe(ack ? 'sealed' : 'stopping');
  broker.close();
});
it.each([true, false])('refuses legacy, launch, hybrid and template paths (control=%s)', async (control) => {
  const { live, broker, call, next } = await fixture(control);
  for (const input of [
    { kind: 'launch', app: 'App' },
    { kind: 'key_chord', chord: 'cmd+a' },
    { ...action, kind: 'type', text: '{{ env.NAME }}' },
    ...(control ? [] : [action]),
  ])
    expect(await live.proposeAct(lease, input, signal)).toMatchObject({ outcome: 'blocked' });
  const options = { includeScreenshot: true, saveScreenshot: true };
  await expect(broker.sessionClient().observe(undefined, options)).rejects.toThrow();
  await expect(broker.sessionClient().act({ ...action, kind: 'press' })).rejects.toThrow();
  for (const path of [routes.agentObserve, routes.agentAction, routes.agentStop])
    expect((await call(path, action, 'agent')).status).toBe(409);
  expect(await next()).toBeNull();
  broker.close();
});
it.each([true, false])(
  'dispatches once with a private native fence and never revives expired resync: %s',
  async (reject) => {
    const { live, broker, call, next, annotation } = await fixture(true, reject ? 150 : 60000);
    const spoofed = { ...routed, targetRole: 'AXText', targetLabel: 'Spoofed' };
    const result = live.proposeAct(spoofed, action, signal);
    const observe = await next();
    expect(observe.payload.includeScreenshot).toBe(false);
    const identity = {
      windowId: '42',
      processId: 42,
      bundleId: 'com.google.Chrome',
      role: 'AXButton',
      displayId: 1,
      topologyFingerprint: 'topology',
      targetGeneration: 1,
    };
    await call(routes.hubComplete, {
      id: observe.id,
      result: { snapshotId: 'snap', elements: [{ ...button, identity }] },
    });
    await annotation();
    await annotation(true);
    const act = await next();
    expect(act).toMatchObject({ operation: 'act', sequence: 1, executionFence: { ...identity, grantId, epoch: 1 } });
    expect(broker.state().phase).toBe('paused_approval');
    if (reject) {
      await call(routes.hubComplete, { id: act.id, error: 'stale', details: { preExecution: true } });
      expect(await result).toMatchObject({ outcome: 'blocked' });
      expect(broker.state().phase).toBe('resyncing');
      const probe = await next(true);
      expect(probe.operation).toBe('resync_sequence');
      await vi.waitFor(() => expect(broker.state().phase).toBe('stopping'));
      expect(
        (
          await call(routes.hubControlComplete, {
            id: probe.id,
            result: { ownedBySession: true, grantId, nextSequence: 1, epoch: 1, paused: false },
          })
        ).status,
      ).toBe(409);
      expect(broker.state().phase).toBe('stopping');
    } else {
      await call(routes.hubComplete, { id: act.id, result: {} });
      expect(await result).toEqual({ outcome: 'executed' });
      const summary = { operation: 'act', kind: 'press', outcome: 'succeeded', timestamp: expect.any(Number) };
      expect(broker.state().live).toEqual({
        control: true,
        retention: 'ephemeral',
        cursorSpeed: 'normal',
        latestAction: summary,
        feed: [summary],
      });
      expect(await next()).toBeNull();
    }
    broker.close();
  },
);
it('shares an attempt-bound stop barrier with an already invalidated voice lease', async () => {
  const { broker, live, controller, call } = await fixture();
  const revokedAttempt = broker.state().requestId;
  controller.abort();
  expect(broker.state().phase).toBe('stopping');
  const settled = vi.fn();
  const stopped = Promise.all([live.stop(), live.stop()]).then(settled);
  for (const receipt of [{}, { revokedAttempt: 'other' }, { host: { grantId: 'late' } }])
    expect((await call(routes.hubStop, receipt)).status).toBe(409);
  expect(settled).not.toHaveBeenCalled();
  expect((await call(routes.hubStop, { revokedAttempt })).status).toBe(200);
  await stopped;
  expect(settled).toHaveBeenCalledOnce();
  expect(broker.state().phase).toBe('inactive');
  broker.close();
});
it('rejects an unconfirmed revocation when the broker is torn down', async () => {
  const { broker, live } = await fixture();
  const stopping = live.stop();
  broker.close();
  await expect(stopping).rejects.toThrow('unconfirmed');
});
it('accepts only a fresh OS identity matching the approved Chrome window and process', async () => {
  const { broker, live, event, verifyWindow } = await fixture();
  const grant = live.context!(lease)!;
  const bounds = { pid: 42, left: 0, top: 0, width: 800, height: 600, chromeWindowId: 300, tabId: 100 };
  await expect(grant.verifyWindow({ ...bounds, pid: 43 })).resolves.toBeUndefined();
  expect(verifyWindow).not.toHaveBeenCalled();
  verifyWindow.mockResolvedValueOnce(300);
  await expect(grant.verifyWindow(bounds)).resolves.toBeUndefined();
  await expect(grant.verifyWindow(bounds)).resolves.toBe(42);
  expect(verifyWindow).toHaveBeenCalledWith(grantId, bounds, grant.signal);
  const late = grant.verifyWindow(bounds);
  event({ event: 'takeover', epoch: 2, grantId });
  await expect(late).resolves.toBeUndefined();
  expect(grant.signal.aborted).toBe(true);
  broker.close();
});

it('publishes only consent billing fields to the hub and applies speed only after a checked receipt', async () => {
  const { broker, call, next } = await fixture();
  expect(((await (await call(routes.hubState)).json()) as { vision: unknown }).vision).toEqual({
    provider: 'local',
    model: 'fixture',
    billingSource: 'none',
  });
  expect(broker.state()).not.toHaveProperty('vision');
  const change = {
    action: 'set_cursor_speed',
    expectedEpoch: 1,
    expectedRequestId: broker.state().requestId,
    cursorSpeed: 'slow',
  };
  expect((await call(routes.hubSpeed, change, 'agent')).status).toBe(404);
  for (const invalid of [
    { expectedEpoch: 2 },
    { expectedRequestId: 'other' },
    { cursorSpeed: 'unsafe' },
    { extra: 'x' },
  ])
    expect((await call(routes.hubSpeed, { ...change, ...invalid })).status).toBe(409);
  const receipt = call(routes.hubSpeed, change);
  const pending = await next(true);
  expect(pending).toMatchObject({ operation: 'set_cursor_speed', payload: { cursorSpeed: 'slow' } });
  expect(broker.state().live?.cursorSpeed).toBe('normal');
  await call(routes.hubControlComplete, { id: pending.id, result: { epoch: 1 } });
  expect((await receipt).ok).toBe(true);
  expect(broker.state().live?.cursorSpeed).toBe('slow');
  broker.close();
});

it('retries only the exact Live grant after an unconfirmed stop', async () => {
  const { broker, live, call } = await fixture();
  const target = live.currentGrant!()!;
  expect(target).toEqual({ activationAttemptId: broker.state().requestId, grantId });
  expect(await live.stopGrant!({ ...target, grantId: 'other' })).toBe(false);
  expect(broker.state().phase).toBe('active');
  expect(await live.verifyRevoked!(target)).toBe(false);
  await expect(live.stopGrant!(target)).rejects.toThrow();
  const retry = live.stopGrant!(target);
  await call(routes.hubStop, { revokedAttempt: target.activationAttemptId });
  expect(await retry).toBe(true);
  expect(await live.verifyRevoked!(target)).toBe(true);
  expect(await live.verifyRevoked!({ ...target, activationAttemptId: 'wrong' })).toBe(false);
  broker.close();
});

const button = {
  ref: 'item',
  role: 'AXButton',
  label: 'Trusted',
  value: 'x'.repeat(500),
  enabled: true,
  focused: true,
  secure: false,
  actions: ['press'],
  bounds: { x: 1, y: 2, width: 10, height: 12 },
  fingerprint: 'b'.repeat(64),
  identity: {
    windowId: '42',
    processId: 42,
    bundleId: 'com.google.Chrome',
    role: 'AXButton',
    displayId: 1,
    topologyFingerprint: 'topology',
    targetGeneration: 1,
  },
};
const screen = {
  snapshotId: 'clock-ticked',
  observedAt: 1000,
  truncated: false,
  elements: [button],
  screenshot: { mimeType: 'image/jpeg', data: 'pixels' },
};

it('never reads without vision or on a sealed epoch', async () => {
  const noVision = await fixture(true, 60000, undefined, false);
  await expect(noVision.live.readScreen(lease, {}, signal)).rejects.toThrow();
  expect(await noVision.next()).toBeNull();
  noVision.broker.close();
  const { live, event, next, broker } = await fixture();
  event({ event: 'seal_ack', grantId, epoch: 2 });
  await expect(live.readScreen({ ...lease, epoch: 2 }, {}, signal)).rejects.toThrow();
  expect(await next()).toBeNull();
  broker.close();
});
it.each(['takeover', 'seal_ack', 'stop', 'expiry'])('erases borrowed controls and pixels on %s', async (reason) => {
  const { live, call, next, event, broker } = await fixture(true, reason === 'expiry' ? 200 : 60000);
  const read = live.readScreen(lease, { includeScreenshot: true }, signal);
  const req = await next();
  expect(req.payload).toEqual({ epoch: 1, limit: 500, includeScreenshot: true });
  await call(routes.hubComplete, { id: req.id, result: screen });
  const result = await read;
  const control = result.controls[0]!;
  const jpeg = result.screenshot;
  expect(result).toMatchObject({
    revision: screen.snapshotId,
    observedAt: 1000,
    focusedRef: 'item',
    screenshot: screen.screenshot,
  });
  expect(control.value).toHaveLength(256);
  expect(control).not.toHaveProperty('identity');
  if (reason === 'expiry') await vi.waitFor(() => expect(broker.state().phase).toBe('stopping'));
  else if (reason === 'stop') await call(routes.hubRequestStop, {});
  else event({ event: reason === 'takeover' ? 'takeover' : 'seal_ack', grantId, epoch: 2 });
  expect(result.controls).toEqual([]);
  expect(result.screenshot).toBeUndefined();
  expect(control.label).toBeUndefined();
  expect(jpeg?.data).toBe('');
  broker.close();
});
it('excludes secure nodes and images on incomplete scans and caps results at 500', async () => {
  const { live, next, call, broker } = await fixture();
  for (const image of [false, true]) {
    const read = live.readScreen(lease, { includeScreenshot: image }, signal);
    const req = await next();
    expect(req.payload.includeScreenshot).toBe(image);
    await call(routes.hubComplete, {
      id: req.id,
      result: {
        ...screen,
        elements: image ? [{ ...button, secure: true, label: 'password' }, ...Array(501).fill(button)] : [button],
      },
    });
    const result = await read;
    expect(result.controls).toHaveLength(image ? 499 : 1);
    expect(JSON.stringify(result)).not.toContain('password');
    expect(result.screenshot).toBeUndefined();
  }
  broker.close();
});
it.each([
  ['app_reply_timeout', 1, 2, 'active', 'uncertain'],
  ['action_refused', 1, 2, 'active', 'failed'],
  ['app_reply_timeout', 2, 3, 'stopping', 'uncertain'],
  ['app_reply_timeout', 1, 1, 'stopping', 'uncertain'],
  ['outcome_uncertain', 1, 2, 'stopping', 'uncertain'],
] as const)(
  'uses the fingerprint despite clock drift; %s sequence %d next %d',
  async (code, sequence, authoritativeNextSequence, phase, outcome) => {
    const { live, next, call, broker, annotation } = await fixture();
    const result = live.proposeAct(routed, { ...action, fingerprint: button.fingerprint }, signal);
    const obs = await next();
    await call(routes.hubComplete, { id: obs.id, result: screen });
    await annotation();
    await annotation(true);
    const act = await next();
    expect(act).toMatchObject({
      sequence: 1,
      payload: { ...action, snapshotId: screen.snapshotId },
      executionFence: { fingerprint: button.fingerprint, authorizedAt: expect.any(Number) },
    });
    expect(act.payload).not.toHaveProperty('fingerprint');
    await call(routes.hubComplete, {
      id: act.id,
      error: 'private',
      code,
      details: { sequence, authoritativeNextSequence },
    });
    expect(await result).toMatchObject({
      outcome: 'blocked',
      settlement: phase === 'stopping' ? 'uncertain' : code === 'action_refused' ? 'refused' : 'timeout',
    });
    expect(broker.state()).toMatchObject({ phase, live: { latestAction: { outcome } } });
    expect(await next()).toBeNull();
    broker.close();
  },
);
it('rejects pointer input and changed fingerprints even with a matching revision', async () => {
  const { live, next, call, broker } = await fixture();
  expect((await live.proposeAct(lease, { kind: 'pointer_click' }, signal)).outcome).toBe('blocked');
  const result = live.proposeAct(
    routed,
    { ...action, snapshotId: screen.snapshotId, fingerprint: 'c'.repeat(64) },
    signal,
  );
  const obs = await next();
  await call(routes.hubComplete, { id: obs.id, result: screen });
  expect((await result).outcome).toBe('blocked');
  expect(await next()).toBeNull();
  broker.close();
});

it.each([
  ['disabled', { enabled: false }],
  ['newly secured', { secure: true }],
  ['off screen', { bounds: undefined }],
])('refuses a control that is now %s, even with the same fingerprint', async (_name, change) => {
  const { live, service, next, call, broker } = await fixture();
  const settle = vi.spyOn(service, 'settle');
  const result = live.proposeAct(routed, { ...action, fingerprint: button.fingerprint }, signal);
  await call(routes.hubComplete, {
    id: (await next()).id,
    result: { ...screen, elements: [{ ...button, ...change }] },
  });
  expect(await result).toMatchObject({ outcome: 'blocked', settlement: 'cancelled' });
  expect(settle).not.toHaveBeenCalled();
  expect(await next()).toBeNull();
  broker.close();
});

it('serves exact action details only for the pending fence, never to the agent or after settlement', async () => {
  const { live, next, call, broker, service, annotation } = await fixture();
  let settle!: () => void;
  service.settle = async () =>
    new Promise((resolve) => {
      settle = () => resolve('cancelled');
    });
  const text = 'Typed exactly\nnext line';
  const result = live.proposeAct(
    { ...lease, liveFenceId: 'pending' },
    { ...action, kind: 'type', fingerprint: button.fingerprint, text },
    signal,
  );
  const obs = await next();
  await call(routes.hubComplete, { id: obs.id, result: screen });
  await annotation();
  await vi.waitFor(() => expect(settle).toBeDefined());
  const details = async (approvalId: string) =>
    (await call(routes.hubLiveDetails, { approvalId, connectionId: 'c', channel: 'web' })).json();
  expect((await call(routes.hubLiveDetails, { approvalId: 'pending' }, 'agent')).status).toBe(404);
  expect(await details('wrong')).toBeNull();
  expect(await details('pending')).toMatchObject({ target, label: 'Trusted', action: { text } });
  expect(JSON.stringify(broker.state())).not.toContain('Typed exactly');
  settle();
  await annotation(true);
  await result;
  expect(await details('pending')).toBeNull();
  broker.close();
});

it.each(['cancel', 'takeover', 'seal'] as const)(
  'retires a pending highlight on %s even before settlement',
  async (reason) => {
    const { live, next, call, broker, service, annotation, event } = await fixture();
    const caller = new AbortController();
    let settle!: () => void;
    service.settle = async () =>
      new Promise((resolve) => {
        settle = () => resolve('cancelled');
      });
    const result = live.proposeAct(routed, { ...action, fingerprint: button.fingerprint }, caller.signal);
    const obs = await next();
    await call(routes.hubComplete, { id: obs.id, result: screen });
    await annotation();
    await vi.waitFor(() => expect(settle).toBeDefined());
    expect(await next()).toBeNull();
    if (reason === 'cancel') {
      caller.abort();
      await annotation(true);
    } else {
      event({ grantId, epoch: 2, event: reason === 'seal' ? 'seal_ack' : 'takeover' });
      expect(broker.state().phase).toBe(reason === 'seal' ? 'sealed' : 'paused_takeover');
    }
    settle();
    expect(await result).toMatchObject({ outcome: 'blocked', settlement: 'cancelled' });
    expect(await next()).toBeNull();
    broker.close();
  },
);

it('stops without dispatching an action when the clear acknowledgment is stale', async () => {
  const { live, next, call, broker, annotation } = await fixture();
  const result = live.proposeAct(routed, { ...action, fingerprint: button.fingerprint }, signal);
  const obs = await next();
  await call(routes.hubComplete, { id: obs.id, result: screen });
  await annotation();
  const clear = await next();
  expect(clear.payload).toEqual({ epoch: 1, annotation: { clear: true } });
  await call(routes.hubComplete, { id: clear.id, result: { epoch: 2 } });
  expect(await result).toMatchObject({ outcome: 'blocked' });
  expect(broker.state().phase).toBe('stopping');
  expect(await next()).toBeNull();
  broker.close();
});

it.each([10, 11, 'lost reply'])('carries the Desktop handshake through broker, channel and Stop: %s', async (mode) => {
  // Load the built server entry without adding a runtime dependency from the mode to the CLI.
  const {
    createComputerUseBinding,
  }: {
    createComputerUseBinding(peer: EventEmitter): Promise<PoHubChannelHost['computerUse']>;
  } = await import(new URL('../../../../cli/po-cli/dist/server.mjs', import.meta.url).href);
  const peer = new EventEmitter();
  const operations: string[] = [];
  const binding = await createComputerUseBinding(
    Object.assign(peer, {
      connected: true,
      versions: { electron: '44' },
      send(message: { type: string; operation?: string }) {
        if (message.operation) operations.push(message.operation);
        const failed = mode === 'lost reply' && message.operation === 'activate';
        queueMicrotask(() =>
          peer.emit(
            'message',
            message.type.endsWith(':hello')
              ? {
                  ...message,
                  type: message.type.replace(/:hello$/u, ':ready'),
                  token: 'a'.repeat(64),
                  version: 2,
                  enabled: true,
                  liveDesktopProtocol: mode === 10 ? 10 : 11,
                  policy: {
                    enabled: true,
                    liveDesktop: {
                      enabled: true,
                      vision: true,
                      control: true,
                      hybridInput: false,
                      defaultRetention: 'ephemeral',
                      cursorSpeed: 'normal',
                    },
                  },
                }
              : {
                  ...message,
                  type: message.type.replace(/:[^:]+$/u, ':response'),
                  hostGeneration: 'desktop',
                  ok: !failed,
                  error: failed ? 'Update Po Desktop: private window title' : undefined,
                  result:
                    message.operation === 'activate'
                      ? { grantId, epoch: 1, expiresAt: Date.now() + 60000 }
                      : { status: 'confirmed_revoked' },
                },
          ),
        );
        return true;
      },
    }),
  );
  expect(binding).toBeDefined();
  const { broker, call, events } = await awaitingActivation(true, undefined, true, binding);
  const scope = { sessionId: 'session', cwd: '/repo' };
  const publish = vi.fn();
  const onNotice = vi.fn();
  const channel = createComputerUseChannel();
  const source = channel.start({
    computerUse: binding,
    publish,
    onNotice,
    directEvents: {
      subscribe: (type: string, _id: string, listener: (value: unknown) => void) => {
        events.on(type, listener);
        return () => events.off(type, listener);
      },
    },
    requestSessionApi: (_scope: unknown, request: { path: string; body?: string }) =>
      call(request.path, request.body && JSON.parse(request.body)),
  } as unknown as PoHubChannelHost);
  try {
    source.sessionAdded?.(scope);
    if (mode === 10) {
      await vi.waitFor(() =>
        expect(source.payloadFor(scope)).toMatchObject({
          state: {
            phase: 'failed',
            failure: {
              code: 'desktop_unavailable',
              message: 'Update Po Desktop to use Live Desktop (IPC v2, Live Desktop protocol 11).',
            },
          },
        }),
      );
      expect(operations).toEqual([]);
      binding!.claimSession!(scope.sessionId);
      await binding!.request(scope, { operation: 'stop', payload: { grantId: 'legacy' } });
      expect(operations).toEqual(['stop']);
    } else {
      if (mode === 11) {
        await vi.waitFor(() => expect(source.payloadFor(scope)).toMatchObject({ state: { phase: 'active' } }));
        channel.receive?.(scope, { action: 'stop' }, { connectionId: 'owner', hostOwnerVerified: true });
      }
      await vi.waitFor(() => expect(source.payloadFor(scope)).toMatchObject({ state: { phase: 'inactive' } }));
      expect(operations).toEqual(['activate', 'emergency_stop']);
      expect(JSON.stringify(publish.mock.calls)).not.toContain('private window title');
    }
    // A failed start is logged with a fixed reason, never the Desktop text.
    expect(onNotice.mock.calls).toEqual(
      mode === 'lost reply' ? [['computer-use Live activation failed (Po Desktop could not start sharing.)']] : [],
    );
  } finally {
    source.close();
    broker.close();
    binding?.close?.();
  }
});

it.each([undefined, '', '   '])('rejects unnamed controls before settlement: %j', async (label) => {
  const { live, service, next, call, broker } = await fixture();
  const settle = vi.spyOn(service, 'settle');
  const result = live.proposeAct({ ...routed, targetLabel: 'Spoofed' } as typeof routed, action, signal);
  await call(routes.hubComplete, {
    id: (await next()).id,
    result: { snapshotId: 'snap', elements: [{ ...button, label }] },
  });
  expect(await result).toMatchObject({ outcome: 'blocked' });
  expect(settle).not.toHaveBeenCalled();
  expect(await next()).toBeNull();
  broker.close();
});

it.each([undefined, '', '   '])('lets an unnamed area scroll without approval: %j', async (label) => {
  const { live, service, next, call, broker, annotation } = await fixture();
  service.settle = async (bound, _action, _signal, dispatch) => {
    expect(bound.targetLabel).toBe(label ?? '');
    await dispatch({ ...lease, authorizedAt: Date.now(), expiresAt: Date.now() + 1000 });
    return 'executed';
  };
  const scroll = { ...action, kind: 'scroll', direction: 'down', amount: 'page' };
  const result = live.proposeAct(lease, scroll, signal);
  await call(routes.hubComplete, {
    id: (await next()).id,
    result: { snapshotId: 'snap', observedAt: Date.now(), truncated: false, elements: [{ ...button, label }] },
  });
  await annotation();
  await annotation(true);
  const act = await next();
  expect(act).toMatchObject({ operation: 'act', payload: scroll });
  await call(routes.hubComplete, { id: act.id, result: {} });
  const done = await result;
  expect(done).toMatchObject({ outcome: 'executed', before: { controls: [{ ref: 'item' }] } });
  broker.close();
  // Closing ends the grant, so the borrowed screen is erased.
  expect(done).toMatchObject({ before: { controls: [] } });
});

it('still reports a scroll that ran when its reading was incomplete', async () => {
  const { live, service, next, call, broker, annotation } = await fixture();
  service.settle = async (_bound, _action, _signal, dispatch) => {
    await dispatch({ ...lease, authorizedAt: Date.now(), expiresAt: Date.now() + 1000 });
    return 'executed';
  };
  const result = live.proposeAct(lease, { ...action, kind: 'scroll', direction: 'down', amount: 'page' }, signal);
  await call(routes.hubComplete, { id: (await next()).id, result: { snapshotId: 'snap', elements: [button] } });
  await annotation();
  await annotation(true);
  await call(routes.hubComplete, { id: (await next()).id, result: {} });
  expect(await result).toEqual({ outcome: 'executed' });
  broker.close();
});

it.each(['press', 'toggle', 'check', 'uncheck', 'select', 'type', 'set_value', 'perform'])(
  'refuses direct %s without the matching approval fence',
  async (kind) => {
    const { live, service, next, call, broker, annotation } = await fixture();
    const extra =
      kind === 'type'
        ? { text: 'text' }
        : kind === 'perform'
          ? { action: 'AXPress' }
          : ['select', 'set_value'].includes(kind)
            ? { value: 'value' }
            : {};
    const input = { ...action, kind, ...extra };
    expect(await live.proposeAct(lease, input, signal)).toMatchObject({ outcome: 'blocked' });
    service.settle = async (_bound, _action, _signal, dispatch) => {
      const fence = { ...lease, authorizedAt: Date.now(), expiresAt: Date.now() + 1000 };
      await expect(dispatch(fence)).rejects.toThrow('Stale approval');
      await expect(dispatch({ ...fence, approvedFenceId: 'other' })).rejects.toThrow('Stale approval');
      return 'cancelled';
    };
    const result = live.proposeAct(routed, input, signal);
    await call(routes.hubComplete, { id: (await next()).id, result: { snapshotId: 'snap', elements: [button] } });
    await annotation();
    await annotation(true);
    expect(await result).toMatchObject({ outcome: 'blocked' });
    expect(await next()).toBeNull();
    broker.close();
  },
);
