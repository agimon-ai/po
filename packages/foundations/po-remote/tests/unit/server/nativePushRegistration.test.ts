import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { createClientHandshake as rawCreateClientHandshake } from '@agimon-ai/po-web-security/node';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEVICE_AUTH_TAG,
  DEVICE_REGISTER_TAG,
  NATIVE_PUSH_ROUTE,
  LIVE_ACTIVITY_ROUTE,
  LIVE_ACTIVITY_MAX_LIFETIME_MS,
  ownDeviceRemoteRoute,
} from '../../../src/exports/remoteContract';
import { deviceAuthFields, deviceRegisterFields } from '../../../src/services/deviceTrust';
import {
  parseLiveActivityRegistration,
  parseNativePushRegistration,
} from '../../../src/services/nativePushRegistration';
import { createRemoteAccess } from '../../../src/services/remoteAccess';
import { createRemoteAccessStoreAsync } from '../../../src/services/remoteAccessStore';
import { registerRemoteRoutes } from '../../../src/services/remoteRoutes';
import { hostCrypto } from '../hostCrypto';

const hostPath = createNodePlatform().path;
const createClientHandshake = () => rawCreateClientHandshake(NodeWebSecurityCryptoLive);

const registration = { platform: 'ios', token: 'ab'.repeat(32), environment: 'development' } as const;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function key() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}
function signature(privateKey: ReturnType<typeof key>['privateKey'], tag: string, fields: readonly string[]) {
  return sign('sha256', attestationBytes(tag, fields), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url',
  );
}
async function fixture(activityAccess?: (id: string, sessionId: string) => boolean) {
  let at = Date.now();
  const onEnrolled = vi.fn();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-push-'));
  const store = await createRemoteAccessStoreAsync(
    new NodeExecutionEnv({ cwd: stateDir }),
    { path: hostPath, stateDir: stateDir },
    BACKGROUND_CONTEXT,
  );
  const remote = createRemoteAccess({
    hostCrypto,
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    store,
    liveActivityReaches: activityAccess,
    now: () => at,
    launchTunnel: async () => ({ ok: true, publicOrigin: 'https://access.example.com', stop: async () => {} }),
    bindListener: async () => ({ port: 12345, close: async () => {} }),
    bundleTrust: () => ({ publicKey: 'bundle', revision: 1 }),
    attestHost: () => 'attestation',
  });
  cleanups.push(async () => {
    await remote.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  await remote.enable();
  const minted = remote.mintPairing()!;
  const claimed = remote.claim({ code: minted.code, userAgent: 'Phone', edgeIp: undefined, sourceAddress: undefined });
  if (!claimed.ok) throw new Error('claim failed');
  remote.approve(claimed.requestId);
  const session = remote.redeem(claimed.requestId)!;
  const identity = key();
  const stepUp = key();
  const fields = deviceRegisterFields({
    origin: remote.publicOrigin()!,
    hostPublicKey: remote.channelPublicKey()!,
    sessionDeviceId: session.record.id,
    identityPublicKey: identity.spki,
    stepUpPublicKey: stepUp.spki,
    platform: 'ios',
  });
  const body = {
    platform: 'ios',
    label: 'Phone',
    identityPublicKey: identity.spki,
    stepUpPublicKey: stepUp.spki,
    identityProof: signature(identity.privateKey, DEVICE_REGISTER_TAG, fields),
    stepUpProof: signature(stepUp.privateKey, DEVICE_REGISTER_TAG, fields),
  };
  const enrol = () => remote.registerTrustedDevice(session.record.id, body);
  const app = new Hono();
  registerRemoteRoutes(app, { remote, onLiveActivityEnrolled: onEnrolled, listenerOf: () => 'local' });
  const request = (method: string, body?: unknown, sealedDeviceId?: string, route = NATIVE_PUSH_ROUTE) =>
    app.request(
      route,
      {
        method,
        headers: { 'content-type': 'application/json', cookie: `__Host-po_device=${session.token}` },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      },
      { sealedDeviceId },
    );
  return {
    remote,
    store,
    stateDir,
    session,
    enrol,
    request,
    identity,
    onEnrolled,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

describe('trusted native push', () => {
  it('persists safe optional host attribution and includes it in conditional clearing', async () => {
    const f = await fixture();
    const enrolled = await f.enrol();
    if (!enrolled.ok) throw new Error('enrol failed');
    const attributed = { ...registration, hostRef: 'host_A-123' };
    expect((await f.request('POST', attributed, f.session.record.id)).status).toBe(200);
    expect(
      (
        await createRemoteAccessStoreAsync(
          new NodeExecutionEnv({ cwd: f.stateDir }),
          { path: hostPath, stateDir: f.stateDir },
          BACKGROUND_CONTEXT,
        )
      ).trustedDevices()[0]?.nativePush,
    ).toEqual(attributed);
    expect(await f.remote.clearNativePushRegistration(enrolled.trustedDeviceId, registration)).toBe(false);
    expect(
      await f.remote.clearNativePushRegistration(enrolled.trustedDeviceId, { ...attributed, hostRef: 'host-b' }),
    ).toBe(false);
    expect(await f.remote.clearNativePushRegistration(enrolled.trustedDeviceId, attributed)).toBe(true);
    for (const hostRef of ['', '../host', 'https://host', 'a b', 'a\n', 'x'.repeat(129), null, 1]) {
      expect(parseNativePushRegistration({ ...registration, hostRef })).toBeUndefined();
    }
    expect(parseNativePushRegistration({ platform: 'android', token: 'fcm', hostRef: 'b' })).toEqual({
      platform: 'android',
      token: 'fcm',
      hostRef: 'b',
    });
  });

  it('requires sealed device-key trust, derives self, and never puts tokens in views', async () => {
    const f = await fixture();
    for (const method of ['POST', 'DELETE']) expect((await f.request(method, registration)).status).toBe(403);
    expect((await f.request('POST', registration, f.session.record.id)).status).toBe(403);
    const passkey = f.remote.sessionForPasskey('Browser');
    expect((await f.request('POST', registration, passkey.record.id)).status).toBe(403);
    const enrolled = await f.enrol();
    if (!enrolled.ok) throw new Error('enrol failed');
    expect((await f.request('POST', { ...registration, notificationId: 'victim' }, f.session.record.id)).status).toBe(
      400,
    );
    const response = await f.request('POST', registration, f.session.record.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ notificationId: enrolled.trustedDeviceId });
    expect(f.remote.listNativePushRegistrations()).toEqual([
      { notificationId: enrolled.trustedDeviceId, registration },
    ]);
    expect(JSON.stringify(f.remote.state())).not.toContain(registration.token);
    expect(
      (
        await createRemoteAccessStoreAsync(
          new NodeExecutionEnv({ cwd: f.stateDir }),
          { path: hostPath, stateDir: f.stateDir },
          BACKGROUND_CONTEXT,
        )
      ).trustedDevices()[0]?.nativePush,
    ).toEqual(registration);
    expect(await (await f.request('DELETE', { notificationId: 'victim' }, f.session.record.id)).json()).toEqual({
      notificationId: enrolled.trustedDeviceId,
    });
    expect(f.remote.listNativePushRegistrations()).toEqual([]);
    expect((await f.request('DELETE', undefined, f.session.record.id)).status).toBe(200);
    await f.remote.revokeDevice(f.session.record.id);
    expect((await f.request('POST', registration, f.session.record.id)).status).toBe(403);
  });

  it('cannot replace or delete another trusted device registration', async () => {
    const f = await fixture();
    await f.enrol();
    const own = f.store.trustedDevices()[0]!;
    const victim = { ...own, id: 'other-device', nativePush: registration };
    await f.store.saveTrustedDevice(victim);
    expect((await f.request('POST', { ...registration, trustedDeviceId: victim.id }, f.session.record.id)).status).toBe(
      400,
    );
    expect((await f.request('DELETE', { notificationId: victim.id }, f.session.record.id)).status).toBe(200);
    expect(f.store.trustedDevices().find((record) => record.id === victim.id)).toEqual(victim);
    await f.remote.disable();
    expect(f.remote.state().status).toBe('off');
    expect(f.remote.listNativePushRegistrations()).toEqual([{ notificationId: victim.id, registration }]);
    expect((await f.request('POST', registration, f.session.record.id)).status).toBe(403);
  });

  it('bounds input and rejects malformed JSON, platform mismatch and non-native fields', async () => {
    const f = await fixture();
    await f.enrol();
    const bad = [
      null,
      [],
      {},
      'bad-json',
      { ...registration, environment: 'sandbox' },
      { ...registration, token: 'bad' },
      { platform: 'android', token: 'fcm-token' },
      { ...registration, trustedDeviceId: 'victim' },
    ];
    for (const body of bad) expect((await f.request('POST', body, f.session.record.id)).status).toBe(400);
    expect((await f.request('POST', 'x'.repeat(8193), f.session.record.id)).status).toBe(413);
    expect(parseNativePushRegistration({ platform: 'android', token: 'fcm:token-_.123' })).toEqual({
      platform: 'android',
      token: 'fcm:token-_.123',
    });
    for (const token of ['', 'x'.repeat(4097), 'white space', 'bad\nline'])
      expect(parseNativePushRegistration({ platform: 'android', token })).toBeUndefined();
    expect(parseNativePushRegistration({ platform: 'android', token: 'x'.repeat(4096) })?.token).toHaveLength(4096);
    expect(
      parseNativePushRegistration({ platform: 'android', token: 'fcm', environment: 'production' }),
    ).toBeUndefined();
    for (const length of [32, 64, 128]) {
      const token = 'AB'.repeat(length);
      expect(parseNativePushRegistration({ ...registration, token })?.token).toBe(token.toLowerCase());
    }
    expect(parseNativePushRegistration({ ...registration, token: 'AB'.repeat(2049) })).toBeUndefined();
    expect(parseNativePushRegistration({ platform: 'android', token: 'fcm', locale: 'zh-cn' })).toEqual({
      platform: 'android',
      token: 'fcm',
      locale: 'zh-CN',
    });
    expect(parseNativePushRegistration({ ...registration, locale: 'zh-CN' })?.locale).toBe('zh-CN');
    for (const locale of ['', 'not a locale', 42])
      expect(parseNativePushRegistration({ ...registration, locale })).toBeUndefined();
  });

  it('conditionally clears only the exact token and environment after rotation', async () => {
    const f = await fixture();
    const enrolled = await f.enrol();
    if (!enrolled.ok) throw new Error('enrol failed');
    const id = enrolled.trustedDeviceId;
    await f.remote.setNativePushRegistration(f.session.record.id, registration);
    const rotated = { ...registration, token: 'cd'.repeat(32), environment: 'production' } as const;
    await f.remote.setNativePushRegistration(f.session.record.id, rotated);
    expect(await f.remote.clearNativePushRegistration(id, registration)).toBe(false);
    expect(await f.remote.clearNativePushRegistration(id, { ...rotated, environment: 'development' })).toBe(false);
    const listed = f.remote.listNativePushRegistrations();
    listed[0]!.registration.token = 'mutated';
    expect(f.remote.listNativePushRegistrations()[0]?.registration).toEqual(rotated);
    expect(await f.remote.clearNativePushRegistration(id, rotated)).toBe(true);
    expect(await f.remote.clearNativePushRegistration(id, rotated)).toBe(false);
  });

  it('does not promote failed enrollment or end sessions on failed revocation', async () => {
    const f = await fixture();
    const save = vi.spyOn(f.store, 'saveTrustedDevice').mockResolvedValueOnce(false);
    expect(await f.enrol()).toEqual({ ok: false, reason: 'persistence' });
    expect(f.remote.trustKind(f.session.record.id)).toBe('pairing');
    const enrolled = await f.enrol();
    if (!enrolled.ok) throw new Error('enrol failed');
    await f.remote.setNativePushRegistration(f.session.record.id, registration);
    save.mockResolvedValueOnce(false);
    expect((await f.request('POST', { ...registration, token: 'cd'.repeat(32) }, f.session.record.id)).status).toBe(
      503,
    );
    save.mockResolvedValueOnce(false);
    expect((await f.request('DELETE', undefined, f.session.record.id)).status).toBe(503);
    save.mockResolvedValueOnce(false);
    expect(await f.remote.clearNativePushRegistration(enrolled.trustedDeviceId, registration)).toBe(false);
    const remove = vi.spyOn(f.store, 'removeTrustedDevice').mockResolvedValueOnce(false);
    expect(await f.remote.revokeTrustedDevice(enrolled.trustedDeviceId)).toBe(false);
    expect(f.remote.isDeviceAuthorized(f.session.record.id)).toBe(true);
    expect(f.remote.listNativePushRegistrations()).toHaveLength(1);
    remove.mockRestore();
    expect(await f.remote.revokeTrustedDevice(enrolled.trustedDeviceId)).toBe(true);
    expect(f.remote.isDeviceAuthorized(f.session.record.id)).toBe(false);
    expect(f.remote.listNativePushRegistrations()).toEqual([]);
  });

  it('rejects reconnect when lastSeen cannot persist and removes its channels', async () => {
    const f = await fixture();
    const enrolled = await f.enrol();
    if (!enrolled.ok) throw new Error('enrol failed');
    const begun = f.remote.beginDeviceAuth({
      trustedDeviceId: enrolled.trustedDeviceId,
      nonce: randomBytes(32).toString('base64url'),
    });
    if (!begun.ok) throw new Error('begin failed');
    const channels = {
      session: createClientHandshake().publicKey,
      protocol: createClientHandshake().publicKey,
      http: createClientHandshake().publicKey,
    };
    const fields = deviceAuthFields({
      origin: f.remote.publicOrigin()!,
      hostPublicKey: f.remote.channelPublicKey()!,
      trustedDeviceId: enrolled.trustedDeviceId,
      challenge: begun.challenge,
      channels,
    });
    vi.spyOn(f.store, 'saveTrustedDevice').mockResolvedValueOnce(false);
    expect(
      await f.remote.finishDeviceAuth({
        trustedDeviceId: enrolled.trustedDeviceId,
        challengeId: begun.challengeId,
        channels,
        signature: signature(f.identity.privateKey, DEVICE_AUTH_TAG, fields),
      }),
    ).toBeUndefined();
    expect(f.remote.state().devices).toHaveLength(1);
    expect(f.store.trustedDevices()[0]?.lastSeenAt).toBe(f.store.trustedDevices()[0]?.createdAt);
  });
});

it('never lists a removed owner enrollment for sending, even if durable push purge fails', async () => {
  const f = await fixture();
  const enrolled = await f.enrol();
  if (!enrolled.ok) throw new Error('enrol failed');
  const person = { issuer: 'https://issuer.example', subject: 'owner' };
  await f.store.hubTrust!.save({ ...f.store.hubTrust!.read(), owner: person, enrollmentGeneration: 1 });
  expect((await f.remote.setNativePushRegistration(f.session.record.id, registration)).ok).toBe(true);
  const old = f.store.trustedDevices()[0];
  await f.store.saveTrustedDevice({ ...old, id: 'fresh', nativePushEnrollment: { ...person, generation: 2 } });
  const state = { ...f.store.hubTrust!.read(), removedEnrollments: [{ ...person, generation: 1 }] };
  // Simulate the trust tombstone being durable before the private registration rewrite succeeds.
  vi.spyOn(f.store.hubTrust!, 'read').mockReturnValue(state);
  expect(f.remote.listNativePushRegistrations().map((row) => row.notificationId)).toEqual(['fresh']);
  expect(await f.remote.setNativePushRegistration(f.session.record.id, registration)).toEqual({
    ok: false,
    reason: 'forbidden',
  });
});

const activity = () => ({
  platform: 'ios' as const,
  activityId: 'activity-a',
  sessionId: 'session-a',
  token: 'ab'.repeat(32),
  environment: 'development' as const,
  startedAt: Date.now() - 1000,
  expiresAt: Date.now() + 60_000,
  presentation: {
    initials: 'PO',
    labels: {
      working: 'Working',
      question: 'Question',
      approval: 'Approval',
      finished: 'Finished',
      stale: 'Stale',
      unavailable: 'Unavailable',
    },
    approvalLabel: '{count} approvals',
    themes: {
      light: { hi: '#112233', dim: '#112233', panel: '#112233', green: '#112233', magenta: '#112233', tint: '#112233' },
      dark: { hi: '#112233', dim: '#112233', panel: '#112233', green: '#112233', magenta: '#112233', tint: '#112233' },
    },
    spacing: 4,
  },
});

it('enrolls activities only with sealed iOS trust and authoritative access, independently of ordinary push', async () => {
  const reaches = vi.fn((_id: string, session: string) => session === 'session-a');
  const f = await fixture(reaches);
  const body = activity();
  const request = (method: string, value: unknown, id?: string) => f.request(method, value, id, LIVE_ACTIVITY_ROUTE);
  expect((await request('POST', body)).status).toBe(403);
  expect((await request('POST', body, f.session.record.id)).status).toBe(403);
  const enrolled = await f.enrol();
  if (!enrolled.ok) throw new Error('enrol failed');
  for (const value of [
    { ...body, deviceId: 'victim' },
    { ...body, status: 'finished' },
    { ...body, platform: 'android' },
  ])
    expect((await request('POST', value, f.session.record.id)).status).toBe(400);
  expect((await request('POST', { ...body, sessionId: 'missing' }, f.session.record.id)).status).toBe(403);
  expect((await request('POST', body, 'nonexistent')).status).toBe(403);
  expect((await request('POST', body, f.session.record.id)).status).toBe(200);
  expect(reaches).toHaveBeenCalledWith(enrolled.trustedDeviceId, 'session-a');
  expect(f.onEnrolled).toHaveBeenCalledWith(
    expect.objectContaining({ notificationId: enrolled.trustedDeviceId, registration: body }),
  );
  expect(f.remote.listNativePushRegistrations()).toEqual([]);
  expect(JSON.stringify(f.remote.state())).not.toContain(body.token);
  expect(
    (
      await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: f.stateDir }),
        { path: hostPath, stateDir: f.stateDir },
        BACKGROUND_CONTEXT,
      )
    ).trustedDevices()[0]?.liveActivity,
  ).toEqual(body);
  const own = f.store.trustedDevices()[0]!;
  await f.store.saveTrustedDevice({ ...own, platform: 'android' });
  expect((await request('POST', body, f.session.record.id)).status).toBe(403);
  expect(ownDeviceRemoteRoute('POST', LIVE_ACTIVITY_ROUTE)).toBe(true);
  expect(ownDeviceRemoteRoute('DELETE', LIVE_ACTIVITY_ROUTE)).toBe(true);
  expect(ownDeviceRemoteRoute('PUT', LIVE_ACTIVITY_ROUTE)).toBe(false);
  expect(ownDeviceRemoteRoute('POST', LIVE_ACTIVITY_ROUTE + '/extra')).toBe(false);
});

