import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import {
  publishReviewLatentOffers,
  REVIEW_LATENT_SOURCE,
  reviewLatentOffers,
} from '../../../src/services/latentOffers';
import type { ReviewsConfigSnapshot } from '../../../src/services/reviewsConfig/type';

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

const snapshot = {
  status: 'ok',
  policyReadable: true,
  policyRevision: 'r1',
  hasCodeLintKeys: false,
  rules: { 'no-force-push': { match: { subject: 'bash' }, severity: 'error', before: 'secret prompt text' } },
} as unknown as ReviewsConfigSnapshot;

describe('review latent offers', () => {
  it('lists review rules as metadata only', () => {
    const [offer] = reviewLatentOffers(snapshot);
    expect(offer).toMatchObject({ id: 'review:no-force-push', kind: 'settled-artifact', active: true });
    expect(JSON.stringify(offer)).not.toContain('secret prompt text');
  });

  it('registers, disposes, and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishReviewLatentOffers(present.scope, { load: async () => snapshot });
    expect(await present.readers.get(REVIEW_LATENT_SOURCE)?.()).toHaveLength(1);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishReviewLatentOffers(absent.scope, { load: async () => snapshot })();
    expect(absent.readers.size).toBe(0);
  });
});
