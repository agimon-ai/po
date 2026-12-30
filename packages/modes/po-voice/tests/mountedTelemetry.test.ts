import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Effect, type LogLevel, Logger, References } from 'effect';
import { expect, it, vi } from 'vitest';

import { borrowVoiceTelemetry, isLiveDiagnostic } from '../src/extensions/(backend)/_lib/telemetry';
import { recordVoiceStage } from '../src/services/autonomousVoiceTelemetry';

// Offline baseline: synthetic stage and loopback Request objects, no microphone,
// provider or exporter. Durations here are not end-to-end latency evidence.
function fixture(minimumLogLevel: LogLevel.LogLevel = 'Debug') {
  const logs = vi.fn();
  const entries: Array<{ level: LogLevel.LogLevel; message: string; annotations: Readonly<Record<string, unknown>> }> =
    [];
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    entries.push({ level: logLevel, message: String(message), annotations });
    logs(String(message), annotations);
  });
  const borrowed = Effect.runSync(
    borrowVoiceTelemetry.pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([Logger.defaultLogger, logger])),
      Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    ),
  );
  return { logs, entries, ...borrowed };
}

it('delivers structured stages before invocation activation without forwarding payloads or raw IDs', async () => {
  const { logs, sink } = fixture();
  const correlation_id = crypto.randomUUID();
  await sink.recordEvent('AV-USER-006', {
    owner: 'voiceServer',
    stage: 'admission',
    stage_duration_ms: 8,
    placement: 'pending',
    correlation_id,
    duration_ms: 'private-phrase',
    revision: 'private-identity',
    stop_requested: 'private-interruption',
    recoverable: 1,
    code: 'private-exception-message',
    engine: 'private-provider',
    tts_mode: 'private-synthesis',
    queue_age_ms: Number.NaN,
    session_id: 'private-user',
    capture_id: 'private-device',
    transcript: 'private-text',
    pcm: 'private-audio',
    narration: 'private-response',
    error: 'private-token',
  });
  expect(logs).toHaveBeenCalledExactlyOnceWith('AV-USER-006', {
    owner: 'voiceServer',
    stage: 'admission',
    stage_duration_ms: 8,
    placement: 'pending',
    correlation_id,
  });
  await sink.shutdown();
});

it('preserves the service stage and opaque consumption correlation', () => {
  const { logs, sink } = fixture();
  const consumption_run_id = crypto.randomUUID();
  recordVoiceStage(sink, 'liveAgentSession', { stage: 'consumption', consumption_run_id, queue_age_ms: 0 });
  expect(logs).toHaveBeenCalledExactlyOnceWith('AV-USER-006', {
    owner: 'liveAgentSession',
    stage: 'consumption',
    consumption_run_id,
    queue_age_ms: 0,
  });
});

it('reports a failing host logger once, without its error text or a rejection', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const failing = Logger.make(() => {
    throw new Error('private-detail');
  });
  const { sink } = Effect.runSync(
    borrowVoiceTelemetry.pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([Logger.defaultLogger, failing])),
      Effect.provideService(References.MinimumLogLevel, 'Debug'),
    ),
  );
  try {
    await expect(sink.recordEvent('voice.live.preflight', { ok: true })).resolves.toBeUndefined();
    await expect(sink.recordEvent('voice.live.mode.requested', { ok: true })).resolves.toBeUndefined();
    expect(warning).toHaveBeenCalledExactlyOnceWith('Voice telemetry export failed (Error).');
  } finally {
    warning.mockRestore();
  }
});

it('records only explicit HTTP operations without headers, query, or body', async () => {
  const { logs, instrument } = fixture();
  const close = vi.fn();
  const transport = { resolveMediaRegistration: vi.fn(() => undefined) };
  const api = (basePath: string): PoApi => ({
    basePath,
    start: () => ({
      fetch(_request, _member, access) {
        expect(access).toBe(transport);
        return new Response('private-response', { status: 403 });
      },
      close,
    }),
  });
  const voice = instrument(api('voice')).start({} as never);
  const media = instrument(api('voice-media')).start({} as never);
  const routes = [
    [media, 'GET', '/client/events', 'voice_media_poll'],
    [voice, 'GET', '/status', 'voice_media_status'],
    [media, 'GET', '/client/playback-audio', 'voice_media_playback_audio'],
    [voice, 'POST', '/control', 'voice_control'],
    [voice, 'POST', '/live/agent/admit', 'voice_live_admit'],
  ] as const;
  for (const [handler, method, path, op] of routes) {
    const response = await handler.fetch(
      new Request('http://voice' + path + '?clientId=private-user', {
        method,
        headers: { authorization: 'private-token' },
        body: method === 'POST' ? 'private-text' : undefined,
      }),
      undefined,
      transport,
    );
    expect(await response.text()).toBe('private-response');
    expect(logs).toHaveBeenLastCalledWith('po_voice.http', {
      op,
      'http.operation': op,
      status: 403,
      duration_ms: expect.any(Number),
    });
  }
  await media.fetch(new Request('http://voice/private-path'), undefined, transport);
  expect(transport.resolveMediaRegistration).not.toHaveBeenCalled();
  expect(logs).toHaveBeenCalledTimes(routes.length);
  voice.close();
  media.close();
  expect(close).toHaveBeenCalledTimes(2);
});

