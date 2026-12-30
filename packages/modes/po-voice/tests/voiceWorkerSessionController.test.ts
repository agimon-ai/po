import { resolveVoiceConfig, type PoConfig, type IPoConfigLoader } from '@agimon-ai/po-config';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { VoiceDictationDelivery } from '../src/services/voiceMediaHubChannel/dictation';
import type { VoiceWorkerClientOptions } from '../src/services/voiceWorkerClient/sync';
import { VOICE_WORKER_PROTOCOL_VERSION } from '../src/services/voiceWorkerProtocol';
import {
  type VoiceWorkerSessionClient,
  VoiceWorkerSessionController,
} from '../src/services/voiceWorkerSessionController';
import type { IClock, TimerHandle, VoiceUi } from '../src/types';

const platform = createNodePlatform();
const testHarness = { path: platform.path };

const poConfig: PoConfig = {
  projectTrust: 'ask',
  voice: {
    engine: 'mlx-whisper',
    language: 'auto',
    recorder: { device: 'none:default' },
    adapters: { 'mlx-whisper': { model: { id: 'local-model' } } },
  },
};

class SessionClock implements IClock {
  public value = 1_000;
  public now(): number {
    return this.value;
  }
  public setInterval(): TimerHandle {
    return { kind: 'interval' } as unknown as TimerHandle;
  }
  public setTimeout(): TimerHandle {
    return { kind: 'timeout' } as unknown as TimerHandle;
  }
  public clear(): void {}
}

function voiceUi(initial = ''): VoiceUi & { text: string } {
  return {
    text: initial,
    notify: vi.fn(),
    setStatus: vi.fn(),
    setIndicator: vi.fn(),
    getEditorText() {
      return this.text;
    },
    setEditorText(text: string) {
      this.text = text;
    },
  };
}

function harness(config: PoConfig = poConfig, withTelemetry = false, dictation?: VoiceDictationDelivery) {
  let options: VoiceWorkerClientOptions | undefined;
  const client: VoiceWorkerSessionClient = {
    start: vi.fn(async () => undefined),
    beginCapture: vi.fn(),
    finalizeCapture: vi.fn(),
    cancelCapture: vi.fn(),
    acknowledgeCandidate: vi.fn(),
    shutdown: vi.fn(async () => undefined),
  };
  const configs: IPoConfigLoader = { load: () => config };
  const telemetry = {
    recordEvent: vi.fn(),
    recordError: vi.fn(),
    shutdown: vi.fn(async () => undefined),
  };
  const controller = new VoiceWorkerSessionController(
    configs,
    new SessionClock(),
    (createdOptions) => {
      options = createdOptions;
      return client;
    },
    withTelemetry
      ? {
          dictation,
          loadConfig: () => resolveVoiceConfig(config.voice!),
          spoolDirectory: '/unused',
          environment: {},
          telemetry,
        }
      : {
          path: platform.path,
          harness: testHarness,
          environment: {},
        },
  );
  return {
    controller,
    client,
    telemetry,
    canRestart: () => options?.canRestart?.(),
    emit: (event: Parameters<VoiceWorkerClientOptions['onEvent']>[0]) => options?.onEvent(event),
  };
}

