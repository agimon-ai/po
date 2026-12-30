import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import {
  LATENT_SOURCE,
  publishEnvironmentLatentOffers,
  environmentLatentOffers,
} from '../../src/services/latentOffers';

const sel = (modes: string[] = []): PoHeadlessSelection =>
  ({ domains: [], state: { mode: modes } }) as unknown as PoHeadlessSelection;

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

describe('environment latent offers', () => {
  it('lists mode-gated namespaces as catalog-only offers', () => {
    const offers = environmentLatentOffers(sel(['help']));
    expect(offers.find((offer) => offer.id === 'namespace:environmentAdmin')).toMatchObject({
      kind: 'namespace',
      source: '@agimon-ai/po-environment',
      active: true,
      requestVia: 'modes.enable',
      when: { state: { mode: 'help' } },
      unlocks: ['environmentAdmin'],
    });
    expect(environmentLatentOffers(sel()).every((offer) => !offer.active)).toBe(true);
  });

  it('registers under its source, disposes, and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishEnvironmentLatentOffers(present.scope, () => sel());
    expect(await present.readers.get(LATENT_SOURCE)?.()).toHaveLength(environmentLatentOffers(sel()).length);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishEnvironmentLatentOffers(absent.scope, () => sel())();
    expect(absent.readers.size).toBe(0);
  });
});
