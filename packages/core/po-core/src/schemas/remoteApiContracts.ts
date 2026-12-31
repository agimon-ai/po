import { RecordFromPattern, StringKey, Type, type TSchema } from 'typebox';

import type { PoHttpContract } from './apiContracts';
import { ApiErrorSchema, ApiOkSchema, jsonApiResponses } from './httpApiContracts';

const Text = Type.String();
const NumberValue = Type.Number();
const Optional = Type.Optional;
const Flag = Type.Boolean();
const JsonObject = RecordFromPattern(
  StringKey,
  Type.Unknown({
    description: 'WebAuthn ceremony fields supplied and verified by the installed WebAuthn implementation.',
  }),
);
const Tunnel = Type.Union([
  Type.Object({ kind: Type.Literal('quick') }),
  Type.Object({
    kind: Type.Literal('named'),
    hostname: Text,
    name: Optional(Text),
    tokenFile: Optional(Text),
    configFile: Optional(Text),
  }),
  Type.Object({ kind: Type.Literal('tailscale'), hostname: Text, publish: Optional(Type.Literal(true)) }),
  Type.Object({ kind: Type.Literal('tailcat') }),
]);
const Settings = Type.Object({
  autoCloseEnabled: Flag,
  autoCloseMinutes: NumberValue,
  sessionExpiryEnabled: Flag,
  idleMinutes: NumberValue,
  absoluteHours: NumberValue,
  tunnel: Tunnel,
});
const SettingsPatch = Type.Object({
  autoCloseEnabled: Optional(Flag),
  autoCloseMinutes: Optional(NumberValue),
  sessionExpiryEnabled: Optional(Flag),
  idleMinutes: Optional(NumberValue),
  absoluteHours: Optional(NumberValue),
  tunnel: Optional(Tunnel),
});
const State = Type.Object({
  status: Type.Union([Type.Literal('off'), Type.Literal('starting'), Type.Literal('on'), Type.Literal('failed')]),
  publicUrl: Optional(Text),
  startedAt: Optional(Text),
  closesAt: Optional(Text),
  error: Optional(Text),
  closedAtLimit: Optional(Text),
  devices: Type.Array(
    Type.Object({ id: Text, label: Text, userAgent: Text, createdAt: Text, lastSeenAt: Text, self: Flag }),
  ),
  pending: Type.Array(Type.Object({ id: Text, userAgent: Text, edgeIp: Text, createdAt: Text, expiresAt: Text })),
  trustedDevices: Type.Array(
    Type.Object({
      id: Text,
      label: Text,
      platform: Type.Union([Type.Literal('ios'), Type.Literal('android')]),
      createdAt: Text,
      lastSeenAt: Text,
      self: Flag,
    }),
  ),
  settings: Settings,
});
const StateResponse = Type.Object({ state: State });
const Trust = Type.Object({ publicKey: Text, fingerprint: Text, revision: NumberValue });
const Begun = Type.Object({ ceremonyId: Text, options: JsonObject });
const DeviceKeyBegun = Type.Object({ ceremonyId: Text, challenge: Text, kind: Type.Literal('device-key') });
const ChannelKeys = Type.Object({ session: Text, protocol: Text, http: Text });
const Finish = Type.Object({ ceremonyId: Text, response: JsonObject });
export const SealedEnvelopeSchema = Type.Object({ v: Type.Literal(1), n: Text, c: Text });
export const SealedHttpRequestSchema = Type.Object({
  v: Type.Literal(1),
  method: Text,
  target: Text,
  headers: Type.Array(Type.Tuple([Text, Text])),
  body: Optional(Text),
});
export const SealedHttpResponseSchema = Type.Object({
  v: Type.Literal(1),
  status: NumberValue,
  headers: Type.Array(Type.Tuple([Text, Text])),
  body: Text,
});
const route = (
  id: string,
  path: string,
  method: PoHttpContract['method'],
  result: TSchema,
  input?: TSchema,
  extra: Partial<PoHttpContract> = {},
): PoHttpContract => ({
  id: `remote.${id}`,
  path: `/api/remote${path}`,
  method,
  scope: 'host',
  authentication: 'owner',
  description: `Remote Control ${id}.`,
  availability:
    'Global host provides Remote Control. Tunnel routes additionally enforce device, origin and step-up policy.',
  responses: { ...jsonApiResponses(result), '429': { description: 'Rate limit exceeded', schema: ApiErrorSchema } },
  ...(input ? { body: { contentType: 'application/json', required: true, schema: input } } : {}),
  ...extra,
});
const RelayPermissions = Type.Object({ view: Flag, send: Flag, start: Flag, reviewApprovals: Flag });
const RelaySelection = Type.Object({
  ...RelayPermissions.properties,
  workspaces: Type.Array(Type.Object({ workspaceId: Text, sessionIds: Type.Array(Text) })),
});
const RelayReview = Type.Object({
  link: Optional(Text),
  grantEpoch: Text,
  enabled: Flag,
  scope: Optional(RelaySelection),
  reviewRequired: Flag,
  review: Optional(
    Type.Object({
      account: Text,
      team: Text,
      computer: Text,
      workspaces: Type.Array(
        Type.Object({
          workspaceId: Text,
          name: Text,
          sessions: Type.Array(Type.Object({ sessionId: Text, title: Text })),
        }),
      ),
    }),
  ),
  devices: Type.Array(Type.Object({ deviceAdmissionId: Text })),
});
const RelayUpdate = Type.Union([
  Type.Object({ action: Type.Literal('confirm'), link: Text, grantEpoch: Text, scope: RelaySelection }),
  Type.Object({ action: Type.Literal('stop') }),
  Type.Object({ action: Type.Literal('disconnect'), deviceAdmissionId: Text }),
]);
const direct: PoHttpContract[] = [
  route('relay.review', '/relay/grant', 'GET', RelayReview, undefined, {
    availability: 'Local host only, with CSRF protection.',
  }),
  route('relay.update', '/relay/grant', 'POST', RelayReview, RelayUpdate, {
    availability: 'Local host only, with CSRF protection.',
  }),
  route('state', '', 'GET', StateResponse),
  route('enable', '/enable', 'POST', StateResponse),
  route('disable', '/disable', 'POST', StateResponse, undefined, {
    responses: {
      ...jsonApiResponses(StateResponse),
      '202': { description: 'Tunnel closing', schema: Type.Object({ status: Type.Literal('closing') }) },
    },
  }),
  route(
    'codes',
    '/codes',
    'POST',
    Type.Object({ ...Trust.properties, code: Text, manualCode: Text, pairUrl: Text, expiresAt: Text }),
    undefined,
    {
      responses: jsonApiResponses(
        Type.Object({ ...Trust.properties, code: Text, manualCode: Text, pairUrl: Text, expiresAt: Text }),
        201,
      ),
    },
  ),
  route('approve', '/pairing/{id}/approve', 'POST', StateResponse),
  route('deny', '/pairing/{id}/deny', 'POST', StateResponse),
  route('revoke', '/devices/{id}', 'DELETE', StateResponse),
  route('settings', '/settings', 'PUT', Type.Object({ settings: Settings }), SettingsPatch),
  route(
    'passkeys',
    '/passkeys',
    'GET',
    Type.Object({
      support: Type.Union([
        Type.Object({ supported: Type.Literal(true), rpId: Text }),
        Type.Object({ supported: Type.Literal(false), reason: Text }),
      ]),
      credentials: Type.Array(Type.Object({ id: Text, label: Text, createdAt: Text, lastUsedAt: Text })),
    }),
  ),
  route('passkeys.remove', '/passkeys/{id}', 'DELETE', ApiOkSchema),
  route('register.begin', '/passkeys/register/begin', 'POST', Begun, undefined, { authentication: 'device' }),
  route('register.finish', '/passkeys/register/finish', 'POST', Type.Object({ id: Text }), Finish, {
    authentication: 'device',
  }),
  route('authenticate.begin', '/passkeys/authenticate/begin', 'POST', Begun, undefined, { authentication: 'none' }),
  route(
    'authenticate.finish',
    '/passkeys/authenticate/finish',
    'POST',
    Type.Object({ ok: Type.Literal(true), hostPublicKey: Text }),
    Finish,
    { authentication: 'none' },
  ),
  route('challenge', '/challenge', 'POST', Type.Union([Begun, DeviceKeyBegun]), Type.Object({ action: Text }), {
    authentication: 'device',
  }),
  route(
    'trusted-devices.register',
    '/trusted-devices',
    'POST',
    Type.Object({ trustedDeviceId: Text }),
    Type.Object({
      identityPublicKey: Text,
      stepUpPublicKey: Text,
      label: Text,
      platform: Type.Union([Type.Literal('ios'), Type.Literal('android')]),
      identityProof: Text,
      stepUpProof: Text,
      tailcatNodeKey: Optional(Type.String({ pattern: '^nodekey:[0-9a-f]{64}$' })),
    }),
    {
      authentication: 'device',
      description: 'Registers a native device from a sealed, QR-approved pairing session.',
      responses: jsonApiResponses(Type.Object({ trustedDeviceId: Text }), 201),
    },
  ),
  route('trusted-devices.revoke', '/trusted-devices/{id}', 'DELETE', StateResponse, undefined, {
    description: 'Revokes a trusted native device. Local callers, or sealed callers with verified step-up.',
  }),
  route(
    'device-auth.challenge',
    '/device-auth/challenge',
    'POST',
    Type.Object({ challengeId: Text, challenge: Text, hostPublicKey: Text, attestation: Text }),
    Type.Object({ trustedDeviceId: Text, nonce: Text }),
    { authentication: 'none' },
  ),
  route(
    'device-auth.authenticate',
    '/device-auth/authenticate',
    'POST',
    Type.Object({ ok: Type.Literal(true) }),
    Type.Object({ challengeId: Text, trustedDeviceId: Text, signature: Text, channels: ChannelKeys }),
    { authentication: 'none' },
  ),
  route(
    'channel',
    '/channel',
    'POST',
    ApiOkSchema,
    Type.Object({
      clientPublicKey: Text,
      scope: Type.Union([Type.Literal('session'), Type.Literal('protocol'), Type.Literal('http')]),
    }),
    { authentication: 'device' },
  ),
  route('request', '/request', 'POST', SealedEnvelopeSchema, SealedEnvelopeSchema, {
    authentication: 'device',
    description:
      'Sealed HTTP gateway. Decrypted requests/responses use the SealedHttpRequest and SealedHttpResponse envelopes.',
  }),
  route(
    'pair',
    '/pair',
    'POST',
    Type.Object({ requestId: Text, status: Type.Literal('pending') }),
    Type.Object({ code: Type.String({ minLength: 1 }) }),
    {
      authentication: 'none',
      responses: {
        ...jsonApiResponses(Type.Object({ requestId: Text, status: Type.Literal('pending') }), 202),
        '410': { description: 'Pairing code is no longer valid', schema: ApiErrorSchema },
      },
    },
  ),
  route(
    'pair.status',
    '/pair/status',
    'GET',
    Type.Object({
      status: Type.Union([
        Type.Literal('pending'),
        Type.Literal('approved'),
        Type.Literal('denied'),
        Type.Literal('expired'),
        Type.Literal('consumed'),
      ]),
      bundleTrust: Optional(Trust),
      hostPublicKey: Optional(Text),
    }),
    undefined,
    { authentication: 'none', parameters: [{ name: 'request', in: 'query', required: true, schema: Text }] },
  ),
];
export const remoteHttpContracts: PoHttpContract[] = [
  route('relay.permissions', '/permissions', 'GET', RelayPermissions, undefined, {
    path: '/api/relay/permissions',
    authentication: 'device',
    availability: 'Active scoped account relay only.',
  }),
  route('frontend', '/frontend', 'POST', ApiOkSchema, Type.Object({ origin: Text }), {
    authentication: 'owner',
    availability: 'Internal loopback frontend registration; blocked by the browser proxy.',
    parameters: [{ name: 'x-po-web-registration', in: 'header', required: true, schema: Text }],
  }),
  ...direct,
  ...direct.map((operation) => ({
    ...operation,
    id: `${operation.id}.plugin`,
    basePath: 'remote',
    path: operation.path.slice('/api/remote'.length) || '/',
    authentication: 'owner' as const,
    availability: 'Global Remote Control plugin mount, reached through the authenticated headless listener.',
  })),
  {
    id: 'remote.pair.page',
    scope: 'host',
    path: '/pair',
    method: 'GET',
    authentication: 'none',
    availability: 'Remote listener only',
    description: 'Pairing and passkey bootstrap page.',
    responses: { '200': { description: 'Pairing page', contentType: 'text/html', schema: Text } },
  },
];
const Asset = Type.Object({
  path: Text,
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  byteLength: Type.Integer({ minimum: 0 }),
  contentType: Text,
});
const Signed = Type.Object({
  manifest: Type.Object({
    version: Type.Literal(2),
    revision: Type.Integer({ minimum: 1 }),
    builtAt: NumberValue,
    assets: Type.Array(Asset),
  }),
  signature: Text,
  publicKey: Text,
});
export const bundleHttpContracts: PoHttpContract[] = [
  ...['/bundle-manifest.json', '/api/web-plugins/{id}/{revision}/manifest'].flatMap((path) =>
    (['GET', 'HEAD'] as const).map((method): PoHttpContract => ({
      id: `bundle.${path}.${method}`,
      scope: 'host',
      path,
      method,
      authentication: 'owner',
      availability: 'Host publishes a web bundle',
      description: 'Read an immutable signed browser bundle manifest.',
      responses:
        method === 'HEAD'
          ? { '200': { description: 'Manifest response headers' }, '404': { description: 'Bundle not published' } }
          : jsonApiResponses(Signed),
    })),
  ),
  ...['/bundle-assets/{revision}/{assetPath}', '/api/web-plugins/{id}/{revision}/assets/{assetPath}'].flatMap((path) =>
    (['GET', 'HEAD'] as const).map((method): PoHttpContract => ({
      id: `asset.${path}.${method}`,
      scope: 'host',
      path,
      method,
      authentication: 'owner',
      availability: 'Host publishes a web bundle',
      description: 'Read an asset from the signed manifest. assetPath may contain multiple path segments.',
      responses: {
        '200': {
          description: 'Manifest-listed asset, original MIME type',
          ...(method === 'GET' ? { contentType: '*/*', schema: Type.String({ contentEncoding: 'binary' }) } : {}),
        },
        '404': { description: 'Asset not published' },
      },
    })),
  ),
];
