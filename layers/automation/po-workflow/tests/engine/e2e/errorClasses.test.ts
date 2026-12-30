/**
 * Integration tests for error classes.
 *
 * Verifies error construction, properties, Effect tags, and inheritance
 * for all custom error types in the po-workflow package.
 */

import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { InvalidWorkflowRunRecordError } from '../../../src/dataTypes/InvalidWorkflowRunRecordError';
import { WorkflowAuthorizationError } from '../../../src/dataTypes/WorkflowAuthorizationError';
import { WorkflowCapabilityError } from '../../../src/dataTypes/WorkflowCapabilityError';
import { WorkflowCapacityError } from '../../../src/dataTypes/WorkflowCapacityError';
import { WorkflowCommandError } from '../../../src/dataTypes/WorkflowCommandError';
import { WorkflowConfigurationError } from '../../../src/dataTypes/WorkflowConfigurationError';
import { WorkflowContentError } from '../../../src/dataTypes/WorkflowContentError';
import { isWorkflowEnvironmentError, WorkflowEnvironmentError } from '../../../src/dataTypes/WorkflowEnvironmentError';
import { type WorkflowError } from '../../../src/dataTypes/workflowErrors';
import { WorkflowExecutionError } from '../../../src/dataTypes/WorkflowExecutionError';
import { WorkflowInterruptedError, WorkflowParkedError } from '../../../src/dataTypes/workflowInterruptedErrors';
import { WorkflowLifecycleError } from '../../../src/dataTypes/WorkflowLifecycleError';
import { WorkflowRecoveryError } from '../../../src/dataTypes/WorkflowRecoveryError';
import { WorkflowReferenceError } from '../../../src/dataTypes/WorkflowReferenceError';
import { WorkflowRegistryError } from '../../../src/dataTypes/WorkflowRegistryError';
import { WorkflowRunConflictError } from '../../../src/dataTypes/WorkflowRunConflictError';
import { type WorkflowStepSpawnContext, WorkflowStepSpawnError } from '../../../src/dataTypes/WorkflowStepSpawnError';
import { WorkflowStepTimeoutConfigError } from '../../../src/dataTypes/WorkflowStepTimeoutConfigError';
import { WorkflowStoreError } from '../../../src/dataTypes/WorkflowStoreError';
import { WorkflowToolError } from '../../../src/dataTypes/WorkflowToolError';

describe('WorkflowStepSpawnError', () => {
  const context: WorkflowStepSpawnContext = {
    commandPreview: 'echo "hello"',
    source: 'test-workflow.yml',
    stepName: 'Echo step',
    workDir: '/tmp',
  };

  it('should construct with context and fixed code', () => {
    const error = new WorkflowStepSpawnError({ context });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowStepSpawnError);
    expect(error._tag).toBe('WorkflowStepSpawnError');
    expect(error.name).toBe('WorkflowStepSpawnError');
    expect(error.message).toContain('Echo step');
    expect(error.code).toBe('WORKFLOW_STEP_SPAWN_FAILED');
    expect(error.context).toBe(context);
  });

  it('should use context as cause when no cause provided', () => {
    const error = new WorkflowStepSpawnError({ context });

    expect(error.cause).toBe(context);
  });

  it('should support explicit cause option', () => {
    const cause = new Error('ENOENT');
    const error = new WorkflowStepSpawnError({ context, cause });

    expect(error.cause).toBe(cause);
  });
});