it('denies activity enrollment without access wiring and validates lifetime and presentation metadata', async () => {
  const f = await fixture();
  await f.enrol();
  expect(await f.remote.setLiveActivityRegistration(f.session.record.id, activity())).toEqual({
    ok: false,
    reason: 'forbidden',
  });
  const valid = activity();
  for (const invalid of [
    { ...valid, expiresAt: valid.startedAt + LIVE_ACTIVITY_MAX_LIFETIME_MS + 1 },
    { ...valid, presentation: { ...valid.presentation, status: 'working' } },
    { ...valid, presentation: { ...valid.presentation, avatar: 'data:image/png;base64,aaa' } },
    { ...valid, presentation: { ...valid.presentation, avatar: 'file:///private/secret.png' } },
    { ...valid, presentation: { ...valid.presentation, avatar: 'file:///group/../po-session-avatars/1.png' } },
    // The App Group root, not expo-widgets' ExpoWidgets folder where the phone writes avatars.
    {
      ...valid,
      presentation: {
        ...valid.presentation,
        avatar:
          'file:///private/var/mobile/Containers/Shared/AppGroup/00000000-0000-0000-0000-000000000000/po-session-avatars/1.png',
      },
    },
    { ...valid, presentation: { ...valid.presentation, initials: 'x'.repeat(9) } },
  ])
    expect(parseLiveActivityRegistration(invalid)).toBeUndefined();
  expect(
    parseLiveActivityRegistration({
      ...valid,
      presentation: {
        ...valid.presentation,
        avatar:
          'file:///private/var/mobile/Containers/Shared/AppGroup/00000000-0000-0000-0000-000000000000/ExpoWidgets/po-session-avatars/1.png',
      },
    }),
  ).toBeDefined();
});

