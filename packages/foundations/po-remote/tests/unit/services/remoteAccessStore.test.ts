import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { signEnvelope as rawSignEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_REMOTE_SETTINGS } from '../../../src/services/remoteAccessSettings';
import {
  createRemoteAccessStoreAsync,
  createHubDeviceTrust,
  createHubQrEnrollment,
  defaultRemoteStateDir,
} from '../../../src/services/remoteAccessStore';
import type { StoredCredential } from '../../../src/services/webauthnPolicy';
import type { TrustedDeviceRecord } from '../../../src/types/remote';
import { hostCrypto } from '../hostCrypto';

const signEnvelope = <
  T extends Parameters<typeof rawSignEnvelope>[2],
  Tag extends Parameters<typeof rawSignEnvelope>[1],
>(
  privateKey: Parameters<typeof rawSignEnvelope>[0],
  tag: Tag,
  payload: T,
) => rawSignEnvelope(privateKey, tag, payload, NodeWebSecurityCryptoLive);

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;
const openStore = (stateDir: string, options?: { onNotice?: (message: string) => void; env?: NodeExecutionEnv }) =>
  createRemoteAccessStoreAsync(
    options?.env ?? new NodeExecutionEnv({ cwd: stateDir }),
    { path: hostPath, stateDir, hostProcess: nodePlatform.hostProcess, onNotice: options?.onNotice },
    BACKGROUND_CONTEXT,
  );

