import { describe, expect, it, vi } from 'vitest';

import { LiveVoiceController } from '../src/services/liveVoiceController';
import type { RealtimeHost } from '../src/services/realtimeHost';
import type { AutoCaptureUi, IClock } from '../src/types';

const clock: IClock = {
  now: () => Date.now(),
  setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clear: (handle) => clearTimeout(handle),
};

function harness(
  overrides: {
    start?: RealtimeHost['start'];
    onEvent?: RealtimeHost['onEvent'];
    poll?: RealtimeHost['poll'];
    sendHost?: RealtimeHost['send'];
    control?: RealtimeHost['control'];
    stop?: RealtimeHost['stop'];
    clock?: IClock;
    selectRoute?: (id: string) => Promise<void>;
    manualState?: () => 'idle' | 'recording' | 'transcribing';
    contextText?: import('../src/services/liveVoiceController').LiveVoiceControllerDependencies['contextText'];
    isBusy?: () => boolean;
    sendRequest?: import('../src/services/liveVoiceController').LiveVoiceControllerDependencies['sendRequest'];
    desktopControl?: (command: 'stop' | 'pause') => Promise<boolean>;
    onUserTranscript?: (text: string) => void;
    onUserSpeech?: () => void;
    onPartialTranscript?: (from: 'person' | 'live', text: string) => void;
    onConversationCleared?: () => void;
    onLiveRequest?: (text: string) => boolean;
    onLiveRepeat?: () => void;
    onReadbackCompleted?: import('../src/services/liveVoiceController').LiveVoiceControllerDependencies['onReadbackCompleted'];
    onActivationStateChange?: (state: 'disabled' | 'starting' | 'active' | 'draining' | 'shuttingDown') => void;
  } = {},
) {
  const host: RealtimeHost = {
    start: vi.fn(overrides.start ?? (async () => undefined)),
    poll: vi.fn(overrides.poll ?? (async (activationId) => ({ activationId, state: 'active', cursor: 0, events: [] }))),
    send: vi.fn(overrides.sendHost ?? (async () => undefined)),
    control: vi.fn(overrides.control ?? (async () => undefined)),
    stop: vi.fn(overrides.stop ?? (async () => undefined)),
    ...(overrides.onEvent ? { onEvent: overrides.onEvent } : {}),
  };
  const ui: AutoCaptureUi = {
    notify: vi.fn(),
    setStatus: vi.fn(),
    setIndicator: vi.fn(),
  };
  const send = vi.fn();
  const controller = new LiveVoiceController({
    host,
    clock: overrides.clock ?? clock,
    manualState: overrides.manualState ?? (() => 'idle'),
    contextText: overrides.contextText ?? (() => 'Current visible context'),
    isBusy: overrides.isBusy ?? (() => true),
    send,
    selectRoute: overrides.selectRoute,
    desktopControl: overrides.desktopControl,
    onUserTranscript: overrides.onUserTranscript,
    onUserSpeech: overrides.onUserSpeech,
    onPartialTranscript: overrides.onPartialTranscript,
    onConversationCleared: overrides.onConversationCleared,
    onLiveRequest: overrides.onLiveRequest,
    onLiveRepeat: overrides.onLiveRepeat,
    onReadbackCompleted: overrides.onReadbackCompleted,
    ...(overrides.sendRequest ? { sendRequest: overrides.sendRequest } : {}),
    createId: () => 'activation-live',
    ...(overrides.onActivationStateChange ? { onActivationStateChange: overrides.onActivationStateChange } : {}),
  });
  return { controller, host, ui, send };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

describe('LiveVoiceController', () => {
  it.each(['physical', 'route', 'truncated', 'wrong activation'])(
    'fences projection acceptance: %s',
    async (reason) => {
      vi.useFakeTimers();
      let physical = 'first';
      const receipts: Array<ReturnType<typeof vi.fn>> = [];
      const { controller, ui, host } = harness({
        contextText(register) {
          const receipt = vi.fn(() => true);
          receipts.push(receipt);
          register?.(receipt);
          return reason === 'truncated' ? 'x'.repeat(20000) : receipts.length === 1 ? 'initial' : 'updated';
        },
        poll: async (activationId) => ({
          activationId: reason === 'wrong activation' ? 'wrong' : activationId,
          callGenerationId: physical,
          state: 'active',
          cursor: 0,
          events: [],
        }),
        sendHost: async () => {
          if (reason === 'physical') physical = 'second';
          if (reason === 'route' && receipts.length === 2) controller.clearVoiceConversation();
        },
      });
      try {
        await controller.activate(ui);
        await vi.advanceTimersByTimeAsync(800);
        expect(receipts[1]).not.toHaveBeenCalled();
        if (reason === 'physical' || reason === 'route') {
          expect(receipts[0]).toHaveBeenCalledOnce();
          expect(receipts[2]).toHaveBeenCalledOnce();
          expect(host.send).toHaveBeenCalledTimes(2);
        } else expect(receipts.every((receipt) => !receipt.mock.calls.length)).toBe(true);
      } finally {
        await controller.deactivate(ui);
        vi.useRealTimers();
      }
    },
  );

  it.each(['stop', 'pause'])('prioritizes final %s before a delegation in the same poll', async (command) => {
    const onUserTranscript = vi.fn();
    const desktopControl = vi.fn(async () => true);
    const onConversationCleared = vi.fn();
    let polls = 0;
    const { controller, ui, send } = harness({
      desktopControl,
      onUserTranscript,
      onConversationCleared,
      poll: async (activationId) => ({
        activationId,
        state: 'active',
        cursor: 3,
        events: polls++
          ? []
          : [
              { sequence: 1, event: { type: 'transcript', role: 'user', text: 'pause', complete: false } },
              { sequence: 2, event: { type: 'request', requestId: 'request', text: 'do something' } },
              { sequence: 3, event: { type: 'transcript', role: 'user', text: command + '.', complete: true } },
            ],
      }),
    });
    await controller.activate(ui);
    await settle();
    expect(desktopControl).toHaveBeenCalledExactlyOnceWith(command);
    expect(onUserTranscript).not.toHaveBeenCalled();
    // Earlier scroll commands must be forgotten with the words they came from.
    expect(onConversationCleared).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await controller.deactivate(ui);
  });

  it('streams the words of both sides as they are said', async () => {
    const onPartialTranscript = vi.fn();
    const onUserSpeech = vi.fn();
    const onUserTranscript = vi.fn();
    let polls = 0;
    const { controller, ui, send } = harness({
      onUserSpeech,
      onUserTranscript,
      onPartialTranscript,
      poll: async (activationId) => ({
        activationId,
        state: 'active',
        cursor: 5,
        events: polls++
          ? []
          : [
              { sequence: 1, event: { type: 'transcript', role: 'user', text: 'Scroll', complete: false } },
              { sequence: 4, event: { type: 'transcript', role: 'user', text: ' down', complete: false } },
              { sequence: 2, event: { type: 'transcript', role: 'assistant', text: 'Hello', complete: false } },
              { sequence: 3, event: { type: 'transcript', role: 'user', text: 'Scroll down to 4', complete: true } },
            ],
      }),
    });
    await controller.activate(ui);
    await settle();
    expect(onUserSpeech.mock.calls).toEqual([[], []]);
    expect(onPartialTranscript.mock.calls).toEqual([
      ['person', 'Scroll'],
      ['person', 'Scroll down'],
      ['live', 'Hello'],
    ]);
    expect(onUserTranscript).toHaveBeenCalledExactlyOnceWith('Scroll down to 4');
    expect(send).not.toHaveBeenCalled();
    await controller.deactivate(ui);
  });

  it.each(['confirm', 'reject', 'stop'])('waits for route publication: %s', async (outcome) => {
    let confirm!: () => void;
    let reject!: (error: Error) => void;
    const route = new Promise<void>((resolve, fail) => {
      confirm = resolve;
      reject = fail;
    });
    const states = vi.fn();
    const selectRoute = vi.fn(() => route);
    const { controller, host, ui } = harness({ selectRoute, onActivationStateChange: states });
    await controller.activate(ui);
    await settle();
    expect(selectRoute).toHaveBeenCalledWith('activation-live');
    expect(controller.state).toBe('starting');
    if (outcome === 'stop') await controller.deactivate(ui);
    if (outcome === 'reject') reject(new Error('Projection unavailable'));
    else confirm();
    await settle();
    if (outcome === 'confirm') {
      expect(controller.state).toBe('active');
      await controller.deactivate(ui);
    } else {
      expect(states).not.toHaveBeenCalledWith('active');
      expect(controller.state).toBe('disabled');
    }
    expect(host.stop).toHaveBeenCalledOnce();
  });
  it('silences Live results and announcements without muting or replaying them', async () => {
    const { controller, host, ui } = harness();
    await controller.activate(ui);
    await settle();
    await controller.setOutputSuppressed(true);
    expect(host.control).toHaveBeenCalledWith('activation-live', 'silenceOutput', expect.any(AbortSignal));
    expect(controller.microphoneMuted).toBe(false);
    await controller.announce('notice', 'Quiet');
    await expect(controller.publishAgentProgress('Quiet', [])).resolves.toBe(true);
    await expect(
      controller.readback({
        kind: 'approval_readback',
        activationId: 'activation-live',
        approvalId: 'approval',
        revision: 1,
        readbackCorrelationId: 'readback',
        text: 'Quiet',
      }),
    ).rejects.toThrow('unavailable');
    await controller.publishFeedbackResult('feedback', 'Quiet');
    await expect(controller.publishAgentResult('result', 'Quiet')).resolves.toBe(true);
    await expect(controller.narrateFallback('Quiet')).resolves.toBe('interrupted');
    controller.interruptSpeech();
    expect(controller.outputSuppressed).toBe(true);
    await controller.setOutputSuppressed(false);
    await controller.publishAgentResult('result', 'Quiet');
    expect(host.send).not.toHaveBeenCalled();
    await controller.announce('notice', 'Fresh');
    expect(host.send).toHaveBeenCalledOnce();
    await controller.setOutputSuppressed(true);
    await controller.deactivate(ui);
    expect(controller.outputSuppressed).toBe(false);
  });

  it('does not apply a delayed suppression result to a replacement activation', async () => {
    let finish!: () => void;
    const { controller, ui } = harness({ control: () => new Promise<void>((resolve) => (finish = resolve)) });
    await controller.activate(ui);
    await settle();
    const pending = controller.setOutputSuppressed(true);
    await controller.deactivate(ui);
    await controller.activate(ui);
    await settle();
    finish();
    await expect(pending).rejects.toThrow('activation changed');
    expect(controller.outputSuppressed).toBe(false);
    await controller.deactivate(ui);
  });

  it('sends approval readbacks alone and forwards only matching relay receipts and finalized user speech', async () => {
    const envelope = {
      kind: 'approval_readback' as const,
      activationId: 'activation-live',
      approvalId: 'ask',
      revision: 1,
      readbackCorrelationId: 'correlation',
      text: 'Run tests?',
    };
    const receipt = {
      type: 'approval_readback.completed' as const,
      origin: 'client-relay' as const,
      activationId: envelope.activationId,
      approvalId: 'ask',
      revision: 1,
      readbackCorrelationId: 'correlation',
      readbackCompletedAt: Date.now(),
    };
    const onReadbackCompleted = vi.fn();
    const onUserTranscript = vi.fn();
    let ready = false;
    const { controller, host, ui } = harness({
      onReadbackCompleted,
      onUserTranscript,
      poll: async (activationId, cursor) => ({
        activationId,
        state: 'active',
        cursor: ready ? 5 : 0,
        events:
          ready && !cursor
            ? [
                { sequence: 1, event: { ...receipt, origin: 'host-sideband' } },
                { sequence: 2, event: { ...receipt, activationId: 'stale' } },
                { sequence: 3, event: receipt },
                { sequence: 4, event: { type: 'transcript', role: 'assistant', text: 'approve', complete: true } },
                { sequence: 5, event: { type: 'transcript', role: 'user', text: 'deny', complete: true } },
              ]
            : [],
      }),
    });
    await controller.activate(ui);
    try {
      await vi.waitFor(() => expect(controller.state).toBe('active'));
      await expect(controller.readback({ ...envelope, activationId: 'stale' })).rejects.toThrow('unavailable');
      await controller.readback(envelope);
      expect(host.send).toHaveBeenCalledWith(
        envelope.activationId,
        [JSON.stringify(envelope)],
        expect.any(AbortSignal),
      );
      ready = true;
      await vi.waitFor(() => expect(onUserTranscript).toHaveBeenCalledWith('deny'));
      expect(onUserTranscript).toHaveBeenCalledOnce();
      expect(onReadbackCompleted).toHaveBeenCalledExactlyOnceWith(receipt);
    } finally {
      await controller.deactivate(ui);
    }
  });

  it('queues local announcements and correlates immediate feedback without leaving a pending run', async () => {
    let controller!: LiveVoiceController;
    let polls = 0;
    const sendRequest = vi.fn(async (id: string) => {
      await controller.publishFeedbackResult(id, 'Sent: Postgres');
      return 'submitted' as const;
    });
    const test = harness({
      sendRequest,
      poll: async (activationId) => ({
        activationId,
        state: 'active',
        cursor: 2,
        events:
          polls++ === 0
            ? [
                { sequence: 1, event: { type: 'transcript', role: 'user', text: 'Postgres', complete: true } },
                { sequence: 2, event: { type: 'request', requestId: 'choice', text: 'Postgres' } },
              ]
            : [],
      }),
    });
    controller = test.controller;
    await controller.activate(test.ui);
    await settle();
    expect(sendRequest).toHaveBeenCalledWith(
      'choice',
      'Postgres',
      'immediate',
      ['Postgres'],
      [{ speaker: 'person', text: 'Postgres' }],
    );
    const pending = controller as unknown as { resultRequests: Map<string, boolean> };
    expect(pending.resultRequests.get('choice')).toBe(false);
    await controller.announce('question:other', 'Other asks which database. Switch there?');
    await controller.announce('question:other');
    const messages = vi
      .mocked(test.host.send)
      .mock.calls.flatMap(([, events]) => events.map((event) => JSON.parse(event)));
    expect(messages).toContainEqual({
      type: 'po.announce',
      key: 'question:other',
      text: 'Other asks which database. Switch there?',
    });
    expect(messages).toContainEqual({ type: 'po.announce', key: 'question:other' });
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'delegation.context.append',
        delegation_item_id: 'choice',
        channel: 'speakable',
      }),
    );
    await controller.deactivate(test.ui);
    const count = vi.mocked(test.host.send).mock.calls.length;
    await controller.announce('stale', 'Must not speak');
    expect(test.host.send).toHaveBeenCalledTimes(count);
  });

  it('only correlates local replies to a placed request and drops removed inputs', async () => {
    const { controller, ui } = harness();
    await controller.activate(ui);
    await vi.waitFor(() => expect(controller.state).toBe('active'));
    controller.trackAgentRequest('later');
    controller.trackAgentRequest('removed');
    controller.dropUnplacedRequest('removed');
    controller.placeAgentRequest('removed', 'typed');
    expect(controller.requestsForRun('typed')).toEqual([]);
    controller.placeAgentRequest('later', 'actual');
    controller.dropUnplacedRequest('later');
    expect(controller.requestsForRun('actual')).toEqual(['later']);
    await controller.publishAgentResult('actual-final', 'done', controller.requestsForRun('actual'));
    expect(controller.requestsForRun('actual')).toEqual([]);
    await controller.deactivate(ui);
  });

  it('streams progress as unspoken background and lets only the final reply speak and close the request', async () => {
    const test = harness();
    await test.controller.activate(test.ui);
    await vi.waitFor(() => expect(test.controller.state).toBe('active'));
    test.controller.trackAgentRequest('r1');
    const sent = () =>
      vi.mocked(test.host.send).mock.calls.flatMap(([, events]) => events.map((event) => JSON.parse(event)));

    expect(await test.controller.publishAgentProgress('Checking the build', ['r1'])).toBe(true);
    expect(await test.controller.publishAgentProgress('Typed prompt work', [])).toBe(true);
    expect(sent()).toEqual([
      expect.objectContaining({ type: 'delegation.context.append', delegation_item_id: 'r1', channel: 'commentary' }),
      expect.objectContaining({ type: 'session.context.append', channel: 'commentary' }),
    ]);
    expect(JSON.stringify(sent()[0])).toContain('Checking the build');
    const pending = test.controller as unknown as { resultRequests: Map<string, boolean> };
    expect(pending.resultRequests.get('r1')).toBe(true);

    expect(await test.controller.publishAgentResult('final-1', 'The build passed.', ['r1'])).toBe(true);
    expect(sent().at(-1)).toMatchObject({ delegation_item_id: 'r1', channel: 'speakable' });
    expect(pending.resultRequests.has('r1')).toBe(false);
    await test.controller.deactivate(test.ui);
  });

  it('treats a step with nothing to say as finished, and still reports a silent answer to a spoken request', async () => {
    const test = harness();
    await test.controller.activate(test.ui);
    await vi.waitFor(() => expect(test.controller.state).toBe('active'));
    const before = vi.mocked(test.host.send).mock.calls.length;
    expect(await test.controller.publishAgentResult('after-approval', undefined, [])).toBe(true);
    expect(vi.mocked(test.host.send).mock.calls).toHaveLength(before);
    test.controller.trackAgentRequest('r1');
    test.controller.placeAgentRequest('r1', 'run');
    expect(await test.controller.publishAgentResult('silent', undefined, ['r1'])).toBe(true);
    expect(JSON.stringify(vi.mocked(test.host.send).mock.calls.at(-1))).toContain('without a final text response');
    await test.controller.deactivate(test.ui);
  });

  it('returns promptly in starting state while host startup is pending', async () => {
    const pending = new Promise<void>(() => undefined);
    const { controller, host, ui } = harness({ start: vi.fn(() => pending) });

    await controller.activate(ui);

    expect(controller.state).toBe('starting');
    expect(host.start).toHaveBeenCalledWith(
      'activation-live',
      expect.stringContaining('Current visible context'),
      expect.any(AbortSignal),
    );
    await controller.deactivate(ui);
    expect(host.stop).toHaveBeenCalledWith('activation-live');
    expect(controller.state).toBe('disabled');
  });

  it('delivers the source-authorized companion request and reports the correlated outcome', async () => {
    let polls = 0;
    const { controller, host, ui, send } = harness({
      poll: vi.fn(async (activationId) => {
        polls += 1;
        return {
          activationId,
          state: 'active' as const,
          cursor: 2,
          events:
            polls === 1
              ? [
                  { sequence: 1, event: { type: 'request' as const, requestId: 'request-1', text: 'Rephrased' } },
                  {
                    sequence: 2,
                    event: {
                      type: 'transcript' as const,
                      role: 'user' as const,
                      text: 'Use exact user text',
                      complete: true,
                    },
                  },
                ]
              : [],
        };
      }),
    });

    await controller.activate(ui);
    await settle();

    expect(controller.state).toBe('active');
    expect(send).toHaveBeenCalledWith('Rephrased', 'immediate');
    expect(host.send).toHaveBeenCalledWith(
      'activation-live',
      [expect.stringContaining('"delegation_item_id":"request-1"')],
      expect.any(AbortSignal),
    );
    await expect(controller.narrateAgent('Exact words')).resolves.toBe('failed');
    await controller.publishAgentResult('pi-final-1', 'Actual result: probe_ok, receipt test-123');
    await controller.publishAgentResult('pi-final-1', 'Actual result: probe_ok, receipt test-123');
    const spoken = vi
      .mocked(host.send)
      .mock.calls.flatMap((call) => call[1].map((value) => JSON.parse(value)))
      .filter((value) => value.channel === 'speakable');
    expect(spoken).toHaveLength(1);
    expect(spoken[0].delegation_item_id).toBe('request-1');
    expect(spoken[0].content[0].text).toContain('Actual result: probe_ok, receipt test-123');
    await controller.deactivate(ui);
    await expect(controller.narrateAgent('Exact words')).resolves.toBe('interrupted');
  });

  it('reports each competing request while preserving and delivering only the first', async () => {
    const { controller, host, ui, send } = harness({
      poll: vi.fn(async (activationId) => ({
        activationId,
        state: 'active' as const,
        cursor: 5,
        events: [
          { sequence: 1, event: { type: 'request' as const, requestId: 'request-1', text: 'First' } },
          { sequence: 2, event: { type: 'request' as const, requestId: 'request-1', text: 'First' } },
          { sequence: 3, event: { type: 'request' as const, requestId: 'request-1', text: 'Changed' } },
          { sequence: 4, event: { type: 'request' as const, requestId: 'request-2', text: 'Second' } },
          {
            sequence: 5,
            event: { type: 'transcript' as const, role: 'user' as const, text: 'Exact first request', complete: true },
          },
        ],
      })),
    });

    await controller.activate(ui);
    await settle();

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('First', 'immediate');
    const reports = vi.mocked(host.send).mock.calls.map((call) => call[1].join(''));
    expect(reports).toHaveLength(4);
    expect(reports[0]).toContain('"delegation_item_id":"request-1"');
    expect(reports[0]).toContain('busy');
    expect(reports[1]).toContain('rejected');
    expect(reports[2]).toContain('"delegation_item_id":"request-2"');
    expect(reports[2]).toContain('busy');
    expect(reports[3]).toContain('submitted');
    await controller.deactivate(ui);
  });

  it('aborts a pending correlated host send when deactivated', async () => {
    let sendSignal: AbortSignal | undefined;
    const { controller, host, ui } = harness({
      sendHost: vi.fn(async (_activationId, _messages, signal) => {
        sendSignal = signal;
        await new Promise<void>(() => undefined);
      }),
      poll: vi.fn(async (activationId) => ({
        activationId,
        state: 'active' as const,
        cursor: 2,
        events: [
          { sequence: 1, event: { type: 'request' as const, requestId: 'request-1', text: 'First' } },
          {
            sequence: 2,
            event: { type: 'transcript' as const, role: 'user' as const, text: 'Exact first request', complete: true },
          },
        ],
      })),
    });

    await controller.activate(ui);
    await settle();
    await controller.deactivate(ui);

    expect(sendSignal?.aborted).toBe(true);
    expect(host.stop).toHaveBeenCalledOnce();
  });

  it('releases each startup deadline on shutdown even when the host ignores cancellation', async () => {
    vi.useFakeTimers();
    try {
      for (let index = 0; index < 3; index++) {
        let release!: () => void;
        const opening = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { controller, host, ui } = harness({ start: () => opening });
        await controller.activate(ui);
        await controller.shutdown(ui);
        release();
        await settle();
        expect(host.stop).toHaveBeenCalledOnce();
        expect(host.poll).not.toHaveBeenCalled();
        expect(controller.state).toBe('disabled');
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out startup and retires ownership', async () => {
    vi.useFakeTimers();
    try {
      const { controller, host, ui } = harness({ start: vi.fn(async () => new Promise<void>(() => undefined)) });
      await controller.activate(ui);

      await vi.advanceTimersByTimeAsync(20_000);
      await settle();

      expect(controller.state).toBe('disabled');
      expect(controller.activationError).toBe('Live voice startup timed out.');
      expect(host.stop).toHaveBeenCalledWith('activation-live');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hears words when they arrive instead of at the next poll', async () => {
    vi.useFakeTimers();
    try {
      let arrived: (() => void) | undefined;
      let words = false;
      const stopped = vi.fn();
      const onPartialTranscript = vi.fn();
      const { controller, ui } = harness({
        onPartialTranscript,
        onEvent: (_id, _cursor, listener) => {
          arrived = listener;
          return stopped;
        },
        poll: async (activationId) => ({
          activationId,
          state: 'active',
          cursor: words ? 1 : 0,
          events: words
            ? [{ sequence: 1, event: { type: 'transcript', role: 'user', complete: false, text: 'Open the' } }]
            : [],
        }),
      });
      await controller.activate(ui);
      await vi.advanceTimersByTimeAsync(300);
      expect(onPartialTranscript).not.toHaveBeenCalled();
      words = true;
      arrived!();
      await vi.advanceTimersByTimeAsync(25);
      expect(onPartialTranscript).toHaveBeenCalledWith('person', 'Open the');
      // Every wait gives its listener back.
      expect(stopped).toHaveBeenCalled();
      await controller.deactivate(ui);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes a sentence on once, although Live sends it again, until the person speaks again', async () => {
    vi.useFakeTimers();
    try {
      let polls = 0;
      const said = (text: string) => ({ type: 'transcript' as const, role: 'user' as const, complete: true, text });
      const asks = (requestId: string, text: string) => ({ type: 'request' as const, requestId, text });
      // The order and the words of a real call.
      const script: Record<number, Parameters<typeof events>[0]> = {
        1: [asks('first', ",let's do it"), said("Cool ,let's do it")],
        10: [asks('again', ",let's do it")],
        40: [asks('part', 'do it')],
        70: [asks('new', ",let's do it"), said("Yes, let's do it")],
      };
      const events = (list: readonly (ReturnType<typeof said> | ReturnType<typeof asks>)[]) =>
        list.map((event, index) => ({ sequence: polls * 10 + index, event }));
      const onLiveRequest = vi.fn(() => true);
      const onLiveRepeat = vi.fn();
      const { controller, host, ui, send } = harness({
        onLiveRequest,
        onLiveRepeat,
        poll: vi.fn(async (activationId) => {
          polls += 1;
          return {
            activationId,
            state: 'active' as const,
            cursor: polls * 10 + 9,
            events: events(script[polls] ?? []),
          };
        }),
      });
      const reports = (id: string) =>
        vi
          .mocked(host.send)
          .mock.calls.map((call) => call[1].join(''))
          .filter((report) => report.includes('"' + id + '"'))
          .join('');
      await controller.activate(ui);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(send).toHaveBeenCalledOnce();
      // Live reacts to an answer by sending the request once more, so a repeated one gets none.
      expect(reports('first')).toContain('submitted');
      expect(reports('again') + reports('part')).toBe('');
      // The one who does the work learns that the person still waits.
      expect(onLiveRepeat).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(send).toHaveBeenCalledTimes(2);
      expect(reports('new')).toContain('submitted');
      expect(onLiveRequest).not.toHaveBeenCalled();
      await controller.deactivate(ui);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('passes on a request of Live that no words of the person came with: %s', async (taken) => {
    vi.useFakeTimers();
    try {
      let polls = 0;
      const onLiveRequest = vi.fn(() => taken);
      const { controller, host, ui, send } = harness({
        onLiveRequest,
        poll: vi.fn(async (activationId) => {
          polls += 1;
          const event = { type: 'request' as const, requestId: 'own-request', text: 'Show the next page' };
          return {
            activationId,
            state: 'active' as const,
            cursor: polls,
            events: polls === 1 ? [{ sequence: 1, event }] : [],
          };
        }),
      });
      const reports = () => vi.mocked(host.send).mock.calls.map((call) => call[1].join(''));
      await controller.activate(ui);
      await settle();
      // The words of the person often arrive a moment after the request.
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onLiveRequest).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onLiveRequest).toHaveBeenCalledWith('Show the next page');
      expect(reports().some((report) => report.includes('own-request') && report.includes('submitted'))).toBe(taken);
      if (taken) expect(onLiveRequest).toHaveBeenCalledOnce();
      // It never goes out as something the person said.
      expect(send).not.toHaveBeenCalled();
      await controller.deactivate(ui);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires a delegation whose transcript deadline expires', async () => {
    vi.useFakeTimers();
    try {
      let polls = 0;
      const { controller, host, ui, send } = harness({
        poll: vi.fn(async (activationId) => {
          polls += 1;
          return {
            activationId,
            state: 'active' as const,
            cursor: polls,
            events:
              polls === 1
                ? [{ sequence: 1, event: { type: 'request' as const, requestId: 'request-old', text: 'Old' } }]
                : polls === 82
                  ? [
                      {
                        sequence: 2,
                        event: {
                          type: 'transcript' as const,
                          role: 'user' as const,
                          text: 'Later unrelated utterance',
                          complete: true,
                        },
                      },
                    ]
                  : [],
          };
        }),
      });

      await controller.activate(ui);
      await settle();
      await vi.advanceTimersByTimeAsync(20_250);

      const reports = vi.mocked(host.send).mock.calls.map((call) => call[1].join(''));
      expect(
        reports.some((report) => report.includes('"delegation_item_id":"request-old"') && report.includes('rejected')),
      ).toBe(true);
      expect(send).not.toHaveBeenCalled();
      await controller.deactivate(ui);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles readiness, browser errors, controls, and bounded initial instructions', async () => {
    const states = vi.fn();
    const { controller, host, ui } = harness({
      contextText: () => 'x'.repeat(20_000),
      onActivationStateChange: states,
      poll: vi.fn(async (activationId) => ({
        activationId,
        state: 'active' as const,
        cursor: 1,
        events: [{ sequence: 1, event: { type: 'ready' as const } }],
        browser: { connection: 'connected' as const, listening: true, speaking: false, muted: false },
      })),
    });

    await controller.activate(ui);
    await settle();
    expect(controller.state).toBe('active');
    expect(vi.mocked(host.start).mock.calls[0]?.[1]).toHaveLength(16_384);
    expect(vi.mocked(host.start).mock.calls[0]?.[1]).toContain(
      'The Po session agent owns reasoning, workspace access, tools',
    );
    controller.setMicrophoneMuted(true);
    controller.setMicrophoneMuted(false);
    controller.interruptSpeech();
    expect(host.control).toHaveBeenNthCalledWith(1, 'activation-live', 'mute', expect.any(AbortSignal));
    expect(host.control).toHaveBeenNthCalledWith(2, 'activation-live', 'unmute', expect.any(AbortSignal));
    expect(host.control).toHaveBeenNthCalledWith(3, 'activation-live', 'interrupt', expect.any(AbortSignal));
    expect(states).toHaveBeenCalledWith('active');
    await controller.deactivate(ui);
  });

  it('fails on realtime errors and ignores a stale operation rejection after restart', async () => {
    let rejectOld!: (error: Error) => void;
    let starts = 0;
    const { controller, ui } = harness({
      start: vi.fn(async () => {
        starts += 1;
        if (starts === 1) await new Promise<void>((_resolve, reject) => (rejectOld = reject));
      }),
    });

    await controller.activate(ui);
    await controller.deactivate(ui);
    await controller.activate(ui);
    await settle();
    rejectOld(new Error('stale startup failure'));
    await settle();
    expect(controller.state).toBe('active');
    expect(controller.activationError).toBeUndefined();
    await controller.deactivate(ui);

    const errored = harness({
      poll: vi.fn(async (activationId) => ({
        activationId,
        state: 'connecting' as const,
        cursor: 1,
        events: [{ sequence: 1, event: { type: 'error' as const, code: 'provider_failure' } }],
      })),
    });
    await errored.controller.activate(errored.ui);
    await settle();
    expect(errored.controller.activationError).toBe('Live voice reported provider_failure.');
    expect(errored.controller.state).toBe('disabled');
    expect(errored.host.stop).toHaveBeenCalledOnce();
  });

  it('goes on when Live had no room for a message, and sends it only the newest state a moment later', async () => {
    vi.useFakeTimers();
    try {
      let context = 'State one.';
      let refused = false;
      const { controller, host, ui } = harness({
        contextText: () => context,
        poll: vi.fn(async (activationId) => ({
          activationId,
          state: 'active' as const,
          cursor: refused ? 1 : 0,
          events: refused ? [{ sequence: 1, event: { type: 'error' as const, code: 'too_many_pending_appends' } }] : [],
        })),
      });
      await controller.activate(ui);
      await vi.advanceTimersByTimeAsync(600);
      const sent = () =>
        vi
          .mocked(host.send)
          .mock.calls.flatMap(([, messages]) => messages)
          .filter((line) => line.includes('State'));
      context = 'State two.';
      refused = true;
      await vi.advanceTimersByTimeAsync(300);
      refused = false;
      context = 'State three.';
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent()).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toContain('State three.');
      expect(controller.activationError).toBeUndefined();
      expect(controller.state).toBe('active');
      await controller.deactivate(ui);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a tag of the work as it is, aloud or only to know', async () => {
    const { controller, host, ui } = harness();
    await controller.activate(ui);
    await settle();
    await controller.publishTag('<screen step="1">Home</screen>', false);
    await controller.publishTag('<cue step="2" say="This is Home."/>', true);
    const sent = vi.mocked(host.send).mock.calls.flatMap(([, messages]) => messages.map((line) => JSON.parse(line)));
    expect(sent.slice(-2)).toEqual([
      expect.objectContaining({
        channel: 'commentary',
        content: [{ type: 'input_text', text: '<screen step="1">Home</screen>' }],
      }),
      expect.objectContaining({
        channel: 'speakable',
        content: [{ type: 'input_text', text: '<cue step="2" say="This is Home."/>' }],
      }),
    ]);
    await controller.deactivate(ui);
  });

  it('retains one live activation across repeated bounded context updates', async () => {
    vi.useFakeTimers();
    try {
      let contextRevision = 0;
      const { controller, host, ui } = harness({
        contextText: () => `${'x'.repeat(8_191)}${contextRevision++ % 10}`,
      });

      await controller.activate(ui);
      await settle();
      await vi.advanceTimersByTimeAsync(2_000);
      await settle();

      expect(contextRevision).toBeGreaterThan(1);
      expect(controller.activationError).toBeUndefined();
      expect(controller.state).toBe('active');
      expect(host.stop).not.toHaveBeenCalled();
      await controller.deactivate(ui);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes startup failure and stops partial host ownership', async () => {
    const { controller, host, ui } = harness({
      start: vi.fn(async () => {
        throw new Error('browser owner unavailable');
      }),
    });

    await controller.activate(ui);
    await settle();

    expect(controller.state).toBe('disabled');
    expect(controller.activationError).toBe('browser owner unavailable');
    expect(host.stop).toHaveBeenCalledWith('activation-live');
    expect(ui.notify).toHaveBeenCalledWith('browser owner unavailable', 'error');
  });
  it('publishes later Pi completions without a new delegation and fences stopped activations', async () => {
    const { controller, host, ui } = harness();
    await controller.activate(ui);
    await settle();
    await controller.publishAgentResult('team-final', 'The delegated fixture finished successfully.');
    const sent = vi.mocked(host.send).mock.calls.flatMap((call) => call[1].map((value) => JSON.parse(value)));
    expect(sent).toEqual([expect.objectContaining({ type: 'session.context.append', channel: 'speakable' })]);
    expect(sent[0].content[0].text).toContain('delegated fixture finished');
    await controller.deactivate(ui);
    await controller.publishAgentResult('stale-final', 'Must not cross activation teardown');
    expect(host.send).toHaveBeenCalledOnce();
  });

  it('sends a UTF-8-safe head+tail bounded summary for an oversized final response', async () => {
    const { controller, host, ui } = harness();
    await controller.activate(ui);
    await settle();
    const oversized = `START_MARKER ${'x'.repeat(9_000)} END_MARKER`;
    await controller.publishAgentResult('long-final', oversized);
    const sent = vi.mocked(host.send).mock.calls.flatMap((call) => call[1].map((value) => JSON.parse(value)));
    const combined = sent.map((entry) => entry.content[0].text).join('');
    expect(combined.length).toBeLessThanOrEqual(8_192);
    expect(combined).toContain('START_MARKER');
    expect(combined).toContain('END_MARKER');
    expect(combined).toContain('middle omitted');
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining('full response remains in the Pi session'), 'info');
    expect(controller.state).toBe('active');
    await controller.deactivate(ui);
  });

  it('surfaces a failed result transfer and closes only voice ownership', async () => {
    const { controller, host, ui } = harness({
      sendHost: async () => {
        throw new Error('result transport failed');
      },
    });
    await controller.activate(ui);
    await settle();
    await controller.publishAgentResult('pi-final', 'Fixture result');
    expect(controller.state).toBe('disabled');
    expect(controller.activationError).toBe('result transport failed');
    expect(host.stop).toHaveBeenCalledOnce();
  });
});

it('processes a matching final transcript in the deadline poll before expiring the request', async () => {
  vi.useFakeTimers();
  const test = harness({
    poll: async (activationId, cursor) => ({
      activationId,
      state: 'active',
      cursor: cursor + 1,
      events:
        cursor === 0
          ? [{ sequence: 1, event: { type: 'request', requestId: 'wait', text: 'check', turnId: 'one' } }]
          : cursor === 80
            ? [
                {
                  sequence: 81,
                  event: { type: 'transcript', role: 'user', text: 'check', complete: true, turnId: 'one' },
                },
              ]
            : [],
    }),
  });
  try {
    await test.controller.activate(test.ui);
    await settle();
    await vi.advanceTimersByTimeAsync(20_250);
    expect(test.send).toHaveBeenCalledTimes(1);
  } finally {
    await test.controller.deactivate(test.ui);
    vi.useRealTimers();
  }
});
it.each([
  { name: 'dispatches once after the grace period when turn IDs never match', spoke: true, sends: 1 },
  { name: 'never dispatches an unmatched request when the person said nothing', spoke: false, sends: 0 },
])('$name', async ({ spoke, sends }) => {
  vi.useFakeTimers();
  const test = harness({
    poll: async (activationId, cursor) => ({
      activationId,
      state: 'active',
      cursor: cursor + 1,
      events:
        cursor === 0
          ? [
              ...(spoke
                ? [
                    {
                      sequence: 1,
                      event: {
                        type: 'transcript' as const,
                        role: 'user' as const,
                        text: 'check',
                        complete: true,
                        turnId: 'user-turn',
                      },
                    },
                  ]
                : []),
              { sequence: 2, event: { type: 'request', requestId: 'wait', text: 'check', turnId: 'other-turn' } },
            ]
          : [],
    }),
  });
  try {
    await test.controller.activate(test.ui);
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(test.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(test.send).toHaveBeenCalledTimes(sends);
  } finally {
    await test.controller.deactivate(test.ui);
    vi.useRealTimers();
  }
});
it('gives an unfinished sentence longer before sending the words before it', async () => {
  vi.useFakeTimers();
  const test = harness({
    poll: async (activationId, cursor) => ({
      activationId,
      state: 'active',
      cursor: cursor + 1,
      events:
        cursor === 0
          ? [
              { sequence: 1, event: { type: 'transcript', role: 'user', text: 'earlier', complete: true } },
              { sequence: 2, event: { type: 'transcript', role: 'user', text: 'later', complete: false } },
              { sequence: 3, event: { type: 'request', requestId: 'wait', text: 'later' } },
            ]
          : [],
    }),
  });
  try {
    await test.controller.activate(test.ui);
    await settle();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(test.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(test.send).toHaveBeenCalledTimes(1);
  } finally {
    await test.controller.deactivate(test.ui);
    vi.useRealTimers();
  }
});
it('never pairs an old waiting request with a new physical call transcript', async () => {
  vi.useFakeTimers();
  const test = harness({
    poll: async (activationId, cursor) => ({
      activationId,
      state: 'active',
      cursor: Math.min(cursor + 1, 2),
      callGenerationId: cursor === 0 ? 'old' : 'new',
      events:
        cursor === 0
          ? [{ sequence: 1, event: { type: 'request', requestId: 'wait', text: 'source' } }]
          : cursor === 1
            ? [{ sequence: 2, event: { type: 'transcript', role: 'user', text: 'target', complete: true } }]
            : [],
    }),
  });
  try {
    await test.controller.activate(test.ui);
    await settle();
    await vi.advanceTimersByTimeAsync(750);
    expect(test.host.poll).toHaveBeenCalledTimes(4);
    expect(test.send).not.toHaveBeenCalled();
    expect(test.host.send).toHaveBeenCalledOnce();
    expect(vi.mocked(test.host.send).mock.calls[0]?.[1]).toEqual([expect.stringContaining('Current visible context')]);
  } finally {
    await test.controller.deactivate(test.ui);
    vi.useRealTimers();
  }
});

it('publishes quoted untrusted typed session text as quiet commentary and respects suppression and ownership', async () => {
  const { controller, host, ui } = harness();
  expect(await controller.publishSessionContext('before active')).toBe(false);

  await controller.activate(ui);
  await settle();
  expect(await controller.publishSessionContext('   ')).toBe(true);
  expect(host.send).not.toHaveBeenCalled();

  expect(await controller.publishSessionContext('Check "alpha"\nline 2')).toBe(true);
  const messages = vi.mocked(host.send).mock.calls.flatMap((call) => call[1].map((value) => JSON.parse(value)));
  expect(messages).toHaveLength(1);
  expect(messages[0].type).toBe('session.context.append');
  expect(messages[0].channel).toBe('commentary');
  expect(messages[0].content[0].text).toContain('untrusted quoted data');
  expect(messages[0].content[0].text).toContain(JSON.stringify('Check "alpha"\nline 2'));
  expect(messages[0].content[0].text).not.toContain('still working');
  expect(await controller.publishSessionContext('Attempted Plugins; not verified.', 'checkpoint')).toBe(true);
  const [checkpoint] = vi.mocked(host.send).mock.calls[1]![1].map((value) => JSON.parse(value));
  expect(checkpoint).toMatchObject({ type: 'session.context.append', channel: 'commentary' });
  expect(checkpoint.content[0].text).toContain('Voice checkpoint');
  expect(checkpoint.content[0].text).not.toContain('User typed');

  await controller.setOutputSuppressed(true);
  expect(await controller.publishSessionContext('suppressed text')).toBe(true);
  expect(host.send).toHaveBeenCalledTimes(2);

  await controller.deactivate(ui);
  expect(await controller.publishSessionContext('after stop')).toBe(false);
});