it('bounds activity storage, rotates safely, compares both identity and token, expires and revokes', async () => {
  const f = await fixture(() => true);
  const enrolled = await f.enrol();
  if (!enrolled.ok) throw new Error('enrol failed');
  const body = activity();
  const id = enrolled.trustedDeviceId;
  const session = f.session.record.id;
  expect((await f.remote.setLiveActivityRegistration(session, body)).ok).toBe(true);
  expect(await f.remote.setLiveActivityRegistration(session, { ...body, startedAt: body.startedAt + 1 })).toEqual({
    ok: false,
    reason: 'invalid',
  });
  const rotated = { ...body, token: 'cd'.repeat(32) };
  expect((await f.remote.setLiveActivityRegistration(session, rotated)).ok).toBe(true);
  expect(await f.remote.clearLiveActivityRegistration(id, body.activityId, body.token)).toBe(false);
  const replacement = { ...rotated, activityId: 'replacement' };
  expect((await f.remote.setLiveActivityRegistration(session, replacement)).ok).toBe(true);
  expect(await f.remote.clearLiveActivityRegistration(id, body.activityId, rotated.token)).toBe(false);
  expect(f.store.trustedDevices()).toHaveLength(1);
  expect(
    (await f.request('DELETE', { activityId: body.activityId, token: rotated.token }, session, LIVE_ACTIVITY_ROUTE))
      .status,
  ).toBe(200);
  expect(f.remote.listLiveActivityRegistrations()).toHaveLength(1);
  f.advance(61_000);
  expect(f.remote.listLiveActivityRegistrations({ includeExpired: true })).toHaveLength(1);
  expect(f.remote.listLiveActivityRegistrations()).toEqual([]);
  await expect.poll(() => f.store.trustedDevices()[0]?.liveActivity).toBeUndefined();
  expect(await f.remote.setLiveActivityRegistration(session, body)).toEqual({ ok: false, reason: 'invalid' });
  const fresh = { ...replacement, expiresAt: body.expiresAt + 120_000 };
  expect((await f.remote.setLiveActivityRegistration(session, fresh)).ok).toBe(true);
  expect(await f.remote.revokeTrustedDevice(id)).toBe(true);
  expect(f.remote.listLiveActivityRegistrations()).toEqual([]);
});