describe('po-workflow Effect tagged error identities', () => {
  it('InvalidWorkflowRunRecordError preserves tag, name, code, message, and cause', () => {
    const cause = new Error('bad json');
    const error = new InvalidWorkflowRunRecordError({
      recordPath: '/tmp/run.json',
      reason: 'missing runId',
      cause,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(InvalidWorkflowRunRecordError);
    expect(error._tag).toBe('InvalidWorkflowRunRecordError');
    expect(error.name).toBe('InvalidWorkflowRunRecordError');
    expect(error.code).toBe('INVALID_WORKFLOW_RUN_RECORD');
    expect(error.recordPath).toBe('/tmp/run.json');
    expect(error.message).toBe('Invalid workflow run record at "/tmp/run.json": missing runId');
    expect(error.cause).toBe(cause);
  });

  it('WorkflowCapabilityError preserves tag, name, code, and default needs', () => {
    const withoutNeeds = new WorkflowCapabilityError({
      code: 'WORKFLOW_SHELL_UNAVAILABLE',
      message: 'No shell mounted.',
    });
    expect(withoutNeeds).toBeInstanceOf(Error);
    expect(withoutNeeds).toBeInstanceOf(WorkflowCapabilityError);
    expect(withoutNeeds._tag).toBe('WorkflowCapabilityError');
    expect(withoutNeeds.name).toBe('WorkflowCapabilityError');
    expect(withoutNeeds.code).toBe('WORKFLOW_SHELL_UNAVAILABLE');
    expect(withoutNeeds.needs).toEqual([]);

    const withNeeds = new WorkflowCapabilityError({
      code: 'WORKFLOW_SHELL_UNAVAILABLE',
      message: 'No shell mounted.',
      needs: [{ location: 'jobs.build.steps[0]', feature: 'run' }],
    });
    expect(withNeeds.needs).toEqual([{ location: 'jobs.build.steps[0]', feature: 'run' }]);
  });

  it('WorkflowCapacityError preserves tag, name, code, fields, and formatted message', () => {
    const error = new WorkflowCapacityError({ workspace: 'agiflow', running: 3, max: 3 });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowCapacityError);
    expect(error._tag).toBe('WorkflowCapacityError');
    expect(error.name).toBe('WorkflowCapacityError');
    expect(error.code).toBe('WORKFLOW_CAPACITY_EXCEEDED');
    expect(error.workspace).toBe('agiflow');
    expect(error.running).toBe(3);
    expect(error.max).toBe(3);
    expect(error.message).toContain('Workspace "agiflow" is at capacity: 3/3 workflows running.');
  });

  it('WorkflowCommandError preserves tag, name, code, default context, and cause', () => {
    const cause = new Error('boom');
    const error = new WorkflowCommandError({
      message: 'Command failed',
      code: 'CLI_FAILED',
      cause,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowCommandError);
    expect(error._tag).toBe('WorkflowCommandError');
    expect(error.name).toBe('WorkflowCommandError');
    expect(error.code).toBe('CLI_FAILED');
    expect(error.context).toEqual({});
    expect(error.cause).toBe(cause);
  });

  it('WorkflowContentError preserves tag, name, code, message, and context', () => {
    const error = new WorkflowContentError({
      code: 'WORKFLOW_CONTENT_TOO_LARGE',
      message: 'Too large',
      context: { size: 2048 },
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowContentError);
    expect(error._tag).toBe('WorkflowContentError');
    expect(error.name).toBe('WorkflowContentError');
    expect(error.code).toBe('WORKFLOW_CONTENT_TOO_LARGE');
    expect(error.context).toEqual({ size: 2048 });
  });

  it('WorkflowEnvironmentError preserves tag, name, bindings, cause, and type guard', () => {
    const expected = { environmentId: 'env-1', generation: 1 };
    const actual = { environmentId: 'env-1', generation: 2 };
    const error = new WorkflowEnvironmentError({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
      message: 'Environment drifted',
      expected,
      actual,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowEnvironmentError);
    expect(isWorkflowEnvironmentError(error)).toBe(true);
    expect(error._tag).toBe('WorkflowEnvironmentError');
    expect(error.name).toBe('WorkflowEnvironmentError');
    expect(error.expected).toEqual(expected);
    expect(error.actual).toEqual(actual);
  });

  it('WorkflowInterruptedError and WorkflowParkedError preserve inheritance chain and catchTag', () => {
    const context = { phase: 'step execution', stepName: 'Build' };
    const interrupted = new WorkflowInterruptedError({ signal: 'SIGTERM', context });

    expect(interrupted).toBeInstanceOf(Error);
    expect(interrupted).toBeInstanceOf(WorkflowInterruptedError);
    expect(interrupted).not.toBeInstanceOf(WorkflowParkedError);
    expect(interrupted._tag).toBe('WorkflowInterruptedError');
    expect(interrupted.name).toBe('WorkflowInterruptedError');
    expect(interrupted.code).toBe('WORKFLOW_INTERRUPTED');
    expect(interrupted.signal).toBe('SIGTERM');
    expect(interrupted.context).toBe(context);
    expect(interrupted.cause).toBe(context);
    expect(interrupted.message).toBe('Workflow interrupted by SIGTERM during step execution');

    const steps = [{ stepName: 'Approve deploy', sessionId: 'sess-1', approvalIds: ['apr-1'], timeoutAttempt: 0 }];
    const parked = new WorkflowParkedError({ steps });

    expect(parked).toBeInstanceOf(Error);
    expect(parked).toBeInstanceOf(WorkflowInterruptedError);
    expect(parked).toBeInstanceOf(WorkflowParkedError);
    expect(parked._tag).toBe('WorkflowParkedError');
    expect(parked.name).toBe('WorkflowParkedError');
    expect(parked.code).toBe('WORKFLOW_INTERRUPTED');
    expect(parked.signal).toBe('SIGTERM');
    expect(parked.steps).toEqual(steps);
    expect(parked.message).toBe('Waiting for the person\'s approval at "Approve deploy".');

    const caught = Effect.runSync(
      Effect.fail(parked).pipe(Effect.catchTag('WorkflowParkedError', (err) => Effect.succeed(err.steps.length))),
    );
    expect(caught).toBe(1);
  });

  it('WorkflowRunConflictError preserves tag, name, code, workspace, runKey, and message', () => {
    const error = new WorkflowRunConflictError({ workspace: 'main', runKey: 'deploy' });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowRunConflictError);
    expect(error._tag).toBe('WorkflowRunConflictError');
    expect(error.name).toBe('WorkflowRunConflictError');
    expect(error.code).toBe('WORKFLOW_RUN_CONFLICT');
    expect(error.message).toBe('Workflow "deploy" is already running in workspace "main"');
  });

  it('WorkflowStepTimeoutConfigError preserves tag, name, code, context, and default cause', () => {
    const context = { stepName: 'Build', configKey: 'timeout-minutes', timeoutValue: -5 };
    const error = new WorkflowStepTimeoutConfigError({ context });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowStepTimeoutConfigError);
    expect(error._tag).toBe('WorkflowStepTimeoutConfigError');
    expect(error.name).toBe('WorkflowStepTimeoutConfigError');
    expect(error.code).toBe('WORKFLOW_STEP_TIMEOUT_CONFIG_INVALID');
    expect(error.context).toBe(context);
    expect(error.cause).toBe(context);
    expect(error.message).toBe('Invalid timeout-minutes for workflow step "Build"');
  });

  it('WorkflowStoreError preserves tag, name, code, message, and default context', () => {
    const error = new WorkflowStoreError({
      code: 'WORKFLOW_STORE_NOT_FOUND',
      message: 'Run missing',
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowStoreError);
    expect(error._tag).toBe('WorkflowStoreError');
    expect(error.name).toBe('WorkflowStoreError');
    expect(error.code).toBe('WORKFLOW_STORE_NOT_FOUND');
    expect(error.context).toEqual({});
  });

  it('WorkflowToolError preserves tag, name, code, message, context, and cause', () => {
    const cause = new Error('io error');
    const error = new WorkflowToolError({
      message: 'Tool failed',
      code: 'LIST_WORKFLOWS_FAILED',
      context: { directory: '.workflows' },
      cause,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkflowToolError);
    expect(error._tag).toBe('WorkflowToolError');
    expect(error.name).toBe('WorkflowToolError');
    expect(error.code).toBe('LIST_WORKFLOWS_FAILED');
    expect(error.context).toEqual({ directory: '.workflows' });
    expect(error.cause).toBe(cause);
  });

  it.each([
    {
      ErrorClass: WorkflowConfigurationError,
      tag: 'WorkflowConfigurationError' as const,
      defaultCode: 'WORKFLOW_CONFIGURATION_ERROR',
      customCode: 'INVALID_MATRIX',
    },
    {
      ErrorClass: WorkflowReferenceError,
      tag: 'WorkflowReferenceError' as const,
      defaultCode: 'WORKFLOW_REFERENCE_ERROR',
      customCode: 'MISSING_STEP',
    },
    {
      ErrorClass: WorkflowRegistryError,
      tag: 'WorkflowRegistryError' as const,
      defaultCode: 'WORKFLOW_REGISTRY_ERROR',
      customCode: 'REGISTRY_BUSY',
    },
    {
      ErrorClass: WorkflowExecutionError,
      tag: 'WorkflowExecutionError' as const,
      defaultCode: 'WORKFLOW_EXECUTION_ERROR',
      customCode: 'STEP_FAILED',
    },
    {
      ErrorClass: WorkflowRecoveryError,
      tag: 'WorkflowRecoveryError' as const,
      defaultCode: 'WORKFLOW_RECOVERY_ERROR',
      customCode: 'UNRECOVERABLE_RUN',
    },
    {
      ErrorClass: WorkflowAuthorizationError,
      tag: 'WorkflowAuthorizationError' as const,
      defaultCode: 'WORKFLOW_AUTHORIZATION_ERROR',
      customCode: 'POLICY_DENIED',
    },
    {
      ErrorClass: WorkflowLifecycleError,
      tag: 'WorkflowLifecycleError' as const,
      defaultCode: 'WORKFLOW_LIFECYCLE_ERROR',
      customCode: 'SCOPE_CLOSED',
    },
  ])(
    '$tag supports minimal { message } and structured metadata construction',
    ({ ErrorClass, tag, defaultCode, customCode }) => {
      const minimal = new ErrorClass({ message: 'Minimal failure' });
      expect(minimal).toBeInstanceOf(Error);
      expect(minimal).toBeInstanceOf(ErrorClass);
      expect(minimal._tag).toBe(tag);
      expect(minimal.name).toBe(tag);
      expect(minimal.message).toBe('Minimal failure');
      expect(minimal.code).toBe(defaultCode);
      expect(minimal.context).toEqual({});
      expect(minimal.cause).toBeUndefined();

      const cause = new Error('root cause');
      const detailed = new ErrorClass({
        message: 'Detailed failure',
        code: customCode,
        context: { runId: 'run-1' },
        cause,
      });
      expect(detailed.code).toBe(customCode);
      expect(detailed.context).toEqual({ runId: 'run-1' });
      expect(detailed.cause).toBe(cause);

      const failAsWorkflowError = (err: WorkflowError): Effect.Effect<never, WorkflowError> => Effect.fail(err);
      const handled = Effect.runSync(
        failAsWorkflowError(minimal).pipe(
          Effect.catchTag(tag, (err) => Effect.succeed(err.code)),
          Effect.catch((err) => Effect.succeed(err._tag)),
        ),
      );
      expect(handled).toBe(defaultCode);
    },
  );
});
