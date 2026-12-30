import { describe, expect, it } from 'vitest';

import { parseWebMetadata } from '../../src/builders/server/bundlerService';
import { declaredPluginsOf } from '../../src/builders/web/webPluginManifest';
const metadata = {
  version: 1,
  slots: [
    { name: 'activity.style', scope: 'session', description: 'Style panels.', parent: 'activity', kind: 'component' },
  ],
  fills: [{ id: 'Help', slot: 'activity.style', scope: 'session', placement: 'verified' }],
  diagnostics: ['Cross-package parent unavailable locally.'],
};

describe('manifest web metadata boundary', () => {
  it('freezes bounded descriptions for web-only plugin generations without a server declaration', async () => {
    const source = structuredClone(metadata);
    const plugins = await declaredPluginsOf(
      '/unused-web-only-package',
      {
        name: '@example/only-web',
        poWeb: { pluginId: 'only-web', client: './web.mjs', scopes: ['session'], brain: source },
      },
      false,
    );
    expect(plugins[0]?.brain).toEqual({ packageName: '@example/only-web', metadata });
    source.fills[0]!.id = 'changed';
    expect(plugins[0]?.brain?.metadata.fills[0]?.id).toBe('Help');
  });

  it('rejects the retired global scope and tells plugin authors how to migrate', async () => {
    await expect(
      declaredPluginsOf(
        '/unused-web-only-package',
        {
          poWeb: { pluginId: 'only-web', client: './web.mjs', scopes: ['global'] },
        },
        false,
      ),
    ).rejects.toThrow("The 'global' scope was renamed to 'host'; resync the plugin.");
  });

  it('retains descriptive data, not unknown fields or browser implementations', () => {
    const parsed = parseWebMetadata({ ...metadata, browser: 'must not retain' });
    expect(parsed).toEqual(metadata);
    expect(parsed).not.toBe(metadata);
    expect(parsed?.slots[0]).not.toBe(metadata.slots[0]);
  });

  it.each([
    undefined,
    null,
    {},
    { ...metadata, version: 2 },
    { ...metadata, slots: [{ name: 'x', scope: 'session', kind: 'function' }] },
    { ...metadata, fills: [{ id: 'Help', scope: 'session', slot: null, placement: 'verified' }] },
    { ...metadata, diagnostics: [123] },
    { ...metadata, diagnostics: ['x'.repeat(16_385)] },
    { ...metadata, fills: Array(4097).fill(metadata.fills[0]) },
  ])('leaves old, malformed and oversized metadata unavailable: %s', (input) => {
    expect(parseWebMetadata(input)).toBeUndefined();
  });

  it('enforces the serialized metadata limit in UTF-8 bytes, not string code units', () => {
    const input = { ...metadata, diagnostics: Array(4096).fill('水'.repeat(100)) };
    expect(parseWebMetadata(input) === undefined).toBe(true);
  });

  it('retains unverified placement without converting it to evidence', () => {
    expect(
      parseWebMetadata({
        ...metadata,
        fills: [{ id: 'dynamic', slot: null, scope: 'workspace', placement: 'unverified' }],
      })?.fills,
    ).toEqual([{ id: 'dynamic', slot: null, scope: 'workspace', placement: 'unverified' }]);
  });
});