it.each([false, true])('forwards the bound retirement hook (instrumented: %s)', async (enabled) => {
  const { instrument } = enabled
    ? fixture()
    : Effect.runSync(
        Effect.provideService(borrowVoiceTelemetry, Logger.CurrentLoggers, new Set([Logger.defaultLogger])),
      );
  class Handler {
    readonly retired = vi.fn();
    async retire(options: { deadlineAtMs: number; reason: string }) {
      this.retired(options);
    }
    fetch() {
      return new Response(null);
    }
    close() {}
  }
  const handler = new Handler();
  const api = instrument({ basePath: 'voice', start: () => handler });
  const options = { deadlineAtMs: 123, reason: 'reload' };
  await api.start({} as never).retire!(options);
  expect(handler.retired).toHaveBeenCalledExactlyOnceWith(options);
});

it('retains allowlisted voice.live.* attributes and opaque UUIDs while stripping transcripts, prompts, paths, SDP, credentials, and raw IDs', async () => {
  const { logs, sink } = fixture();
  const call_id = crypto.randomUUID();
  const request_correlation_id = crypto.randomUUID();
  await sink.recordEvent('voice.live.admission', {
    owner: 'globalLiveCompanion',
    call_id,
    request_correlation_id,
    outcome: 'submitted',
    duration_ms: 14,
    byte_count: 42,
    line_count: 1,
    has_pending: true,
    ok: true,
    reason: 'blocked',
    // Sensitive / non-allowlisted fields that must be stripped:
    transcript: 'secret spoken words',
    request: 'secret companion prompt',
    prompt: 'secret system prompt',
    cwd: '/Users/example/private-repo',
    path: '/Users/example/secret.txt',
    sdp: 'v=0 o=- 12345 IN IP4 127.0.0.1',
    token: 'Bearer sk-secret',
    authorization: 'Bearer sk-secret',
    toolPayload: '{"secret":true}',
    session_id: 'raw-session-id',
    activation_correlation_id: 'raw-activation-id',
    correlation_id: 'not-a-uuid',
    outcome_extra: 'raw-extra',
    reason_raw: 'arbitrary error text',
  });
  expect(logs).toHaveBeenCalledExactlyOnceWith('voice.live.admission', {
    owner: 'globalLiveCompanion',
    call_id,
    request_correlation_id,
    outcome: 'submitted',
    duration_ms: 14,
    byte_count: 42,
    line_count: 1,
    has_pending: true,
    ok: true,
    reason: 'blocked',
  });
});

it('records a Live Desktop stage as a name and a duration only', async () => {
  expect(isLiveDiagnostic('voice.live.desktop.stage')).toBe(true);
  const { logs, sink } = fixture();
  await sink.recordEvent('voice.live.desktop.stage', {
    desktop_stage: 'act',
    duration_ms: 12,
    label: 'must-be-stripped',
    transcript: 'must-be-stripped',
  });
  await sink.recordEvent('voice.live.desktop.stage', { desktop_stage: 'must-be-stripped', duration_ms: 1 });
  expect(logs).toHaveBeenNthCalledWith(1, 'voice.live.desktop.stage', { desktop_stage: 'act', duration_ms: 12 });
  expect(JSON.stringify(logs.mock.calls)).not.toContain('must-be-stripped');
});

