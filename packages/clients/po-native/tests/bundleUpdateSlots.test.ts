import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));

import { createSlotAssetReferences, descriptorOf, nativeSlotChanges } from '../src/services/bundleUpdates';

const descriptor = (pluginFingerprints?: Record<string, string>, plugins = ['a', 'b']) =>
  descriptorOf({
    id: 'c1',
    revision: 1,
    pluginEntries: plugins.map((id) => [id, `/${id}.js`]),
    plugins,
    ...(pluginFingerprints === undefined ? {} : { pluginFingerprints }),
  })!;

describe('native per-plugin refresh', () => {
  it('keeps plugin fingerprints and rejects malformed ones', () => {
    expect(descriptor({ a: '1', b: '2' }).pluginFingerprints).toEqual({ a: '1', b: '2' });
    expect(descriptor().pluginFingerprints).toBeUndefined();
    expect(descriptorOf({ id: 'c', revision: 1, pluginEntries: [], plugins: [], pluginFingerprints: { a: 1 } })).toBe(
      undefined,
    );
  });

  it('names only the edited plugin as changed and falls back without fingerprints', () => {
    expect(nativeSlotChanges(descriptor({ a: '1', b: '2' }), descriptor({ a: '1', b: '3' }))).toEqual({
      unchanged: ['a'],
      changed: ['b'],
      added: [],
      removed: [],
    });
    expect(nativeSlotChanges(descriptor(), descriptor({ a: '1', b: '2' }))).toBeUndefined();
  });

  it('releases a generation only when the last plugin mounted from it leaves', () => {
    const release = vi.fn();
    const refs = createSlotAssetReferences(release);
    refs.mount('a', 'gen1');
    refs.mount('b', 'gen1');
    refs.mount('b', 'gen2');
    expect(release).not.toHaveBeenCalled();
    expect(refs.holders('gen1')).toBe(1);
    refs.unmount('a');
    expect(release).toHaveBeenCalledWith('gen1');
    refs.unmount('b');
    expect(release).toHaveBeenLastCalledWith('gen2');
    expect(release).toHaveBeenCalledTimes(2);
  });
});
