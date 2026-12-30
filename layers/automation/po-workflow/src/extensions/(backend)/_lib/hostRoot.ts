import { APPROVAL_ROOT_SERVICE } from '@agimon-ai/po-approval';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type {
  WorkflowLiveLeadsRegistryShape,
  WorkflowRegistryCoordinatorShape,
} from '../../../services/workflowLayers';
import type { WorkflowRuntimeContext } from '../../../services/workflowRuntime/type';
import type { WorkflowPolicyTable } from '../../../services/workflowServices/type';
import type { WorkflowStorePort } from '../../../services/workflowStore/type';

/** The host's workflow runtime, store and approvals, shared by every workspace and session beneath it. */
export interface WorkflowHostRoot {
  readonly runtime: WorkflowRuntimeContext;
  workflowStore(): WorkflowStorePort | undefined;
  /** One policy table for the whole host, so every workspace's sources coordinate the same policies. */
  readonly policyTable: WorkflowPolicyTable;
  /** Scoped registry control coordinator shared by every session beneath this host. */
  readonly registryCoordinator: WorkflowRegistryCoordinatorShape;
  /** Scoped live-leads ledger shared by every session beneath this host. */
  readonly liveLeads: WorkflowLiveLeadsRegistryShape;
  approvals(): ReturnType<typeof resolveApprovals>;
}

/** Read at use time: the approval root may bind after this root mounts. */
export const resolveApprovals = (scope: Pick<PoServerScopeService, 'resolve'>) => scope.resolve(APPROVAL_ROOT_SERVICE);
