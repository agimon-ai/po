import { Deferred, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { VoiceRefusal } from '../src/dataTypes/voiceBoundaryFailure';
import type { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { GlobalLiveCompanion } from '../src/services/globalLiveCompanion';
import { LIVE_TRANSFER_EVENT, type LiveAgentRoute } from '../src/services/globalLiveCompanion/type';
import { RealtimeMediaBroker, verifiedLocalLoopback } from '../src/services/realtimeMediaBroker';
import { VoiceSessionRevocationBarrier } from '../src/services/voiceSessionOwners';
import type { RealtimeDeliveryOutcome } from '../src/types/realtime';
import { testClientMetadataHeaders } from './support';

function route(sessionId: string, generation: number): LiveAgentRoute {
  return {
    scope: { sessionId, cwd: `/work/${sessionId}` },
    activationId: 'activation',
    sessionIncarnation: `incarnation-${sessionId}`,
    generation,
    transactionId: 'transaction',
    cursor: 0,
  };
}

// Isolate route staging: a provider call is not required to prove that the
// companion does not admit a validated request to the wrong agent.
function fixture() {
  const source = route('source', 1);
  const target = route('target', 2);
  let resolveTarget!: (target: LiveAgentRoute) => void;
  const pending = new Promise<LiveAgentRoute>((resolve) => {
    resolveTarget = resolve;
  });
  const send = vi.fn(async () => undefined);
  const onNotice = vi.fn();
  const companion = Object.create(GlobalLiveCompanion.prototype) as GlobalLiveCompanion;
  const internals = companion as unknown as Record<string, unknown>;
  internals.clock = { now: () => Date.now() };
  internals.route = source;
  internals.transfer = undefined;
  internals.routeGeneration = 1;
  internals.stopped = false;
  internals.selectedRoute = source;

  internals.callIds = new Map();
  internals.requestCorrelationIds = new Map();
  internals.scrolls = [];
  internals.admitted = new Map();
  internals.admitting = new Map();
  internals.openRelays = new Map();
  internals.repliedRelays = new Set();
  internals.grants = new Set();
  internals.startedGrants = new Set();
  internals.workerUpdates = new Set();
  internals.lastReplies = new Map();
  internals.feedbackRevision = 0;
  internals.reminders = new Map();
  internals.stopConfirmations = new Map();
  internals.starts = new Map();
  internals.attention = new Map();
  internals.agents = new Map();
  internals.approvals = new Map();
  internals.attentionSubscriptions = new Map();
  internals.options = { broker: { handoffRealtime: vi.fn(), live: { send } }, onNotice };
  internals.live = {
    state: 'active',
    trackAgentRequest: vi.fn(),
    detachAgentRequest: vi.fn(),
    clearVoiceConversation: vi.fn(),
    announce: vi.fn(async () => undefined),
    deactivate: vi.fn(async () => undefined),
  };
  internals.prepare = vi.fn(() => Effect.promise(() => pending));
  internals.pollAgentResults = vi.fn(() => Effect.succeed(false));
  internals.agentRequest = vi.fn(async (_route: unknown, path: string) =>
    path === '/live/agent/select' ? { selected: true } : {},
  );
  const admitToRoute = vi.fn<() => Effect.Effect<RealtimeDeliveryOutcome>>(() => Effect.succeed('submitted'));
  internals.admitToRoute = admitToRoute;
  const admit = (id: string) =>
    (internals.admit as (id: string, transcript: string) => Promise<string>).call(companion, id, 'please help');
  return { companion, internals, source, target, resolveTarget, send, onNotice, admitToRoute, admit };
}

describe('global Voice transfer holding', () => {
  it('requires an explicit selection acknowledgement before accepting the Live route', async () => {
    const test = fixture();
    test.internals.selectedRoute = undefined;
    test.internals.agentRequest = vi.fn(async () => ({ selected: false }));
    await expect(test.companion.refreshSelectedCatalog()).rejects.toThrow('not confirmed');
    expect(test.internals.selectedRoute).toBeUndefined();
  });
  it('waits for active route selection even before the first selection request starts', async () => {
    const test = fixture();
    test.internals.selectedRoute = undefined;
    const ready = Deferred.makeUnsafe<void, Error>();
    test.internals.activationSelection = { route: test.source, ready };

    const request = test.admit('first-live-request');
    await Promise.resolve();
    expect(test.admitToRoute).not.toHaveBeenCalled();
    test.internals.selectedRoute = test.source;
    Deferred.doneUnsafe(ready, Effect.void);
    expect(await request).toBe('submitted');
    test.internals.activationSelection = undefined;
    expect(await test.admit('next-live-request')).toBe('submitted');
  });

  it('binds source selection to its catalog and serializes refresh before revocation', async () => {
    const test = fixture();
    const coordinator = {
      liveCatalog: vi.fn(() => ({ revision: 'catalog-2', targets: [{ order: 1, label: 'Target' }] })),
    };
    test.internals.coordinator = coordinator;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = vi.fn(async (_route: unknown, path: string) => {
      if (path === '/live/agent/select') await pending;
      return { selected: true };
    });
    test.internals.agentRequest = request;
    const select = Effect.runPromise(
      (test.internals.selectRoute as (route: LiveAgentRoute) => Effect.Effect<void, Error>).call(
        test.companion,
        test.source,
      ),
    );
    const refresh = test.companion.refreshSelectedCatalog();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const stop = test.companion.stop();
    expect(test.internals.route).toBeUndefined();
    release();
    await select;
    await refresh;
    await stop;
    expect(request.mock.calls.filter(([, path]) => path === '/live/agent/select')).toHaveLength(1);
    expect(request).toHaveBeenCalledWith(
      test.source,
      '/live/agent/select',
      'POST',
      expect.objectContaining({ nativeTransferAllowed: true }),
    );
    expect(request).toHaveBeenLastCalledWith(test.source, '/live/agent/revoke', 'POST', expect.any(Object));
    expect(coordinator.liveCatalog).toHaveBeenCalledWith('source');
    expect(test.internals.selectedRoute).toBeUndefined();
  });

  it('rejects changed route identity and stale catalog before requesting a native transfer', () => {
    const test = fixture();
    const input = {
      sourceSessionId: 'source',
      activationId: test.source.activationId,
      routeGeneration: test.source.generation,
      sessionIncarnation: test.source.sessionIncarnation,
      ordinal: 1,
      catalogRevision: 'catalog-2',
    };
    const resolve = vi.fn(() => 'target');
    expect(() => test.companion.nativeTransfer({ ...input, activationId: 'old' }, resolve)).toThrow('no longer owns');
    expect(() => test.companion.nativeTransfer({ ...input, routeGeneration: 2 }, resolve)).toThrow('no longer owns');
    expect(() => test.companion.nativeTransfer({ ...input, sessionIncarnation: 'old' }, resolve)).toThrow(
      'no longer owns',
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(() => test.companion.nativeTransfer(input, () => undefined)).toThrow('catalog or source route is stale');
    expect(() => test.companion.nativeTransfer(input, () => 'source')).toThrow('catalog or source route is stale');
    expect(test.internals.transfer).toBeUndefined();
  });

  it('does not admit a source request until route selection acknowledges, and fails closed on rejection', async () => {
    const test = fixture();
    test.internals.selectedRoute = undefined;
    const ready = Deferred.makeUnsafe<void, Error>();
    test.internals.selecting = ready;

    const first = test.admit('before-selection');
    await Promise.resolve();
    expect(test.admitToRoute).not.toHaveBeenCalled();
    test.internals.selectedRoute = test.source;
    Deferred.doneUnsafe(ready, Effect.void);
    expect(await first).toBe('submitted');
    expect(test.admitToRoute).toHaveBeenCalledOnce();
    test.internals.selectedRoute = undefined;
    const failed = Deferred.makeUnsafe<void, Error>();
    Deferred.doneUnsafe(failed, Effect.fail(new VoiceRefusal({ message: 'selection failed' })));
    test.internals.selecting = failed;
    expect(await test.admit('failed-selection')).toBe('rejected');
  });
  it('commits a native transfer without polling or waiting for the source run', async () => {
    const test = fixture();
    const poll = vi.fn(async () => true);
    test.internals.pollAgentResults = poll;
    const input = {
      sourceSessionId: 'source',
      activationId: test.source.activationId,
      routeGeneration: test.source.generation,
      sessionIncarnation: test.source.sessionIncarnation,
      ordinal: 1,
      catalogRevision: 'catalog-1',
    };
    expect(test.companion.nativeTransfer(input, () => 'target')).toEqual({ requested: true });
    expect(() => test.companion.nativeTransfer(input, () => 'target')).toThrow('no longer owns');
    expect(test.internals.route).toBe(test.source);
    test.resolveTarget(test.target);
    await vi.waitFor(() => expect(test.internals.route).toBe(test.target));
    expect(poll).not.toHaveBeenCalled();
    expect(test.internals.agentRequest).toHaveBeenCalledWith(
      test.source,
      '/live/agent/fence',
      'POST',
      expect.any(Object),
    );
    expect(test.internals.agentRequest).toHaveBeenCalledWith(
      test.target,
      '/live/agent/select',
      'POST',
      expect.any(Object),
    );
    expect(() => test.companion.nativeTransfer(input, () => 'target')).toThrow('no longer owns');
  });
  it('holds requests for the intended target during preparation, then admits after the source fence', async () => {
    const test = fixture();
    const publish = vi.fn();
    const publishLiveTransfer = vi.fn();
    test.internals.coordinator = { deviceId: 'verified', publishLiveTransfer, liveCatalog: vi.fn() };
    test.internals.hub = { directEvents: { publish }, sessions: () => [] };
    const handoff = test.companion.handoff('source', 'target', 'transaction');
    expect(publish).not.toHaveBeenCalled();
    expect(await test.admit('request-1')).toBe('buffered');
    expect(publish).toHaveBeenCalledWith(LIVE_TRANSFER_EVENT, 'source', { transactionId: 'transaction', active: true });
    // A request spoken during the move keeps the conversation it was spoken in.
    const spoken = (
      test.internals.admit as (id: string, text: string, said: string[], conversation: unknown[]) => Promise<string>
    ).call(test.companion, 'request-2', 'Check CI', ['check ci'], [{ speaker: 'person', text: 'check ci' }]);
    expect(await spoken).toBe('buffered');
    expect(test.internals.transfer).toMatchObject({
      targetSessionId: 'target',
      held: [
        { requestId: 'request-1', destination: 'target', transcript: 'please help' },
        { requestId: 'request-2', transcript: 'check ci', context: expect.stringContaining('person: check ci') },
      ],
    });
    const { held } = test.internals.transfer as { held: { transcript: string; context?: string }[] };
    const remaining = new TextEncoder().encode(held[1]!.transcript + held[1]!.context).byteLength;
    expect(publishLiveTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ heldCount: 2, heldBytes: 'please help'.length + remaining }),
    );
    expect(test.admitToRoute).not.toHaveBeenCalled();
    test.resolveTarget(test.target);
    expect(await handoff).toBe(true);
    expect(publishLiveTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'rebinding', heldCount: 1, heldBytes: remaining }),
    );
    expect(publish).toHaveBeenLastCalledWith(LIVE_TRANSFER_EVENT, 'source', {
      transactionId: 'transaction',
      active: false,
    });
    expect(test.admitToRoute).toHaveBeenCalledWith(test.target, 'request-1', 'please help', undefined, undefined);
    expect(test.admitToRoute).toHaveBeenCalledWith(
      test.target,
      'request-2',
      'check ci',
      undefined,
      expect.stringContaining('<handoff>Check CI</handoff>'),
    );
    expect(
      (test.internals.live as { clearVoiceConversation: () => void }).clearVoiceConversation,
    ).toHaveBeenCalledOnce();
    expect(test.internals.agentRequest).toHaveBeenCalledWith(
      test.source,
      '/live/agent/fence',
      'POST',
      expect.any(Object),
    );
    expect(test.internals.route).toBe(test.target);
    expect(test.internals.transfer).toBeUndefined();
    expect(test.send).toHaveBeenCalledTimes(2);
  });

  it('retains bounded held requests when target admission is uncertain and never reroutes to source', async () => {
    const test = fixture();
    test.admitToRoute.mockReturnValueOnce(Effect.succeed('uncertain'));
    const handoff = test.companion.handoff('source', 'target', 'transaction');
    for (let index = 0; index < 16; index++) expect(await test.admit(`request-${index}`)).toBe('buffered');
    expect(await test.admit('overflow')).toBe('rejected');
    test.resolveTarget(test.target);
    expect(await handoff).toBe(false);
    expect(test.internals.transfer).toMatchObject({
      targetSessionId: 'target',
      held: expect.arrayContaining([
        { requestId: 'request-0', transcript: 'please help', transactionId: 'transaction', destination: 'target' },
      ]),
    });
    expect(test.admitToRoute).toHaveBeenCalledOnce();
    expect(test.admitToRoute).not.toHaveBeenCalledWith(test.source, expect.anything(), expect.anything());
    expect(test.send).not.toHaveBeenCalled();
    expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('held requests remain for target'));
  });

  it('revokes held admission synchronously on explicit stop even if target preparation is pending', async () => {
    const test = fixture();
    const handoff = test.companion.handoff('source', 'target', 'transaction');
    expect(await test.admit('request-1')).toBe('buffered');
    const stopped = test.companion.stop();
    expect(test.internals.route).toBeUndefined();
    expect(test.internals.transfer).toBeUndefined();
    expect(await test.admit('request-2')).toBe('rejected');
    test.resolveTarget(test.target);
    expect(await handoff).toBe(false);
    await stopped;
    expect(test.admitToRoute).not.toHaveBeenCalled();
    expect(test.onNotice).toHaveBeenCalledWith(
      expect.stringContaining('Explicit Voice stop discarded 1 held requests for target'),
    );
  });
  it('reserves exact provider IDs before native admission and never repeats a durable receipt', async () => {
    const test = fixture();
    const reserve = vi.fn(async (): Promise<unknown> => ({ kind: 'reserved', token: 'token' }));
    const finish = vi.fn(async () => ({ outcome: 'admitted' }));
    (test.internals.options as Record<string, unknown>).receipts = { reserve, finish };
    delete test.internals.admitToRoute;
    const native = vi.fn(async (_route: unknown, _path: string, _method: string, body: { requestId: string }) => ({
      admitted: true,
      requestedDelivery: 'steer',
      admissionKind: 'harness_submission',
      submissionId: 'submission',
      requestId: body.requestId,
    }));
    test.internals.agentRequest = native;
    const admit = (id: string) =>
      Effect.runPromise(
        (
          test.internals.admitToRoute as (
            route: LiveAgentRoute,
            requestId: string,
            transcript: string,
          ) => Effect.Effect<string, Error>
        ).call(test.companion, test.source, id, 'exact words'),
      );
    expect(await admit('provider-1')).toBe('submitted');
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: 'voice.admission', requestId: 'provider-1', activationId: 'activation' }),
    );
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ token: 'token', outcome: 'admitted' }));
    reserve.mockResolvedValueOnce({ kind: 'existing', receipt: { outcome: 'admitted' } });
    expect(await admit('provider-1')).toBe('submitted');
    expect(native).toHaveBeenCalledOnce();
    reserve.mockResolvedValueOnce({ kind: 'conflict', receipt: { outcome: 'admitted' } });
    expect(await admit('provider-conflict')).toBe('rejected');
    native.mockRejectedValueOnce(new Error('uncertain transport'));
    expect(await admit('provider-uncertain')).toBe('uncertain');
    expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'uncertain' }));
    expect(native).toHaveBeenCalledTimes(2);
  });

  it('publishes one correlated Pi result and retires it only after agent acknowledgement', async () => {
    const test = fixture();
    const reserve = vi.fn(async (): Promise<unknown> => ({ kind: 'reserved', token: 'publication-token' }));
    const finish = vi.fn(async () => ({ outcome: 'admitted' }));
    (test.internals.options as Record<string, unknown>).receipts = { reserve, finish };
    const publishAgentResult = vi.fn(async () => true);
    const publishSessionContext = vi.fn(async () => true);
    test.internals.live = { ...(test.internals.live as object), publishAgentResult, publishSessionContext };
    delete test.internals.pollAgentResults;
    const event = {
      sequence: 1,
      requestIds: ['provider-1'],
      runId: 'run-1',
      resultId: 'result-1',
      assistantText: 'Native answer.',
      checkpoint: 'Prior activity, completion unverified.',
      status: 'completed',
      sourceSessionId: 'source',
      sessionIncarnation: test.source.sessionIncarnation,
    };
    const agentRequest = vi.fn(async (_route: unknown, path: string) =>
      path.startsWith('/live/agent/results?') ? { cursor: 1, activeRuns: [], events: [event] } : undefined,
    );
    test.internals.agentRequest = agentRequest;
    (test.internals.admitted as Map<string, LiveAgentRoute>).set('provider-1', test.source);
    const poll = () =>
      Effect.runPromise(
        (test.internals.pollAgentResults as (route: LiveAgentRoute) => Effect.Effect<boolean, Error>).call(
          test.companion,
          test.source,
        ),
      );
    expect(await poll()).toBe(false);
    expect(publishAgentResult).toHaveBeenCalledWith('result-1', 'Native answer.', ['provider-1']);
    expect(finish).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: 'voice.publication', outcome: 'admitted' }),
    );
    expect(agentRequest).toHaveBeenCalledWith(
      test.source,
      '/live/agent/results/ack',
      'POST',
      expect.objectContaining({ cursor: 1 }),
    );
    expect(test.source.cursor).toBe(1);
    expect((test.internals.admitted as Map<string, LiveAgentRoute>).size).toBe(0);
    reserve.mockResolvedValueOnce({ kind: 'existing', receipt: { outcome: 'admitted' } });
    await Effect.runPromise(
      (test.internals.publishResult as (route: LiveAgentRoute, event: unknown) => Effect.Effect<void, Error>).call(
        test.companion,
        test.source,
        event,
      ),
    );
    expect(publishAgentResult).toHaveBeenCalledOnce();
    expect(publishSessionContext).toHaveBeenCalledExactlyOnceWith(event.checkpoint, 'checkpoint');
    expect(publishSessionContext.mock.invocationCallOrder[0]).toBeLessThan(
      publishAgentResult.mock.invocationCallOrder[0]!,
    );
  });
  it('resumes after a lost handoff acknowledgement without replay or closing a newer request', async () => {
    const { companion, internals, source } = fixture();
    const reserve = vi.fn(async (): Promise<unknown> => ({ kind: 'existing', receipt: { outcome: 'admitted' } }));
    reserve.mockResolvedValueOnce({ kind: 'reserved', token: 'publication-token' });
    const finish = vi.fn(async () => ({ outcome: 'admitted' }));
    (internals.options as Record<string, unknown>).receipts = { reserve, finish };
    const publishAgentResult = vi.fn(async () => true);
    internals.live = { ...(internals.live as object), publishAgentResult };
    delete internals.pollAgentResults;
    const newer = internals.admitted as Map<string, LiveAgentRoute>;
    newer.set('new-request', source);
    const event = {
      sequence: 1,
      resultId: 'late',
      requestIds: [],
      handoffIds: ['first-request'],
      runId: 'earlier',
      assistantText: 'Report ready.',
      status: 'completed',
      sourceSessionId: 'source',
      sessionIncarnation: source.sessionIncarnation,
    };
    let acknowledgements = 0;
    internals.agentRequest = vi.fn(async (_route: unknown, path: string) => {
      if (path.startsWith('/live/agent/results?')) return { cursor: 1, activeRuns: [], events: [event] };
      if (++acknowledgements === 1) throw new Error('lost acknowledgement');
      return undefined;
    });
    const poll = () =>
      Effect.runPromise(
        (internals.pollAgentResults as (route: LiveAgentRoute) => Effect.Effect<boolean, Error>).call(
          companion,
          source,
        ),
      );
    await expect(poll()).rejects.toBeDefined();
    expect(source.cursor).toBe(0);
    await poll();
    expect(source.cursor).toBe(1);
    expect(acknowledgements).toBe(2);
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledOnce();
    expect(publishAgentResult).toHaveBeenCalledExactlyOnceWith(
      'late',
      'Update from the main assistant: Report ready.',
      [],
    );
    expect(newer.get('new-request')).toBe(source);
  });

  it('prepares only a locally admitted Pi target with a matching native incarnation', async () => {
    const test = fixture();
    delete test.internals.prepare;
    test.internals.hub = { sessions: () => [test.source.scope] };
    test.internals.agentRequest = vi.fn(async (_route: unknown, path: string) =>
      path === '/live/agent'
        ? { available: true, sourceSessionId: 'source', sessionIncarnation: 'incarnation-source' }
        : { sourceSessionId: 'source', sessionIncarnation: 'incarnation-source', routeGeneration: 3 },
    );
    const prepare = (sessionId: string) =>
      Effect.runPromise(
        (
          test.internals.prepare as (
            sessionId: string,
            activationId: string,
            generation: number,
            transactionId: string,
          ) => Effect.Effect<LiveAgentRoute, Error>
        ).call(test.companion, sessionId, 'activation', 3, 'transaction'),
      );
    await expect(prepare('source')).resolves.toMatchObject({
      scope: test.source.scope,
      generation: 3,
      sessionIncarnation: 'incarnation-source',
    });
    await expect(prepare('unknown')).rejects.toThrow('not available on this host');
    test.internals.agentRequest = vi.fn(async () => ({ available: false }));
    await expect(prepare('source')).rejects.toThrow('cannot accept live Voice');
  });

  it('keeps speaking later answers after one whose delivery is uncertain', async () => {
    const test = fixture();
    const reserve = vi.fn(async ({ requestId }: { requestId: string }): Promise<unknown> =>
      requestId === 'stuck'
        ? { kind: 'existing', receipt: { outcome: 'uncertain' } }
        : { kind: 'reserved', token: 'token' },
    );
    (test.internals.options as Record<string, unknown>).receipts = {
      reserve,
      finish: vi.fn(async () => ({ outcome: 'admitted' })),
    };
    const publishAgentResult = vi.fn(async () => true);
    test.internals.live = { ...(test.internals.live as object), publishAgentResult };
    delete test.internals.pollAgentResults;
    const event = (sequence: number, resultId: string) => ({
      sequence,
      requestIds: [],
      runId: resultId,
      resultId,
      assistantText: resultId,
      status: 'completed',
      sourceSessionId: 'source',
      sessionIncarnation: test.source.sessionIncarnation,
    });
    test.internals.agentRequest = vi.fn(async (_route: unknown, path: string) =>
      path.startsWith('/live/agent/results?')
        ? { cursor: 2, activeRuns: [], events: [event(1, 'stuck'), event(2, 'next')] }
        : undefined,
    );
    await Effect.runPromise(
      (test.internals.pollAgentResults as (route: LiveAgentRoute) => Effect.Effect<boolean, Error>).call(
        test.companion,
        test.source,
      ),
    );
    expect(publishAgentResult).toHaveBeenCalledExactlyOnceWith('next', 'next', []);
    expect(test.source.cursor).toBe(2);
    expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('may not have been read aloud'));
  });

  it('rejects mismatched results and never repeats an uncertain publication', async () => {
    const test = fixture();
    delete test.internals.pollAgentResults;
    test.internals.agentRequest = vi.fn(async () => ({
      cursor: 1,
      activeRuns: [],
      events: [{ sequence: 1, sourceSessionId: 'wrong', runId: 'run', resultId: 'result', requestIds: [] }],
    }));
    await expect(
      Effect.runPromise(
        (test.internals.pollAgentResults as (route: LiveAgentRoute) => Effect.Effect<boolean, Error>).call(
          test.companion,
          test.source,
        ),
      ),
    ).rejects.toThrow('identity is invalid');
    const reserve = vi.fn(async (): Promise<unknown> => ({ kind: 'conflict', receipt: { outcome: 'admitted' } }));
    (test.internals.options as Record<string, unknown>).receipts = { reserve, finish: vi.fn() };
    await expect(
      Effect.runPromise(
        (test.internals.publishResult as (route: LiveAgentRoute, event: unknown) => Effect.Effect<void, Error>).call(
          test.companion,
          test.source,
          {
            sequence: 1,
            sourceSessionId: 'source',
            sessionIncarnation: 'incarnation-source',
            runId: 'run',
            resultId: 'result',
            requestIds: [],
            status: 'failed',
          },
        ),
      ),
    ).rejects.toThrow('conflicts');
    reserve.mockResolvedValueOnce({ kind: 'existing', receipt: { outcome: 'uncertain' } });
    await expect(
      Effect.runPromise(
        (test.internals.publishResult as (route: LiveAgentRoute, event: unknown) => Effect.Effect<void, Error>).call(
          test.companion,
          test.source,
          {
            sequence: 1,
            sourceSessionId: 'source',
            sessionIncarnation: 'incarnation-source',
            runId: 'run',
            resultId: 'result',
            requestIds: [],
            status: 'failed',
          },
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it('controls the one global companion and revokes its route synchronously on end', async () => {
    const test = fixture();
    const setMicrophoneMuted = vi.fn();
    const interruptSpeech = vi.fn();
    test.internals.live = {
      ...(test.internals.live as object),
      microphoneMuted: false,
      setMicrophoneMuted,
      interruptSpeech,
    };
    const options = test.internals.options as Record<string, unknown>;
    options.broker = { live: { send: test.send }, browserConnected: true, realtimeActive: true };
    expect(test.companion.mediaReady()).toBe(true);
    expect(test.companion.status).toMatchObject({ activeSessionId: 'source', media: { client: true, realtime: true } });
    await test.companion.control({ action: 'mute' });
    await test.companion.control({ action: 'unmute' });
    await test.companion.control({ action: 'interrupt' });
    expect(setMicrophoneMuted.mock.calls).toEqual([[true], [false]]);
    expect(interruptSpeech).toHaveBeenCalledOnce();
    await expect(test.companion.control({ action: 'activate' })).rejects.toThrow('Select an admitted Pi session');
    await test.companion.control({ action: 'end' });
    expect(test.companion.mediaReady()).toBe(false);
    expect(test.internals.route).toBeUndefined();
    expect(test.internals.admitted).toEqual(new Map());
  });
  it('keeps public live controls scoped to validated global actions', async () => {
    const broker = {
      handoffRealtime: vi.fn(),
      ownsClient: vi.fn((client) => client.deviceId === 'test-device' && client.instanceId === 'requester'),
      browserConnected: false,
      realtimeActive: false,
      live: { start: vi.fn(), stop: vi.fn(), poll: vi.fn(), send: vi.fn() },
      close: vi.fn(),
    } as unknown as VoiceMediaBroker;
    const companion = new GlobalLiveCompanion({ broker, onNotice: vi.fn() });
    const api = companion.api.start({} as never);
    const request = (path: string, method = 'GET', body?: unknown) =>
      api.fetch(
        new Request(`http://voice.test${path}`, {
          method,
          headers: testClientMetadataHeaders('requester'),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    expect((await request('/live/status')).status).toBe(200);
    expect((await request('/live/unknown')).status).toBe(404);
    expect((await request('/live/control', 'GET')).status).toBe(404);
    expect((await request('/live/control', 'POST', { action: 'untrusted' })).status).toBe(400);
    expect((await request('/live/control', 'POST', { action: 'activate' })).status).toBe(400);
    expect((await request('/live/control', 'POST', { action: 'activate', sessionId: 'target' })).status).toBe(400);
    expect((await request('/live/control', 'POST', { action: 'cancelTransfer', sessionId: 'source' })).status).toBe(
      400,
    );
    expect(
      (await request('/live/control', 'POST', { action: 'cancelTransfer', sessionId: 'source', transferId: 'move' }))
        .status,
    ).toBe(403);
    expect((await request('/live/control', 'POST', { action: 'end' })).status).toBe(200);
    api.close();
    await companion.close();
  });

  it('does not admit when a route is revoked, receipts are missing, or a prior outcome is uncertain', async () => {
    const test = fixture();
    delete test.internals.admitToRoute;
    const admit = (id: string) =>
      Effect.runPromise(
        (
          test.internals.admitToRoute as (
            route: LiveAgentRoute,
            requestId: string,
            transcript: string,
          ) => Effect.Effect<string, Error>
        ).call(test.companion, test.source, id, 'request'),
      );
    expect(await admit('no-receipts')).toBe('rejected');
    const reserve = vi.fn(async (): Promise<unknown> => ({ kind: 'existing', receipt: { outcome: 'rejected' } }));
    const finish = vi.fn(async () => ({ outcome: 'rejected' }));
    (test.internals.options as Record<string, unknown>).receipts = { reserve, finish };
    expect(await admit('rejected')).toBe('rejected');
    reserve.mockResolvedValueOnce({ kind: 'existing', receipt: { outcome: 'reserved' } });
    expect(await admit('uncertain')).toBe('uncertain');
    reserve.mockImplementationOnce(async () => {
      test.internals.route = undefined;
      return { kind: 'reserved', token: 'revoked-token' };
    });
    expect(await admit('revoked')).toBe('rejected');
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'rejected', token: 'revoked-token' }));
    expect(await admit('still-revoked')).toBe('rejected');
  });

  it('refuses malformed source results and uncertain provider publication', async () => {
    const test = fixture();
    delete test.internals.pollAgentResults;
    test.internals.agentRequest = vi.fn(async () => ({ cursor: 'invalid', activeRuns: [], events: [] }));
    const poll = () =>
      Effect.runPromise(
        (test.internals.pollAgentResults as (route: LiveAgentRoute) => Effect.Effect<boolean, Error>).call(
          test.companion,
          test.source,
        ),
      );
    await expect(poll()).rejects.toThrow('results are invalid');
    const reserve = vi.fn(async (): Promise<unknown> => ({ kind: 'reserved', token: 'token' }));
    const finish = vi.fn(async () => ({ outcome: 'uncertain' }));
    (test.internals.options as Record<string, unknown>).receipts = { reserve, finish };
    test.internals.live = { ...(test.internals.live as object), publishAgentResult: vi.fn(async () => false) };
    await expect(
      Effect.runPromise(
        (test.internals.publishResult as (route: LiveAgentRoute, event: unknown) => Effect.Effect<void, Error>).call(
          test.companion,
          test.source,
          {
            sequence: 1,
            sourceSessionId: 'source',
            sessionIncarnation: 'incarnation-source',
            runId: 'run',
            resultId: 'result',
            requestIds: [],
            status: 'failed',
          },
        ),
      ),
    ).rejects.toThrow('publication is uncertain');
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'uncertain' }));
  });
});

