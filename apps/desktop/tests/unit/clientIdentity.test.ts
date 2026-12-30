import { describe, expect, it, vi } from 'vitest';

import { createDesktopClientIdentity } from '../../src/services/clientIdentity';

function storage() {
  let saved: unknown;
  let nextId = 0;
  return {
    read: async () => saved,
    write: async (value: unknown) => {
      saved = structuredClone(value);
    },
    randomId: () => `desktop-${++nextId}`,
    hostname: 'Workstation',
    now: () => 10,
  };
}

describe('desktop installation identity', () => {
  it('persists a device without a window instance and restores it on another app run', async () => {
    const store = storage();
    const first = await createDesktopClientIdentity(store);
    expect(first.current()).toMatchObject({ clientKind: 'desktop', deviceName: 'Workstation' });
    expect(first.current()).not.toHaveProperty('instanceId');
    await first.updateName('Desk', 20);
    const second = await createDesktopClientIdentity(store);
    expect(second.current()).toEqual(first.current());
    expect(second.persistent()).toBe(true);
  });

  it('serializes renames and keeps the newer name', async () => {
    const identity = await createDesktopClientIdentity(storage());
    await Promise.all([identity.updateName('Newer', 30), identity.updateName('Older', 20)]);
    expect(identity.current().deviceName).toBe('Newer');
    await expect(identity.updateName(' ')).rejects.toThrow('device name');
    await expect(identity.updateName('Desk', NaN)).rejects.toThrow('timestamp');
  });

  it('adopts the host name on an equal timestamp and skips an unchanged one', async () => {
    const store = storage();
    const identity = await createDesktopClientIdentity(store);
    await identity.updateName('Desk', 20);
    const write = vi.spyOn(store, 'write');
    await identity.updateName('Desk', 20);
    expect(write).not.toHaveBeenCalled();
    await identity.updateName('Host desk', 20);
    expect(identity.current()).toMatchObject({ deviceName: 'Host desk', nameUpdatedAt: 20 });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('reports unavailable persistence without borrowing pairing or account identities', async () => {
    const store = storage();
    store.read = async () => {
      throw new Error('denied');
    };
    const identity = await createDesktopClientIdentity(store);
    expect(identity.persistent()).toBe(false);
    const id = identity.current().deviceId;
    await identity.updateName('Offline desk');
    expect(identity.current()).toMatchObject({ deviceId: id, deviceName: 'Offline desk' });
  });
});
