import type { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createPoWorkspaceRegistry, PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';

/** A session object can expose only the workspace identity admitted by its tenant route. */
export async function bindSessionWorkspaceRegistry(
  scope: Pick<PoServerScope, 'bind'>,
  workspaceId: string | undefined,
  root: string,
): Promise<void> {
  // ponytail: edge admission has no declaration identity yet. Supply it before resolving YAML metadata.
  const registry = createPoWorkspaceRegistry(() =>
    workspaceId === undefined ? [] : [{ id: workspaceId, root, metadata: {} }],
  );
  await scope.bind(PO_WORKSPACE_REGISTRY_CONTRACT, registry);
}
