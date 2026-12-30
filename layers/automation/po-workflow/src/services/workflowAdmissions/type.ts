import type {
  PoWorkflowAdmissionRequest,
  PoWorkflowAdmissionsService,
  PoWorkflowValidationReport,
} from '@agimon-ai/po-core/workflow';

import type { WorkflowAdmissionMetadata } from '../../schemas/workflowEngine';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export interface WorkflowAdmissionsOptions extends Pick<WorkflowRuntimeContext, 'sha256Hex' | 'invocation'> {
  sessionId: string;
  journal: WorkflowRegistryService;
  registries(): Promise<WorkflowRegistryService[]>;
  /** Read-only discovery, separate from validation or admission journaling. */
  requirements?: NonNullable<PoWorkflowAdmissionsService['requirements']>;
  validate(request: PoWorkflowAdmissionRequest): Promise<PoWorkflowValidationReport>;
  execute(request: PoWorkflowAdmissionRequest, metadata: WorkflowAdmissionMetadata): Promise<void>;
  registerPolicy: PoWorkflowAdmissionsService['registerPolicy'];
  reportFailure(error: unknown): void;
}