describe('VoiceWorkerSessionController', () => {
  it('records a superseded start failure without resetting or notifying the newer capture', async () => {
    const { controller, client, telemetry } = harness(poConfig, true);
    const staleUi = voiceUi();
    const currentUi = voiceUi();
    let rejectStartup!: (error: Error) => void;
    vi.mocked(client.start).mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectStartup = reject;
      }),
    );
    const stale = controller.toggle(staleUi);
    await controller.toggle(currentUi);
    const error = new Error('worker start failed');
    rejectStartup(error);
    await stale;
    expect(telemetry.recordError).toHaveBeenCalledExactlyOnceWith('po_voice.recording_failed', error, {
      outcome: 'failed',
    });
    expect(controller.state).toBe('recording');
    expect(staleUi.notify).not.toHaveBeenCalled();
    expect(currentUi.notify).not.toHaveBeenCalled();
    await controller.shutdown(currentUi);
  });
  it('uses the latest RPC UI bridge to append an explicit-stop transcript', async () => {
    const { controller, client, emit } = harness();
    const startUi = voiceUi('stale draft');
    const stopUi = voiceUi('existing');

    await controller.toggle(startUi);
    expect(controller.state).toBe('recording');
    expect(client.beginCapture).toHaveBeenCalledTimes(1);
    const begin = vi.mocked(client.beginCapture).mock.calls[0]![0];
    expect(begin).toMatchObject({ mode: 'manual', maxDurationMs: 300_000, transcriptionTimeoutMs: 120_000 });
    await controller.toggle(stopUi);
    expect(controller.state).toBe('transcribing');
    expect(client.finalizeCapture).toHaveBeenCalledWith(begin.sessionId, begin.captureId, 'explicit-stop');

    emit({
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 1,
      kind: 'transcript-candidate',
      sessionId: begin.sessionId,
      captureId: begin.captureId,
      turnId: begin.turnId,
      revision: 1,
      transcript: 'one, two, three',
      final: true,
    });

    expect(startUi.text).toBe('stale draft');
    expect(stopUi.text).toBe('existing one, two, three');
    expect(client.acknowledgeCandidate).toHaveBeenCalledWith(begin.sessionId, begin.turnId, 1, 'committed');
    expect(controller.state).toBe('idle');
  });

  it('acknowledges an empty final result after the worker has drained capture', async () => {
    const { controller, client, emit } = harness();
    const ui = voiceUi();
    await controller.toggle(ui);
    const begin = vi.mocked(client.beginCapture).mock.calls[0]![0];
    await controller.toggle(ui);

    emit({
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 2,
      kind: 'drained',
      sessionId: begin.sessionId,
      captureId: begin.captureId,
      turnId: begin.turnId,
      revision: 1,
    });
    expect(client.acknowledgeCandidate).not.toHaveBeenCalled();
    emit({
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 3,
      kind: 'failure',
      code: 'empty_transcript',
      recoverable: true,
      sessionId: begin.sessionId,
      captureId: begin.captureId,
      turnId: begin.turnId,
      revision: 1,
    });

    expect(client.acknowledgeCandidate).toHaveBeenCalledWith(begin.sessionId, begin.turnId, 1, 'discarded');
    expect(controller.state).toBe('idle');
  });

  it('cancels worker-owned capture and transcription during shutdown', async () => {
    const { controller, client } = harness();
    const ui = voiceUi();
    await controller.toggle(ui);
    const begin = vi.mocked(client.beginCapture).mock.calls[0]![0];

    await controller.shutdown(ui);

    expect(client.cancelCapture).toHaveBeenCalledWith(begin.sessionId, begin.captureId);
    expect(client.shutdown).toHaveBeenCalledWith('session-shutdown');
    expect(controller.state).toBe('idle');
  });

  it('does not surface an intentional shutdown as a startup failure', async () => {
    const { controller, client } = harness();
    const ui = voiceUi();
    let rejectStartup!: (error: Error) => void;
    vi.mocked(client.start).mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectStartup = reject;
      }),
    );

    const activation = controller.toggle(ui);
    await vi.waitFor(() => expect(client.start).toHaveBeenCalledTimes(1));
    await controller.shutdown(ui);
    rejectStartup(new Error('Voice worker startup was cancelled by session-shutdown.'));
    await activation;

    expect(ui.notify).not.toHaveBeenCalled();
    expect(controller.state).toBe('idle');
  });

  it('surfaces configuration and worker failures without changing editor text', async () => {
    const missing = harness({ projectTrust: 'ask' });
    const missingUi = voiceUi('safe');
    await missing.controller.toggle(missingUi);
    expect(missing.controller.state).toBe('idle');
    expect(missingUi.notify).toHaveBeenCalledWith(expect.stringContaining('not configured'), 'error');

    const active = harness();
    const ui = voiceUi('safe');
    await active.controller.toggle(ui);
    active.emit({
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 4,
      kind: 'failure',
      code: 'capture_failed',
      recoverable: true,
    });
    expect(ui.text).toBe('safe');
    expect(ui.notify).toHaveBeenCalledWith('Voice processing failed: capture_failed', 'error');
  });

  it('releases the worker capture after a failure so the next recording can begin', async () => {
    const { controller, client, emit } = harness();
    const ui = voiceUi();
    await controller.toggle(ui);
    const begin = vi.mocked(client.beginCapture).mock.calls[0]![0];
    emit({
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 4,
      kind: 'failure',
      code: 'recorder_recovery_exhausted',
      recoverable: false,
      sessionId: begin.sessionId,
      captureId: begin.captureId,
      turnId: begin.turnId,
    });
    expect(client.cancelCapture).toHaveBeenCalledWith(begin.sessionId, begin.captureId);
    expect(controller.state).toBe('idle');
  });
});

