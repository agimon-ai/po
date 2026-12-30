import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { PO_SCAFFOLD_SERVICE, type PoScaffoldRegistry } from '@agimon-ai/po-scaffold';

import { PO_WORKFLOW_STORE_SERVICE } from '../constants/workflowStore';
import type { WorkflowStorePort } from '../services/workflowStore/type';

/** The host-opened workflow store, shared with session roots. */
export const PO_WORKFLOW_STORE_CONTRACT = defineServiceContract<WorkflowStorePort>()(PO_WORKFLOW_STORE_SERVICE, {
  scope: 'host',
  description: 'Persist and query workflow runs, progress events, claims, and artifact versions in Po DB.',
});

/** The `po/profile-secrets` service, read structurally so po-workflow does not depend on po-profile. */
export interface ProfileSecretsView {
  resolveEnv(request: { cwd: string; profile: string; names: string[] }): Promise<Record<string, string>>;
}
export const PROFILE_SECRETS_CONTRACT = defineServiceContract<ProfileSecretsView>()('po/profile-secrets', {
  scope: 'host',
  description: "Resolve a profile's secret environment values for workflow run steps.",
});

// ponytail: same id and scope as po-scaffold's SCAFFOLD_REGISTRY_CONTRACT, which its published build does not export yet.
export const SCAFFOLD_REGISTRY_CONTRACT = defineServiceContract<PoScaffoldRegistry>()(PO_SCAFFOLD_SERVICE, {
  scope: 'host',
  description: 'Register template sets that the scaffold namespace and the Templates settings pages offer.',
});
