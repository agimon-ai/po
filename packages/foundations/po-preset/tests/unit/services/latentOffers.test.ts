import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import {
  presetLatentOffers,
  PRESET_LATENT_SOURCE,
  publishPresetLatentOffers,
} from '../../../src/services/latentOffers';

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

describe('preset latent offers', () => {
  it('lists layers as never approvable plus the modes namespace', () => {
    const offers = presetLatentOffers([{ layer: 'dev', packages: ['a', 'b'], active: false, approvable: true }], true);
    expect(offers).toEqual([
      expect.objectContaining({ id: 'extension-layer:dev', kind: 'extension-layer', active: false, approvable: false }),
      expect.objectContaining({ id: 'namespace:modes', kind: 'namespace', active: true, source: PRESET_LATENT_SOURCE }),
    ]);
    expect(offers[0]?.unavailableReason).toBeTruthy();
  });

  it('registers, disposes, and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishPresetLatentOffers(present.scope, () => ({ layers: [], modesNamespaceActive: false }));
    expect(await present.readers.get(PRESET_LATENT_SOURCE)?.()).toHaveLength(1);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishPresetLatentOffers(absent.scope, () => ({ layers: [], modesNamespaceActive: false }))();
    expect(absent.readers.size).toBe(0);
  });
});
