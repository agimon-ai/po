import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

export const LATENT_SOURCE = '@agimon-ai/po-mcp';

/** Mode-gated code-mode namespaces this package binds only while their mode is on. */
const NAMESPACES: readonly { readonly name: string; readonly mode: string; readonly description: string }[] = [
  { name: 'mcpTest', mode: 'help', description: 'Add and test session-only MCP servers while Help mode is on.' },
];

/** Catalog-only offers: listing a namespace here never binds it in exec or discover. */
export function mcpLatentOffers(selection: PoHeadlessSelection): readonly PoLatentOffer[] {
  const modes = selection.state?.['mode'] ?? [];
  return NAMESPACES.map(({ name, mode, description }): PoLatentOffer => ({
    id: `namespace:${name}`,
    kind: 'namespace',
    label: name,
    description,
    source: LATENT_SOURCE,
    active: modes.includes(mode),
    requestVia: 'modes.enable',
    activationHint: `modes.enable({ id: '${mode}', reason })`,
    when: { state: { mode }, attribution: { kind: 'mode', name: mode } },
    unlocks: [name],
  }));
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishMcpLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  selection: () => PoHeadlessSelection,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(LATENT_SOURCE, () => mcpLatentOffers(selection())),
  );
}
