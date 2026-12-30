import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import { LINT_LATENT_SOURCE, lintLatentOffers, publishLintLatentOffers } from '../../src/services/latentOffers';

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

describe('lint latent offers', () => {
  it('publishes one static rule-set offer', () => {
    expect(lintLatentOffers()).toEqual([
      expect.objectContaining({ id: 'lint:rules', kind: 'settled-artifact', guide: 'codemode-how-to-lint' }),
    ]);
  });

  it('registers, disposes, and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishLintLatentOffers(present.scope);
    expect(await present.readers.get(LINT_LATENT_SOURCE)?.()).toHaveLength(1);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishLintLatentOffers(absent.scope)();
    expect(absent.readers.size).toBe(0);
  });
});