const directories: string[] = [];
function directory(): string {
  const result = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-store-'));
  directories.push(result);
  return result;
}
afterEach(() => {
  for (const target of directories.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

const credential: StoredCredential = {
  id: 'key-1',
  credentialId: 'opaque',
  publicKey: 'AQI',
  counter: 0,
  transports: [],
  label: 'Phone',
  createdAt: 1,
  lastUsedAt: 1,
};

const trustedDevice: TrustedDeviceRecord = {
  id: 'device-1',
  identityPublicKey: 'identity-key',
  stepUpPublicKey: 'step-up-key',
  label: 'Phone',
  platform: 'ios',
  createdAt: 1,
  lastSeenAt: 1,
};

describe('remote access store', () => {
  it('starts with defaults and atomically persists settings and passkeys', async () => {
    const stateDir = directory();
    expect(defaultRemoteStateDir(hostPath, '/home/operator')).toBe(path.join('/home/operator', '.po', 'web'));
    const store = await openStore(stateDir);
    expect(store.settings()).toEqual(DEFAULT_REMOTE_SETTINGS);
    expect(store.credentials()).toEqual([]);
    await store.save({ ...DEFAULT_REMOTE_SETTINGS, sessionExpiryEnabled: true });
    await store.saveCredential(credential);
    await store.saveCredential({ ...credential, label: 'New label' });
    expect(store.credentials()).toEqual([{ ...credential, label: 'New label' }]);
    expect(fs.statSync(path.join(stateDir, 'remote-access.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(stateDir, 'credentials.json')).mode & 0o777).toBe(0o600);
    expect((await openStore(stateDir)).settings().sessionExpiryEnabled).toBe(true);
    expect((await openStore(stateDir)).credentials()).toEqual([{ ...credential, label: 'New label' }]);
    expect(await store.removeCredential('missing')).toBe(false);
    expect(await store.removeCredential('key-1')).toBe(true);
    expect(store.credentials()).toEqual([]);
  });

  it('restores a passkey member after restart and drops malformed membership instead of erasing it', async () => {
    const stateDir = directory();
    const account = { issuer: 'https://identity.test', subject: 'teammate', org: 'team' };
    await (await openStore(stateDir)).saveCredential({ ...credential, account });
    expect((await openStore(stateDir)).credentials()).toEqual([{ ...credential, account }]);
    fs.writeFileSync(
      path.join(stateDir, 'credentials.json'),
      JSON.stringify([
        { ...credential, account: { ...account, org: '' } },
        { ...credential, id: 'legacy-device' },
        null,
      ]),
    );
    expect((await openStore(stateDir)).credentials()).toEqual([{ ...credential, id: 'legacy-device' }]);
  });

  it('repairs permissive files and falls back safely on malformed content', async () => {
    const stateDir = directory();
    const notice = vi.fn();
    const settingsPath = path.join(stateDir, 'remote-access.json');
    const credentialsPath = path.join(stateDir, 'credentials.json');
    fs.writeFileSync(settingsPath, 'not json', { mode: 0o644 });
    fs.writeFileSync(credentialsPath, 'not json', { mode: 0o644 });
    const store = await openStore(stateDir, { onNotice: notice });
    expect(store.settings()).toEqual(DEFAULT_REMOTE_SETTINGS);
    expect(store.credentials()).toEqual([]);
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(credentialsPath).mode & 0o777).toBe(0o600);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('are not valid JSON'));
    fs.writeFileSync(credentialsPath, '{}');
    expect((await openStore(stateDir)).credentials()).toEqual([]);
  });

  it('keeps settings usable in memory but rejects an unpersisted passkey', async () => {
    const parent = directory();
    const stateDir = path.join(parent, 'blocked');
    fs.writeFileSync(stateDir, 'not a directory');
    const notice = vi.fn();
    const store = await openStore(stateDir, { env: new NodeExecutionEnv({ cwd: parent }), onNotice: notice });
    await store.save({ ...DEFAULT_REMOTE_SETTINGS, idleMinutes: 99 });
    await expect(store.saveCredential(credential)).rejects.toThrow('Passkey could not be saved.');
    expect(store.settings().idleMinutes).toBe(DEFAULT_REMOTE_SETTINGS.idleMinutes);
    expect(store.credentials()).toEqual([]);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('could not be saved'));
  });

  it('reports failed passkey writes without changing memory or restart state', async () => {
    const stateDir = directory();
    const env = new NodeExecutionEnv({ cwd: stateDir });
    const store = await openStore(stateDir, { env });
    await store.saveCredential(credential);
    const file = path.join(stateDir, 'credentials.json');
    const before = fs.readFileSync(file, 'utf8');
    const rename = vi.spyOn(env, 'renameFile').mockImplementation(async () => {
      throw new Error('disk failure');
    });
    try {
      expect(await store.removeCredential(credential.id)).toBe(false);
      expect(store.credentials()).toEqual([credential]);
      await expect(store.saveCredential({ ...credential, counter: 9 })).rejects.toThrow('Passkey could not be saved.');
      await expect(store.saveCredential({ ...credential, id: 'new' })).rejects.toThrow('Passkey could not be saved.');
      expect(store.credentials()).toEqual([credential]);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect((await openStore(stateDir)).credentials()).toEqual([credential]);
    } finally {
      rename.mockRestore();
    }
    expect(fs.readdirSync(stateDir)).toEqual(['credentials.json']);
    expect(await store.removeCredential(credential.id)).toBe(true);
    expect((await openStore(stateDir)).credentials()).toEqual([]);
  });

  it('persists trusted devices with mode 0600 and caps the list', async () => {
    const stateDir = directory();
    const store = await openStore(stateDir);
    expect(store.trustedDevices()).toEqual([]);
    expect(await store.saveTrustedDevice(trustedDevice)).toBe(true);
    const filePath = path.join(stateDir, 'trusted-devices.json');
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect((await openStore(stateDir)).trustedDevices()).toEqual([trustedDevice]);
    expect(await store.saveTrustedDevice({ ...trustedDevice, lastSeenAt: 5 })).toBe(true);
    expect(store.trustedDevices()).toEqual([{ ...trustedDevice, lastSeenAt: 5 }]);
    for (let index = 2; index <= 32; index += 1) {
      expect(await store.saveTrustedDevice({ ...trustedDevice, id: `device-${String(index)}` })).toBe(true);
    }
    expect(await store.saveTrustedDevice({ ...trustedDevice, id: 'device-33' })).toBe(false);
    expect(store.trustedDevices()).toHaveLength(32);
    expect(await store.removeTrustedDevice('missing')).toBe(false);
    expect(await store.removeTrustedDevice('device-1')).toBe(true);
    expect((await openStore(stateDir)).trustedDevices()).toHaveLength(31);
  });

  it('loads valid push metadata but preserves devices with missing or corrupt optional metadata', async () => {
    const stateDir = directory();
    const nativePush = { platform: 'ios', token: 'ab'.repeat(32), environment: 'production' };
    const file = path.join(stateDir, 'trusted-devices.json');
    fs.writeFileSync(
      file,
      JSON.stringify([
        trustedDevice,
        { ...trustedDevice, id: 'valid', nativePush },
        { ...trustedDevice, id: 'corrupt', nativePush: { ...nativePush, token: 123 } },
        { ...trustedDevice, id: 'mismatch', nativePush: { platform: 'android', token: 'fcm-token' } },
      ]),
    );
    const store = await openStore(stateDir);
    expect(store.trustedDevices()).toEqual([
      trustedDevice,
      { ...trustedDevice, id: 'valid', nativePush },
      { ...trustedDevice, id: 'corrupt' },
      { ...trustedDevice, id: 'mismatch' },
    ]);
  });

  it('returns false and preserves memory and disk on trusted save/remove failure', async () => {
    const stateDir = directory();
    const env = new NodeExecutionEnv({ cwd: stateDir });
    const store = await openStore(stateDir, { env });
    expect(await store.saveTrustedDevice(trustedDevice)).toBe(true);
    const before = fs.readFileSync(path.join(stateDir, 'trusted-devices.json'), 'utf8');
    const rename = vi.spyOn(env, 'renameFile').mockImplementation(async () => {
      throw new Error('disk failure');
    });
    try {
      expect(await store.saveTrustedDevice({ ...trustedDevice, lastSeenAt: 50 })).toBe(false);
      expect(await store.saveTrustedDevice({ ...trustedDevice, id: 'new' })).toBe(false);
      expect(await store.removeTrustedDevice(trustedDevice.id)).toBe(false);
      expect(store.trustedDevices()).toEqual([trustedDevice]);
      expect(fs.readFileSync(path.join(stateDir, 'trusted-devices.json'), 'utf8')).toBe(before);
    } finally {
      rename.mockRestore();
    }
    expect(fs.readdirSync(stateDir)).toEqual(['trusted-devices.json']);
  });

  it('fails closed on a corrupt trusted-devices file and drops bad records', async () => {
    const stateDir = directory();
    const notice = vi.fn();
    const filePath = path.join(stateDir, 'trusted-devices.json');
    fs.writeFileSync(filePath, '[{"id":', { mode: 0o644 });
    expect((await openStore(stateDir, { onNotice: notice })).trustedDevices()).toEqual([]);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('are not valid JSON'));
    fs.writeFileSync(filePath, JSON.stringify({ devices: [trustedDevice] }));
    expect((await openStore(stateDir)).trustedDevices()).toEqual([]);
    fs.writeFileSync(
      filePath,
      JSON.stringify([
        trustedDevice,
        { ...trustedDevice, id: 'device-2', platform: 'windows' },
        { ...trustedDevice, id: 'device-3', stepUpPublicKey: trustedDevice.identityPublicKey },
        { ...trustedDevice, id: 'device-4', createdAt: 'yesterday' },
        trustedDevice,
      ]),
    );
    const dropped = vi.fn();
    expect((await openStore(stateDir, { onNotice: dropped })).trustedDevices()).toEqual([trustedDevice]);
    expect(dropped).toHaveBeenCalledTimes(4);
    expect(dropped).toHaveBeenCalledWith(expect.stringContaining('dropped an invalid trusted device record'));
  });
});

it('trusted-device account association round trips without conflating the host-scoped keys', async () => {
  const stateDir = directory();
  const store = await openStore(stateDir);
  const record = {
    ...trustedDevice,
    person: { issuer: 'https://identity.test', subject: 'person' },
    accountDeviceKeyId: 'account-device',
  };
  expect(await store.saveTrustedDevice(record)).toBe(true);
  expect((await openStore(stateDir)).trustedDevices()).toEqual([record]);
});

it('hub claim and pinned approval chain persist; recovery needs a new local QR, never issuer trust alone', async () => {
  const stateDir = directory();
  const key = () => {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return { ...keys, publicKeySpki: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
  };
  const host = key(),
    first = key(),
    second = key(),
    third = key(),
    recovered = key();
  const person = { issuer: 'https://identity.test', subject: 'person' };
  let time = 1_000_000;
  const devices = new Map<
    string,
    { publicKey: string; trust: 'tofu' | 'approved' | 'recovered'; revoked: boolean; revocationEpoch: number }
  >([
    ['first', { publicKey: first.publicKeySpki, trust: 'tofu' as const, revoked: false, revocationEpoch: 0 }],
    ['second', { publicKey: second.publicKeySpki, trust: 'approved' as const, revoked: false, revocationEpoch: 0 }],
    ['third', { publicKey: third.publicKeySpki, trust: 'approved' as const, revoked: false, revocationEpoch: 0 }],
    [
      'recovered',
      { publicKey: recovered.publicKeySpki, trust: 'recovered' as const, revoked: false, revocationEpoch: 0 },
    ],
  ]);
  const open = async () => {
    const store = await openStore(stateDir);
    return createHubDeviceTrust({
      hostCrypto,
      crypto: NodeWebSecurityCryptoLive,
      hostId: 'hub',
      publicKey: host.publicKeySpki,
      fetchIssuer: async () => ({ keys: [] }),
      now: () => time,
      store: store.hubTrust!,
      accountDevice: async (principal, id) =>
        principal.issuer === person.issuer && principal.subject === person.subject ? devices.get(id) : undefined,
    });
  };
  let hub = await open();
  const enrollment = (deviceKeyId: string, publicKey: string) =>
    signEnvelope(host.privateKey, 'po/hub-enrollment/v1', {
      ...person,
      hostId: 'hub',
      hostPublicKey: host.publicKeySpki,
      deviceKeyId,
      devicePublicKey: publicKey,
      pairingId: crypto.randomUUID(),
      pairedAt: time,
      issuedAt: time,
      expiresAt: time + 60_000,
    });
  const qr = enrollment('first', first.publicKeySpki);
  const claim = signEnvelope(first.privateKey, 'po/hub-claim/v1', {
    ...person,
    hostId: 'hub',
    hostPublicKey: host.publicKeySpki,
    networkId: 'network',
    deviceKeyId: 'first',
    enrollment: qr,
    issuedAt: time,
    expiresAt: time + 60_000,
  });
  expect(await hub.claim(claim)).toBe(false);
  expect(await hub.pinFromQr(qr)).toBe(true);
  expect(await hub.pinFromQr(qr)).toBe(false);
  const { networkId: _networkId, ...localClaim } = claim.payload;
  expect(await hub.claim(signEnvelope(first.privateKey, 'po/hub-claim/v1', localClaim))).toBe(true);
  expect(hub.owner()).toEqual(person);
  expect((await openStore(stateDir)).hubTrust.read().ownerNetworkId).toBeUndefined();
  expect(await hub.canUnlink(qr.payload.pairingId)).toBe(true);
  expect(await hub.canUnlink('another-sealed-device')).toBe(false);
  expect(await hub.bindAccountDevice('another-sealed-device', 'not-pinned')).toBe(true);
  expect(await hub.canUnlink('not-pinned')).toBe(false);
  expect(await hub.bindAccountDevice(qr.payload.pairingId, 'reconnect-device')).toBe(true);
  expect(await (await open()).canUnlink('reconnect-device')).toBe(true);
  expect(await hub.bindAccountDevice(qr.payload.pairingId, 'substitution')).toBe(false);
  expect(await hub.claim(claim)).toBe(true);
  expect((await open()).issuer(person.issuer)).toEqual({ issuer: person.issuer, jwks: { keys: [] }, fetchedAt: time });
  expect(await hub.claim(claim)).toBe(false);
  expect(await hub.canControl(person, 'first')).toBe(true);
  expect(await hub.canControl(person, 'recovered')).toBe(false);
  const replacement = enrollment('first', first.publicKeySpki);
  expect(await hub.pinFromQr({ ...replacement, signature: 'forged' })).toBe(false);
  expect(await hub.pinFromQr(enrollment('first', second.publicKeySpki))).toBe(false);
  expect(await (await open()).canUnlink('reconnect-device')).toBe(true);
  expect(await hub.pinFromQr(replacement)).toBe(true);
  expect(await (await open()).canUnlink('reconnect-device')).toBe(false);
  expect(await hub.canUnlink(qr.payload.pairingId)).toBe(false);
  expect(await hub.bindAccountDevice(replacement.payload.pairingId, 'replacement-reconnect')).toBe(true);
  expect(await (await open()).canUnlink('replacement-reconnect')).toBe(true);
  expect(await hub.pinFromQr(qr)).toBe(false);
  expect(await hub.pinFromQr(replacement)).toBe(false);
  expect(await (await open()).canUnlink('replacement-reconnect')).toBe(true);
  expect(await hub.bindAccountDevice(replacement.payload.pairingId, 'substitution')).toBe(false);
  const approval = (signer: typeof first, approverDeviceKeyId: string, newDeviceKeyId: string, newDeviceKey: string) =>
    signEnvelope(signer.privateKey, 'po/device-approval/v1', {
      ...person,
      approverDeviceKeyId,
      newDeviceKeyId,
      newDeviceKey,
      networkId: 'network',
      issuedAt: time,
      expiresAt: time + 60_000,
    });
  const secondApproval = approval(first, 'first', 'second', second.publicKeySpki);
  expect(await hub.approve({ ...secondApproval, signature: 'forged' })).toBe(false);
  expect(await hub.approve(secondApproval)).toBe(true);
  expect(await hub.approve(secondApproval)).toBe(false);
  hub = await open();
  expect(hub.owner()).toEqual(person);
  expect(await hub.canControl(person, 'second')).toBe(true);
  expect(await hub.approve(approval(second, 'second', 'third', third.publicKeySpki))).toBe(true);
  expect(await hub.canControl(person, 'third')).toBe(true);
  expect(await hub.approve(approval(first, 'first', 'recovered', recovered.publicKeySpki))).toBe(false);
  expect(await hub.canControl(person, 'recovered')).toBe(false);
  const stale = enrollment('recovered', recovered.publicKeySpki);
  time += 30_001;
  expect(await hub.pinFromQr(stale)).toBe(false);
  expect(await hub.pinFromQr(enrollment('recovered', recovered.publicKeySpki))).toBe(true);
  hub = await open();
  expect(await hub.canControl(person, 'recovered')).toBe(true);
  expect(await hub.canControl({ ...person, issuer: 'https://other.test' }, 'recovered')).toBe(false);
  devices.set('recovered', {
    publicKey: recovered.publicKeySpki,
    trust: 'recovered',
    revoked: false,
    revocationEpoch: 1,
  });
  expect(await hub.canControl(person, 'recovered')).toBe(false);
  expect(await hub.pinFromQr(enrollment('recovered', recovered.publicKeySpki))).toBe(true);
  expect(await hub.canControl(person, 'recovered')).toBe(true);
  devices.set('recovered', {
    publicKey: recovered.publicKeySpki,
    trust: 'recovered',
    revoked: true,
    revocationEpoch: 1,
  });
  expect(await hub.canControl(person, 'recovered')).toBe(false);
  const snapshot = (await openStore(stateDir)).hubTrust.read();
  const otherHost = createHubDeviceTrust({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    hostId: 'other-hub',
    publicKey: host.publicKeySpki,
    now: () => time,
    store: { read: () => snapshot, save: () => true },
  });
  expect(await otherHost.canControl(person, 'recovered')).toBe(false);
});

it('QR account enrollment binds the live pairing and keeps the account key distinct from reconnect keys', async () => {
  const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const account = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = (key: typeof host.publicKey) => key.export({ format: 'der', type: 'spki' }).toString('base64url');
  const time = 1_000_000;
  const store = await openStore(directory());
  const trust = createHubDeviceTrust({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    hostId: 'hub',
    publicKey: spki(host.publicKey),
    now: () => time,
    store: store.hubTrust!,
    accountDevice: async () => ({
      publicKey: spki(account.publicKey),
      trust: 'recovered',
      revoked: false,
      revocationEpoch: 2,
      recoveredAt: time,
    }),
  });
  const enroll = createHubQrEnrollment({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    hostId: 'hub',
    publicKey: spki(host.publicKey),
    now: () => time,
    trust,
    sign: (payload) => signEnvelope(host.privateKey, 'po/hub-enrollment/v1', payload),
  });
  const payload = {
    issuer: 'https://issuer.example',
    subject: 'person',
    hostId: 'hub',
    hostPublicKey: spki(host.publicKey),
    deviceKeyId: 'account',
    devicePublicKey: spki(account.publicKey),
    pairingId: 'pairing',
    pairedAt: time,
    issuedAt: time,
    expiresAt: time + 60_000,
  };
  const proof = signEnvelope(account.privateKey, 'po/hub-enrollment/v1', payload);
  expect(await enroll('other', proof)).toBeUndefined();
  expect(await enroll('pairing', { ...proof, signature: '' })).toBeUndefined();
  const olderQr = signEnvelope(account.privateKey, 'po/hub-enrollment/v1', {
    ...payload,
    pairingId: 'older',
    issuedAt: time - 1,
    pairedAt: time - 1,
  });
  expect(await enroll('older', olderQr)).toBeUndefined();
  expect(trust.pinnedDevice(payload, 'account')).toBeUndefined();
  expect(await enroll('pairing', proof)).toMatchObject({ payload });
  expect(trust.pinnedDevice(payload, 'account')).toMatchObject({
    revocationEpoch: 2,
    source: 'qr',
    publicKey: spki(account.publicKey),
  });
  expect(await enroll('pairing', proof)).toBeUndefined();
});

it('a removed hub re-pins and is re-claimed at the next enrollment generation, never the removed one', async () => {
  const stateDir = directory();
  const key = () => {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return { ...keys, publicKeySpki: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
  };
  const host = key();
  const phone = key();
  const person = { issuer: 'https://identity.test', subject: 'person' };
  const time = 1_000_000;
  const store = await openStore(stateDir);
  await store.hubTrust.save({
    ...store.hubTrust!.read(),
    enrollmentGeneration: 1,
    unlinkedOwner: person,
    removedEnrollments: [{ ...person, generation: 1 }],
  });
  const hub = createHubDeviceTrust({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    hostId: 'hub',
    publicKey: host.publicKeySpki,
    fetchIssuer: async () => ({ keys: [] }),
    now: () => time,
    store: store.hubTrust!,
    accountDevice: async () => ({ publicKey: phone.publicKeySpki, trust: 'tofu', revoked: false, revocationEpoch: 0 }),
  });
  const enrollment = (generation?: number) =>
    signEnvelope(host.privateKey, 'po/hub-enrollment/v1', {
      ...person,
      hostId: 'hub',
      hostPublicKey: host.publicKeySpki,
      deviceKeyId: 'phone',
      devicePublicKey: phone.publicKeySpki,
      ...(generation ? { enrollmentGeneration: generation } : {}),
      pairingId: crypto.randomUUID(),
      pairedAt: time,
      issuedAt: time,
      expiresAt: time + 60_000,
    });
  expect(await hub.pinFromQr(enrollment())).toBe(false);
  const next = enrollment(2);
  expect(await hub.pinFromQr(next)).toBe(true);
  const claim = signEnvelope(phone.privateKey, 'po/hub-claim/v1', {
    ...person,
    hostId: 'hub',
    hostPublicKey: host.publicKeySpki,
    deviceKeyId: 'phone',
    enrollmentGeneration: 2,
    enrollment: next,
    issuedAt: time,
    expiresAt: time + 60_000,
  });
  expect(await hub.claim(claim)).toBe(true);
  expect((await openStore(stateDir)).hubTrust.read()).toMatchObject({
    owner: person,
    enrollmentGeneration: 2,
  });
});

it('limits cloud launches to the opted-in host enrollment and persists revocation', async () => {
  const dir = directory();
  const store = await openStore(dir);
  expect(await store.cloudLaunch!.save(true)).toBe(false);
  const trust = {
    ...store.hubTrust.read(),
    hostId: 'desktop',
    publicKey: 'AQI',
    ownerNetworkId: 'org',
    owner: { issuer: 'https://example.org', subject: 'owner' },
    enrollmentGeneration: 1,
  };
  await store.hubTrust.save(trust);
  expect(store.cloudLaunch!.read()).toEqual({ linked: true, enabled: false });
  expect(await store.cloudLaunch!.save(true)).toBe(true);
  const restarted = await openStore(dir);
  expect(restarted.cloudLaunch!.read().enabled).toBe(true);
  await restarted.hubTrust.save({ ...trust, enrollmentGeneration: 2 });
  expect(restarted.cloudLaunch!.read().enabled).toBe(false);
  await restarted.cloudLaunch!.save(true);
  expect(await restarted.cloudLaunch!.save(false)).toBe(true);
  expect((await openStore(dir)).cloudLaunch!.read().enabled).toBe(false);
});
