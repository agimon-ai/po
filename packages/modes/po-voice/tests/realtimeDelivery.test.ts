import { describe, expect, it, vi } from 'vitest';

import { RealtimeDelivery } from '../src/services/realtimeDelivery';

function fixture() {
  let owned = true;
  let busy = false;
  let blocked = false;
  const send = vi.fn();
  const delivery = new RealtimeDelivery({
    activationId: 'activation-1',
    isOwned: (activationId) => owned && activationId === 'activation-1',
    isBusy: () => busy,
    isBlocked: () => blocked,
    send,
  });
  return {
    delivery,
    send,
    setOwned: (value: boolean) => (owned = value),
    setBusy: (value: boolean) => (busy = value),
    setBlocked: (value: boolean) => (blocked = value),
  };
}

const request = { requestId: 'request-1', text: 'Companion reformulation' };

describe('RealtimeDelivery', () => {
  it('resets both pending requests and prior speech at a route boundary', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'transcript', role: 'user', complete: true, text: 'old speech' });
    delivery.observe({ type: 'request', ...request });
    delivery.resetForRouteHandoff();
    expect(delivery.submit(request)).toBe('rejected');
    const next = { ...request, requestId: 'new' };
    delivery.observe({ type: 'request', ...next });
    expect(delivery.submit(next)).toBe('busy');
    expect(send).not.toHaveBeenCalled();
  });

  it('waits for a fresh finalized user transcript when delegation arrives first', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'request', ...request });

    expect(delivery.submit(request)).toBe('busy');
    delivery.observe({ type: 'transcript', role: 'assistant', text: 'Sure, doing that.', complete: true });
    delivery.observe({ type: 'transcript', role: 'user', text: 'Run the voice tests', complete: false });
    expect(delivery.submit(request)).toBe('busy');

    delivery.observe({ type: 'transcript', role: 'user', text: 'Run the voice tests', complete: true });
    expect(delivery.submit(request)).toBe('submitted');
    expect(send).toHaveBeenCalledWith('Companion reformulation', 'immediate');
  });

  it('sends the full companion request, not a transcript cached from an earlier turn', () => {
    const log = vi.fn();
    const send = vi.fn();
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send,
      log,
    });
    delivery.observe({ type: 'transcript', role: 'user', text: 'Okay, stop', complete: true });
    const current = { requestId: 'request-1', text: 'Investigate the live voice desync with full context' };
    delivery.observe({ type: 'request', ...current });

    expect(delivery.submit(current)).toBe('submitted');
    expect(send).toHaveBeenCalledWith(current.text, 'immediate');
    expect(log).toHaveBeenCalledWith(
      'voice.live.request.dispatched',
      expect.objectContaining({
        owner: 'realtimeDelivery',
        activation_correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        request_correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        byte_count: new TextEncoder().encode(current.text).byteLength,
        line_count: 1,
      }),
    );
    const serialized = JSON.stringify(log.mock.calls);
    expect(serialized).not.toContain('Okay, stop');
    expect(serialized).not.toContain(current.text);
    expect(serialized).not.toContain(current.requestId);
    expect(serialized).not.toContain('activation-1');
  });

  it('hands every finalized user transcript since the last dispatch to the request, in order', async () => {
    const sendRequest = vi.fn(async () => 'submitted' as const);
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send: vi.fn(),
      sendRequest,
    });
    delivery.observe({ type: 'transcript', role: 'user', text: 'Check the build', complete: true });
    delivery.observe({ type: 'request', ...request });
    delivery.observe({ type: 'transcript', role: 'user', text: 'and the tests', complete: true });

    expect(await delivery.submit(request)).toBe('submitted');
    expect(sendRequest).toHaveBeenCalledWith(
      'request-1',
      request.text,
      'immediate',
      ['Check the build', 'and the tests'],
      [
        { speaker: 'person', text: 'Check the build' },
        { speaker: 'person', text: 'and the tests' },
      ],
    );
    // The words went with that request; the next one waits for new speech.
    delivery.observe({ type: 'request', requestId: 'request-2', text: 'Again' });
    expect(delivery.submit({ requestId: 'request-2', text: 'Again' })).toBe('busy');
  });

  it('refuses a request whose words pass 16 KiB instead of dropping any, then starts fresh', () => {
    const { delivery, send } = fixture();
    for (let index = 0; index < 3; index += 1)
      delivery.observe({ type: 'transcript', role: 'user', text: String(index).repeat(8_000), complete: true });
    delivery.observe({ type: 'request', ...request });
    expect(delivery.submit(request)).toBe('too_long');
    expect(send).not.toHaveBeenCalled();

    delivery.observe({ type: 'transcript', role: 'user', text: 'Just the tests', complete: true });
    const next = { requestId: 'request-2', text: 'Run the tests' };
    delivery.observe({ type: 'request', ...next });
    expect(delivery.submit(next)).toBe('submitted');
  });

  it('supports source ordering with finalized user text before delegation and consumes it once', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'transcript', role: 'user', text: 'Use my exact words', complete: true });
    delivery.observe({ type: 'request', ...request });

    expect(delivery.submit(request)).toBe('submitted');
    delivery.observe({ type: 'request', requestId: 'request-2', text: 'Second reformulation' });
    expect(delivery.submit({ requestId: 'request-2', text: 'Second reformulation' })).toBe('busy');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retains duplicate outcomes, rejects changed payloads, and never implicitly replays', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'request', ...request });
    delivery.observe({ type: 'transcript', role: 'user', text: 'Authoritative user intent', complete: true });

    expect(delivery.submit(request)).toBe('submitted');
    expect(delivery.submit(request)).toBe('submitted');
    expect(delivery.submit({ ...request, text: 'Changed' })).toBe('rejected');
    expect(send).toHaveBeenCalledOnce();
  });

  it('steers immediately while busy and fails closed while ask-user is blocked', () => {
    const first = fixture();
    first.setBusy(true);
    first.delivery.observe({ type: 'request', ...request });
    first.delivery.observe({ type: 'transcript', role: 'user', text: 'Start another task', complete: true });
    expect(first.delivery.submit(request)).toBe('submitted');
    expect(first.send).toHaveBeenCalledWith('Companion reformulation', 'immediate');

    const second = fixture();
    second.setBusy(true);
    second.setBlocked(true);
    second.delivery.observe({ type: 'request', ...request });
    second.delivery.observe({ type: 'transcript', role: 'user', text: 'Yes, choose the first option', complete: true });
    expect(second.delivery.submit(request)).toBe('rejected');
    expect(second.send).not.toHaveBeenCalled();
  });

  it('fails closed without ownership and reports uncertain delivery without replay', () => {
    const lost = fixture();
    lost.delivery.observe({ type: 'request', ...request });
    lost.delivery.observe({ type: 'transcript', role: 'user', text: 'Do the work', complete: true });
    lost.setOwned(false);
    expect(lost.delivery.submit(request)).toBe('rejected');
    expect(lost.send).not.toHaveBeenCalled();

    const uncertain = fixture();
    uncertain.send.mockImplementation(() => {
      throw new Error('unknown delivery state');
    });
    uncertain.delivery.observe({ type: 'request', ...request });
    uncertain.delivery.observe({ type: 'transcript', role: 'user', text: 'Do the work', complete: true });
    expect(uncertain.delivery.submit(request)).toBe('uncertain');
    expect(uncertain.delivery.submit(request)).toBe('uncertain');
    expect(uncertain.send).toHaveBeenCalledOnce();
  });

  it('logs a non-PII error reason when synchronous send throws', () => {
    const log = vi.fn();
    const send = vi.fn(() => {
      throw new Error('sensitive transcript secret');
    });
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send,
      log,
    });
    delivery.observe({ type: 'request', ...request });
    delivery.observe({ type: 'transcript', role: 'user', text: 'Do the work', complete: true });

    expect(delivery.submit(request)).toBe('uncertain');
    expect(delivery.submit(request)).toBe('uncertain');
    expect(send).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      'voice.live.request.outcome',
      expect.objectContaining({
        owner: 'realtimeDelivery',
        outcome: 'uncertain',
        reason: 'error',
      }),
    );
    const serialized = JSON.stringify(log.mock.calls);
    expect(serialized).not.toContain('sensitive transcript secret');
    expect(serialized).not.toContain(request.requestId);
    expect(serialized).not.toContain('activation-1');
  });

  it('keeps the sole pending request while classifying competing requests', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'request', ...request });

    const second = { requestId: 'request-2', text: 'Second reformulation' };
    delivery.observe({ type: 'request', ...second });
    expect(delivery.submit(second)).toBe('busy');
    expect(delivery.submit({ ...request, text: 'Changed identity' })).toBe('rejected');
    expect(delivery.submit(request)).toBe('busy');

    delivery.observe({ type: 'transcript', role: 'user', text: 'Original user request', complete: true });
    expect(delivery.submit(request)).toBe('submitted');
    expect(send).toHaveBeenCalledOnce();
  });

  it('retires a request awaiting transcript and does not authorize it from a later utterance', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'request', ...request });

    expect(delivery.retire(request)).toBe('rejected');
    delivery.observe({ type: 'transcript', role: 'user', text: 'A later unrelated utterance', complete: true });
    expect(delivery.submit(request)).toBe('rejected');
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects retirement unless the exact pending identity matches', () => {
    const { delivery } = fixture();
    delivery.observe({ type: 'request', ...request });

    expect(delivery.retire({ ...request, text: 'Changed identity' })).toBe('rejected');
    expect(delivery.submit(request)).toBe('busy');
  });

  it('never treats assistant acknowledgments or companion request text as question approval', () => {
    const { delivery, send, setBlocked } = fixture();
    setBlocked(true);
    delivery.observe({ type: 'request', ...request });
    delivery.observe({ type: 'transcript', role: 'assistant', text: 'Yes', complete: true });

    expect(delivery.submit(request)).toBe('busy');
    expect(send).not.toHaveBeenCalled();
  });

  it('waits for the words of the sentence that caused a request, not the one before it', async () => {
    const sendRequest = vi.fn(async (..._args: unknown[]) => 'submitted' as const);
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send: vi.fn(),
      sendRequest,
    });
    const say = (role: 'user' | 'assistant', text: string, complete = true) =>
      delivery.observe({ type: 'transcript', role, text, complete });
    // The greeting is answered by the voice itself, so its words are still here when work is asked for.
    say('user', 'Hello, mate');
    say('assistant', 'Hey! What can I help with?');
    const plugins = { requestId: 'r1', text: 'Explore the plugins' };
    delivery.observe({ type: 'request', ...plugins });
    expect(delivery.submit(plugins)).toBe('busy');
    say('user', 'Can you help me explore the plugins');
    expect(await delivery.submit(plugins)).toBe('submitted');
    expect(sendRequest.mock.calls[0]![3]).toEqual(['Hello, mate', 'Can you help me explore the plugins']);

    say('user', 'Actually');
    say('user', 'use computer use', false);
    const next = { requestId: 'r2', text: 'Use computer use' };
    delivery.observe({ type: 'request', ...next });
    expect(delivery.submit(next)).toBe('busy');
    say('user', 'use computer use');
    expect(await delivery.submit(next)).toBe('submitted');
    expect(sendRequest.mock.calls[1]![3]).toEqual(['Actually', 'use computer use']);
  });

  it('still sends a request when the finished words never come', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'transcript', role: 'user', text: 'Check the build', complete: true });
    delivery.observe({ type: 'transcript', role: 'user', text: 'and', complete: false });
    delivery.observe({ type: 'request', ...request });
    expect(delivery.submit(request)).toBe('busy');
    expect(delivery.submitDetailed(request, true)).toEqual({ outcome: 'submitted', retryable: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('hands both speakers to the request in order, keeps them when it fails and clears them on a move', async () => {
    const sendRequest = vi.fn<(...args: unknown[]) => Promise<'submitted' | 'rejected' | 'uncertain'>>();
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send: vi.fn(),
      sendRequest,
    });
    const say = (role: 'user' | 'assistant', text: string) =>
      delivery.observe({ type: 'transcript', role, text, complete: true });
    const ask = async (requestId: string) => {
      delivery.observe({ type: 'request', requestId, text: `hand-off ${requestId}` });
      return delivery.submit({ requestId, text: `hand-off ${requestId}` });
    };

    say('assistant', 'Hi, what next?');
    say('user', 'You lost me, I meant the build');
    sendRequest.mockResolvedValueOnce('rejected');
    expect(await ask('r1')).toBe('rejected');
    const first = [
      { speaker: 'voice', text: 'Hi, what next?' },
      { speaker: 'person', text: 'You lost me, I meant the build' },
    ];
    expect(sendRequest.mock.calls[0]![4]).toEqual(first);

    // A rejected request keeps its lines in front of what was said since.
    say('user', 'the build please');
    sendRequest.mockResolvedValueOnce('submitted');
    expect(await ask('r2')).toBe('submitted');
    expect(sendRequest.mock.calls[1]![4]).toEqual([...first, { speaker: 'person', text: 'the build please' }]);

    say('user', 'private context');
    sendRequest.mockResolvedValueOnce('uncertain');
    expect(await ask('uncertain')).toBe('uncertain');
    say('user', 'lost response');
    sendRequest.mockRejectedValueOnce(new Error('lost response'));
    expect(await ask('lost')).toBe('uncertain');
    expect(sendRequest.mock.calls[3]![4]).toEqual([{ speaker: 'person', text: 'lost response' }]);
    say('user', 'fresh words');
    sendRequest.mockResolvedValueOnce('submitted');
    expect(await ask('fresh')).toBe('submitted');
    expect(sendRequest.mock.calls[4]![4]).toEqual([{ speaker: 'person', text: 'fresh words' }]);

    // An admitted request takes its lines with it; a move drops the rest.
    say('assistant', 'Sent.');
    delivery.clearConversation();
    say('user', 'thanks');
    sendRequest.mockResolvedValueOnce('submitted');
    expect(await ask('r3')).toBe('submitted');
    expect(sendRequest.mock.calls[5]![4]).toEqual([{ speaker: 'person', text: 'thanks' }]);
  });
});

