import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_REMOTE_SETTINGS } from '../../../src/services/remoteAccessSettings';
import { createRemoteAccessStoreAsync } from '../../../src/services/remoteAccessStore';
import type { StoredCredential } from '../../../src/services/webauthnPolicy';
import type { TrustedDeviceRecord } from '../../../src/types/remote';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;

const directories: string[] = [];
function directory(): string {
  const result = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-store-async-')));
  directories.push(result);
  return result;
}
afterEach(() => {
  for (const target of directories.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

function credential(id: string): StoredCredential {
  return {
    id,
    credentialId: 'opaque',
    publicKey: 'AQI',
    counter: 0,
    transports: [],
    label: 'Phone',
    createdAt: 1,
    lastUsedAt: 1,
  };
}

describe('createRemoteAccessStoreAsync', () => {
  it('writes private files with expected modes and reopens', async () => {
    const root = directory();
    const env = new NodeExecutionEnv({ cwd: root });
    const asyncDir = path.join(root, 'async');
    const store = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir: asyncDir }, context);
    const settings = { ...DEFAULT_REMOTE_SETTINGS, sessionExpiryEnabled: true };
    await store.save(settings);
    await store.saveCredential(credential('key-1'));

    for (const file of ['remote-access.json', 'credentials.json']) {
      expect(fs.existsSync(path.join(asyncDir, file))).toBe(true);
      expect(fs.statSync(path.join(asyncDir, file)).mode & 0o777).toBe(0o600);
    }
    expect(fs.statSync(asyncDir).mode & 0o777).toBe(0o700);
    const reopened = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir: asyncDir }, context);
    expect(reopened.settings().sessionExpiryEnabled).toBe(true);
    expect(reopened.credentials()).toEqual([credential('key-1')]);
    expect(await reopened.removeCredential('missing')).toBe(false);
    expect(await reopened.removeCredential('key-1')).toBe(true);
  });

  it.each(['rename', 'permissions'])(
    'reports a failed passkey %s commit without changing memory or restart state',
    async (failure) => {
      const stateDir = directory();
      const env = new NodeExecutionEnv({ cwd: stateDir });
      const store = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
      const held = credential('key-1');
      await store.saveCredential(held);
      const file = path.join(stateDir, 'credentials.json');
      const before = fs.readFileSync(file, 'utf8');
      const failed =
        failure === 'rename'
          ? vi.spyOn(env, 'renameFile').mockImplementation(async () => {
              throw new Error('disk failure');
            })
          : vi.spyOn(env, 'setMode').mockImplementation(async () => {
              throw new Error('permission failure');
            });
      try {
        expect(await store.removeCredential(held.id)).toBe(false);
        expect(store.credentials()).toEqual([held]);
        await expect(store.saveCredential({ ...held, counter: 9 })).rejects.toThrow('Passkey could not be saved.');
        await expect(store.saveCredential(credential('new'))).rejects.toThrow('Passkey could not be saved.');
        expect(store.credentials()).toEqual([held]);
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
        expect((await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context)).credentials()).toEqual([
          held,
        ]);
      } finally {
        failed.mockRestore();
      }
      expect(fs.readdirSync(stateDir)).toEqual(['credentials.json']);
      expect(await store.removeCredential(held.id)).toBe(true);
      expect((await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context)).credentials()).toEqual(
        [],
      );
    },
  );

  it('persists push metadata and preserves memory and disk when trusted writes fail', async () => {
    const stateDir = directory();
    const env = new NodeExecutionEnv({ cwd: stateDir });
    const store = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
    const record: TrustedDeviceRecord = {
      id: 'device-1',
      identityPublicKey: 'identity',
      stepUpPublicKey: 'stepup',
      label: 'Phone',
      platform: 'android',
      createdAt: 1,
      lastSeenAt: 1,
      nativePush: { platform: 'android', token: 'fcm-token' },
    };
    expect(await store.saveTrustedDevice(record)).toBe(true);
    expect((await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context)).trustedDevices()).toEqual([
      record,
    ]);
    const file = path.join(stateDir, 'trusted-devices.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const before = fs.readFileSync(file, 'utf8');
    const rename = vi.spyOn(env, 'renameFile').mockImplementation(async () => {
      throw new Error('disk failure');
    });
    try {
      expect(await store.saveTrustedDevice({ ...record, lastSeenAt: 50 })).toBe(false);
      expect(await store.removeTrustedDevice(record.id)).toBe(false);
      expect(store.trustedDevices()).toEqual([record]);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    } finally {
      rename.mockRestore();
    }
    expect(fs.readdirSync(stateDir)).toEqual(['trusted-devices.json']);
    expect(await store.removeTrustedDevice(record.id)).toBe(true);
  });

  it('repairs a permissive file on load', async () => {
    const stateDir = directory();
    const env = new NodeExecutionEnv({ cwd: stateDir });
    const settingsPath = path.join(stateDir, 'remote-access.json');
    fs.writeFileSync(settingsPath, '{}\n', { mode: 0o644 });
    fs.chmodSync(settingsPath, 0o644);
    const onNotice = vi.fn();
    await createRemoteAccessStoreAsync(
      env,
      { path: hostPath, stateDir, hostProcess: nodePlatform.hostProcess, onNotice },
      context,
    );
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    expect(onNotice).toHaveBeenCalledWith(`tightened permissions on ${settingsPath}`);
  });

  it('keeps every passkey when saves run concurrently', async () => {
    const stateDir = directory();
    const env = new NodeExecutionEnv({ cwd: stateDir });
    const store = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
    const ids = Array.from({ length: 12 }, (_, index) => `key-${String(index)}`);
    await Promise.all(ids.map((id) => store.saveCredential(credential(id))));
    const reopened = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
    expect(reopened.credentials().map((held) => held.id)).toEqual(ids);
    expect(fs.readdirSync(stateDir)).toEqual(['credentials.json']);
  });
});

