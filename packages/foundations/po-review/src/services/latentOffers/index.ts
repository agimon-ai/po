import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { ReviewsConfigLoader, ReviewsConfigSnapshot } from '../reviewsConfig/type';

export const REVIEW_LATENT_SOURCE = '@agimon-ai/po-review';
const MAX_RULES = 50;

/** Configured review rules as settled artifacts: id, severity and subject only, never rule text. */
export function reviewLatentOffers(snapshot: ReviewsConfigSnapshot): readonly PoLatentOffer[] {
  return Object.entries(snapshot.rules)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_RULES)
    .map(([id, rule]): PoLatentOffer => ({
      id: `review:${id}`,
      kind: 'settled-artifact',
      label: id,
      description: `${rule.severity} review of ${rule.match.subject}`,
      source: REVIEW_LATENT_SOURCE,
      active: snapshot.policyReadable,
      guide: 'codemode-how-to-review',
    }));
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishReviewLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  loader: Pick<ReviewsConfigLoader, 'load'>,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(REVIEW_LATENT_SOURCE, async (signal) => reviewLatentOffers(await loader.load(signal))),
  );
}
