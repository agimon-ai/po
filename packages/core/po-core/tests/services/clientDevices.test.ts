import { describe, expect, it } from 'vitest';

import type { PoClientDevice } from '../../src/schemas/clientDevices';
import type { PoClientMetadata } from '../../src/schemas/clientMetadata';
import { createClientDeviceRegistry } from '../../src/services/clientDevices';

const metadata: PoClientMetadata = {
  version: 1,
  deviceId: 'device-a',
  clientKind: 'web',
  deviceName: 'Original',
  nameUpdatedAt: 10,
};
function fixture() {
  let durable: PoClientDevice[] = [];
  let time = 100_000;
  let fail = false;
  let writes = 0;
  const storage = {
    load: async () => structuredClone(durable),
    save: async (records: PoClientDevice[]) => {
      if (fail) throw new Error('disk failed');
      writes++;
      durable = structuredClone(records);
    },
  };
  return {
    registry: createClientDeviceRegistry(storage, () => time),
    storage,
    tick: (n: number) => {
      time += n;
    },
    fail: () => {
      fail = true;
    },
    writes: () => writes,
  };
}
describe('host client devices', () => {
  it('renames an offline device durably and returns canonical values after restart', async () => {
    const f = fixture();
    await f.registry.observe(metadata);
    await f.registry.rename('device-a', ' Kitchen ');
    const restarted = createClientDeviceRegistry(f.storage, () => 100_000);
    expect((await restarted.get('device-a'))?.deviceName).toBe('Kitchen');
    expect((await restarted.observe({ ...metadata, deviceName: 'stale' })).deviceName).toBe('Kitchen');
    expect((await restarted.observe({ ...metadata, deviceName: 'tie', nameUpdatedAt: 100_000 })).deviceName).toBe(
      'Kitchen',
    );
  });
  it('accepts strictly newer names and clamps the future', async () => {
    const f = fixture();
    await f.registry.observe(metadata);
    expect((await f.registry.observe({ ...metadata, deviceName: 'new', nameUpdatedAt: 11 })).deviceName).toBe('new');
    expect((await f.registry.observe({ ...metadata, nameUpdatedAt: 999_999 })).nameUpdatedAt).toBe(100_000);
  });
  it('does not acknowledge or publish a failed rename', async () => {
    const f = fixture();
    await f.registry.observe(metadata);
    f.fail();
    await expect(f.registry.rename('device-a', 'lost')).rejects.toThrow('disk failed');
    expect((await f.registry.get('device-a'))?.deviceName).toBe('Original');
  });
  it('coalesces observations and flushes the latest last seen', async () => {
    const f = fixture();
    await f.registry.observe(metadata);
    for (let i = 0; i < 10; i++) {
      f.tick(1);
      await f.registry.observe(metadata);
    }
    expect(f.writes()).toBe(1);
    await f.registry.flush();
    expect(f.writes()).toBe(2);
    expect((await createClientDeviceRegistry(f.storage).get('device-a'))?.lastSeen).toBe(100_010);
  });
  it('persists new devices and name changes immediately, inside the observation interval', async () => {
    const f = fixture();
    await f.registry.observe(metadata);
    f.tick(1);
    await f.registry.observe({ ...metadata, deviceId: 'device-b' });
    f.tick(1);
    await f.registry.observe({ ...metadata, deviceName: 'Renamed', nameUpdatedAt: 11 });
    expect(f.writes()).toBe(3);
    const restarted = createClientDeviceRegistry(f.storage);
    expect((await restarted.get('device-a'))?.deviceName).toBe('Renamed');
    expect(await restarted.get('device-b')).toBeDefined();
  });
  it('bounds growth while retaining recently observed offline records', async () => {
    const f = fixture();
    for (let i = 0; i < 1025; i++) {
      f.tick(1);
      await f.registry.observe({ ...metadata, deviceId: `device-${i}` });
    }
    expect(await f.registry.list()).toHaveLength(1024);
    expect(await f.registry.get('device-0')).toBeUndefined();
    expect(await f.registry.get('device-1024')).toBeDefined();
  });
  it('keeps injected host/org stores isolated', async () => {
    const a = fixture();
    const b = fixture();
    await a.registry.observe(metadata);
    expect(await b.registry.list()).toEqual([]);
    expect(await a.registry.rename('missing', 'Name')).toBeUndefined();
    await expect(a.registry.rename('device-a', '\n')).rejects.toThrow('Invalid');
  });
});