it('admits delegation waiting and request retirement diagnostics for silent-drop triage', async () => {
  expect(isLiveDiagnostic('voice.live.delegation.waiting')).toBe(true);
  expect(isLiveDiagnostic('voice.live.request.retired')).toBe(true);

  const { logs, sink } = fixture();
  const call_id = crypto.randomUUID();
  const request_correlation_id = crypto.randomUUID();
  await sink.recordEvent('voice.live.delegation.waiting', {
    owner: 'liveVoiceController',
    call_id,
    request_correlation_id,
    event_kind: 'delegation_created',
    reason: 'awaiting_transcript',
    has_pending: true,
    transcript: 'must-be-stripped',
  });
  await sink.recordEvent('voice.live.request.retired', {
    owner: 'realtimeDelivery',
    call_id,
    request_correlation_id,
    reason: 'timeout',
    has_turn_id: true,
    correlated_count: 1,
    uncorrelated_count: 0,
    said_count: 1,
    transcript: 'must-be-stripped',
  });
  await sink.recordEvent('voice.live.request.dispatched', {
    owner: 'realtimeDelivery',
    call_id,
    request_correlation_id,
    byte_count: 12,
    line_count: 1,
    fallback: 'uncorrelated_transcript',
    transcript: 'must-be-stripped',
  });
  await sink.recordEvent('voice.live.request.dispatched', {
    owner: 'realtimeDelivery',
    call_id,
    request_correlation_id,
    fallback: 'arbitrary-private-text',
  });

  expect(logs).toHaveBeenNthCalledWith(1, 'voice.live.delegation.waiting', {
    owner: 'liveVoiceController',
    call_id,
    request_correlation_id,
    event_kind: 'delegation_created',
    reason: 'awaiting_transcript',
    has_pending: true,
  });
  expect(logs).toHaveBeenNthCalledWith(2, 'voice.live.request.retired', {
    owner: 'realtimeDelivery',
    call_id,
    request_correlation_id,
    reason: 'timeout',
    has_turn_id: true,
    correlated_count: 1,
    uncorrelated_count: 0,
    said_count: 1,
  });
  expect(logs).toHaveBeenNthCalledWith(3, 'voice.live.request.dispatched', {
    owner: 'realtimeDelivery',
    call_id,
    request_correlation_id,
    byte_count: 12,
    line_count: 1,
    fallback: 'uncorrelated_transcript',
  });
  expect(logs).toHaveBeenNthCalledWith(4, 'voice.live.request.dispatched', {
    owner: 'realtimeDelivery',
    call_id,
    request_correlation_id,
  });
});

it('drops debug events and HTTP traces at production Info level while emitting recordError at Error level', async () => {
  const { logs, entries, sink, instrument, logger } = fixture('Info');
  await sink.recordEvent('AV-USER-006', { owner: 'voiceServer', stage: 'admission' });
  const api: PoApi = {
    basePath: 'voice',
    start: () => ({
      fetch: () => new Response('ok', { status: 200 }),
      close: () => undefined,
    }),
  };
  const wrapped = instrument(api);
  expect(wrapped).toBe(api);
  await wrapped.start({} as never).fetch(new Request('http://voice/status'));
  expect(logs).not.toHaveBeenCalled();

  sink.recordError('voice.live.failed');
  logger.warn('Voice worker supervision error: malformed_event.');
  expect(entries).toEqual([
    { level: 'Error', message: 'voice.live.failed', annotations: {} },
    { level: 'Warn', message: 'Voice worker supervision error: malformed_event.', annotations: {} },
  ]);
});

it('emits recordEvent and po_voice.http at Debug level and drops all records at None', async () => {
  const debugFixture = fixture('Debug');
  await debugFixture.sink.recordEvent('voice.live.preflight', { ok: true });
  const api: PoApi = {
    basePath: 'voice',
    start: () => ({
      fetch: () => new Response('ok', { status: 200 }),
      close: () => undefined,
    }),
  };
  await debugFixture
    .instrument(api)
    .start({} as never)
    .fetch(new Request('http://voice/status'));
  expect(debugFixture.entries.map((entry) => [entry.level, entry.message])).toEqual([
    ['Debug', 'voice.live.preflight'],
    ['Debug', 'po_voice.http'],
  ]);

  const silentFixture = fixture('None');
  await silentFixture.sink.recordEvent('voice.live.preflight', { ok: true });
  silentFixture.sink.recordError('voice.live.failed');
  silentFixture.logger.error('Voice error');
  expect(silentFixture.entries).toEqual([]);
});

it('keeps allowlisted role and causal references at Info without request, screen, output or playback text', async () => {
  const { entries, sink } = fixture('Info');
  const fields = {
    timeline_id: crypto.randomUUID(),
    call_id: 7,
    schema_version: 2,
    context_role: 'actor',
    requested_option_id: crypto.randomUUID(),
    reconciled_option_id: crypto.randomUUID(),
    selection_id: crypto.randomUUID(),
    selection_disposition: 'reserved',
    context_stage: 'returned',
    context_output: 'act',
    source_marker: 17,
    source_step: 19,
    operation_source: 5,
    operation_receipt: 'sent',
    speech_state: 'unknown',
    output_index: 1,
  };
  await sink.recordEvent('voice.live.context', {
    ...fields,
    screen: 'private',
    text: 'private',
    payload: 'private',
    toolArguments: 'private',
    transcript: 'private',
  });
  expect(entries).toEqual([{ level: 'Info', message: 'voice.live.context', annotations: fields }]);
  await sink.shutdown();
});

