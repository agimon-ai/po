export interface WorkflowSelectionWarning {
  code: 'WORKFLOW_CHOICE_FALLBACK' | 'WORKFLOW_INACTIVE_CONFIG' | 'WORKFLOW_IMPLICIT_PRESET';
  location?: string;
  resolution: 'default' | 'inherited' | 'implicit-preset' | 'ignored-inactive';
  effective?: string;
}

export interface ExecutionSelection {
  job?: string;
  childJob?: string;
  repair?: boolean;
}
