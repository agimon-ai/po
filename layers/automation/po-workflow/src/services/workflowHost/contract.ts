import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { WorkflowHost } from './type';

export const PO_WORKFLOW_HOST_SERVICE = 'po/workflow-host';

/** Bound by a host that owns workflow processes; otherwise each root binds the native host it creates. */
export const PO_WORKFLOW_HOST_CONTRACT = defineServiceContract<WorkflowHost>()(PO_WORKFLOW_HOST_SERVICE, {
  scope: 'host',
  description: 'Process, lock, terminal, and artifact capabilities for workflow execution.',
});

/** The same service as a session binds it: a native host with the session's temporary directory. */
export const PO_WORKFLOW_SESSION_HOST_CONTRACT = defineServiceContract<WorkflowHost>()(PO_WORKFLOW_HOST_SERVICE, {
  scope: 'session',
  description: 'Session-scoped process, lock, terminal, and temporary-directory capabilities for workflow execution.',
});
