import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
  getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => void store.set(key, value)),
}));

import * as SecureStore from 'expo-secure-store';

import {
  CLOUD_HOSTS_KEY,
  ensureCloudHost,
  isCloudHost,
  loadCloudHosts,
  removeCloudHost,
  renameCloudHost,
  syncCloudComputers,
} from '../src/services/cloudHosts';

const person = { issuer: 'https://identity.example.com', subject: 'person' };
const input = { origin: 'https://identity.example.com', person, networkId: 'org-1' };

beforeEach(() => {
  store.clear();
  vi.mocked(SecureStore.setItemAsync).mockClear();
});

describe('cloud host storage', () => {
  it('saves one record per person and org under its own key, apart from paired hosts', async () => {
    const host = await ensureCloudHost(input);
    expect(host).toMatchObject({ kind: 'cloud', label: 'Po Cloud', federationHostId: 'po-cloud', networkId: 'org-1' });
    expect(isCloudHost(host)).toBe(true);
    expect(isCloudHost({ id: 'paired', origin: 'https://computer.example' })).toBe(false);
    await expect(ensureCloudHost(input)).resolves.toEqual(host);
    const other = await ensureCloudHost({ ...input, networkId: 'org-2' });
    expect(other.id).not.toBe(host.id);
    expect(await loadCloudHosts()).toEqual([host, other]);
    expect([...store.keys()]).toEqual([CLOUD_HOSTS_KEY]);
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(CLOUD_HOSTS_KEY, expect.any(String), {
      keychainAccessible: 'when-unlocked-this-device-only',
    });
  });

  it('starts empty and refuses a damaged list instead of guessing', async () => {
    await expect(loadCloudHosts()).resolves.toEqual([]);
    store.set(CLOUD_HOSTS_KEY, JSON.stringify([{ kind: 'cloud', id: 'not-a-uuid' }]));
    await expect(loadCloudHosts()).rejects.toThrow('invalid');
    store.set(CLOUD_HOSTS_KEY, JSON.stringify({}));
    await expect(loadCloudHosts()).rejects.toThrow('invalid');
  });

  it('refuses a non-HTTPS origin or malformed org', async () => {
    await expect(ensureCloudHost({ ...input, origin: 'http://identity.example.com' })).rejects.toThrow('invalid');
    await expect(ensureCloudHost({ ...input, networkId: 'bad org/id' })).rejects.toThrow('invalid');
    expect(store.size).toBe(0);
  });

  it('renames with a valid name and removes only the chosen record', async () => {
    const host = await ensureCloudHost(input);
    const other = await ensureCloudHost({ ...input, networkId: 'org-2' });
    await expect(renameCloudHost(host.id, ' padded ')).rejects.toThrow('1 to 64');
    await expect(renameCloudHost(host.id, 'Work cloud')).resolves.toMatchObject({ displayName: 'Work cloud' });
    await expect(renameCloudHost('33333333-3333-4333-8333-333333333333', 'Gone')).rejects.toThrow('no longer saved');
    await removeCloudHost(host.id);
    expect(await loadCloudHosts()).toEqual([other]);
  });

  it('keeps the personal workspace, filling it into a record saved without one', async () => {
    const old = await ensureCloudHost(input);
    expect(old.workspaceId).toBeUndefined();
    const updated = await ensureCloudHost({ ...input, workspaceId: 'ws-1' });
    expect(updated).toEqual({ ...old, workspaceId: 'ws-1' });
    await expect(ensureCloudHost({ ...input, workspaceId: 'ws-2' })).resolves.toEqual(updated);
    expect(await loadCloudHosts()).toEqual([updated]);
    await expect(ensureCloudHost({ ...input, networkId: 'org-2', workspaceId: 'bad ws/id' })).rejects.toThrow(
      'invalid',
    );
  });

  it('isolates hosted workspace snapshots and preserves the saved workspace on invalid selection', async () => {
    const hosted = { ...input, hosted: { apiPrefix: '/hosts/cloud' } };
    const first = await ensureCloudHost({ ...hosted, workspaceId: 'ws-1' });
    await expect(ensureCloudHost({ ...hosted, workspaceId: 'bad ws/id' })).rejects.toThrow('invalid');
    expect(await loadCloudHosts()).toEqual([first]);
    const next = await ensureCloudHost({ ...hosted, workspaceId: 'ws-2' });
    expect(next.id).not.toBe(first.id);
    expect(next.workspaceId).toBe('ws-2');
    await expect(ensureCloudHost({ ...hosted, workspaceId: 'ws-2' })).resolves.toEqual(next);
    expect(await loadCloudHosts()).toEqual([next]);
  });
  it('serializes concurrent creations so neither write is lost', async () => {
    const [first, second] = await Promise.all([
      ensureCloudHost(input),
      ensureCloudHost({ ...input, networkId: 'org-2' }),
    ]);
    expect(await loadCloudHosts()).toEqual([first, second]);
  });

  it('keeps the Cloud service separate and reconciles only its signed-in computer list', async () => {
    const hosted = { apiPrefix: '/hosts/cloud' };
    const cloud = await ensureCloudHost({ ...input, hosted });
    const other = await ensureCloudHost({ ...input, person: { ...person, subject: 'other' }, hosted });
    const a = { hostId: `relay-${'A'.repeat(43)}`, label: 'Mac', generation: 1, online: true };
    const b = { hostId: `relay-${'B'.repeat(43)}`, label: 'Mac', generation: 1, online: false };
    const [first, second] = await syncCloudComputers(cloud, { computers: [a, b] });
    expect(new Set([cloud.id, first!.id, second!.id]).size).toBe(3);
    await expect(ensureCloudHost({ ...input, hosted })).resolves.toEqual(cloud);
    await renameCloudHost(first!.id, 'Studio');
    const next = await syncCloudComputers(cloud, { computers: [{ ...a, generation: 2 }] });
    expect(next).toEqual([{ ...first, displayName: 'Studio', computer: { hostId: a.hostId, generation: 2 } }]);
    await expect(syncCloudComputers(cloud, { computers: [b, { ...a, generation: 0 }] })).rejects.toThrow('Invalid');
    expect(await loadCloudHosts()).toEqual([cloud, other, ...next]);
  });

  it('keeps scoped listing metadata across restart without upgrading old computers', async () => {
    const cloud = await ensureCloudHost({ ...input, hosted: { apiPrefix: '/hosts/cloud' } });
    const computer = {
      hostId: 'relay-' + 'B'.repeat(43),
      generation: 2,
      protocolVersion: 1,
      state: 'online',
      authorizedCount: 21,
      grantEpoch: 'epoch-1',
    };
    await syncCloudComputers(cloud, { computers: [{ ...computer, label: 'Studio Mac', online: true }] });
    expect((await loadCloudHosts())[1]?.computer).toEqual(computer);
    const [stopped] = await syncCloudComputers(cloud, {
      computers: [{ ...computer, label: 'Studio Mac', state: 'host_stopped', terminal: 'host_stopped', online: false }],
    });
    expect(stopped?.computer?.terminal).toBe('host_stopped');
  });
  it('keeps a listed bundle signer, and drops one that is not a plain key', async () => {
    const cloud = await ensureCloudHost({ ...input, hosted: { apiPrefix: '/hosts/cloud' } });
    const base = { label: 'Mac', generation: 1, online: true };
    const [keyed, odd] = await syncCloudComputers(cloud, {
      computers: [
        { ...base, hostId: `relay-${'A'.repeat(43)}`, publicKey: 'key_1-A' },
        { ...base, hostId: `relay-${'B'.repeat(43)}`, publicKey: 'not a key' },
      ],
    });
    expect(keyed!.computer).toEqual({ hostId: `relay-${'A'.repeat(43)}`, generation: 1, publicKey: 'key_1-A' });
    expect(odd!.computer).toEqual({ hostId: `relay-${'B'.repeat(43)}`, generation: 1 });
  });

  it('keeps why a listed computer is offline across restarts, and drops a reason that is not a time', async () => {
    const cloud = await ensureCloudHost({ ...input, hosted: { apiPrefix: '/hosts/cloud' } });
    const base = { label: 'Mac', generation: 1, online: false };
    const at = '2026-11-22T00:00:00.000Z';
    const [limited, odd] = await syncCloudComputers(cloud, {
      computers: [
        { ...base, hostId: `relay-${'A'.repeat(43)}`, closedAtLimit: at },
        { ...base, hostId: `relay-${'B'.repeat(43)}`, closedAtLimit: 'soon' },
      ],
    });
    expect(limited!.closedAtLimit).toBe(at);
    expect(odd!.closedAtLimit).toBeUndefined();
    expect((await loadCloudHosts()).find((host) => host.id === limited!.id)?.closedAtLimit).toBe(at);
  });
});