describe('ending a call while Live speaks', () => {
  function speaking() {
    const test = fixture();
    const mediaStop = vi.fn(async () => undefined);
    const desktopStop = vi.fn(async () => undefined);
    const live = test.internals.live as Record<string, unknown>;
    const mute = vi.fn();
    live.setMicrophoneMuted = mute;
    test.internals.clock = {
      now: () => Date.now(),
      setTimeout: (work: () => void, delay: number) => setTimeout(work, delay),
      clear: (timer: NodeJS.Timeout) => clearTimeout(timer),
    };
    test.internals.options = { broker: { live: { stop: mediaStop } }, onNotice: test.onNotice };
    test.internals.agents = new Map([['source', { desktop: { stop: desktopStop } }]]);
    const tell = (name: 'speechHeard' | 'liveFinished', ...words: string[]) =>
      (test.internals[name] as (...words: string[]) => void).call(test.companion, ...words);
    return { ...test, mediaStop, desktopStop, mute, tell, deactivate: live.deactivate };
  }

  it('stops the work at once and closes when the line is over', async () => {
    vi.useFakeTimers();
    try {
      const test = speaking();
      test.tell('speechHeard', 'live', 'Have a good');
      const ended = test.companion.stop(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(test.internals.route).toBeUndefined();
      expect(test.desktopStop).toHaveBeenCalledOnce();
      expect(test.mute).toHaveBeenCalledExactlyOnceWith(true);
      expect(test.mediaStop).not.toHaveBeenCalled();
      expect(test.deactivate).not.toHaveBeenCalled();
      test.tell('liveFinished', 'Have a good day.');
      await vi.advanceTimersByTimeAsync(400);
      await ended;
      expect(test.mediaStop).toHaveBeenCalledOnce();
      expect(test.deactivate).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['a lost end of the line', 'a second stop'])('never hangs: %s', async (reason) => {
    vi.useFakeTimers();
    try {
      const test = speaking();
      test.tell('speechHeard', 'live', 'Have a good');
      const ended = test.companion.stop(true);
      if (reason === 'a second stop') void test.companion.stop(true);
      await vi.advanceTimersByTimeAsync(reason === 'a second stop' ? 0 : 3_000);
      await ended;
      expect(test.mediaStop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes at once when Live is silent', async () => {
    const test = speaking();
    test.tell('speechHeard', 'live', 'Bye');
    test.tell('liveFinished', 'Bye.');
    await test.companion.stop(true);
    expect(test.mediaStop).toHaveBeenCalledOnce();
    expect(test.mute).not.toHaveBeenCalled();
  });
});

it('registers every associated session synchronously and waits for agent, desktop and media', async () => {
  const test = fixture();
  const barriers = new VoiceSessionRevocationBarrier();
  let releaseDesktop!: () => void;
  let releaseMedia!: () => void;
  const desktop = new Promise<void>((resolve) => {
    releaseDesktop = resolve;
  });
  const media = new Promise<void>((resolve) => {
    releaseMedia = resolve;
  });
  const releaseSession = vi.fn();
  test.internals.options = {
    broker: { live: { stop: () => media } },
    revocations: barriers,
    releaseSession,
    onNotice: test.onNotice,
  };
  test.internals.pendingActivation = { sessionId: 'opening' };
  test.internals.agents = new Map([['source', { desktop: { stop: () => desktop } }]]);
  const stopped = test.companion.stop();
  expect(test.companion.stop()).toBe(stopped);
  expect(barriers.blocked('source')).toBe(true);
  expect(barriers.blocked('opening')).toBe(true);
  expect(barriers.blocked('other')).toBe(false);
  releaseDesktop();
  await Promise.resolve();
  expect(releaseSession).not.toHaveBeenCalled();
  releaseMedia();
  await stopped;
  await barriers.wait('opening');
  expect(barriers.blocked('source')).toBe(false);
  expect(releaseSession).toHaveBeenCalledOnce();
});

it('registers only the retiring Desktop target before media stops and blocks on missing host proof', async () => {
  const test = fixture();
  const grant = { activationAttemptId: 'attempt', grantId: 'old' };
  const stop = vi.fn();
  const requireRelease = vi.fn();
  const recover = vi.fn(async () => false);
  const mediaStop = vi.fn(async () => {
    grant.grantId = 'replacement';
  });
  const releaseSession = vi.fn();
  const provenance = { registrationId: 'retiring' };
  test.internals.options = {
    broker: {
      releaseSessionId: 'global',
      retirementGeneration: 7,
      mediaRegistration: provenance,
      live: { stop: mediaStop },
    },
    mediaRelease: {
      require: requireRelease,
      recover,
      status: () => [{ retirementGeneration: 7, obligations: ['desktop'] }],
    },
    desktopRevocation: { stopGrant: async () => true },
    releaseSession,
  };
  test.internals.agents = new Map([['source', { desktop: { currentGrant: () => grant, stop } }]]);
  await expect(test.companion.stop()).rejects.toThrow('Desktop');
  const key = { sessionId: 'global', retirementGeneration: 7, obligation: 'desktop' };
  expect(requireRelease).toHaveBeenCalledBefore(mediaStop);
  expect(requireRelease.mock.calls[0]?.[0]).toEqual({
    ...key,
    desktopTarget: { sessionId: 'source', activationAttemptId: 'attempt', grantId: 'old' },
  });
  expect(recover).toHaveBeenCalledWith({ ...key, provenance });
  expect(stop).not.toHaveBeenCalled();
  expect(releaseSession).not.toHaveBeenCalled();
  recover.mockResolvedValueOnce(true);
  await test.companion.stop();
  expect(recover).toHaveBeenCalledTimes(2);
  expect(recover).toHaveBeenLastCalledWith({ ...key, provenance });
  expect(requireRelease).toHaveBeenCalledOnce();
  expect(mediaStop).toHaveBeenCalledOnce();
  expect(releaseSession).toHaveBeenCalledOnce();
});

it('requests an attempt-scoped emergency stop after disconnect without claiming host settlement', async () => {
  const test = fixture();
  const stopGrant = vi.fn(async () => true);
  const recover = vi.fn();
  const requireRelease = vi.fn();
  test.internals.options = {
    broker: { releaseSessionId: 'source', retirementGeneration: 8, live: {} },
    mediaRelease: { require: requireRelease, recover },
    desktopRevocation: { stopGrant },
  };
  const currentGrant = () => ({ activationAttemptId: 'pending' });
  test.internals.agents = new Map([['source', { desktop: { currentGrant } }]]);
  await expect(test.companion.stop()).rejects.toThrow('requires recovery');
  expect(requireRelease).toHaveBeenCalledBefore(stopGrant);
  expect(stopGrant).toHaveBeenCalledWith({ sessionId: 'source', activationAttemptId: 'pending' });
  expect(recover).not.toHaveBeenCalled();
});

it('never stops a replacement grant when the visual lease belongs to an older grant', async () => {
  const test = fixture();
  const stopGrant = vi.fn();
  const controller = new AbortController();
  test.internals.desktop = { controller, lease: { grantId: 'old', epoch: 1 } };
  const currentGrant = () => ({ activationAttemptId: 'new-attempt', grantId: 'new' });
  test.internals.agents = new Map([['source', { desktop: { currentGrant, stopGrant } }]]);
  await expect(test.companion.stop()).rejects.toThrow('grant changed');
  expect(controller.signal.aborted).toBe(true);
  expect(stopGrant).not.toHaveBeenCalled();
});

it('reports failed teardown to current waiters without releasing the session or poisoning later attempts', async () => {
  const test = fixture();
  const barriers = new VoiceSessionRevocationBarrier();
  const releaseSession = vi.fn();
  test.internals.options = {
    broker: {
      live: {
        stop: async () => {
          throw new Error('unconfirmed');
        },
      },
    },
    revocations: barriers,
    releaseSession,
    onNotice: test.onNotice,
  };
  const stopped = test.companion.stop();
  await Promise.all([
    expect(stopped).rejects.toThrow('unconfirmed'),
    expect(barriers.wait('source')).rejects.toThrow('unconfirmed'),
  ]);
  expect(barriers.blocked('source')).toBe(false);
  expect(releaseSession).not.toHaveBeenCalled();
});

it('purges visual context, aborts the source and refuses held visual delegations during handoff', async () => {
  const test = fixture();
  const controller = new AbortController();
  const stop = vi.fn(async () => undefined);
  test.internals.desktop = { controller, visual: true };
  test.internals.agents = new Map([['source', { desktop: { stop } }]]);
  const moved = test.companion.handoff('source', 'target', 'transaction');
  expect(controller.signal.aborted).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(await test.admit('tainted')).toBe('rejected');
  test.resolveTarget(test.target);
  expect(await moved).toBe(true);
  expect(test.admitToRoute).not.toHaveBeenCalled();
});

function handoffDelay() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('keeps both work sessions fenced through preparation, selection, rotation and feedback', async () => {
  const test = fixture();
  const barriers = new VoiceSessionRevocationBarrier();
  const selection = handoffDelay();
  const rotation = handoffDelay();
  const feedback = handoffDelay();
  const handoffRealtime = vi.fn(() => rotation.promise);
  Object.assign(test.internals.options as object, { revocations: barriers, broker: { handoffRealtime } });
  const select = vi.fn(() => Effect.promise(() => selection.promise));
  const read = vi.fn(() => Effect.promise(() => feedback.promise));
  test.internals.selectRoute = select;
  test.internals.readFeedback = read;
  const moved = test.companion.handoff('source', 'target', 'transaction');
  const check = () => {
    expect(barriers.blocked('source')).toBe(true);
    expect(barriers.blocked('target')).toBe(true);
  };
  check();
  await vi.waitFor(() => expect(test.internals.prepare).toHaveBeenCalledOnce());
  check();
  test.resolveTarget(test.target);
  await vi.waitFor(() => expect(select).toHaveBeenCalledOnce());
  check();
  selection.resolve();
  await vi.waitFor(() => expect(handoffRealtime).toHaveBeenCalledWith('activation', expect.any(String), 'target'));
  check();
  rotation.resolve();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  check();
  feedback.resolve();
  expect(await moved).toBe(true);
  await Promise.all(['source', 'target'].map((id) => barriers.wait(id)));
});

it('ends Live and rejects both session waiters when rotation times out, even after late completion', async () => {
  const test = fixture();
  const barriers = new VoiceSessionRevocationBarrier();
  const rotation = handoffDelay();
  const handoffRealtime = vi.fn(() => rotation.promise);
  Object.assign(test.internals.options as object, { revocations: barriers, broker: { handoffRealtime, live: {} } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const moved = test.companion.handoff('source', 'target', 'transaction');
    test.resolveTarget(test.target);
    await vi.advanceTimersByTimeAsync(0);
    expect(handoffRealtime).toHaveBeenCalledOnce();
    const waiters = ['source', 'target'].map((id) => expect(barriers.wait(id)).rejects.toThrow());
    await vi.advanceTimersByTimeAsync(10001);
    expect(await moved).toBe(false);
    rotation.resolve();
    await Promise.all(waiters);
    for (const id of ['source', 'target']) expect(barriers.blocked(id)).toBe(false);
    expect(test.internals.route).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('reports the bounded UTF-8 hold and publishes commit only after flushing', async () => {
  const test = fixture();
  const publishLiveTransfer = vi.fn();
  test.internals.coordinator = { deviceId: 'verified', publishLiveTransfer, liveCatalog: vi.fn() };
  const moved = test.companion.handoff('source', 'target', 'transfer-1');
  const admit = test.internals.admit as (id: string, text: string) => Promise<string>;
  expect(await admit.call(test.companion, 'exact', 'é'.repeat(32768))).toBe('buffered');
  expect(await admit.call(test.companion, 'overflow', 'a')).toBe('rejected');
  expect(publishLiveTransfer).toHaveBeenLastCalledWith({
    transferId: 'transfer-1',
    sourceSessionId: 'source',
    targetSessionId: 'target',
    targetDeviceId: 'verified',
    mode: 'live',
    phase: 'held',
    heldCount: 1,
    heldBytes: 65536,
    deadlineMs: expect.any(Number),
    terminalOutcome: null,
  });
  test.resolveTarget(test.target);
  expect(await moved).toBe(true);
  expect(test.admitToRoute).toHaveBeenCalledOnce();
  expect(publishLiveTransfer).toHaveBeenLastCalledWith(
    expect.objectContaining({
      phase: 'committed',
      terminalOutcome: 'committed',
      heldCount: 0,
      heldBytes: 0,
    }),
  );
  expect(new Set(publishLiveTransfer.mock.calls.map(([entry]) => entry.deadlineMs)).size).toBe(1);
});

it('shares one deadline across reservation and preparation, ignoring late target completion', async () => {
  const test = fixture();
  const reserve = handoffDelay();
  Object.assign(test.internals.options as object, { reserveSession: () => reserve.promise });
  const publishLiveTransfer = vi.fn();
  test.internals.coordinator = { deviceId: 'verified', publishLiveTransfer };
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const moved = test.companion.handoff('source', 'target', 'transfer-2');
    await vi.advanceTimersByTimeAsync(8000);
    reserve.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(await test.admit('expiring')).toBe('buffered');
    expect(test.internals.prepare).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await moved).toBe(false);
    test.resolveTarget(test.target);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.internals.route).toBe(test.source);
    expect(test.internals.transfer).toBeUndefined();
    expect(test.internals.agentRequest).not.toHaveBeenCalled();
    expect(publishLiveTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'failed', terminalOutcome: 'expired' }),
    );
    expect(await test.admit('fresh')).toBe('submitted');
  } finally {
    vi.useRealTimers();
  }
});

it('does not leave an uncommitted destination listening when the deadline expires during feedback', async () => {
  const test = fixture();
  const feedback = handoffDelay();
  test.internals.readFeedback = () => Effect.promise(() => feedback.promise);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const moved = test.companion.handoff('source', 'target', 'transfer-3');
    test.resolveTarget(test.target);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.internals.route).toBe(test.target);
    expect(await test.admit('buffered')).toBe('buffered');
    await vi.advanceTimersByTimeAsync(10000);
    expect(await moved).toBe(false);
    expect(test.internals.route).toBeUndefined();
    feedback.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(test.admitToRoute).not.toHaveBeenCalled();
    expect(await test.admit('late')).toBe('rejected');
  } finally {
    vi.useRealTimers();
  }
});

function cancellableMove() {
  const test = fixture();
  const publishLiveTransfer = vi.fn();
  const ownsLiveTransfer = vi.fn(() => true);
  const releaseReservation = vi.fn();
  const broker = (test.internals.options as { broker: Record<string, unknown> }).broker;
  const registration = {};
  broker.mediaRegistration = registration;
  Object.assign(test.internals.options as object, { releaseReservation });
  test.internals.coordinator = { deviceId: 'verified', publishLiveTransfer, ownsLiveTransfer, liveCatalog: vi.fn() };
  const moved = test.companion.handoff('source', 'target', 'move');
  const cancel = (transferId = 'move', sessionId = 'source') =>
    test.companion.control({ action: 'cancelTransfer', transferId, sessionId });
  return { ...test, publishLiveTransfer, ownsLiveTransfer, releaseReservation, broker, registration, moved, cancel };
}

it('cancels only the current verified move and drops held input without deactivating the source', async () => {
  const t = cancellableMove();
  expect(await t.admit('held')).toBe('buffered');
  await expect(t.cancel('older')).rejects.toThrow('staleTransfer');
  await expect(t.cancel('move', 'target')).rejects.toThrow('staleTransfer');
  t.ownsLiveTransfer.mockReturnValueOnce(false);
  await expect(t.cancel()).rejects.toThrow('staleTransfer');
  t.broker.mediaRegistration = {};
  await expect(t.cancel()).rejects.toThrow('staleTransfer');
  t.broker.mediaRegistration = t.registration;
  expect(await t.cancel()).toMatchObject({ state: 'active', activeSessionId: 'source' });
  expect(await t.moved).toBe(false);
  expect(t.releaseReservation).toHaveBeenCalledWith('target');
  await expect(t.cancel()).rejects.toThrow('staleTransfer');
  t.resolveTarget(t.target);
  expect(await t.admit('fresh')).toBe('submitted');
  expect(t.admitToRoute).toHaveBeenCalledOnce();
  expect(t.internals.agentRequest).not.toHaveBeenCalled();
  expect(t.publishLiveTransfer).toHaveBeenLastCalledWith(
    expect.objectContaining({ phase: 'cancelled', terminalOutcome: 'cancelled', heldCount: 0, heldBytes: 0 }),
  );
});

it('rejects cancellation once fencing starts or the move commits', async () => {
  const t = cancellableMove();
  const fence = handoffDelay();
  t.internals.agentRequest = vi.fn().mockReturnValueOnce(fence.promise).mockResolvedValue({ selected: true });
  t.resolveTarget(t.target);
  await vi.waitFor(() => expect(t.internals.agentRequest).toHaveBeenCalled());
  await expect(t.cancel()).rejects.toThrow('staleTransfer');
  fence.resolve();
  expect(await t.moved).toBe(true);
  await expect(t.cancel()).rejects.toThrow('staleTransfer');
});

it('rejects an expired cancellation before the timeout callback runs', async () => {
  const t = cancellableMove();
  t.internals.clock = { now: () => Date.now() + 11000 };
  await expect(t.cancel()).rejects.toThrow('staleTransfer');
  t.resolveTarget(t.target);
  expect(await t.moved).toBe(false);
  expect(t.publishLiveTransfer).toHaveBeenLastCalledWith(expect.objectContaining({ terminalOutcome: 'expired' }));
});

it.each(['pause', 'takeover', 'lost proof', 'stop', 'seal'])(
  'fences the aborted Desktop epoch after %s',
  async (event) => {
    const { internals, source } = fixture();
    delete internals.admitToRoute;
    const proof = new AbortController();
    const registration = {
      registrationId: 'id',
      registrationGeneration: 1,
      verifiedPrincipal: 'owner',
      originHostId: 'host',
      logicalDeviceId: 'mac',
      instanceId: 'window',
      hubConnectionId: 'hub',
      mediaConnectionId: 'media',
      desktopVoiceSignal: () => proof.signal,
    };
    const broker = new RealtimeMediaBroker({
      identity: {
        sessionId: 'global-live:mac',
        activationId: source.activationId,
        mediaLeaseId: 'lease',
        connectionId: 'media',
        hubConnectionId: 'hub',
      },
      instructions: '',
      publish: vi.fn(),
      provider: {
        protocol: 'quicksilver',
        controlTransport: 'client-relay',
        localLoopback: verifiedLocalLoopback,
        desktop: { provider: 'codex-hybrid', model: 'test', billingSource: 'chatgpt-oauth' },
        describeFrame: vi.fn(),
        planScreen: vi.fn(),
        createCall: async () => ({ sdp: 'answer', callId: 'rtc_test' }),
      },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => true,
      desktopSource: () => ({ registration, sessionId: source.scope.sessionId }),
    });
    try {
      await broker.negotiate('offer');
      broker.updateBrowser({ connection: 'connected', listening: true, speaking: false, muted: false });
      broker.receive(JSON.stringify({ type: 'session.started', session: { id: 'test' } }), 'hub');
      const desktopChannel = vi.fn(() => broker.desktopChannel(vi.fn()));
      const finish = vi.fn(async () => undefined);
      const reserved = new Set<string>();
      internals.options = {
        onNotice: vi.fn(),
        broker: { desktopChannel, sealRealtime: () => broker.seal() },
        receipts: {
          reserve: async ({ requestId }: { requestId: string }) => {
            if (reserved.has(requestId)) return { kind: 'existing', receipt: { outcome: 'uncertain' } };
            reserved.add(requestId);
            return { kind: 'reserved', token: requestId };
          },
          finish,
        },
      };
      const speak = vi.fn();
      Object.assign(internals.live as object, {
        readbackActivationId: source.activationId,
        publishFeedbackResult: speak,
      });
      let phase = 'active';
      let epoch = 1;
      let lifetime = new AbortController();
      let context: object | undefined;
      let seal!: (lease: { grantId: string; epoch: number }) => Promise<unknown>;
      const interrupt = (next: string) => {
        phase = next;
        epoch++;
        lifetime.abort();
      };
      const holdFast = vi.fn();
      const status = vi.fn(async () => ({ phase, grantId: 'grant', epoch }));
      const planLive = vi
        .fn()
        .mockReturnValueOnce(new Promise(() => undefined))
        .mockResolvedValue('Fresh result');
      internals.agents = new Map([
        [
          source.scope.sessionId,
          {
            holdFast,
            planLive,
            setLiveContext: (value: object) => {
              context = value;
            },
            desktop: {
              status,
              context: () =>
                phase === 'active'
                  ? { ...context, signal: lifetime.signal, capabilities: { vision: true } }
                  : undefined,
              registerSealParticipant: async (callback: typeof seal) => {
                seal = callback;
                return vi.fn();
              },
              pause: async () => interrupt('paused_takeover'),
              stop: async () => interrupt('inactive'),
            },
          },
        ],
      ]);
      const state = internals as unknown as {
        bindDesktop(route: LiveAgentRoute): void;
        admit(id: string, text: string, said: string[]): Promise<string>;
        desktopControl(command: 'pause' | 'stop'): Promise<boolean>;
      };
      state.bindDesktop(source);
      await vi.waitFor(() => expect(context).toBeDefined());
      const admit = (id: string) => state.admit(id, id, [id]);
      expect(await admit('old')).toBe('submitted');
      await vi.waitFor(() => expect(planLive).toHaveBeenCalledOnce());
      if (event === 'pause' || event === 'stop') {
        status.mockClear();
        const consumed = state.desktopControl(event);
        expect(holdFast).toHaveBeenCalledOnce();
        expect(holdFast).toHaveBeenCalledBefore(status);
        expect(await consumed).toBe(true);
      } else if (event === 'seal') {
        interrupt('sealed');
        await seal({ grantId: 'grant', epoch });
      } else interrupt('paused_takeover');
      expect(planLive.mock.calls[0]![1].aborted).toBe(true);
      await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
      expect(await admit('during')).toBe('rejected');
      expect(desktopChannel).toHaveBeenCalledOnce();
      if (event === 'lost proof') proof.abort();
      lifetime = new AbortController();
      phase = 'active';
      epoch++;
      if (event === 'pause' || event === 'takeover') {
        expect(await admit('fresh')).toBe('submitted');
        await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(2));
        expect(desktopChannel).toHaveBeenCalledTimes(2);
        expect(planLive.mock.calls[1]![0]).toMatchObject({ epoch: 3, requestId: 'fresh', transcript: 'fresh' });
        expect(planLive.mock.calls[1]![0].planScreen).not.toBe(planLive.mock.calls[0]![0].planScreen);
        expect(await admit('old')).toBe('uncertain');
        expect(planLive).toHaveBeenCalledTimes(2);
        expect(speak).toHaveBeenCalledTimes(event === 'takeover' ? 2 : 1);
        expect(speak).toHaveBeenLastCalledWith('fresh', 'Fresh result');
      } else {
        expect(await admit('fresh')).toBe('rejected');
        expect(desktopChannel).toHaveBeenCalledOnce();
        expect(planLive).toHaveBeenCalledOnce();
      }
      expect(internals.agentRequest).not.toHaveBeenCalled();
    } finally {
      broker.close();
    }
  },
);