it('keeps separate enrollment generations and purges only revoked activity routing', async () => {
  const f = await fixture(() => true);
  const enrolled = await f.enrol();
  if (!enrolled.ok) throw new Error('enrol failed');
  const person = { issuer: 'https://issuer.example', subject: 'owner' };
  await f.store.hubTrust!.save({ ...f.store.hubTrust!.read(), owner: person, enrollmentGeneration: 1 });
  const value = activity();
  expect((await f.remote.setLiveActivityRegistration(f.session.record.id, value)).ok).toBe(true);
  await f.store.hubTrust!.save({ ...f.store.hubTrust!.read(), enrollmentGeneration: 2 });
  expect((await f.remote.setNativePushRegistration(f.session.record.id, registration)).ok).toBe(true);
  const held = f.store.trustedDevices()[0]!;
  expect(held.liveActivityEnrollment?.generation).toBe(1);
  expect(held.nativePushEnrollment?.generation).toBe(2);
  await f.store.hubTrust!.save({ ...f.store.hubTrust!.read(), removedEnrollments: [{ ...person, generation: 1 }] });
  await expect.poll(() => f.store.trustedDevices()[0]?.liveActivity).toBeUndefined();
  expect(f.remote.listNativePushRegistrations()).toHaveLength(1);
  expect((await f.remote.setLiveActivityRegistration(f.session.record.id, value)).ok).toBe(true);
  expect(await f.remote.revokeDevice(f.session.record.id)).toBe(true);
  await expect.poll(() => f.store.trustedDevices()[0]?.liveActivity).toBeUndefined();
  expect(f.remote.listNativePushRegistrations()).toHaveLength(1);
});

