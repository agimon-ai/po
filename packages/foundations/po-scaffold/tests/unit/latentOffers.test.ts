import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import { publishScaffoldLatentOffers, scaffoldLatentOffers } from '../../src/services/latentOffers';
import type { ScaffoldSetView } from '../../src/types/scaffold';

function fakeScope(present: boolean) {
  const readers = new Map<string, PoLatentOfferReader>();
  const catalog: PoLatentCatalog = {
    register(source, read) {
      readers.set(source, read);
      return () => readers.delete(source);
    },
    list: async () => [],
  };
  const scope = {
    follow: (_contract: unknown, attach: (value: PoLatentCatalog) => (() => void) | void) => {
      if (!present) return () => {};
      const cleanup = attach(catalog);
      return () => cleanup?.();
    },
  } as unknown as Pick<PoServerScopeService, 'follow'>;
  return { scope, readers };
}

const sel = (modes: string[] = []): PoHeadlessSelection =>
  ({ domains: ['web'], state: { mode: modes } }) as unknown as PoHeadlessSelection;

const set = {
  id: 'docs',
  label: 'Documents',
  description: 'Reports',
  origin: 'builtin',
  enabled: true,
  templates: [],
} as unknown as ScaffoldSetView;

describe('scaffold latent offers', () => {
  it('lists template sets as settled artifacts and the scaffoldAuthor namespace', () => {
    const offers = scaffoldLatentOffers([set], sel(['help']));
    expect(offers[0]).toMatchObject({
      id: 'scaffold:docs',
      kind: 'settled-artifact',
      label: 'Documents',
      active: true,
    });
    expect(offers[0]).not.toHaveProperty('path');
    expect(offers[1]).toMatchObject({ id: 'namespace:scaffoldAuthor', kind: 'namespace', active: true });
  });

  it('only links the registered plugin owner, not a workspace override', () => {
    const owner = '@agimon-ai/po-style-system';
    const offers = scaffoldLatentOffers(
      [
        { ...set, origin: 'plugin', owner },
        { ...set, origin: 'workspace', owner },
        { ...set, origin: 'plugin' },
      ],
      sel(),
    );
    expect(offers[0]?.unlocks).toEqual(['plugin:' + owner]);
    expect(offers[1]?.unlocks).toBeUndefined();
    expect(offers[2]?.unlocks).toBeUndefined();
  });

  it('reads the library and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishScaffoldLatentOffers(
      present.scope,
      { list: async () => [set] },
      () => sel(),
      new AbortController().signal,
    );
    expect(await present.readers.get('@agimon-ai/po-scaffold')?.()).toHaveLength(2);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishScaffoldLatentOffers(absent.scope, { list: async () => [] }, () => sel(), new AbortController().signal)();
    expect(absent.readers.size).toBe(0);
  });
});