it('does not let a late source admission poison the next route or restore prior speech', async () => {
  const { delivery, send } = fixture();
  let release!: () => void;
  send.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const submit = (text: string) => {
    delivery.observe({ type: 'transcript', role: 'user', complete: true, text });
    delivery.observe({ type: 'request', ...request });
    return delivery.submit(request);
  };
  const old = submit('source');
  delivery.resetForRouteHandoff();
  expect(submit('target')).toBe('submitted');
  release();
  expect(await old).toBe('uncertain');
  expect(delivery.submit(request)).toBe('submitted');
  expect(send).toHaveBeenCalledTimes(2);
});

describe('RealtimeDelivery correlation, overlap, and recovery', () => {
  it('separates awaiting_transcript from competing overlap and genuine dispatch contention', async () => {
    let release: (() => void) | undefined;
    const sendRequest = vi.fn(
      () =>
        new Promise<'submitted'>((resolve) => {
          release = () => resolve('submitted');
        }),
    );
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send: vi.fn(),
      sendRequest,
    });

    expect(delivery.pendingState()).toBe('idle');
    delivery.observe({ type: 'request', ...request });
    expect(delivery.pendingState()).toBe('awaiting_transcript');

    expect(delivery.submitDetailed(request)).toEqual({
      outcome: 'busy',
      reason: 'awaiting_transcript',
      retryable: true,
    });

    const competing = { requestId: 'request-2', text: 'Second' };
    delivery.observe({ type: 'request', ...competing });
    expect(delivery.submitDetailed(competing)).toEqual({
      outcome: 'busy',
      reason: 'pending',
      retryable: true,
    });

    delivery.observe({ type: 'transcript', role: 'user', text: 'first utterance', complete: true });
    const inflight = delivery.submitDetailed(request);
    expect(delivery.pendingState()).toBe('dispatching');
    expect(inflight).toBeInstanceOf(Promise);

    release!();
    expect(await inflight).toEqual({ outcome: 'submitted', retryable: false });
    expect(delivery.pendingState()).toBe('idle');
  });

  it('correlates turnId across both arrival orders without cross-turn leakage', () => {
    const { delivery, send } = fixture();
    // turn.done for turn-2 arrives before delegation for turn-1.
    delivery.observe({ type: 'transcript', role: 'user', text: 'second turn words', complete: true, turnId: 'turn-2' });
    delivery.observe({ type: 'request', requestId: 'req-1', text: 'first task', turnId: 'turn-1' });
    expect(delivery.submitDetailed({ requestId: 'req-1', text: 'first task', turnId: 'turn-1' })).toEqual({
      outcome: 'busy',
      reason: 'awaiting_transcript',
      retryable: true,
    });
    expect(send).not.toHaveBeenCalled();

    // turn.done for turn-1 arrives after delegation.
    delivery.observe({ type: 'transcript', role: 'user', text: 'first turn words', complete: true, turnId: 'turn-1' });
    expect(delivery.submitDetailed({ requestId: 'req-1', text: 'first task', turnId: 'turn-1' })).toEqual({
      outcome: 'submitted',
      retryable: false,
    });
    expect(send).toHaveBeenCalledWith('first task', 'immediate');

    // Now req-2 arrives after turn-2's transcript already arrived.
    delivery.observe({ type: 'request', requestId: 'req-2', text: 'second task', turnId: 'turn-2' });
    expect(delivery.submitDetailed({ requestId: 'req-2', text: 'second task', turnId: 'turn-2' })).toEqual({
      outcome: 'submitted',
      retryable: false,
    });
    expect(send).toHaveBeenCalledWith('second task', 'immediate');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('logs explicit retire reason and blocks late speech from authorizing a retired turn', () => {
    const events: { event: string; attrs: Record<string, unknown> }[] = [];
    const send = vi.fn();
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send,
      log: (event, attrs) => events.push({ event, attrs }),
    });

    delivery.observe({ type: 'request', requestId: 'req-t', text: 'task', turnId: 'turn-t' });
    expect(delivery.retire({ requestId: 'req-t', text: 'task', turnId: 'turn-t' }, 'timeout')).toBe('rejected');
    expect(events.some((e) => e.event === 'voice.live.request.retired' && e.attrs.reason === 'timeout')).toBe(true);

    delivery.observe({ type: 'transcript', role: 'user', text: 'late speech', complete: true, turnId: 'turn-t' });
    expect(delivery.submitDetailed({ requestId: 'req-t', text: 'task', turnId: 'turn-t' })).toEqual({
      outcome: 'rejected',
      reason: 'duplicate',
      retryable: false,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('dispatches when delegation carries turnId but user turn.done omits turn_id', () => {
    const events: { event: string; attrs: Record<string, unknown> }[] = [];
    const send = vi.fn();
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send,
      log: (event, attrs) => events.push({ event, attrs }),
    });

    // Order 1: untagged transcript before tagged delegation.
    delivery.observe({ type: 'transcript', role: 'user', text: 'Run the checks', complete: true });
    delivery.observe({ type: 'request', requestId: 'req-a1', text: 'Run checks', turnId: 'turn-a1' });
    expect(delivery.submitDetailed({ requestId: 'req-a1', text: 'Run checks', turnId: 'turn-a1' })).toEqual({
      outcome: 'submitted',
      retryable: false,
    });
    expect(send).toHaveBeenCalledWith('Run checks', 'immediate');
    expect(
      events.some((e) => e.event === 'voice.live.request.dispatched' && e.attrs.fallback === 'uncorrelated_transcript'),
    ).toBe(true);

    // Order 2: tagged delegation before untagged transcript.
    delivery.observe({ type: 'request', requestId: 'req-a2', text: 'Check status', turnId: 'turn-a2' });
    expect(delivery.submitDetailed({ requestId: 'req-a2', text: 'Check status', turnId: 'turn-a2' })).toEqual({
      outcome: 'busy',
      reason: 'awaiting_transcript',
      retryable: true,
    });
    delivery.observe({ type: 'transcript', role: 'user', text: 'Check git status', complete: true });
    expect(delivery.submitDetailed({ requestId: 'req-a2', text: 'Check status', turnId: 'turn-a2' })).toEqual({
      outcome: 'submitted',
      retryable: false,
    });
    expect(send).toHaveBeenCalledWith('Check status', 'immediate');
    expect(send).toHaveBeenCalledTimes(2);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('turn-a1');
    expect(serialized).not.toContain('turn-a2');
    expect(serialized).not.toContain('Run the checks');
    expect(serialized).not.toContain('Check git status');
  });

  it('does not fall back to untagged speech when another explicit turnId is queued', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'transcript', role: 'user', text: 'earlier untagged', complete: true });
    delivery.observe({ type: 'transcript', role: 'user', text: 'second turn words', complete: true, turnId: 'turn-2' });
    delivery.observe({ type: 'request', requestId: 'req-1', text: 'first task', turnId: 'turn-1' });
    expect(delivery.submitDetailed({ requestId: 'req-1', text: 'first task', turnId: 'turn-1' })).toEqual({
      outcome: 'busy',
      reason: 'awaiting_transcript',
      retryable: true,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['other', undefined])('spends speech on fallback %s even if the original turn later matches', (turnId) => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'transcript', role: 'user', complete: true, text: 'once', turnId: 'original' });
    const first = { ...request, turnId };
    delivery.observe({ type: 'request', ...first });
    expect(delivery.submitDetailed(first, true)).toMatchObject({ outcome: 'submitted' });
    const second = { ...request, requestId: 'later', turnId: 'original' };
    delivery.observe({ type: 'request', ...second });
    expect(delivery.submitDetailed(second, true)).toMatchObject({ reason: 'awaiting_transcript' });
    expect(send).toHaveBeenCalledOnce();
  });

  it('dispatches an unmatched turn only when asked, and never without speech since the last dispatch', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'transcript', role: 'user', text: 'run it', complete: true, turnId: 'user-1' });
    delivery.observe({ type: 'request', requestId: 'req-1', text: 'first task', turnId: 'assistant-1' });
    const first = { requestId: 'req-1', text: 'first task', turnId: 'assistant-1' };
    expect(delivery.submitDetailed(first)).toMatchObject({ outcome: 'busy', reason: 'awaiting_transcript' });
    expect(delivery.submitDetailed(first, true)).toEqual({ outcome: 'submitted', retryable: false });

    // user-1 was already spent, so it cannot authorize a second unmatched request.
    delivery.observe({ type: 'request', requestId: 'req-2', text: 'second task', turnId: 'assistant-2' });
    const second = { requestId: 'req-2', text: 'second task', turnId: 'assistant-2' };
    expect(delivery.hasUserSpeech()).toBe(false);
    expect(delivery.submitDetailed(second, true)).toMatchObject({ outcome: 'busy', reason: 'awaiting_transcript' });
    expect(send).toHaveBeenCalledTimes(1);

    // Words that arrive under another turn ID while the request waits count too.
    delivery.observe({ type: 'transcript', role: 'user', text: 'and this', complete: true, turnId: 'user-2' });
    expect(delivery.submitDetailed(second, true)).toEqual({ outcome: 'submitted', retryable: false });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('includes non-PII turn correlation counts on timeout retirement', () => {
    const events: { event: string; attrs: Record<string, unknown> }[] = [];
    const delivery = new RealtimeDelivery({
      activationId: 'activation-1',
      isOwned: () => true,
      isBusy: () => false,
      isBlocked: () => false,
      send: vi.fn(),
      log: (event, attrs) => events.push({ event, attrs }),
    });
    delivery.observe({
      type: 'transcript',
      role: 'user',
      text: 'other turn speech',
      complete: true,
      turnId: 'turn-other',
    });
    delivery.observe({ type: 'request', requestId: 'req-miss', text: 'missed task', turnId: 'turn-miss' });
    expect(delivery.retire({ requestId: 'req-miss', text: 'missed task', turnId: 'turn-miss' }, 'timeout')).toBe(
      'rejected',
    );
    const retired = events.find((e) => e.event === 'voice.live.request.retired');
    expect(retired?.attrs).toMatchObject({
      reason: 'timeout',
      has_turn_id: true,
      correlated_count: 1,
      uncorrelated_count: 0,
      said_count: 1,
    });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('other turn speech');
    expect(serialized).not.toContain('turn-miss');
    expect(serialized).not.toContain('turn-other');
  });

  it('returns too_long when untagged fallback speech overflows and resets cleanly for the next request', () => {
    const { delivery, send } = fixture();
    for (let index = 0; index < 3; index += 1)
      delivery.observe({ type: 'transcript', role: 'user', text: String(index).repeat(8_000), complete: true });
    delivery.observe({ type: 'request', requestId: 'req-ov', text: 'long task', turnId: 'turn-ov' });
    expect(delivery.submitDetailed({ requestId: 'req-ov', text: 'long task', turnId: 'turn-ov' })).toEqual({
      outcome: 'too_long',
      reason: 'overflow',
      retryable: false,
    });
    expect(send).not.toHaveBeenCalled();

    // Subsequent normal turn must not inherit the overflow flag.
    delivery.observe({ type: 'transcript', role: 'user', text: 'short follow-up', complete: true });
    delivery.observe({ type: 'request', requestId: 'req-ok', text: 'short task', turnId: 'turn-ok' });
    expect(delivery.submitDetailed({ requestId: 'req-ok', text: 'short task', turnId: 'turn-ok' })).toEqual({
      outcome: 'submitted',
      retryable: false,
    });
    expect(send).toHaveBeenCalledWith('short task', 'immediate');
  });

  it('clears untagged speech when a pending request retires so it cannot authorize a later tagged turn', () => {
    const { delivery, send } = fixture();
    delivery.observe({ type: 'transcript', role: 'user', text: 'earlier untagged words', complete: true });
    delivery.observe({ type: 'request', requestId: 'req-r1', text: 'first task', turnId: 'turn-r1' });
    expect(delivery.retire({ requestId: 'req-r1', text: 'first task', turnId: 'turn-r1' }, 'timeout')).toBe('rejected');
    delivery.observe({ type: 'request', requestId: 'req-r2', text: 'second task', turnId: 'turn-r2' });
    expect(delivery.submitDetailed({ requestId: 'req-r2', text: 'second task', turnId: 'turn-r2' })).toEqual({
      outcome: 'busy',
      reason: 'awaiting_transcript',
      retryable: true,
    });
    expect(send).not.toHaveBeenCalled();
  });
});
