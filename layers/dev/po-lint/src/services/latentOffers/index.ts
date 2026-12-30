import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

export const LINT_LATENT_SOURCE = '@agimon-ai/po-lint';

/** One static settled-artifact offer: rule sets load per folder, so po-lint lists none here. Metadata only. */
export const LINT_RULES_OFFER: PoLatentOffer = {
  id: 'lint:rules',
  kind: 'settled-artifact',
  label: 'Lint rule sets (po-lint.config.yaml, .po-lint/config.yaml)',
  description: 'Architectural lint rules and patterns that apply per folder. Inspect them with lint.patterns.',
  source: LINT_LATENT_SOURCE,
  active: true,
  activationHint: "lint.patterns({ files: ['path/to/file.ts'] })",
  guide: 'codemode-how-to-lint',
  unlocks: ['lint.patterns', 'lint.check'],
};

export function lintLatentOffers(): readonly PoLatentOffer[] {
  return [LINT_RULES_OFFER];
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishLintLatentOffers(scope: Pick<PoServerScopeService, 'follow'>): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) => catalog.register(LINT_LATENT_SOURCE, lintLatentOffers));
}
