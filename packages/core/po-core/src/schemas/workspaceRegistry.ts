import { defineServiceContract } from './serverScope';

export const PO_WORKSPACE_REGISTRY_SERVICE = 'po/workspace-registry';

/** A host-local workspace identity. Metadata is free-form and validated by its consuming plugin. */
export interface PoWorkspaceInfo {
  id: string;
  root: string;
  name?: string;
  alias?: string;
  declaration?: string;
  metadata: Record<string, unknown>;
}

export type PoWorkspaceSelector = { id: string } | { name: string } | { path: string } | { alias: string };

export type PoWorkspaceResolution =
  | { status: 'found'; workspace: PoWorkspaceInfo }
  | { status: 'missing' }
  | { status: 'ambiguous'; candidates: PoWorkspaceInfo[] };

/** Read-only inventory of this host's admitted workspaces, never another workspace's services. */
export interface PoWorkspaceRegistry {
  list(): Promise<readonly PoWorkspaceInfo[]>;
  resolve(selector: PoWorkspaceSelector): Promise<PoWorkspaceResolution>;
}

export const PO_WORKSPACE_REGISTRY_CONTRACT = defineServiceContract<PoWorkspaceRegistry>()(
  PO_WORKSPACE_REGISTRY_SERVICE,
  {
    scope: 'host',
    description: "List and resolve this host's admitted workspaces.",
  },
);
