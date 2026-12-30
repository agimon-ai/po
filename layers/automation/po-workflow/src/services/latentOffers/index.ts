import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { WorkflowSummary } from '../workflowDiscovery';

export const WORKFLOW_LATENT_SOURCE = '@agimon-ai/po-workflow';
export const WORKFLOW_LATENT_LIMIT = 50;

/** Workflow definitions as settled artifacts. Metadata only, no paths. */
export function workflowLatentOffers(
  workflows: readonly WorkflowSummary[],
  _selection: PoHeadlessSelection,
): readonly PoLatentOffer[] {
  return workflows.slice(0, WORKFLOW_LATENT_LIMIT).map((workflow): PoLatentOffer => ({
    id: `workflow:${workflow.name}`,
    kind: 'settled-artifact',
    label: workflow.name,
    description: workflow.description,
    source: WORKFLOW_LATENT_SOURCE,
    active: true,
    guide: 'codemode-how-to-workflow',
  }));
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishWorkflowLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  list: () => Promise<readonly WorkflowSummary[]>,
  selection: () => PoHeadlessSelection,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(WORKFLOW_LATENT_SOURCE, async () => workflowLatentOffers(await list(), selection())),
  );
}
