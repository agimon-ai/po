import { describe, expect, it } from 'vitest';

import { RealtimeTerminationError } from '../src/dataTypes/RealtimeTerminationError';
import { WorkerResponseTimeoutError } from '../src/dataTypes/speechWorkerClient';
import {
  AutoCaptureError,
  LiveVoiceError,
  ModelFailure,
  OwnershipChannelError,
  RealtimeCallError,
  TranscriptionCancelled,
  VoiceControlError,
  VoiceDeliveryError,
  VoiceMediaRequestError,
  VoiceOwnershipError,
  VoiceProcessError,
  VoiceRecordingError,
  WorkerDrainError,
  WorkerMediaError,
  WorkerStartupError,
} from '../src/dataTypes/voiceServiceErrors';
import { VoiceReloadHandoffError } from '../src/exports/voiceReloadHandoff';
import { ManualTranscriptionError } from '../src/exports/voiceSpeech';
import { VoiceToolError } from '../src/exports/voiceTools';

describe('po-voice Effect tagged error identity', () => {
  it('preserves identity and fields for exported error classes', () => {
    const manual = new ManualTranscriptionError({ kind: 'timeout', message: 'Timed out.' });
    expect(manual).toBeInstanceOf(Error);
    expect(manual).toBeInstanceOf(ManualTranscriptionError);
    expect(manual._tag).toBe('ManualTranscriptionError');
    expect(manual.name).toBe('ManualTranscriptionError');
    expect(manual.kind).toBe('timeout');
    expect(manual.message).toBe('Timed out.');
    expect(JSON.parse(JSON.stringify(manual))).toEqual({
      _tag: 'ManualTranscriptionError',
      kind: 'timeout',
      message: 'Timed out.',
    });

    const handoff = new VoiceReloadHandoffError({ message: 'Invalid handoff.' });
    expect(handoff).toBeInstanceOf(Error);
    expect(handoff).toBeInstanceOf(VoiceReloadHandoffError);
    expect(handoff._tag).toBe('VoiceReloadHandoffError');
    expect(handoff.name).toBe('VoiceReloadHandoffError');
    expect(handoff.message).toBe('Invalid handoff.');
    expect(JSON.parse(JSON.stringify(handoff))).toEqual({
      _tag: 'VoiceReloadHandoffError',
      message: 'Invalid handoff.',
    });

    const tool = new VoiceToolError({
      code: 'VOICE_TOOL_ABORTED',
      message: 'Aborted.',
      retryable: true,
    });
    expect(tool).toBeInstanceOf(Error);
    expect(tool).toBeInstanceOf(VoiceToolError);
    expect(tool._tag).toBe('VoiceToolError');
    expect(tool.name).toBe('VoiceToolError');
    expect(tool.code).toBe('VOICE_TOOL_ABORTED');
    expect(tool.message).toBe('Aborted.');
    expect(tool.retryable).toBe(true);
    expect(JSON.parse(JSON.stringify(tool))).toEqual({
      _tag: 'VoiceToolError',
      code: 'VOICE_TOOL_ABORTED',
      message: 'Aborted.',
      retryable: true,
    });
  });

  it('preserves identity and fields for internal service error classes', () => {
    const termination = new RealtimeTerminationError({ callId: 'call-123' });
    expect(termination).toBeInstanceOf(Error);
    expect(termination).toBeInstanceOf(RealtimeTerminationError);
    expect(termination._tag).toBe('RealtimeTerminationError');
    expect(termination.name).toBe('RealtimeTerminationError');
    expect(termination.callId).toBe('call-123');
    expect(termination.message).toBe('Live call termination could not be verified.');

    const terminationWithoutId = new RealtimeTerminationError({});
    expect(terminationWithoutId.callId).toBeUndefined();
    expect(terminationWithoutId.message).toBe('Live call termination could not be verified.');

    const media = new VoiceMediaRequestError({ message: 'Conflict.', status: 409 });
    expect(media).toBeInstanceOf(Error);
    expect(media).toBeInstanceOf(VoiceMediaRequestError);
    expect(media._tag).toBe('VoiceMediaRequestError');
    expect(media.name).toBe('VoiceMediaRequestError');
    expect(media.status).toBe(409);
    expect(media.message).toBe('Conflict.');

    const conflict = {
      code: 'VOICE_OWNERSHIP_CONFLICT' as const,
      owner: {
        sessionId: 'session-1',
        deviceId: 'device-1',
        deviceName: 'Mac',
        instanceId: 'inst-1',
        connectionId: 'conn-1',
        generation: 1,
      },
    };
    const control = new VoiceControlError({ message: 'Ownership conflict.', conflict });
    expect(control).toBeInstanceOf(Error);
    expect(control).toBeInstanceOf(VoiceControlError);
    expect(control._tag).toBe('VoiceControlError');
    expect(control.name).toBe('VoiceControlError');
    expect(control.conflict).toEqual(conflict);

    const cause = new Error('root');
    const simpleClasses = [
      [WorkerResponseTimeoutError, 'WorkerResponseTimeoutError'],
      [RealtimeCallError, 'RealtimeCallError'],
      [ModelFailure, 'ModelFailure'],
      [VoiceProcessError, 'VoiceProcessError'],
      [LiveVoiceError, 'LiveVoiceError'],
      [TranscriptionCancelled, 'TranscriptionCancelled'],
      [VoiceOwnershipError, 'VoiceOwnershipError'],
      [OwnershipChannelError, 'OwnershipChannelError'],
      [VoiceDeliveryError, 'VoiceDeliveryError'],
      [VoiceRecordingError, 'VoiceRecordingError'],
      [AutoCaptureError, 'AutoCaptureError'],
      [WorkerStartupError, 'WorkerStartupError'],
      [WorkerMediaError, 'WorkerMediaError'],
      [WorkerDrainError, 'WorkerDrainError'],
    ] as const;

    for (const [ErrorClass, tag] of simpleClasses) {
      const err = new ErrorClass({ message: `${tag} failed.`, cause });
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(ErrorClass);
      expect(err._tag).toBe(tag);
      expect(err.name).toBe(tag);
      expect(err.message).toBe(`${tag} failed.`);
      expect(err.cause).toBe(cause);
    }
  });
});
