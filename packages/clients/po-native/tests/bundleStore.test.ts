import { expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({
  durable: new Map<string, Uint8Array>(),
  legacy: new Map<string, Uint8Array>(),
  enabled: true,
}));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('../modules/po-bundle-store', () => ({
  bundleStore: (scope: string) =>
    disk.enabled
      ? {
          read: async (path: string) => disk.durable.get(`${scope}/${path}`),
          write: async (path: string, bytes: Uint8Array) => void disk.durable.set(`${scope}/${path}`, bytes),
          remove: async (path: string) => void disk.durable.delete(`${scope}/${path}`),
          clear: async () => disk.durable.clear(),
          list: async () => [],
        }
      : undefined,
}));

const bundleCache = await import('../src/services/bundleCache');

it('uses the durable store directly when available without dual-reading or clearing legacy storage', async () => {
  disk.durable.clear();
  disk.legacy.clear();
  disk.enabled = true;
  const legacy = {
    read: async (path: string) => disk.legacy.get(path),
    write: (path: string, bytes: Uint8Array) => void disk.legacy.set(path, bytes),
    remove: (path: string) => void disk.legacy.delete(path),
    clear: () => disk.legacy.clear(),
  };
  const storage = bundleCache.bundleCacheStorage('host-1', legacy);
  disk.legacy.set('native-generation-1.json', new Uint8Array([1]));

  expect(await storage.read('native-generation-1.json')).toBeUndefined();
  await storage.write('modules/a', new Uint8Array([2]));
  expect(disk.durable.get('host-1/modules/a')).toEqual(new Uint8Array([2]));
  expect(disk.legacy.has('modules/a')).toBe(false);

  await storage.clear();
  expect(disk.durable.size).toBe(0);
  expect(disk.legacy.size).toBe(1);
});

it('falls back to legacy storage when the native bundle store is unavailable', async () => {
  disk.durable.clear();
  disk.legacy.clear();
  disk.enabled = false;
  const legacy = {
    read: async (path: string) => disk.legacy.get(path),
    write: (path: string, bytes: Uint8Array) => void disk.legacy.set(path, bytes),
    remove: (path: string) => void disk.legacy.delete(path),
    clear: () => disk.legacy.clear(),
  };
  const storage = bundleCache.bundleCacheStorage('host-1', legacy);
  await storage.write('modules/a', new Uint8Array([3]));
  expect(await storage.read('modules/a')).toEqual(new Uint8Array([3]));
});
