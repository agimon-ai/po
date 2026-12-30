import { generateKeyPairSync, sign, verify } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { createNativePushSender } from '../../src/services/nativePushSender';
import * as push from '../../src/services/nativePushSender/transport';
import type { NativePushRequest } from '../../src/services/nativePushSender/type';

const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const apns = { key: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), keyId: 'key', teamId: 'team' };
const fcm = {
  privateKey: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  clientEmail: 'sender@example.test',
  projectId: 'project',
};
const notification = {
  version: 1 as const,
  title: 'Title',
  subtitle: 'Subtitle',
  body: 'Body',
  level: 'info' as const,
};
const ios = { platform: 'ios' as const, token: 'secret-device', environment: 'development' as const };
const android = { platform: 'android' as const, token: 'secret-device' };
const ok = { status: 200, body: '{}' };
const hostCrypto = {
  signSync: (algorithm: 'sha256' | null, data: Uint8Array, key: string, dsaEncoding?: 'der' | 'ieee-p1363') =>
    sign(algorithm, data, { key, dsaEncoding }),
};
function createSender(options: Parameters<typeof createNativePushSender>[0]) {
  return createNativePushSender({ hostCrypto, ...options });
}
function decode(jwt: string, part: number) {
  return JSON.parse(Buffer.from(jwt.split('.')[part], 'base64url').toString());
}

const activity = { activityToken: 'secret-activity', environment: 'development' as const };
const update = {
  event: 'update' as const,
  timestamp: 1_700_000_000,
  contentState: { name: 'SessionActivity', props: { title: 'Working 😀', progress: 0.5, active: true } },
};