it('separates legacy action selection from versioned Planner proposal metadata', async () => {
  const { entries, sink } = fixture('Info');
  const legacy = { context_role: 'planner', context_output: 'act', output_index: 1 };
  await sink.recordEvent('voice.live.context', legacy);
  const planner = {
    schema_version: 2,
    context_role: 'planner',
    context_stage: 'validated',
    proposal_count: 2,
    validation_outcome: 'valid',
  };
  const secret = 'privacy-sentinel';
  await sink.recordEvent('voice.live.context', {
    ...legacy,
    ...planner,
    action_kind: 'press',
    requested_option_id: crypto.randomUUID(),
    fact: secret,
    do: secret,
    value: secret,
    expect: secret,
    screen: secret,
    transcript: secret,
    narration: secret,
    artifact_path: secret,
    error: secret,
    fingerprint: secret,
  });
  await sink.recordEvent('voice.live.context', { ...legacy, schema_version: 3 });
  expect(entries.map((e) => e.annotations)).toEqual([{ ...legacy, schema_version: 1 }, planner]);
});

it('records why an Actor answer was rejected, never its content', async () => {
  const { entries, sink } = fixture('Info');
  const rejected = {
    schema_version: 2,
    context_role: 'actor',
    context_stage: 'validated',
    validation_outcome: 'invalid',
    no_selection_reason: 'invalid',
  };
  await sink.recordEvent('voice.live.context', { ...rejected, proposal_error: 'value', value: 'private' });
  await sink.recordEvent('voice.live.context', { ...rejected, proposal_error: 'private words' });
  expect(entries.map((e) => e.annotations)).toEqual([{ ...rejected, proposal_error: 'value' }, rejected]);
});

it('rejects malformed identities, invalid counts, unknown enums and negative metrics', async () => {
  const { entries, sink } = fixture('Info');
  const secret = 'privacy-sentinel';
  for (const proposal_count of [-1, 0.5, Infinity, NaN])
    await sink.recordEvent('voice.live.context', {
      schema_version: 2,
      context_role: 'planner',
      proposal_count,
      validation_outcome: secret,
    });
  await sink.recordEvent('voice.live.context', {
    schema_version: 2,
    context_role: secret,
    context_stage: secret,
    selection_disposition: secret,
    no_selection_reason: secret,
    requested_option_id: secret,
    reconciled_option_id: 42,
    projection_id: secret,
    selection_id: secret,
    source_step: -1,
    duration_ms: -5,
    accepted: 'true',
  });
  expect(entries.map((e) => e.annotations)).toEqual([
    ...Array(4).fill({ schema_version: 2, context_role: 'planner' }),
    { schema_version: 2 },
  ]);
});

it('retains bounded projection and no-selection evidence and Fast source diagnostics', async () => {
  const { entries, sink } = fixture();
  const projection = {
    schema_version: 2,
    context_role: 'live',
    projection_id: crypto.randomUUID(),
    context_stage: 'projection_reject',
    accepted: false,
  };
  const rejection = {
    schema_version: 2,
    context_role: 'actor',
    context_stage: 'reconciled',
    no_selection_reason: 'conflict',
  };
  for (const fields of [projection, rejection]) await sink.recordEvent('voice.live.context', fields);
  for (const event of ['voice.live.fast.stage', 'voice.live.fast.line.failed'])
    expect(isLiveDiagnostic(event)).toBe(true);
  await sink.recordEvent('voice.live.fast.line.failed', { owner: 'fastComputerUse', error: 'private' });
  await sink.recordEvent('voice.live.result.final', { event_kind: 'spoken', text: 'private' });
  expect(entries.map((e) => e.annotations)).toEqual([
    projection,
    rejection,
    { owner: 'fastComputerUse' },
    { event_kind: 'spoken' },
  ]);
});

it('reports only bounded media failure reasons and release flags at warning level', async () => {
  const { entries, sink } = fixture('Warn');
  const poll = 'voice.live.poll.conflict';
  const release = 'voice.live.release.unconfirmed';
  expect([poll, release].every(isLiveDiagnostic)).toBe(true);
  const privateFields = { correlation_id: crypto.randomUUID(), error: 'secret' };
  await sink.recordEvent(poll, { ...privateFields, poll_conflict: 'registration_changed' });
  await sink.recordEvent(poll, { ...privateFields, poll_conflict: 'secret' });
  await sink.recordEvent(release, { ...privateFields, device_pending: true, provider_pending: 'secret' });
  expect(entries.map((entry) => entry.annotations)).toEqual([
    { poll_conflict: 'registration_changed' },
    {},
    { device_pending: true },
  ]);
  await sink.shutdown();
});
