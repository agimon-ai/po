import { defineApiContract, jsonApiResponses, type PoHttpContract } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const O = Type.Optional;
const values = <T extends string>(items: T[]) => Type.Union(items.map((item) => Type.Literal(item)));
const Json = Type.Unknown({
  description:
    'Desktop provider JSON value. Targets, observations and action results are supplied by the admitted Desktop provider.',
});
const Target = Type.Record(S, Json);
const Error = Type.Object({ code: S, message: S });
const Artifact = Type.Object({
  artifactId: S,
  status: values(['ready', 'failed']),
  sizeBytes: O(N),
  downloadUrl: O(S),
  previewUrl: O(S),
  actionCount: O(N),
  completedAt: O(S),
  failure: O(Error),
});
const Speed = values(['slow', 'normal', 'fast', 'instant']);
const ActionView = Type.Object({
  operation: Type.Literal('act'),
  kind: S,
  timestamp: N,
  outcome: values(['succeeded', 'failed', 'uncertain', 'cancelled']),
});
const Vision = Type.Object({ provider: S, model: S, billingSource: S });
const Access = Type.Array(values(['see', 'control', 'hear', 'record']));
export const ComputerStateSchema = Type.Object({
  access: O(Access),
  execution: O(Type.Literal('background')),
  live: O(
    Type.Object({
      control: Type.Boolean(),
      retention: values(['ephemeral', 'record']),
      cursorSpeed: Speed,
      latestAction: O(ActionView),
      feed: O(Type.Array(ActionView)),
    }),
  ),
  sessionId: S,
  revision: N,
  wake: N,
  epoch: O(N),
  controlPending: O(Type.Literal(true)),
  phase: values([
    'inactive',
    'awaiting_confirmation',
    'activating',
    'active',
    'paused_takeover',
    'paused_approval',
    'sealed',
    'resyncing',
    'stopping',
    'failed',
  ]),
  requestId: O(S),
  target: O(Target),
  durationMs: O(N),
  expiresAt: O(N),
  failure: O(Error),
  artifact: O(Artifact),
});
const Permission = values([
  'accessibility',
  'screen-recording',
  'microphone',
  'automation',
  'full-disk-access',
  'input-monitoring',
]);
const PermissionState = values(['granted', 'denied', 'not-determined', 'per-app']);
export const DesktopPermissionStatesSchema = Type.Object({
  accessibility: PermissionState,
  'screen-recording': PermissionState,
  microphone: PermissionState,
  automation: PermissionState,
  'full-disk-access': PermissionState,
  'input-monitoring': PermissionState,
});
const strict = { additionalProperties: false };
const positiveInteger = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '^[^\x00]+$' });
const approvalCaller = Type.Object({ locality: Type.Literal('approval'), approvalId: text(256) }, strict);
const positiveNumber = Type.Number({ exclusiveMinimum: 0 });
const LiveTargetSchema = Type.Union([
  Type.Object(
    {
      bundleId: text(512),
      processId: positiveInteger,
      windowId: text(256),
      applicationName: text(256),
      windowTitle: text(1024),
    },
    strict,
  ),
  Type.Object(
    {
      scope: Type.Literal('display'),
      displayId: positiveInteger,
      displayName: text(256),
      bounds: Type.Object({ x: N, y: N, width: positiveNumber, height: positiveNumber }, strict),
      backingScaleFactor: positiveNumber,
      topologyFingerprint: text(1024),
    },
    strict,
  ),
]);
export const LiveProposalSchema = Type.Object(
  {
    target: Type.Union([
      Type.Object({ scope: Type.Literal('window'), windowId: text(256) }, strict),
      Type.Object({ scope: Type.Literal('display'), displayId: positiveInteger }, strict),
    ]),
    durationMinutes: Type.Union([Type.Literal(5), Type.Literal(15), Type.Literal(30)]),
    reason: Type.String({ pattern: '\\S', maxLength: 1024 }),
    capabilities: Type.Union([
      Type.Object({ vision: Type.Boolean(), control: Type.Literal(true), hybridInput: Type.Literal(false) }, strict),
      Type.Object(
        { vision: Type.Literal(true), control: Type.Literal(false), hybridInput: Type.Literal(false) },
        strict,
      ),
    ]),
    retention: values(['ephemeral', 'record']),
  },
  strict,
);
/** The CLI verifies and removes caller before forwarding the frozen 13-key request. */
export const LiveActivationSchema = Type.Object(
  {
    caller: approvalCaller,
    requestId: text(128),
    activationAttemptId: text(128),
    activationGeneration: positiveInteger,
    grantMode: Type.Literal('live_desktop'),
    target: LiveTargetSchema,
    durationSeconds: Type.Union([Type.Literal(300), Type.Literal(900), Type.Literal(1800)]),
    createdAt: positiveInteger,
    expiresAt: positiveInteger,
    retention: LiveProposalSchema.properties.retention,
    recordingAudio: Type.Literal('none'),
    capabilities: LiveProposalSchema.properties.capabilities,
    cursorSpeed: Speed,
    keepTrace: Type.Literal(false),
  },
  strict,
);
export const SpeedSchema = Type.Object(
  {
    action: Type.Literal('set_cursor_speed'),
    expectedEpoch: positiveInteger,
    expectedRequestId: text(128),
    cursorSpeed: Speed,
  },
  strict,
);
export const ResumeSchema = Type.Object(
  {
    action: Type.Literal('resume'),
    expectedEpoch: positiveInteger,
    expectedRequestId: text(128),
    expectedPhase: values(['sealed', 'paused_takeover']),
  },
  strict,
);
export const HybridSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('pointer_click'),
      x: N,
      y: N,
      button: values(['left', 'right']),
      count: Type.Union([Type.Literal(1), Type.Literal(2)]),
    },
    strict,
  ),
  Type.Object({ kind: Type.Literal('pointer_drag'), x: N, y: N, toX: N, toY: N }, strict),
  Type.Object(
    {
      kind: Type.Literal('key_chord'),
      chord: values([
        'left',
        'right',
        'up',
        'down',
        'tab',
        'shift+tab',
        'escape',
        'return',
        'delete',
        'cmd+a',
        'cmd+c',
        'cmd+x',
        'cmd+v',
        'cmd+z',
        'cmd+shift+z',
      ]),
    },
    strict,
  ),
]);
export const CompletionSchema = Type.Union([
  Type.Object({ id: S, result: O(Json) }, strict),
  Type.Object(
    {
      id: S,
      error: S,
      code: O(S),
      details: O(
        Type.Union([
          Type.Object({ preExecution: Type.Literal(true), authoritativeNextSequence: O(positiveInteger) }, strict),
          Type.Object({ sequence: positiveInteger, authoritativeNextSequence: positiveInteger }, strict),
        ]),
      ),
    },
    strict,
  ),
]);
const Reference = {
  snapshotId: Type.String({ minLength: 1 }),
  elementRef: Type.String({ minLength: 1 }),
};
export const ComputerActionSchema = Type.Union([
  Type.Object(
    {
      kind: values([
        'press',
        'focus',
        'expand',
        'collapse',
        'toggle',
        'check',
        'uncheck',
        'scroll_to',
        'enter_fullscreen',
        'exit_fullscreen',
      ]),
      ...Reference,
    },
    { additionalProperties: false },
  ),
  Type.Object({ kind: values(['set_value', 'select']), ...Reference, value: S }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal('key_press'),
      ...Reference,
      key: values(['Enter', 'Tab', 'Escape']),
      text: O(Type.String({ maxLength: 2047 })),
    },
    strict,
  ),
  Type.Object({ kind: Type.Literal('type'), ...Reference, text: S }, strict),
  Type.Object(
    { kind: Type.Literal('perform'), ...Reference, action: Type.String({ pattern: '^AX[A-Za-z]{1,62}$' }) },
    strict,
  ),
  Type.Object({ kind: Type.Literal('launch'), app: text(256) }, strict),
  Type.Object(
    {
      kind: Type.Literal('scroll'),
      ...Reference,
      direction: values(['up', 'down', 'left', 'right']),
      amount: Type.Union([values(['line', 'page']), Type.Integer({ minimum: 1, maximum: 100 })]),
    },
    { additionalProperties: false },
  ),
]);
const internal = (
  method: 'GET' | 'POST',
  path: string,
  output: object,
  body?: object,
  status = 200,
): PoHttpContract => ({
  id: `computer.${path.slice(1).replaceAll('/', '.')}`,
  scope: 'session',
  basePath: 'computer-use',
  path,
  method,
  authentication: 'owner',
  description: `Computer use broker ${path}. Requires the host-issued ${path.startsWith('/agent/') ? 'agent' : 'hub'} bearer token.`,
  availability: 'Internal broker route; ordinary browser credentials are insufficient.',
  parameters: [
    {
      name: 'Authorization',
      in: 'header',
      required: true,
      schema: Type.String({ pattern: '^Bearer .+' }),
    },
  ],
  ...(body
    ? {
        body: { required: true, contentType: 'application/json', schema: body },
      }
    : {}),
  responses: jsonApiResponses(output, status),
});
const HTTP_ACCEPTED = 202;