it('fires no activity hook on persistence failure and rejects future or overlong lifetime', async () => {
  const f = await fixture(() => true);
  await f.enrol();
  const value = activity();
  const request = (body: unknown) => f.request('POST', body, f.session.record.id, LIVE_ACTIVITY_ROUTE);
  for (const body of [
    { ...value, startedAt: value.startedAt + 60_000, expiresAt: value.expiresAt + 60_000 },
    { ...value, expiresAt: value.startedAt + LIVE_ACTIVITY_MAX_LIFETIME_MS + 1 },
  ])
    expect((await request(body)).status).toBe(400);
  vi.spyOn(f.store, 'saveTrustedDevice').mockResolvedValueOnce(false);
  expect((await request(value)).status).toBe(503);
  expect(f.onEnrolled).not.toHaveBeenCalled();
  expect((await request(value)).status).toBe(200);
  const listed = f.remote.listLiveActivityRegistrations();
  listed[0]!.registration.presentation.initials = 'XX';
  expect(f.remote.listLiveActivityRegistrations()[0]?.registration.presentation.initials).toBe('PO');
});

it('keeps durable activity routing across transport shutdown, but not explicit session revocation', async () => {
  const f = await fixture(() => true);
  await f.enrol();
  const value = activity();
  expect((await f.remote.setLiveActivityRegistration(f.session.record.id, value)).ok).toBe(true);
  await f.remote.disable();
  expect(f.remote.listLiveActivityRegistrations()).toHaveLength(1);
  expect(
    (
      await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: f.stateDir }),
        { path: hostPath, stateDir: f.stateDir },
        BACKGROUND_CONTEXT,
      )
    ).trustedDevices()[0]?.liveActivity,
  ).toEqual(value);
});

