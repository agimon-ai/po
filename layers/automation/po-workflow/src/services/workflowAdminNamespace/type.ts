import type { ScaffoldWorkflowOptions, WorkflowTemplatePin } from '../scaffoldWorkflow';
import type { WorkflowInvocation } from '../workflowInvocation';
import type { WorkflowSettings } from '../workflowSettings';

export type WorkflowSettingsTranslate = (
  key: string,
  fallback: string,
  vars?: Readonly<Record<string, string | number>>,
) => string;

export interface WorkflowAdminNamespaceOptions {
  readonly sessionId: string;
  /** Absent on hosts without shared recovery settings; the settings members then refuse. */
  readonly settings?: WorkflowSettings;
  /** Writes a skeleton relative to the session repository, or into a stored set; returns the written path. */
  readonly scaffold: (path: string, options: ScaffoldWorkflowOptions) => Promise<string>;
  readonly scaffoldApproval?: (path: string, options: ScaffoldWorkflowOptions) => Promise<WorkflowTemplatePin>;
  /** Throws once the session is closing; checked on every call. */
  readonly assertAvailable: () => void;
  readonly translate?: WorkflowSettingsTranslate;
  readonly invocation?: WorkflowInvocation;
}