describe('manual delivery authority', () => {
  const registration = {
    hubConnectionId: 'tab',
    registrationId: 'reg',
    registrationGeneration: 1,
    verifiedPrincipal: 'member',
    originHostId: 'host',
    logicalDeviceId: 'device',
    instanceId: 'instance',
    mediaConnectionId: 'media',
  };
  it.each([true, false])('waits for composer delivery before worker settlement: %s', async (delivered) => {
    const publish = vi.fn();
    const delivery = new VoiceDictationDelivery(
      'session',
      { publish, subscribe: vi.fn(), close: vi.fn() },
      () => registration,
    );
    const { controller, client, emit } = harness(poConfig, true, delivery);
    const ui = voiceUi('unchanged');
    await controller.toggle(ui, registration);
    await expect(controller.toggle(ui, { ...registration, registrationId: 'rotated' })).rejects.toThrow(
      'registration_rotated',
    );
    const { sessionId, captureId, turnId } = vi.mocked(client.beginCapture).mock.calls[0]![0];
    const event = {
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 1,
      kind: 'transcript-candidate',
      sessionId,
      captureId,
      turnId,
      revision: 1,
      transcript: 'hello',
      final: true,
    } as const;
    emit(event);
    emit(event);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(client.acknowledgeCandidate).not.toHaveBeenCalled();
    expect(delivery.acknowledge(registration, { ...publish.mock.calls[0]![2].frame, delivered })).toBe(true);
    await vi.waitFor(() => expect(client.acknowledgeCandidate).toHaveBeenCalledOnce());
    expect(client.acknowledgeCandidate).toHaveBeenCalledWith(
      sessionId,
      turnId,
      1,
      delivered ? 'committed' : 'discarded',
    );
    expect(ui.text).toBe('unchanged');
    if (!delivered) expect(ui.notify).toHaveBeenCalledWith('composer_unmounted', 'error');
    expect(controller.state).toBe('idle');
    await controller.toggle(ui, registration);
    emit(event);
    expect(delivery.acknowledge(registration, publish.mock.calls[0]![2].frame)).toBe(false);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]![2].frame).toBeUndefined();
    expect(controller.state).toBe('recording');
    await controller.shutdown(ui);
  });
  it('allows manual worker recovery only under the original live registration', async () => {
    let current = registration;
    const delivery = new VoiceDictationDelivery('session', undefined, () => current);
    const { controller, canRestart } = harness(poConfig, true, delivery);
    const ui = voiceUi();
    await controller.toggle(ui, registration);
    expect(canRestart()).toBe(true);
    current = { ...registration, registrationGeneration: 2 };
    expect(canRestart()).toBe(false);
    current = { ...registration, verifiedPrincipal: 'other' };
    expect(canRestart()).toBe(false);
    current = registration;
    delivery.close();
    expect(canRestart()).toBe(false);
    await controller.shutdown(ui);
  });
  it('rejects a recovered candidate after a registration rotation', async () => {
    let current = registration;
    const publish = vi.fn();
    const delivery = new VoiceDictationDelivery(
      'session',
      { publish, subscribe: vi.fn(), close: vi.fn() },
      () => current,
    );
    const { controller, client, emit } = harness(poConfig, true, delivery);
    const ui = voiceUi();
    await controller.toggle(ui, registration);
    const { sessionId, captureId, turnId } = vi.mocked(client.beginCapture).mock.calls[0]![0];
    current = { ...registration, registrationGeneration: 2 };
    emit({
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 1,
      kind: 'transcript-candidate',
      sessionId,
      captureId,
      turnId,
      revision: 1,
      transcript: 'hello',
      final: true,
    });
    expect(publish).not.toHaveBeenCalled();
    expect(client.cancelCapture).toHaveBeenCalledWith(sessionId, captureId);
    expect(ui.notify).toHaveBeenCalledWith('registration_rotated', 'error');
  });
  it('requires an injected capture client when clientFactory is omitted', async () => {
    const controller = new VoiceWorkerSessionController({ load: () => poConfig }, new SessionClock(), undefined, {
      harness: testHarness,
      environment: {},
      telemetry: { recordEvent: vi.fn(), recordError: vi.fn(), shutdown: vi.fn(async () => undefined) },
    });
    const ui = voiceUi();
    await controller.toggle(ui);
    expect(controller.state).toBe('idle');
    expect(ui.notify).toHaveBeenCalledWith('Voice requires an injected capture client.', 'error');
  });
  it('derives the default spool directory from harness.path when options.path is omitted', async () => {
    let createdOptions: VoiceWorkerClientOptions | undefined;
    const client: VoiceWorkerSessionClient = {
      start: vi.fn(async () => undefined),
      beginCapture: vi.fn(),
      finalizeCapture: vi.fn(),
      cancelCapture: vi.fn(),
      acknowledgeCandidate: vi.fn(),
      shutdown: vi.fn(async () => undefined),
    };
    const controller = new VoiceWorkerSessionController(
      { load: () => poConfig },
      new SessionClock(),
      (options) => {
        createdOptions = options;
        return client;
      },
      {
        harness: testHarness,
        environment: { HOME: '/tmp/voice-home' },
        telemetry: { recordEvent: vi.fn(), recordError: vi.fn(), shutdown: vi.fn(async () => undefined) },
      },
    );
    const ui = voiceUi();
    await controller.toggle(ui);
    expect(createdOptions?.spoolDirectory).toBe(
      platform.path.join('/tmp/voice-home', '.po', 'agent', 'po-voice', 'spool'),
    );
    await controller.shutdown(ui);
  });
});