it('async trusted-device round trip retains person and accountDeviceKeyId, and hub ownership survives restart', async () => {
  const stateDir = directory();
  const env = new NodeExecutionEnv({ cwd: stateDir });
  const store = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
  const person = { issuer: 'https://identity.test', subject: 'person' };
  const record: TrustedDeviceRecord = {
    id: 'device',
    identityPublicKey: 'identity',
    stepUpPublicKey: 'step-up',
    label: 'Phone',
    platform: 'ios',
    createdAt: 1,
    lastSeenAt: 1,
    person,
    accountDeviceKeyId: 'account-device',
  };
  expect(await store.saveTrustedDevice(record)).toBe(true);
  expect(await store.hubTrust.save({ owner: person, pins: [], usedProofs: [] })).toBe(true);
  const reopened = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
  expect(reopened.trustedDevices()).toEqual([record]);
  expect(reopened.hubTrust.read().owner).toEqual(person);
  expect(fs.statSync(path.join(stateDir, 'hub-trust.json')).mode & 0o777).toBe(0o600);
});

it('durably drops only push registrations bound to a removed enrollment', async () => {
  const stateDir = directory();
  const env = new NodeExecutionEnv({ cwd: stateDir });
  const store = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
  const person = { issuer: 'https://issuer.example', subject: 'owner' };
  const record: TrustedDeviceRecord = {
    id: 'old',
    identityPublicKey: 'identity',
    stepUpPublicKey: 'stepup',
    label: 'Phone',
    platform: 'android',
    createdAt: 1,
    lastSeenAt: 1,
    person,
    accountDeviceKeyId: 'account',
    nativePush: { platform: 'android', token: 'old-token' },
  };
  await store.saveTrustedDevice(record);
  await store.saveTrustedDevice({ ...record, id: 'fresh', nativePushEnrollment: { ...person, generation: 2 } });
  expect(
    await store.hubTrust.save({ ...store.hubTrust.read(), removedEnrollments: [{ ...person, generation: 1 }] }),
  ).toBe(true);
  expect(store.trustedDevices()[0].nativePush).toBeUndefined();
  expect(store.trustedDevices()[1].nativePush).toEqual(record.nativePush);
  const reopened = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
  expect(reopened.trustedDevices()[0].nativePush).toBeUndefined();
  expect(reopened.trustedDevices()[1].nativePushEnrollment?.generation).toBe(2);
});

it('does not publish settings if persistence fails', async () => {
  const stateDir = directory();
  const env = new NodeExecutionEnv({ cwd: stateDir });
  const store = await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, context);
  const before = store.settings();
  vi.spyOn(env, 'renameFile').mockRejectedValue(new Error('disk failure'));
  await store.save({ ...before, sessionExpiryEnabled: !before.sessionExpiryEnabled });
  expect(store.settings()).toEqual(before);
});
