import { defineApiContract, jsonApiResponses, type PoHttpContract } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { VOICE_MEDIA_PROTOCOL_VERSION } from '../types/clientMedia';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION } from '../types/voiceOwnership';
import { voiceControlMethod, voiceControlV2Method, voiceDictationAck } from './voiceControl';
import { voiceGreetingMethod, voiceWorkCueMethod } from './voiceGreeting';

const S = Type.String();
const N = Type.Number();
const B = Type.Boolean();
const O = Type.Optional;
const values = <T extends string>(items: T[]) => Type.Union(items.map((item) => Type.Literal(item)));
const Client = { clientId: S, connectionId: S };
const Configuration = Type.Object({
  mode: values(['manual', 'autonomous']),
  activityControl: values(['host', 'client']),
  endpointSilenceMs: O(Type.Integer({ minimum: 250 })),
});
const Playback = { playbackId: S, outcome: values(['completed', 'stopped', 'aborted', 'failed']), error: O(S) };
const Binding = {
  callGenerationId: O(S),
  protocol: O(values(['quicksilver', 'openai-realtime'])),
  controlTransport: O(values(['client-relay', 'host-sideband'])),
};
const Sequence = { sequence: N };
const Control = values(['mute', 'unmute', 'interrupt']);
const Acquisition = { acquisitionToken: O(S), retirementGeneration: O(N) };
const Browser = Type.Object({
  ...Acquisition,
  hardwareReleased: O(B),
  peerClosed: O(B),
  teardownError: O(S),
  connection: values(['connecting', 'connected', 'closed', 'failed']),
  listening: B,
  speaking: B,
  muted: B,
  error: O(S),
});
export const VoiceMediaEventSchema = Type.Union([
  Type.Object({
    ...Sequence,
    ...Acquisition,
    type: Type.Literal('capture-start'),
    captureId: S,
    sampleRate: Type.Literal(16000),
    channels: Type.Literal(1),
    bitsPerSample: Type.Literal(16),
    configuration: Configuration,
  }),
  Type.Object({
    ...Sequence,
    type: values(['capture-stop', 'capture-abort']),
    captureId: S,
    terminalDeviceRelease: O(B),
    retirementGeneration: O(N),
  }),
  Type.Object({
    ...Sequence,
    type: Type.Literal('playback-start'),
    playbackId: S,
    text: S,
    delivery: O(values(['client', 'streamed'])),
    voice: O(S),
    rate: O(N),
  }),
  Type.Object({ ...Sequence, type: values(['playback-stop', 'playback-abort']), playbackId: S }),
  Type.Object({
    ...Sequence,
    ...Binding,
    ...Acquisition,
    type: Type.Literal('realtime-start'),
    activationId: S,
    muted: O(B),
    outputSuppressed: O(B),
    exactReadbackCorrelation: O(B),
  }),
  Type.Object({
    ...Sequence,
    ...Binding,
    type: Type.Literal('realtime-stop'),
    activationId: S,
    moving: O(Type.Literal(true)),
    muted: O(B),
  }),
  Type.Object({
    ...Sequence,
    ...Binding,
    type: Type.Literal('realtime-control'),
    activationId: S,
    action: Type.Union([Control, values(['silenceOutput', 'unsilenceOutput'])]),
  }),
  Type.Object({
    ...Sequence,
    ...Binding,
    type: Type.Literal('realtime-send'),
    activationId: S,
    messages: Type.Array(S),
  }),
  Type.Object({ ...Sequence, ...Binding, type: Type.Literal('approval-changed'), activationId: S }),
  Type.Object({ ...Sequence, ...Binding, type: Type.Literal('open-session'), activationId: S, sessionId: S }),
]);
const Origin = { origin: O(values(['host-sideband', 'client-relay'])) };
const RealtimeEvent = Type.Union([
  Type.Object({ ...Origin, type: Type.Literal('ready') }),
  Type.Object({
    type: Type.Literal('approval_readback.completed'),
    origin: Type.Literal('client-relay'),
    activationId: S,
    approvalId: S,
    revision: N,
    readbackCorrelationId: S,
    readbackCompletedAt: N,
  }),
  Type.Object({
    ...Origin,
    type: Type.Literal('transcript'),
    role: values(['user', 'assistant']),
    text: S,
    complete: B,
  }),
  Type.Object({ ...Origin, type: Type.Literal('request'), requestId: S, text: S }),
  Type.Object({ ...Origin, type: Type.Literal('error'), code: S }),
]);
const RealtimeSnapshot = Type.Object({
  ...Binding,
  activationId: S,
  state: values(['connecting', 'active', 'closed', 'failed']),
  cursor: N,
  events: Type.Array(Type.Object({ sequence: N, event: RealtimeEvent })),
  browser: O(Browser),
});
const Wake = Type.Object({ eventEpoch: S, sequence: N });
const GlobalLiveStatus = Type.Object({
  version: Type.Literal(1),
  state: values(['disabled', 'starting', 'active', 'draining', 'shuttingDown']),
  activeSessionId: Type.Union([S, Type.Null()]),
  selectedSessionId: O(S),
  armedApproval: O(Type.Object({ hostId: S, sessionId: S, approvalId: S, revision: N, expiresAt: N })),
  orchestrator: O(Type.Object({ state: values(['ready', 'opening', 'unavailable']), sessionId: O(S), error: O(S) })),
  muted: B,
  error: O(S),
  media: Type.Object({ client: B, realtime: B }),
  signedIn: O(B),
});
const Version = { version: Type.Literal(VOICE_OWNERSHIP_PROTOCOL_VERSION) };
const Owner = Type.Object({
  deviceId: S,
  instanceId: S,
  connectionId: S,
  generation: Type.Integer({ minimum: 0 }),
  deviceName: S,
});
const OwnershipConflict = Type.Object({ code: Type.Literal('VOICE_OWNERSHIP_CONFLICT'), owner: Owner });
const Targets = Type.Array(Type.Object({ sessionId: O(S), handle: S, label: S, order: N }), { maxItems: 32 });
const OwnershipAction = values(['catalog', 'prepare', 'activate', 'deactivate', 'readiness', 'fence']);
const Acknowledgement = Type.Object({
  ...Version,
  commandId: S,
  action: OwnershipAction,
  ok: B,
  active: B,
  error: O(S),
});
const Command = Type.Object({
  ...Version,
  commandId: S,
  action: OwnershipAction,
  targets: O(Targets),
  catalogRevision: O(S),
  handoffId: O(S),
  controllerId: O(S),
  leaseId: O(S),
  revision: O(N),
});
const Handoff = Type.Object({
  ...Version,
  requestId: S,
  handle: S,
  catalogRevision: S,
  deadlineMs: O(N),
  targetDeviceId: O(S),
  registrationId: O(S),
  deviceCatalogRevision: O(S),
});
const Snapshot = Type.Object({
  registration: O(
    Type.Object({ ...Version, leaseId: S, revision: N, label: S, eligible: B, active: B, deviceId: O(S) }),
  ),
  targets: Targets,
  catalogRevision: O(S),
  activation: O(Type.Object({ ...Version, requestId: S })),
  handoff: O(Handoff),
  pendingTransfer: O(
    Type.Object({ request: Handoff, phase: values(['waiting', 'cancelled', 'expired']), heldCount: N }),
  ),
  acknowledgement: O(Acknowledgement),
});
const Errors = Object.fromEntries(
  [400, 404, 409, 410, 413, 415, 426, 429, 500, 502, 503, 504].map((status) => [
    status,
    { description: 'Voice request failed.', schema: Type.Object({ error: S, code: O(S), owner: O(Owner) }) },
  ]),
);
const route = (
  path: string,
  method: 'GET' | 'POST',
  output?: object,
  input?: object,
  query: string[] = [],
  status = 200,
): PoHttpContract => ({
  id: `voice.${path.slice(1).replaceAll('/', '.')}`,
  scope: 'session',
  basePath: 'voice-media',
  path,
  method,
  authentication: 'owner',
  description: `Voice media ${path}.`,
  ...(path.startsWith('/host/') || path.startsWith('/hub/')
    ? { availability: 'Internal broker route; requires the host-issued bearer token for this route namespace.' }
    : {}),
  parameters: [
    ...query.map((name) => ({ name, in: 'query' as const, required: !['after', 'wait'].includes(name), schema: S })),
    ...(path.startsWith('/host/') || path.startsWith('/hub/')
      ? [
          {
            name: 'Authorization',
            in: 'header' as const,
            required: true,
            schema: Type.String({ pattern: '^Bearer .+' }),
          },
        ]
      : []),
  ],
  ...(input ? { body: { required: true, contentType: 'application/json', schema: input } } : {}),
  responses: {
    ...Errors,
    [output ? status : 204]: {
      description: output ? 'Voice response.' : 'Accepted with no response body.',
      ...(output ? { schema: output } : {}),
    },
  },
});
const pcm = (path: string, method: 'GET' | 'POST', query: string[]): PoHttpContract => {
  const result = route(path, method, undefined, undefined, query);
  result.description =
    'PCM signed 16-bit little-endian, 16000 Hz, mono. Chunks contain complete samples. Activity headers carry state, level, elapsed time, epoch and speech duration. A 204 response carries x-po-capture-state or x-po-playback-state when applicable.';
  if (method === 'POST') result.body = { required: true, contentType: 'application/vnd.po.pcm-s16le', schema: S };
  else result.responses['200'] = { description: 'PCM bytes.', contentType: 'application/vnd.po.pcm-s16le', schema: S };
  return result;
};
export const apiContracts = defineApiContract({
  version: 1,
  protocols: {
    'voice-media': String(VOICE_MEDIA_PROTOCOL_VERSION),
    'voice-ownership': String(VOICE_OWNERSHIP_PROTOCOL_VERSION),
  },
  dynamic: ['Realtime event strings and SDP are provider-defined protocol documents passed through the media broker.'],
  http: [
    {
      id: 'voice.status',
      scope: 'session',
      basePath: 'voice',
      path: '/status',
      method: 'GET',
      authentication: 'owner',
      description: 'Voice session status and media readiness.',
      responses: jsonApiResponses(
        Type.Object({
          ...voiceControlV2Method.output.properties,
          media: Type.Object({ closed: B, capture: B, playback: B, realtime: B }),
          readiness: Type.Object({
            configured: B,
            transcription: B,
            error: O(S),
            engine: O(S),
            mode: O(S),
            correctionModel: O(S),
          }),
        }),
      ),
    },
    {
      id: 'voice.control.http',
      scope: 'session',
      basePath: 'voice',
      path: '/control',
      method: 'POST',
      authentication: 'owner',
      description: 'Control the voice session.',
      body: { required: true, contentType: 'application/json', schema: voiceControlV2Method.input },
      responses: jsonApiResponses(Type.Union([voiceControlMethod.output, voiceControlV2Method.output])),
    },
    route(
      '/client/connect',
      'POST',
      Type.Union([
        Type.Object({
          version: Type.Literal(VOICE_MEDIA_PROTOCOL_VERSION),
          cursor: N,
          eventEpoch: O(S),
          heartbeatMs: O(N),
          mediaConnectionId: O(S),
          registrationGeneration: O(N),
          terminalDeviceRelease: O(B),
          acquisitionToken: O(S),
          capabilities: O(voiceControlV2Method.output.properties.capabilities),
          obligations: O(voiceControlV2Method.output.properties.obligations),
          outputSuppressed: O(B),
        }),
        Type.Object({
          version: Type.Literal(VOICE_MEDIA_PROTOCOL_VERSION),
          standby: Type.Literal(true),
          conflict: O(OwnershipConflict),
        }),
      ]),
      Type.Object({
        version: Type.Literal(VOICE_MEDIA_PROTOCOL_VERSION),
        ...Client,
        clientKind: values(['browser', 'native']),
        controlLocation: values(['local', 'remote']),
        acceptStandby: O(B),
        claimForActivation: O(B),
        takeoverGeneration: O(Type.Integer({ minimum: 0 })),
        capabilities: Type.Object({
          capture: B,
          playback: B,
          captureActivity: B,
          autonomousOrchestration: B,
          terminalDeviceRelease: O(B),
          outputSuppression: O(B),
          playbackDucking: O(B),
          realtime: O(B),
        }),
      }),
    ),
    route('/client/dictation-ack', 'POST', undefined, voiceDictationAck),
    route(
      '/client/device-released',
      'POST',
      undefined,
      Type.Object({ retirementGeneration: N, acquisitionToken: S, hardwareReleased: B, teardownError: O(S) }),
    ),
    route('/client/disconnect', 'POST', undefined, Type.Object(Client)),
    route('/client/heartbeat', 'POST', Wake, Type.Object(Client)),
    {
      ...route('/client/events', 'GET', VoiceMediaEventSchema, undefined, [
        'clientId',
        'connectionId',
        'after',
        'wait',
      ]),
      responses: {
        ...Errors,
        '200': { description: 'Next event.', schema: VoiceMediaEventSchema },
        '204': { description: 'No pending event.' },
      },
    },
    pcm('/client/audio', 'POST', ['clientId', 'connectionId', 'captureId']),
    route('/client/capture-stopped', 'POST', undefined, Type.Object({ ...Client, captureId: S, error: O(S) })),
    pcm('/client/playback-audio', 'GET', ['clientId', 'connectionId', 'playbackId']),
    route('/client/playback-result', 'POST', undefined, Type.Object({ ...Client, ...Playback })),
    route(
      '/host/capture/start',
      'POST',
      Type.Object({ configuration: Configuration }),
      Type.Object({ captureId: S, configuration: O(Configuration) }),
      [],
      201,
    ),
    pcm('/host/capture/audio', 'GET', ['captureId']),
    ...['stop', 'abort'].map((action) =>
      route(`/host/capture/${action}`, 'POST', undefined, Type.Object({ captureId: S })),
    ),
    route(
      '/host/playback/start',
      'POST',
      Type.Object({ delivery: values(['client', 'streamed']) }),
      Type.Object({ playbackId: S, text: S, voice: O(S), rate: O(N) }),
      [],
      201,
    ),
    pcm('/host/playback/audio', 'POST', ['playbackId']),
    route('/host/playback/audio-end', 'POST', undefined, Type.Object({ playbackId: S, error: O(S) })),
    {
      ...route('/host/playback/result', 'GET', Type.Object(Playback), undefined, ['playbackId']),
      responses: {
        ...Errors,
        '200': { description: 'Playback outcome.', schema: Type.Object(Playback) },
        '204': { description: 'Playback is pending.' },
      },
    },
    ...['stop', 'abort'].map((action) =>
      route(`/host/playback/${action}`, 'POST', undefined, Type.Object({ playbackId: S })),
    ),
    route('/hub/ownership/state', 'GET', Snapshot),
    route('/hub/ownership/open-daily', 'POST', Snapshot),
    route('/hub/ownership/command', 'POST', Acknowledgement, Command),
    route('/host/ownership/sync', 'POST', Type.Object({ command: O(Command) }), Snapshot),
    route(
      '/host/realtime/start',
      'POST',
      Type.Object({}),
      Type.Object({ activationId: S, instructions: Type.String({ maxLength: 16384 }) }),
      [],
      201,
    ),
    route('/host/realtime/stop', 'POST', undefined, Type.Object({ activationId: S })),
    route('/host/realtime/poll', 'GET', RealtimeSnapshot, undefined, ['activationId', 'after']),
    route(
      '/host/realtime/send',
      'POST',
      undefined,
      Type.Object({ activationId: S, messages: Type.Array(S, { maxItems: 64 }) }),
    ),
    route('/host/realtime/control', 'POST', undefined, Type.Object({ activationId: S, action: Control })),
    route(
      '/client/realtime/negotiate',
      'POST',
      Type.Object({ sdp: S }),
      Type.Object({ ...Client, ...Binding, activationId: S, sdp: S }),
    ),
    route(
      '/client/realtime/event',
      'POST',
      undefined,
      Type.Object({ ...Client, ...Binding, activationId: S, event: S }),
    ),
    route(
      '/client/realtime/state',
      'POST',
      undefined,
      Type.Object({ ...Client, ...Binding, activationId: S, state: Browser }),
    ),
    {
      id: 'voice.manual',
      scope: 'session',
      basePath: 'voice-media',
      path: '/manual/transcribe',
      method: 'POST',
      authentication: 'owner',
      description: 'Transcribe at most 4 MiB of WebM/Opus, MP4/AAC, or WAV audio, at most 300000 milliseconds.',
      parameters: [
        {
          name: 'x-po-audio-duration-ms',
          in: 'header',
          required: true,
          schema: Type.Integer({ minimum: 0, maximum: 300000 }),
        },
      ],
      body: {
        required: true,
        contentType: 'audio/webm',
        contentTypes: ['audio/webm', 'audio/mp4', 'audio/wav'],
        schema: S,
      },
      responses: { ...Errors, '200': { description: 'Transcript.', schema: Type.Object({ transcript: S }) } },
    },
    ...(
      [
        ['readiness', '/live/agent', 'GET'],
        ['feedback', '/live/agent/feedback', 'GET'],
        ['outcome', '/live/agent/outcome', 'GET'],
        ['prepare', '/live/agent/prepare', 'POST'],
        ['admit', '/live/agent/admit', 'POST'],
        ['results', '/live/agent/results', 'GET'],
        ['ack', '/live/agent/results/ack', 'POST'],
        ['fence', '/live/agent/fence', 'POST'],
        ['select', '/live/agent/select', 'POST'],
        ['revoke', '/live/agent/revoke', 'POST'],
      ] as const
    ).map(([name, path, method]): PoHttpContract => ({
      id: `voice.agent.${name}`,
      scope: 'session',
      basePath: 'voice',
      path,
      method,
      authentication: 'owner',
      description: `Native Voice agent ${name}. Only the host-issued hub bearer can access this route.`,
      parameters: [
        { name: 'Authorization', in: 'header', required: true, schema: Type.String({ pattern: '^Bearer .+' }) },
        ...(name === 'results'
          ? ['activationId', 'routeGeneration', 'sessionIncarnation', 'after'].map((key) => ({
              name: key,
              in: 'query' as const,
              required: key !== 'after',
              schema: S,
            }))
          : []),
      ],
      ...(method === 'POST'
        ? {
            body: {
              required: true,
              contentType: 'application/json',
              schema:
                name === 'select'
                  ? Type.Object({
                      activationId: S,
                      routeGeneration: Type.Integer({ minimum: 1 }),
                      transactionId: S,
                      sessionIncarnation: S,
                      nativeTransferAllowed: B,
                      catalog: Type.Object({
                        revision: S,
                        targets: Type.Array(
                          Type.Object({ sessionId: O(S), order: Type.Integer({ minimum: 1 }), label: S }),
                          {
                            maxItems: 256,
                          },
                        ),
                      }),
                    })
                  : name === 'revoke'
                    ? Type.Object({
                        activationId: S,
                        routeGeneration: Type.Integer({ minimum: 1 }),
                        transactionId: S,
                        sessionIncarnation: S,
                      })
                    : Type.Unknown(),
            },
          }
        : {}),
      responses: {
        ...jsonApiResponses(Type.Unknown()),
        '204': { description: 'Agent result acknowledged or route fenced.' },
      },
    })),
    {
      id: 'voice.peer',
      scope: 'host',
      basePath: 'voice',
      path: '/peer',
      method: 'POST',
      authentication: 'none',
      description: 'Accept an HMAC-authenticated bounded Voice media relay request from a configured peer.',
      body: { required: true, contentType: 'application/json', schema: Type.Unknown() },
      responses: { ...jsonApiResponses(Type.Unknown()), '204': { description: 'Media operation acknowledged.' } },
    },
    {
      id: 'voice.peerOwnership',
      scope: 'host',
      basePath: 'voice',
      path: '/peer-ownership',
      method: 'POST',
      authentication: 'none',
      description: 'Discover and stage Voice ownership through an HMAC-authenticated paired host.',
      body: { required: true, contentType: 'application/json', schema: Type.Unknown() },
      responses: jsonApiResponses(Type.Unknown()),
    },
    {
      id: 'voice.peerMedia',
      scope: 'host',
      basePath: 'voice',
      path: '/peer-media',
      method: 'POST',
      authentication: 'none',
      description: 'Accept a signed media operation within a granted paired Voice session.',
      body: { required: true, contentType: 'application/json', schema: Type.Unknown() },
      responses: { ...jsonApiResponses(Type.Unknown()), '204': { description: 'Media operation acknowledged.' } },
    },
    {
      id: 'voice.peerAgent',
      scope: 'host',
      basePath: 'voice',
      path: '/peer-agent',
      method: 'POST',
      authentication: 'none',
      description: 'Accept a signed, replay-guarded, grant-scoped native Voice agent request from a configured peer.',
      body: { required: true, contentType: 'application/json', schema: Type.Unknown() },
      responses: jsonApiResponses(Type.Unknown()),
    },
    {
      id: 'voice.relayBinding',
      scope: 'host',
      basePath: 'voice',
      path: '/relay-binding',
      method: 'POST',
      authentication: 'owner',
      description: 'Issue an expiring controller-bound handle for a granted paired Voice session.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ target: S, connectionId: S, renewBinding: O(S) }),
      },
      responses: jsonApiResponses(Type.Object({ binding: S, expiresAt: N })),
    },
    {
      id: 'voice.relay',
      scope: 'host',
      basePath: 'voice',
      path: '/relay',
      method: 'POST',
      authentication: 'owner',
      description: 'Relay a browser Voice media operation through an expiring controller-bound handle.',
      parameters: [{ name: 'binding', in: 'query', required: true, schema: S }],
      body: { required: true, contentType: 'application/json', schema: Type.Unknown() },
      responses: jsonApiResponses(Type.Unknown()),
    },
    {
      id: 'voice.nativeTransfer',
      scope: 'host',
      basePath: 'voice',
      path: '/live/native-transfer',
      method: 'POST',
      authentication: 'owner',
      description: 'Host-only revision-bound native Live transfer. Requires the host hub bearer.',
      parameters: [
        { name: 'Authorization', in: 'header', required: true, schema: Type.String({ pattern: '^Bearer .+' }) },
      ],
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          sourceSessionId: S,
          activationId: S,
          routeGeneration: Type.Integer({ minimum: 0 }),
          sessionIncarnation: S,
          ordinal: Type.Integer({ minimum: 1 }),
          catalogRevision: S,
        }),
      },
      responses: {
        ...Errors,
        '202': {
          description: 'Transfer requested; source work drains before commit.',
          schema: Type.Object({ requested: Type.Literal(true) }),
        },
      },
    },
    {
      id: 'voice.liveStatus',
      scope: 'host',
      basePath: 'voice',
      path: '/live/status',
      method: 'GET',
      authentication: 'owner',
      description: 'Read the host-global live companion state without activating media.',
      responses: jsonApiResponses(GlobalLiveStatus),
    },
    {
      id: 'voice.liveControl',
      scope: 'host',
      basePath: 'voice',
      path: '/live/control',
      method: 'POST',
      authentication: 'owner',
      description:
        'Explicitly activate, transfer, cancel a pending move, mute, interrupt or end the host-global live companion.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          action: values(['activate', 'transfer', 'cancelTransfer', 'mute', 'unmute', 'interrupt', 'end']),
          sessionId: O(S),
          transferId: O(S),
          browser: O(Type.Object(Client)),
          takeoverGeneration: O(Type.Integer({ minimum: 0 })),
        }),
      },
      responses: jsonApiResponses(GlobalLiveStatus),
    },
    {
      id: 'voice.readiness',
      scope: 'host',
      basePath: 'voice',
      path: '/readiness',
      method: 'GET',
      authentication: 'owner',
      description: 'Read configured voice readiness.',
      responses: jsonApiResponses(
        Type.Object({
          configured: B,
          transcription: B,
          error: O(S),
          engine: O(S),
          mode: O(S),
          correctionModel: O(S),
        }),
      ),
    },
  ],
  sockets: [
    {
      id: 'voice.greeting',
      scope: 'session',
      service: voiceGreetingMethod.service,
      member: voiceGreetingMethod.method,
      kind: 'method',
      direction: 'client-to-server',
      description: 'Render a fixed greeting as a bounded base64 WAV using the session narration voice.',
      input: voiceGreetingMethod.input,
      output: voiceGreetingMethod.output,
    },
    {
      id: 'voice.workCue',
      scope: 'session',
      service: voiceWorkCueMethod.service,
      member: voiceWorkCueMethod.method,
      kind: 'method',
      direction: 'client-to-server',
      description: 'Render a fixed work cue as a bounded base64 WAV using the session narration voice.',
      input: voiceWorkCueMethod.input,
      output: voiceWorkCueMethod.output,
    },
    {
      id: 'voice.control',
      scope: 'session',
      service: voiceControlMethod.service,
      member: voiceControlMethod.method,
      kind: 'method',
      direction: 'client-to-server',
      description: 'Voice session control through the scoped plugin service.',
      input: voiceControlMethod.input,
      output: voiceControlMethod.output,
    },
    {
      id: 'voice.controlV2',
      scope: 'session',
      service: voiceControlV2Method.service,
      member: voiceControlV2Method.method,
      kind: 'method',
      direction: 'client-to-server',
      description: 'Negotiated Voice session control and release recovery through the scoped plugin service.',
      input: voiceControlV2Method.input,
      output: voiceControlV2Method.output,
    },
    ...(['host', 'workspace'] as const).flatMap((scope) => [
      {
        id: 'voice.wake',
        scope,
        service: 'po.hub',
        member: 'voice_media_wake',
        kind: 'channel' as const,
        direction: 'server-to-client' as const,
        description: 'Voice media wake channel payload.',
        input: Wake,
      },
      {
        id: 'voice.ownership',
        scope,
        service: 'po.hub',
        member: 'voice_ownership',
        kind: 'channel' as const,
        direction: 'server-to-client' as const,
        description: 'Browser media ownership channel payload.',
        input: Type.Object({
          type: Type.Literal('browser-media-session'),
          ...Version,
          activeSessionId: Type.Union([S, Type.Null()]),
        }),
      },
    ]),
  ],
});