it('allows only the host listener to read or change Cloud launches', async () => {
  const { remote } = await fixture();
  const app = new Hono();
  let listener: 'local' | 'tunnel' = 'tunnel';
  const save = vi.fn(async () => true);
  registerRemoteRoutes(app, {
    remote,
    listenerOf: () => listener,
    cloudLaunch: { read: () => ({ linked: true, enabled: false }), save },
  });
  const path = '/api/remote/cloud-launch';
  const enable = () =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
  expect((await app.request(path)).status).toBe(403);
  expect((await enable()).status).toBe(403);
  expect(save).not.toHaveBeenCalled();
  listener = 'local';
  expect((await enable()).status).toBe(200);
  expect(save).toHaveBeenCalledWith(true);
});

it('reports owner enrollment without enabling launches', async () => {
  const { remote } = await fixture();
  let linked = false;
  const save = vi.fn(async () => true);
  const read = async () => {
    const app = new Hono();
    registerRemoteRoutes(app, {
      remote,
      listenerOf: () => 'local',
      cloudLaunch: { read: () => ({ linked, enabled: false }), save },
    });
    return (await app.request('/api/remote/cloud-launch')).json();
  };
  expect(await read()).toEqual({ linked: false, enabled: false });
  linked = true;
  expect(await read()).toEqual({ linked: true, enabled: false });
  expect(save).not.toHaveBeenCalled();
});
