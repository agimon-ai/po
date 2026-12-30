import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import { expect, it, vi } from 'vitest';

import type { AutonomousVoiceTelemetrySink } from '../src/services/autonomousVoiceTelemetry';
import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { VoiceTurnFallbackNarrator } from '../src/services/fallbackNarration';
import { LiveAgentSession } from '../src/services/liveAgentSession';
import { VOICE_MEDIA_PROTOCOL_VERSION, VOICE_MEDIA_ROUTES } from '../src/types/clientMedia';
import { liveAdmission } from './liveAdmission';

it('correlates admission, queue and settlement without forwarding even UUID-shaped caller IDs', async () => {
  const recordEvent = vi.fn<AutonomousVoiceTelemetrySink['recordEvent']>();
  const runId = crypto.randomUUID();
  const agent = new LiveAgentSession('private-session', 'private-token', liveAdmission(runId), undefined, undefined, {
    recordEvent,
  });
  const requestId = crypto.randomUUID();
  const post = async (path: string, fields: object) => {
    const response = await agent.fetch(
      new Request('http://voice.test/live/agent/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer private-token' },
        body: JSON.stringify({
          activationId: 'private-activation',
          transactionId: 'private-tx',
          sessionIncarnation: agent.sessionIncarnation,
          routeGeneration: 1,
          ...fields,
        }),
      }),
    );
    expect(response.status).toBe(200);
  };
  await post('prepare', {});
  await post('admit', { requestId, transcript: 'private-transcript', intent: 'immediate' });
  agent.onRunStart({ runId });
  agent.onSettled({ runId });
  agent.close();
  const calls = recordEvent.mock.calls;
  expect(calls).toHaveLength(3);
  const correlation_id = calls[0]![1].correlation_id;
  const consumption_run_id = calls[1]![1].consumption_run_id;
  for (const id of [correlation_id, consumption_run_id]) expect(id).toMatch(/^[a-f0-9-]{36}$/);
  expect(calls).toMatchObject([
    [
      'AV-USER-006',
      { owner: 'liveAgentSession', stage: 'admission', correlation_id, admission: 'accepted', placement: 'pending' },
    ],
    ['AV-USER-006', { correlation_id, consumption_run_id, queue_age_ms: expect.any(Number) }],
    ['AV-USER-006', { consumption_run_id, settlement_ms: expect.any(Number) }],
  ]);
  for (const raw of [requestId, runId, 'private-', agent.sessionIncarnation])
    expect(JSON.stringify(calls)).not.toContain(raw);
});

it('records narration readiness and first streamed byte and pull only once, without audio or text', async () => {
  const recordEvent = vi.fn<AutonomousVoiceTelemetrySink['recordEvent']>();
  const narrator = new VoiceTurnFallbackNarrator(undefined, {}, { recordEvent });
  await narrator.create('private-narration', new AbortController().signal);
  let now = 100;
  const broker = new VoiceMediaBroker({
    now: () => now,
    directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close: vi.fn() },
  });
  broker.setTelemetry({ recordEvent });
  const clientId = 'private-client',
    connectionId = 'private-connection',
    playbackId = 'private-playback';
  const headers = {
    [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
      version: 1,
      deviceId: 'private-device',
      instanceId: clientId,
      clientKind: 'web',
      deviceName: 'private-name',
      nameUpdatedAt: 0,
    }),
  };
  try {
    const response = await broker.fetch(
      new Request('http://voice.test' + VOICE_MEDIA_ROUTES.clientConnect, {
        headers,
        method: 'POST',
        body: JSON.stringify({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId,
          connectionId,
          clientKind: 'browser',
          controlLocation: 'local',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: true,
            autonomousOrchestration: true,
            playbackDucking: true,
          },
        }),
      }),
    );
    expect(response.status).toBe(200);
    await broker.beginPlayback({ playbackId, text: 'private-text' });
    for (let i = 0; i < 2; i++) {
      now += 10;
      await broker.media.sendPlaybackAudio!(playbackId, Buffer.from([221, 222]));
      now += 15;
      const chunk = await broker.fetch(
        new Request(
          'http://voice.test' +
            VOICE_MEDIA_ROUTES.clientPlaybackAudio +
            '?' +
            new URLSearchParams({ clientId, connectionId, playbackId }),
          { headers },
        ),
      );
      expect(chunk.status).toBe(200);
    }
    const calls = recordEvent.mock.calls;
    const correlation_id = calls[2]![1].correlation_id;
    expect(calls).toMatchObject([
      ['AV-USER-006', { owner: 'fallbackNarration', speech_ready: 'deterministic' }],
      ['AV-USER-006', { owner: 'clientMediaApi', device_lease_outcome: 'connected' }],
      ['AV-USER-006', { correlation_id, tts_mode: 'streamed' }],
      ['AV-USER-006', { correlation_id, tts_first_byte_ms: 10 }],
      ['AV-USER-006', { correlation_id, playout_start_ms: 25 }],
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/private-|221,222|pcm|audioChunks/);
  } finally {
    broker.close();
  }
});
