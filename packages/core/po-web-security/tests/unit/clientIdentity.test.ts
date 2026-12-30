import { describe, expect, it, vi } from 'vitest';

import {
  bindClientMetadata,
  clientMetadata,
  createBrowserClientIdentity,
  createClientIdentity,
  refreshClientDeviceName,
  updateClientDeviceName,
} from '../../src/services/clientIdentity';
import type { BrowserIdentityOptions, IdentityRecord } from '../../src/services/clientIdentity/type';

function fixture() {
  const local = new Map<string, string>();
  const claims = new Set<string>();
  const notifications = new Set<() => void>();
  let sequence = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const storage = (map: Map<string, string>) => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  });
  const options = (session = new Map<string, string>()): BrowserIdentityOptions<IdentityRecord> => ({
    initial: { deviceId: `device-${++sequence}`, deviceName: 'Laptop', nameUpdatedAt: 1 },
    localStorage: storage(local),
    sessionStorage: storage(session),
    randomId: () => `instance-${++sequence}`,
    isToken: (value) => typeof value === 'string' && value.startsWith('instance-'),
    normalizeName: (value) =>
      typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 64 ? value.trim() : undefined,
    now: () => 10,
    parse: (value) =>
      typeof value === 'object' && value !== null && 'deviceId' in value ? (value as IdentityRecord) : undefined,
    exclusive: (_key, operation) => {
      const result = tail.then(operation);
      tail = result.catch(() => undefined);
      return result;
    },
    claimInstance: async (id) => {
      if (claims.has(id)) return false;
      claims.add(id);
      return true;
    },
    onStorage: (listener) => {
      notifications.add(listener);
      return () => notifications.delete(listener);
    },
  });
  return {
    local,
    claims,
    options,
    notify: () => {
      for (const listener of notifications) listener();
    },
  };
}

