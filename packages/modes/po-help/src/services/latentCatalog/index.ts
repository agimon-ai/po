import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import {
  PO_LATENT_CATALOG_CONTRACT,
  type PoLatentOffer,
  type PoLatentOfferReader,
} from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { createTransactionRegistry, type DiCellFactory } from '@agimon-ai/po-core/serverTransaction';

import { HELP_MODE_ID, HELP_PACKAGE_SOURCE } from '../../constants/help';
import { LATENT_CATALOG_LIMIT, type LatentCatalogOptions, type LatentCatalogService } from './type';

export type { LatentCatalogOptions, LatentCatalogService } from './type';
export { LATENT_CATALOG_LIMIT } from './type';

/**
 * In-memory session latent catalog. Each source registers one reader; `list` merges every reader,
 * skips a reader that throws, keeps the first offer per id, sorts by id, and caps the result.
 */
export function createLatentCatalog(options: LatentCatalogOptions = {}, factory?: DiCellFactory): LatentCatalogService {
  const limit = options.limit ?? LATENT_CATALOG_LIMIT;
  const readers = new Map<string, { readonly read: PoLatentOfferReader }>();
  return createTransactionRegistry<typeof readers, LatentCatalogService>(factory, readers, (state) => ({
    register(source, read) {
      const entry = { read };
      state.update((current) => new Map(current).set(source, entry));
      return () => {
        if (state.aborted || state.read().get(source) !== entry) return;
        state.update((current) => {
          const next = new Map(current);
          next.delete(source);
          return next;
        });
      };
    },
    async list(signal) {
      const sources = [...state.read().entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const results = await Promise.all(
        sources.map(async ([, { read }]) => {
          try {
            const offers = await read(signal);
            return Array.isArray(offers) ? offers : [];
          } catch {
            // One broken source must not hide every other offer.
            return [];
          }
        }),
      );
      const byId = new Map<string, PoLatentOffer>();
      for (const offers of results)
        for (const offer of offers) if (typeof offer?.id === 'string' && !byId.has(offer.id)) byId.set(offer.id, offer);
      return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit);
    },
  }));
}

/**
 * The Help-gated code-mode namespaces this package binds only while Help mode is on. Catalog-only:
 * listing one here never binds it in exec or discover.
 */
export function helpLatentOffers(helpActive: boolean): readonly PoLatentOffer[] {
  return [
    {
      id: 'namespace:selfImprove',
      kind: 'namespace',
      label: 'selfImprove',
      description: 'Propose, validate, apply and roll back owner-approved changes to Help config, rules and skills.',
      source: HELP_PACKAGE_SOURCE,
      active: helpActive,
      requestVia: 'modes.enable',
      activationHint: `modes.enable({ id: '${HELP_MODE_ID}', reason })`,
      guide: 'codemode-how-to-self-improve',
      when: PO_HELP_WHEN,
      unlocks: ['selfImprove'],
    },
  ];
}

/**
 * Detached latent catalog offer describing the read-only `intelligence` inspection namespace
 * so it remains discoverable via Po Brain even when inactive or before Help mode is enabled.
 */
export function intelligenceLatentOffers(active: boolean): readonly PoLatentOffer[] {
  return [
    {
      id: 'namespace:intelligence',
      kind: 'namespace',
      label: 'intelligence',
      description: 'Read-only inspection of admitted proactive intelligence contributors and steering metadata.',
      source: '@agimon-ai/po-intelligence',
      active,
      guide: 'codemode-how-to-intelligence',
      unlocks: ['intelligence'],
    },
  ];
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishHelpLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  helpActive: () => boolean,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(HELP_PACKAGE_SOURCE, () => helpLatentOffers(helpActive())),
  );
}

const INTELLIGENCE_LATENT_SOURCE = `${HELP_PACKAGE_SOURCE}:intelligence`;

/** Softly follows the session latent catalog to publish the detached `intelligence` namespace offer. */
export function publishIntelligenceLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  intelligenceActive: () => boolean,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(INTELLIGENCE_LATENT_SOURCE, () => intelligenceLatentOffers(intelligenceActive())),
  );
}
