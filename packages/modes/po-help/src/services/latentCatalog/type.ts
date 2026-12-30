import type { PoLatentCatalog } from '@agimon-ai/po-core/latentCatalog';

export interface LatentCatalogOptions {
  /** Most offers `list` returns. Defaults to {@link LATENT_CATALOG_LIMIT}. */
  readonly limit?: number;
}

export type LatentCatalogService = PoLatentCatalog;

export const LATENT_CATALOG_LIMIT = 500;