describe('client identity ownership', () => {
  it('caches only the current device canonical name from an admitted registry refresh', async () => {
    const identity = await createBrowserClientIdentity(fixture().options());
    const deviceId = identity.current().deviceId;
    await refreshClientDeviceName(identity, async () =>
      Response.json({
        devices: [
          { deviceId: 'other-device', deviceName: 'Other', nameUpdatedAt: 30 },
          { deviceId, deviceName: 'Canonical', nameUpdatedAt: 20 },
        ],
      }),
    );
    expect(identity.current()).toMatchObject({ deviceName: 'Canonical', nameUpdatedAt: 20 });
    await refreshClientDeviceName(identity, async () =>
      Response.json({ devices: [{ deviceId, deviceName: 'Stale', nameUpdatedAt: 10 }] }),
    );
    expect(identity.current().deviceName).toBe('Canonical');
    await refreshClientDeviceName(identity, async () => new Response(null, { status: 404 }));
    await expect(refreshClientDeviceName(identity, async () => new Response(null, { status: 500 }))).rejects.toThrow(
      'refresh failed',
    );
    identity.dispose();
  });
  it('adopts an equal-timestamp canonical correction but never an older name', async () => {
    const f = fixture();
    const identity = await createBrowserClientIdentity(f.options());
    const otherTab = await createBrowserClientIdentity(f.options());
    await identity.updateName('Host correction', 1);
    expect(identity.current()).toMatchObject({ deviceName: 'Host correction', nameUpdatedAt: 1 });
    f.notify();
    expect(otherTab.current()).toMatchObject({ deviceName: 'Host correction', nameUpdatedAt: 1 });
    await identity.updateName('Older', 0);
    expect(identity.current().deviceName).toBe('Host correction');
    identity.dispose();
    otherTab.dispose();
  });
  it('routes canonical updates to the active shell and fences old disposers', async () => {
    const oldUpdate = vi.fn(async () => undefined);
    const update = vi.fn(async () => undefined);
    const first = bindClientMetadata(() => 'old', oldUpdate);
    const second = bindClientMetadata(() => 'new', update);
    first();
    await updateClientDeviceName('Canonical', 7);
    expect(update).toHaveBeenCalledWith('Canonical', 7);
    expect(oldUpdate).not.toHaveBeenCalled();
    second();
    await expect(updateClientDeviceName('Unavailable', 8)).rejects.toThrow('unavailable');
  });
  it('reads fresh encoded metadata and never lets an older disposer remove a new shell binding', () => {
    let value = 'first';
    const first = bindClientMetadata(() => value);
    expect(clientMetadata()).toBe('first');
    value = 'renamed';
    expect(clientMetadata()).toBe('renamed');
    const second = bindClientMetadata(() => 'replacement');
    first();
    expect(clientMetadata()).toBe('replacement');
    second();
    expect(clientMetadata()).toBeUndefined();
  });
  it('serializes simultaneous tab initialization, and never persists an instance with the device', async () => {
    const f = fixture();
    const [a, b] = await Promise.all([
      createBrowserClientIdentity(f.options()),
      createBrowserClientIdentity(f.options()),
    ]);
    expect(a.current().deviceId).toBe(b.current().deviceId);
    expect(a.current().instanceId).not.toBe(b.current().instanceId);
    expect(JSON.parse([...f.local.values()][0]!)).not.toHaveProperty('instanceId');
    expect(a.persistent()).toBe(true);
    a.dispose();
    b.dispose();
  });

  it('replaces a cloned session instance but reuses an unclaimed reload instance', async () => {
    const f = fixture();
    const session = new Map<string, string>();
    const first = await createBrowserClientIdentity(f.options(session));
    const clone = await createBrowserClientIdentity(f.options(new Map(session)));
    expect(clone.current().instanceId).not.toBe(first.current().instanceId);
    f.claims.delete(first.current().instanceId!);
    const reload = await createBrowserClientIdentity(f.options(session));
    expect(reload.current().instanceId).toBe(first.current().instanceId);
    expect(reload.current().deviceId).toBe(first.current().deviceId);
    first.dispose();
    clone.dispose();
    reload.dispose();
  });

  it('adopts a newer canonical name across tabs and rejects stale names', async () => {
    const f = fixture();
    const a = await createBrowserClientIdentity(f.options());
    const b = await createBrowserClientIdentity(f.options());
    const listener = vi.fn();
    const unsubscribe = b.subscribe(listener);
    await a.updateName(' Living room ', 25);
    f.notify();
    expect(b.current().deviceName).toBe('Living room');
    expect(listener).toHaveBeenCalledOnce();
    await b.updateName('stale', 24);
    expect(b.current().deviceName).toBe('Living room');
    await b.updateName('Office');
    f.notify();
    expect(a.current().deviceName).toBe('Office');
    expect(a.current().nameUpdatedAt).toBe(26);
    await expect(a.updateName(' ')).rejects.toThrow('device name');
    await expect(a.updateName('name', NaN)).rejects.toThrow('timestamp');
    unsubscribe();
    a.dispose();
    b.dispose();
  });

  it('keeps a stable in-memory fallback when storage or coordination is unavailable', async () => {
    const f = fixture();
    const options = f.options();
    options.exclusive = async () => {
      throw new Error('denied');
    };
    options.sessionStorage.getItem = () => {
      throw new Error('denied');
    };
    const identity = await createBrowserClientIdentity(options);
    const initial = identity.current();
    expect(identity.persistent()).toBe(false);
    await identity.updateName('Offline');
    expect(identity.current()).toMatchObject({
      deviceId: initial.deviceId,
      instanceId: initial.instanceId,
      deviceName: 'Offline',
    });
    identity.dispose();
  });

  it('survives a later write failure and keeps snapshots detached', async () => {
    let saved: unknown;
    let fail = false;
    const identity = await createClientIdentity<IdentityRecord>({
      initial: { deviceId: 'installation', deviceName: 'Phone', nameUpdatedAt: 1, instanceId: 'run' },
      read: async () => saved,
      write: async (value) => {
        if (fail) throw new Error('full');
        saved = value;
      },
      parse: (value) => value as IdentityRecord | undefined,
      normalizeName: (value) => (typeof value === 'string' ? value : undefined),
      now: () => 2,
      exclusive: (operation) => operation(),
    });
    expect(saved).not.toHaveProperty('instanceId');
    fail = true;
    await identity.updateName('New phone');
    expect(identity.persistent()).toBe(false);
    expect(identity.current().deviceName).toBe('New phone');
    identity.current().deviceId = 'not retained';
    expect(identity.current().deviceId).toBe('installation');
  });
});
