import { InvalidWorkflowRunRecordError } from './InvalidWorkflowRunRecordError';
import { WorkflowAuthorizationError } from './WorkflowAuthorizationError';
import { WorkflowBoundaryFailure, WorkflowRefusal } from './workflowBoundaryFailure';
import { WorkflowCapabilityError } from './WorkflowCapabilityError';
import { WorkflowCapacityError } from './WorkflowCapacityError';
import { WorkflowCommandError } from './WorkflowCommandError';
import { WorkflowConfigurationError } from './WorkflowConfigurationError';
import { WorkflowContentError } from './WorkflowContentError';
import { WorkflowEnvironmentError } from './WorkflowEnvironmentError';
import { WorkflowExecutionError } from './WorkflowExecutionError';
import { WorkflowInterruptedError, WorkflowParkedError } from './workflowInterruptedErrors';
import { WorkflowLifecycleError } from './WorkflowLifecycleError';
import { WorkflowRecoveryError } from './WorkflowRecoveryError';
import { WorkflowReferenceError } from './WorkflowReferenceError';
import { WorkflowRegistryError } from './WorkflowRegistryError';
import { WorkflowRunConflictError } from './WorkflowRunConflictError';
import { WorkflowStepSpawnError } from './WorkflowStepSpawnError';
import { WorkflowStepTimeoutConfigError } from './WorkflowStepTimeoutConfigError';
import { WorkflowStoreError } from './WorkflowStoreError';
import { WorkflowToolError } from './WorkflowToolError';

export {
  InvalidWorkflowRunRecordError,
  WorkflowAuthorizationError,
  WorkflowBoundaryFailure,
  WorkflowCapabilityError,
  WorkflowCapacityError,
  WorkflowCommandError,
  WorkflowConfigurationError,
  WorkflowContentError,
  WorkflowEnvironmentError,
  WorkflowExecutionError,
  WorkflowInterruptedError,
  WorkflowLifecycleError,
  WorkflowParkedError,
  WorkflowRecoveryError,
  WorkflowReferenceError,
  WorkflowRefusal,
  WorkflowRegistryError,
  WorkflowRunConflictError,
  WorkflowStepSpawnError,
  WorkflowStepTimeoutConfigError,
  WorkflowStoreError,
  WorkflowToolError,
};

/**
 * Unified typed error union for po-workflow Effect pipelines.
 */
export type WorkflowError =
  | InvalidWorkflowRunRecordError
  | WorkflowAuthorizationError
  | WorkflowBoundaryFailure
  | WorkflowCapabilityError
  | WorkflowCapacityError
  | WorkflowCommandError
  | WorkflowConfigurationError
  | WorkflowContentError
  | WorkflowEnvironmentError
  | WorkflowExecutionError
  | WorkflowInterruptedError
  | WorkflowLifecycleError
  | WorkflowParkedError
  | WorkflowRecoveryError
  | WorkflowReferenceError
  | WorkflowRefusal
  | WorkflowRegistryError
  | WorkflowRunConflictError
  | WorkflowStepSpawnError
  | WorkflowStepTimeoutConfigError
  | WorkflowStoreError
  | WorkflowToolError;