describe('native push sender', () => {
  it('preserves an exact message route in the iOS payload', async () => {
    const request = vi.fn(async (_input: NativePushRequest) => ok);
    const sender = createSender({ apns, request });
    const meta = { refKind: 'message' as const, refId: 'm', eventKey: 'attention:m' };
    await sender.send({ ...ios, hostRef: 'h' }, notification, 's', meta);
    expect(JSON.parse(request.mock.calls[0][0].body).body).toEqual({ hostRef: 'h', sessionId: 's', ...meta });
    sender.close();
  });

  it('does not allocate a default transport for custom requests', () => {
    const create = vi.spyOn(push, 'createPushTransport');
    try {
      createSender({ request: async () => ok }).close();
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  it.each(['development', 'production'] as const)('sends Live Activity updates and ends in %s', async (environment) => {
    const request = vi.fn(async (_input: NativePushRequest) => ok);
    const sender = createSender({ apns, request, timeoutMs: 1234 });
    await sender.sendLiveActivity({ ...activity, environment }, { ...update, staleDate: update.timestamp + 60 });
    const input = request.mock.calls[0][0];
    expect(input.url).toBe(
      `https://${environment === 'development' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com'}/3/device/secret-activity`,
    );
    expect(input.http2).toBe(true);
    expect(input.timeoutMs).toBe(1234);
    expect(input.headers).toEqual({
      authorization: expect.stringMatching(/^bearer /),
      'apns-topic': 'ai.po.app.push-type.liveactivity',
      'apns-push-type': 'liveactivity',
      'apns-priority': '10',
      'apns-expiration': '0',
      'content-type': 'application/json',
    });
    expect(JSON.parse(input.body)).toEqual({
      aps: {
        timestamp: update.timestamp,
        event: 'update',
        'content-state': { name: update.contentState.name, props: JSON.stringify(update.contentState.props) },
        'stale-date': update.timestamp + 60,
      },
    });
    await sender.sendLiveActivity(activity, { ...update, event: 'end', dismissalDate: 0 });
    expect(JSON.parse(request.mock.calls[1][0].body)).toEqual({
      aps: {
        timestamp: update.timestamp,
        event: 'end',
        'content-state': { name: update.contentState.name, props: JSON.stringify(update.contentState.props) },
        'dismissal-date': 0,
      },
    });
    await sender.send(ios, notification);
    expect(request.mock.calls[2][0].headers.authorization).toBe(input.headers.authorization);
    expect(JSON.parse(request.mock.calls[2][0].body)).toEqual({
      aps: { alert: { title: 'Title', subtitle: 'Subtitle', body: 'Body' }, sound: 'default' },
      data: {},
      body: {},
    });
    expect(request.mock.calls[2][0].headers['apns-topic']).toBe('ai.po.app');
    expect(request.mock.calls[2][0].headers['apns-push-type']).toBe('alert');
    sender.close();
    await sender.sendLiveActivity(activity, update);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    [410, 'Unregistered', true],
    [400, 'BadDeviceToken', true],
    [400, 'DeviceTokenNotForTopic', false],
    [403, 'BadDeviceToken', false],
    [500, 'Unregistered', false],
    [403, 'secret-activity private credential', false],
  ])('classifies Live Activity %s %s without mutating tokens or credentials', async (status, reason, invalid) => {
    const diagnostic = vi.fn();
    const request = vi.fn(async () => ({ status, body: JSON.stringify({ reason }) }));
    const sender = createSender({ apns: Object.freeze({ ...apns }), request, diagnostic });
    expect(await sender.sendLiveActivity(Object.freeze({ ...activity }), update)).toEqual({ invalid });
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
      provider: 'apns',
      outcome: invalid ? 'invalid' : 'failed',
      status,
      ...(reason.startsWith('secret') ? {} : { reason }),
    });
    expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/secret|credential|Working/);
    await sender.sendLiveActivity(activity, update);
    expect(request).toHaveBeenCalledTimes(2);
    sender.close();
  });

  it('bounds the whole escaped Live Activity UTF-8 envelope without truncation', async () => {
    const request = vi.fn(async (_input: NativePushRequest) => ok);
    const diagnostic = vi.fn();
    const sender = createSender({ apns, request, diagnostic });
    const state = { ...update, contentState: { name: 'SessionActivity', props: { text: '😀\n"' } } };
    await sender.sendLiveActivity(activity, state);
    const overhead = Buffer.byteLength(request.mock.calls[0][0].body);
    state.contentState.props.text += 'x'.repeat(4096 - overhead);
    await sender.sendLiveActivity(activity, state);
    const body = request.mock.calls[1][0].body;
    expect(Buffer.byteLength(body)).toBe(4096);
    expect(JSON.parse(JSON.parse(body).aps['content-state'].props)).toEqual(state.contentState.props);
    state.contentState.props.text += 'x';
    expect(await sender.sendLiveActivity(activity, state)).toEqual({ invalid: false });
    expect(request).toHaveBeenCalledTimes(2);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({ provider: 'apns', outcome: 'failed' });
    sender.close();
  });

  it('redacts Live Activity request, signing and missing-configuration failures', async () => {
    const diagnostic = vi.fn();
    const request = vi.fn(async () => {
      throw new Error('secret-activity private credential');
    });
    const sender = createSender({ apns, request, diagnostic });
    expect(await sender.sendLiveActivity(activity, update)).toEqual({ invalid: false });
    sender.close();
    const missing = createSender({ request, diagnostic });
    expect(await missing.sendLiveActivity(activity, update)).toEqual({ invalid: false });
    missing.close();
    const bad = createSender({ apns: { ...apns, key: 'invalid' }, request, diagnostic });
    expect(await bad.sendLiveActivity(activity, update)).toEqual({ invalid: false });
    bad.close();
    expect(request).toHaveBeenCalledTimes(1);
    expect(diagnostic.mock.calls.map(([event]) => event)).toEqual([
      { provider: 'apns', outcome: 'failed' },
      { provider: 'apns', outcome: 'unavailable' },
      { provider: 'apns', outcome: 'failed' },
    ]);
  });

  it.each([-1, NaN, Infinity, 1.5])('rejects invalid Live Activity Unix time %s', async (timestamp) => {
    const request = vi.fn(async () => ok);
    const sender = createSender({ apns, request });
    await sender.sendLiveActivity(activity, { ...update, timestamp });
    await sender.sendLiveActivity(activity, { ...update, staleDate: timestamp });
    await sender.sendLiveActivity(activity, { ...update, event: 'end', dismissalDate: timestamp });
    expect(request).not.toHaveBeenCalled();
    sender.close();
  });
  it.each([ios, android])('attributes $platform payloads to their registration and session', async (registration) => {
    const request = vi.fn(async (input: NativePushRequest) =>
      input.url.includes('oauth2') ? { status: 200, body: '{"access_token":"access","expires_in":3600}' } : ok,
    );
    const sender = createSender({ apns, fcm, request });
    await sender.send({ ...registration, hostRef: 'host-b' }, notification, 'session-b');
    const body = JSON.parse(request.mock.calls.at(-1)![0].body);
    expect((registration.platform === 'ios' ? body : body.message).data).toEqual({
      hostRef: 'host-b',
      sessionId: 'session-b',
    });
    if (registration.platform === 'ios') expect(body.body).toEqual(body.data); // Expo's iOS serializer reads userInfo.body.
    sender.close();
  });

  it('sends APNs HTTP/2 alerts to fixed hosts with verifiable ES256 and cached, refreshed JWTs', async () => {
    let time = 1_700_000_000_000;
    const request = vi.fn(async (_input: NativePushRequest) => ok);
    const sender = createSender({ apns, request, now: () => time });
    await sender.send(ios, notification);
    const input = request.mock.calls[0][0];
    expect(input.url).toBe('https://api.sandbox.push.apple.com/3/device/secret-device');
    expect(input.http2).toBe(true);
    expect(input.headers).toMatchObject({
      'apns-topic': 'ai.po.app',
      'apns-expiration': '0',
      'apns-push-type': 'alert',
    });
    expect(JSON.parse(input.body).aps.alert).toEqual({ title: 'Title', subtitle: 'Subtitle', body: 'Body' });
    const jwt = input.headers.authorization.slice(7);
    expect(decode(jwt, 0)).toEqual({ alg: 'ES256', kid: 'key' });
    expect(decode(jwt, 1)).toEqual({ iss: 'team', iat: time / 1000 });
    expect(
      verify(
        'sha256',
        Buffer.from(jwt.split('.').slice(0, 2).join('.')),
        { key: ec.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(jwt.split('.')[2], 'base64url'),
      ),
    ).toBe(true);
    await sender.send({ ...ios, environment: 'production' }, notification);
    expect(request.mock.calls[1][0].url).toContain('https://api.push.apple.com/');
    expect(request.mock.calls[1][0].headers['apns-topic']).toBe('ai.po.app');
    expect(request.mock.calls[1][0].headers.authorization).toBe(input.headers.authorization);
    time += 50 * 60_000;
    await sender.send(ios, notification);
    expect(request.mock.calls[2][0].headers.authorization).not.toBe(input.headers.authorization);
    sender.close();
    await sender.send(ios, notification);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('exchanges RS256 service assertions once, sends OS notifications, and refreshes before OAuth expiry', async () => {
    let time = 1_700_000_000_000;
    const request = vi.fn(async (input: NativePushRequest) =>
      input.url.includes('oauth2')
        ? { status: 200, body: JSON.stringify({ access_token: 'access', expires_in: 3600 }) }
        : ok,
    );
    const sender = createSender({ fcm, request, now: () => time });
    await Promise.all([sender.send(android, notification), sender.send(android, notification)]);
    expect(request.mock.calls.filter(([input]) => input.url.includes('oauth2'))).toHaveLength(1);
    const oauth = request.mock.calls[0][0];
    const jwt = new URLSearchParams(oauth.body).get('assertion')!;
    expect(decode(jwt, 0).alg).toBe('RS256');
    expect(decode(jwt, 1)).toMatchObject({
      iss: fcm.clientEmail,
      aud: 'https://oauth2.googleapis.com/token',
      exp: time / 1000 + 3600,
    });
    expect(
      verify(
        'sha256',
        Buffer.from(jwt.split('.').slice(0, 2).join('.')),
        rsa.publicKey,
        Buffer.from(jwt.split('.')[2], 'base64url'),
      ),
    ).toBe(true);
    const input = request.mock.calls[1][0];
    expect(input.url).toBe('https://fcm.googleapis.com/v1/projects/project/messages:send');
    expect(input.headers.authorization).toBe('Bearer access');
    expect(JSON.parse(input.body).message).toEqual({
      token: android.token,
      data: {},
      notification: { title: 'Title', body: 'Subtitle\nBody' },
      android: { ttl: '0s', priority: 'HIGH', notification: { channel_id: 'po-notifications' } },
    });
    time += 3540_000;
    await sender.send(android, notification);
    expect(request.mock.calls.filter(([entry]) => entry.url.includes('oauth2'))).toHaveLength(2);
    sender.close();
  });

  it.each([ios, android])(
    'bounds UTF8 payload with escaped text and preserves Unicode for $platform',
    async (registration) => {
      const request = vi.fn(async (input: NativePushRequest) =>
        input.url.includes('oauth2') ? { status: 200, body: '{"access_token":"access","expires_in":3600}' } : ok,
      );
      const sender = createSender({ apns, fcm, request });
      await sender.send(registration, {
        ...notification,
        title: '😀'.repeat(128),
        subtitle: '😀'.repeat(256),
        body: '😀\n"'.repeat(4096),
      });
      const input = request.mock.calls.at(-1)![0];
      expect(Buffer.byteLength(input.body)).toBeLessThanOrEqual(4096);
      expect(input.body).not.toMatch(/\\ud[89ab][0-9a-f]{2}|\\ud[cdef][0-9a-f]{2}/i);
      expect(input.body).toContain('😀');
      sender.close();
    },
  );

  it.each([
    [410, 'Unregistered', true],
    [400, 'BadDeviceToken', true],
    [403, 'BadDeviceToken', false],
    [400, 'BadTopic', false],
    [500, 'Unregistered', false],
    [403, 'ExpiredProviderToken', false],
    [403, 'InvalidProviderToken', false],
  ])('classifies APNs %s %s conservatively', async (status, reason, invalid) => {
    const request = vi.fn(async () => ({ status, body: JSON.stringify({ reason }) }));
    const diagnostic = vi.fn();
    const sender = createSender({ apns, request, diagnostic });
    expect(await sender.send(ios, notification)).toEqual({ invalid });
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
      provider: 'apns',
      outcome: invalid ? 'invalid' : 'failed',
      status,
      reason,
    });
    const serialized = JSON.stringify(diagnostic.mock.calls);
    for (const secret of [ios.token, notification.title, notification.subtitle, notification.body, apns.key])
      expect(serialized).not.toContain(secret);
    expect(request).toHaveBeenCalledTimes(1);
    sender.close();
  });

  it.each([
    [404, 'UNREGISTERED', true],
    [400, 'INVALID_ARGUMENT', false],
    [403, 'UNREGISTERED', false],
    [503, 'UNAVAILABLE', false],
  ])('classifies FCM %s %s conservatively', async (status, errorCode, invalid) => {
    const request = vi.fn(async (input: NativePushRequest) =>
      input.url.includes('oauth2')
        ? { status: 200, body: '{"access_token":"access","expires_in":3600}' }
        : {
            status,
            body: JSON.stringify({
              error: { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }] },
            }),
          },
    );
    const diagnostic = vi.fn();
    const sender = createSender({ fcm, request, diagnostic });
    expect(await sender.send(android, notification)).toEqual({ invalid });
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
      provider: 'fcm',
      outcome: invalid ? 'invalid' : 'failed',
      status,
    });
    expect(request).toHaveBeenCalledTimes(2);
    sender.close();
  });

  it.each(['secret-device Body private key', 123, null, { reason: 'BadDeviceToken' }])(
    'omits untrusted APNs reason %j',
    async (reason) => {
      const diagnostic = vi.fn();
      const sender = createSender({
        apns,
        diagnostic,
        request: async () => ({ status: 403, body: JSON.stringify({ reason }) }),
      });
      expect(await sender.send(ios, notification)).toEqual({ invalid: false });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith({ provider: 'apns', outcome: 'failed', status: 403 });
      sender.close();
    },
  );

  it.each([
    { status: 401, body: '{"error":"invalid_grant"}' },
    { status: 200, body: 'not JSON' },
    { status: 200, body: '{"access_token":"access","expires_in":-1}' },
  ])('never sends or invalidates when OAuth fails: $status $body', async (response) => {
    const request = vi.fn(async () => response);
    const sender = createSender({ fcm, request });
    expect(await sender.send(android, notification)).toEqual({ invalid: false });
    expect(request).toHaveBeenCalledTimes(1);
    sender.close();
  });

  it('never invalidates on unexpected APNs response or an FCM status without typed UNREGISTERED detail', async () => {
    const request = vi.fn(async (input: NativePushRequest) =>
      input.url.includes('oauth2')
        ? { status: 200, body: '{"access_token":"access","expires_in":3600}' }
        : { status: 404, body: '{"error":{"status":"UNREGISTERED"}}' },
    );
    const sender = createSender({ apns, fcm, request });
    expect(await sender.send(ios, notification)).toEqual({ invalid: false });
    expect(await sender.send(android, notification)).toEqual({ invalid: false });
    sender.close();
  });

  it('redacts network and credential failures and missing configuration without invalidation or retry', async () => {
    const diagnostic = vi.fn();
    const request = vi.fn(async () => {
      throw new Error('secret-device private credential');
    });
    const sender = createSender({ apns, request, diagnostic });
    expect(await sender.send(ios, notification)).toEqual({ invalid: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await sender.send(android, notification)).toEqual({ invalid: false });
    expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/secret|credential/);
    sender.close();
    const bad = createSender({ apns: { ...apns, key: 'invalid key' }, request });
    expect(await bad.send(ios, notification)).toEqual({ invalid: false });
    bad.close();
  });

  it('wires production hostCrypto and hostNetwork HTTP/2 transport for APNs and closes the session', async () => {
    const close = vi.fn(async () => {});
    const requestSpy = vi.fn(async (request: Request) => {
      expect(request.url).toBe('https://api.sandbox.push.apple.com/3/device/secret-device');
      expect(request.method).toBe('POST');
      expect(request.headers.get('apns-topic')).toBe('ai.po.app');
      expect(request.headers.get('apns-push-type')).toBe('alert');
      const auth = request.headers.get('authorization') ?? '';
      expect(auth).toMatch(/^bearer /);
      const jwt = auth.slice('bearer '.length);
      const [header, claims, signature] = jwt.split('.');
      expect(
        verify(
          'sha256',
          Buffer.from(`${header}.${claims}`),
          { key: ec.publicKey, dsaEncoding: 'ieee-p1363' },
          Buffer.from(signature, 'base64url'),
        ),
      ).toBe(true);
      return new Response('{}', { status: 200 });
    });
    const connectHttp2 = vi.fn(async (_origin: string, _signal: AbortSignal) => ({ request: requestSpy, close }));
    const diagnostic = vi.fn();
    const sender = createNativePushSender({ apns, hostCrypto, hostNetwork: { connectHttp2 }, diagnostic });
    expect(await sender.send(ios, notification)).toEqual({ invalid: false });
    expect(connectHttp2).toHaveBeenCalledWith('https://api.sandbox.push.apple.com', expect.any(AbortSignal));
    expect(requestSpy).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(diagnostic).not.toHaveBeenCalled();
    sender.close();
  });

  it('fails closed with redacted diagnostics when hostCrypto or hostNetwork is missing', async () => {
    const diagnostic = vi.fn();
    const noCrypto = createNativePushSender({
      apns,
      hostNetwork: {
        connectHttp2: async () => ({ request: async () => new Response('{}', { status: 200 }), close: async () => {} }),
      },
      diagnostic,
    });
    expect(await noCrypto.send(ios, notification)).toEqual({ invalid: false });
    noCrypto.close();

    const noNetwork = createNativePushSender({ apns, hostCrypto, diagnostic });
    expect(await noNetwork.send(ios, notification)).toEqual({ invalid: false });
    noNetwork.close();

    expect(diagnostic.mock.calls.map(([event]) => event)).toEqual([
      { provider: 'apns', outcome: 'failed' },
      { provider: 'apns', outcome: 'failed' },
    ]);
  });
});
