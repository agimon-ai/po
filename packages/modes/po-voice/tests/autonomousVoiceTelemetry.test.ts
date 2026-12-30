import { afterEach, describe, expect, it, vi } from 'vitest';
import { createActor } from 'xstate';

import { autonomousVoiceMachine } from '../src/models/autonomousVoiceMachine';
import {
  AutonomousVoiceTelemetry,
  type AutonomousVoiceTelemetrySink,
  autonomousVoiceTelemetryStage,
  recordVoiceStage,
} from '../src/services/autonomousVoiceTelemetry';

const identity = {
  sessionId: 'session-1',
  captureId: 'capture-1',
  turnId: 'turn-1',
};

afterEach(() => vi.restoreAllMocks());

describe('AutonomousVoiceTelemetry', () => {
  it('records correlated exact-stage durations without transcript content', () => {
    const recordEvent = vi.fn<AutonomousVoiceTelemetrySink['recordEvent']>();
    const telemetry = new AutonomousVoiceTelemetry({ recordEvent }, 100);
    const actor = createActor(autonomousVoiceMachine);
    actor.start();

    telemetry.observe(actor.getSnapshot(), 100);
    actor.send({ type: 'ENABLE_REQUESTED', sessionId: identity.sessionId });
    telemetry.observe(actor.getSnapshot(), 125);
    actor.send({ type: 'ENABLE_SUCCEEDED', ...identity });
    telemetry.observe(actor.getSnapshot(), 140);
    actor.send({ type: 'CAPTURE_READY', ...identity });
    telemetry.observe(actor.getSnapshot(), 150);
    actor.send({ type: 'SPEECH_CONFIRMED', ...identity });
    telemetry.observe(actor.getSnapshot(), 180);
    actor.send({ type: 'ENDPOINT_REACHED', ...identity });
    telemetry.observe(actor.getSnapshot(), 200);
    actor.send({ type: 'CAPTURE_DRAINED', ...identity, revision: 7 });
    telemetry.observe(actor.getSnapshot(), 230);

    const { session_id: sessionId, capture_id: captureId, turn_id: turnId } = recordEvent.mock.calls[1]![1];
    for (const id of [sessionId, captureId, turnId]) expect(id).toMatch(/^[a-f0-9-]{36}$/);
    for (const raw of Object.values(identity)) expect(JSON.stringify(recordEvent.mock.calls)).not.toContain(raw);
    expect(recordEvent.mock.calls.filter(([event]) => event === 'AV-USER-006')).toEqual([
      [
        'AV-USER-006',
        expect.objectContaining({
          owner: 'autonomousVoiceTelemetry',
          speech_end: true,
          endpoint_wait: 'reached',
          turn_id: turnId,
        }),
      ],
      ['AV-USER-006', expect.objectContaining({ drain: 30, wav: 'ready', turn_id: turnId })],
    ]);
    expect(recordEvent.mock.calls.filter(([event]) => event !== 'AV-USER-006')).toEqual([
      [
        'po_voice.autonomous_transition',
        {
          from_state: 'off',
          to_state: 'enabling',
          stage_duration_ms: 25,
          session_id: sessionId,
          stop_requested: false,
        },
      ],
      [
        'po_voice.autonomous_transition',
        {
          from_state: 'enabling',
          to_state: 'startingCapture',
          stage_duration_ms: 15,
          session_id: sessionId,
          capture_id: captureId,
          turn_id: turnId,
          stop_requested: false,
        },
      ],
      [
        'po_voice.autonomous_transition',
        {
          from_state: 'startingCapture',
          to_state: 'listening',
          stage_duration_ms: 10,
          session_id: sessionId,
          capture_id: captureId,
          turn_id: turnId,
          stop_requested: false,
        },
      ],
      [
        'po_voice.autonomous_transition',
        {
          from_state: 'listening',
          to_state: 'speech',
          stage_duration_ms: 30,
          session_id: sessionId,
          capture_id: captureId,
          turn_id: turnId,
          stop_requested: false,
        },
      ],
      [
        'po_voice.autonomous_transition',
        {
          from_state: 'speech',
          to_state: 'finalizing',
          stage_duration_ms: 20,
          session_id: sessionId,
          capture_id: captureId,
          turn_id: turnId,
          stop_requested: false,
        },
      ],
      [
        'po_voice.autonomous_transition',
        {
          from_state: 'finalizing',
          to_state: 'transcribing',
          stage_duration_ms: 30,
          session_id: sessionId,
          capture_id: captureId,
          turn_id: turnId,
          revision: 7,
          stop_requested: false,
        },
      ],
    ]);
    expect(JSON.stringify(recordEvent.mock.calls)).not.toContain('transcript');
    expect(autonomousVoiceTelemetryStage(actor.getSnapshot())).toBe('transcribing');
  });

  it('records typed failures with the current stage and correlation', () => {
    const recordEvent = vi.fn<AutonomousVoiceTelemetrySink['recordEvent']>();
    const telemetry = new AutonomousVoiceTelemetry({ recordEvent }, 0);
    const actor = createActor(autonomousVoiceMachine);
    actor.start();
    actor.send({ type: 'ENABLE_REQUESTED', sessionId: identity.sessionId });
    telemetry.observe(actor.getSnapshot(), 1);
    actor.send({ type: 'ENABLE_SUCCEEDED', ...identity });
    telemetry.observe(actor.getSnapshot(), 2);
    actor.send({ type: 'CAPTURE_READY', ...identity });
    telemetry.observe(actor.getSnapshot(), 3);

    telemetry.recordEffect({
      type: 'effect.reportFailure',
      failure: { code: 'recorder_stale', recoverable: false },
    });

    const { session_id: sessionId, capture_id: captureId, turn_id: turnId } = recordEvent.mock.calls[1]![1];
    expect(recordEvent).toHaveBeenLastCalledWith('po_voice.autonomous_failure', {
      state: 'listening',
      session_id: sessionId,
      capture_id: captureId,
      turn_id: turnId,
      code: 'recorder_stale',
      recoverable: false,
    });
  });

  it('does not forward exception messages disguised as worker codes', () => {
    const recordEvent = vi.fn<AutonomousVoiceTelemetrySink['recordEvent']>();
    new AutonomousVoiceTelemetry({ recordEvent }).recordFailure({ code: 'private-secret', recoverable: false });
    expect(recordEvent).toHaveBeenCalledWith('po_voice.autonomous_failure', {
      state: 'off',
      code: 'autonomous_voice_failed',
      recoverable: false,
    });
  });

  it('isolates synchronous throws and asynchronous telemetry rejection', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const actor = createActor(autonomousVoiceMachine);
    actor.start();
    actor.send({ type: 'ENABLE_REQUESTED', sessionId: identity.sessionId });
    const synchronous = new AutonomousVoiceTelemetry({
      recordEvent: () => {
        throw new Error('sink unavailable');
      },
    });
    const asynchronous = new AutonomousVoiceTelemetry({
      recordEvent: async () => Promise.reject(new Error('export unavailable')),
    });

    expect(() => synchronous.observe(actor.getSnapshot(), 1)).not.toThrow();
    expect(() => asynchronous.observe(actor.getSnapshot(), 1)).not.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledWith('Voice telemetry export failed (Error).');
  });

  it.each([
    {
      failure: 'throws',
      recordEvent: () => {
        throw new Error('private-detail');
      },
    },
    { failure: 'rejects', recordEvent: () => Promise.reject(new Error('private-detail')) },
  ])('warns without the error text when a stage sink $failure', async ({ recordEvent }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    recordVoiceStage({ recordEvent }, 'voiceServer', { stage: 'admission', admission: 'accepted' });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(warning).toHaveBeenCalledExactlyOnceWith('Voice telemetry export failed (Error).');
  });
});