export const apiContracts = defineApiContract({
  version: 1,
  dynamic: ['Desktop provider target extensions, observations and operation results are runtime-defined JSON.'],
  http: [
    ...(['host', 'workspace', 'session'] as const).flatMap((scope) =>
      (['GET', 'POST'] as const).map((method) => ({
        id: `computer.permissions.${method === 'GET' ? 'read' : 'request'}`,
        scope,
        basePath: 'desktop-permissions',
        path: '/',
        method,
        authentication: 'owner' as const,
        description:
          method === 'GET'
            ? 'Read the Mac-owned permission states. Requires an authorized local Desktop caller or trusted remote caller.'
            : 'Ask macOS for one named permission. Requires an authorized local Desktop caller or remote passkey step-up.',
        availability: 'Requires Po Desktop to be running this server; otherwise returns 404.',
        ...(method === 'POST'
          ? {
              body: {
                required: true,
                contentType: 'application/json',
                schema: Type.Object({ permission: Permission }),
              },
            }
          : {}),
        responses: {
          ...jsonApiResponses(DesktopPermissionStatesSchema),
          '502': {
            description: 'Desktop permission request failed.',
            schema: Type.Object({ error: S }),
          },
        },
      })),
    ),
    {
      id: 'computer.artifact',
      scope: 'session',
      basePath: 'computer-use',
      path: '/artifact',
      method: 'GET',
      authentication: 'owner',
      description: 'Read at most 1 MiB of a recording belonging to this session and approved caller.',
      parameters: [
        { name: 'artifactId', in: 'query', required: true, schema: S },
        {
          name: 'offset',
          in: 'query',
          required: true,
          schema: Type.Integer({ minimum: 0 }),
        },
      ],
      responses: {
        206: {
          description: 'Bounded recording bytes.',
          contentType: 'video/mp4',
          schema: Type.String({ format: 'binary' }),
        },
      },
    },
    internal('GET', '/agent/state', ComputerStateSchema),
    internal(
      'POST',
      '/hub/live-details',
      Json,
      Type.Object(
        {
          approvalId: text(256),
          connectionId: text(256),
          channel: Type.Union([Type.Literal('web'), Type.Literal('phone')]),
        },
        strict,
      ),
    ),
    internal('GET', '/hub/state', Type.Object({ ...ComputerStateSchema.properties, vision: O(Vision) })),
    internal('POST', '/hub/request-stop', ComputerStateSchema, undefined, HTTP_ACCEPTED),
    internal('POST', '/agent/observe', Json),
    internal('POST', '/agent/action', Json, ComputerActionSchema),
    internal('POST', '/agent/stop', ComputerStateSchema, undefined, HTTP_ACCEPTED),
    internal(
      'GET',
      '/hub/activation',
      Type.Union([
        Type.Null(),
        LiveActivationSchema,
        Type.Object(
          {
            requestId: S,
            access: O(Access),
            execution: O(Type.Literal('background')),
            target: Target,
            durationSeconds: O(N),
            createdAt: N,
            confirmationExpiresAt: N,
            caller: approvalCaller,
            confirmedAt: O(N),
            traceConsent: Type.Boolean(),
          },
          strict,
        ),
      ]),
    ),
    internal('GET', '/hub/authorization', Type.Union([Type.Null(), Type.Object({ grantId: S, expiresAt: O(N) })])),
    internal(
      'GET',
      '/hub/next',
      Type.Union([
        Type.Null(),
        Type.Object({
          id: S,
          operation: values(['observe', 'act', 'annotate']),
          executionFence: O(Json),
          payload: O(Json),
          grantId: S,
          sequence: O(N),
        }),
      ]),
    ),
    internal(
      'GET',
      '/hub/control-next',
      Type.Union([
        Type.Null(),
        Type.Object(
          {
            id: S,
            operation: values(['pause', 'resume', 'seal', 'resync_sequence', 'set_cursor_speed', 'lease_status']),
            grantId: S,
            payload: Json,
          },
          strict,
        ),
      ]),
    ),
    internal('POST', '/hub/control-complete', ComputerStateSchema, CompletionSchema),
    internal('POST', '/hub/cursor-speed', ComputerStateSchema, SpeedSchema),
    internal('POST', '/hub/resume', ComputerStateSchema, ResumeSchema),
    internal('POST', '/hub/complete', ComputerStateSchema, CompletionSchema),
    internal('POST', '/hub/request-live-activation', Type.Object({ approvalId: S }), LiveProposalSchema, HTTP_ACCEPTED),
    internal(
      'POST',
      '/hub/stop',
      ComputerStateSchema,
      Type.Object({
        revokedAttempt: O(text(128)),
        stoppedGrantId: O(text(128)),
        error: O(S),
        host: O(
          Type.Object({
            grantId: S,
            expiresAt: O(N),
            epoch: O(positiveInteger),
            target: O(Target),
            execution: O(Type.Literal('background')),
          }),
        ),
        artifact: O(Artifact),
      }),
    ),
  ],
  sockets: (['host', 'workspace'] as const).flatMap((scope) => [
    {
      id: 'computer.state',
      scope,
      service: 'po.hub',
      member: 'computer_use_state',
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Computer use channel payload.',
      input: Type.Object({
        state: ComputerStateSchema,
        targets: Type.Array(Target),
        liveDetails: O(Type.Object({ approvalId: S, details: Json }, strict)),
        busy: O(Type.Literal(true)),
        owner: O(Type.Literal(true)),
        liveEnabled: O(Type.Literal(true)),
        liveControl: O(Type.Literal(true)),
        vision: O(Vision),
      }),
    },
    {
      id: 'computer.command',
      scope,
      service: 'po.hub',
      member: 'computer_use_state',
      kind: 'channel',
      direction: 'client-to-server',
      description: 'Computer use browser channel command.',
      input: Type.Union([
        Type.Object({ action: values(['status', 'targets', 'stop']) }, strict),
        ResumeSchema,
        SpeedSchema,
        Type.Object({ action: Type.Literal('live_details'), approvalId: text(256) }, strict),
        Type.Object({ action: Type.Literal('request_live_activation'), proposal: LiveProposalSchema }, strict),
      ]),
    },
  ]),
});
