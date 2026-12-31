import { Schema as S, Struct } from 'effect';

import { WorkflowAssignmentsSchema, WorkflowRepairableFileSchema, WorkflowStageSchema } from './workflowEngine';
import { closedStruct, workflowStruct } from './workflowSchema';

const MAX_IDENTIFIER_LENGTH = 200;
const MAX_TEXT_LENGTH = 4096;
export const RunWorkflowInputSchema = closedStruct({
  workflowPath: S.String.annotate({
    description: 'Path to the workflow YAML file (e.g., .github/workflows/deploy.yml)',
  }),
  runner: S.optional(S.String).annotate({
    description: 'Preferred runner key for step command maps (e.g. ollama, claude, codex)',
  }),
  command: S.optional(S.String).annotate({
    description: "Command templated interactiveRun steps run through (e.g. pi, claude); defaults to each step's first",
  }),
  choice: S.optional(S.String).annotate({
    description: 'Model choice for steps that do not pin one; defaults to the choice named "default"',
  }),
  profile: S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'Po profile name steps default their runConfig.profile to; run step secrets resolve from it',
  }),
  assignments: S.optional(WorkflowAssignmentsSchema),
  job: S.optional(S.String).annotate({ description: 'Run only this job (and its dependencies)' }),
  inputs: S.optional(S.Record(S.String, S.mutableKey(S.String))).annotate({
    description: 'Workflow dispatch inputs as key-value pairs',
  }),
  env: S.optional(S.Record(S.String, S.mutableKey(S.String))).annotate({
    description: 'Extra environment variables as key-value pairs',
  }),
  secretFile: S.optional(S.String).annotate({ description: 'Path to a dotenv-style secrets file' }),
  dryRun: S.optional(S.Boolean).annotate({ description: 'Print steps without executing' }),
  continueOnError: S.optional(S.Boolean).annotate({ description: 'Continue past step failures' }),
  prompt: S.optional(S.String).annotate({ description: 'User prompt for user_prompt trigger workflows' }),
  name: S.optional(S.String).annotate({ description: 'Name for the workflow run context directory' }),
  sessionName: S.optional(S.Trim.check(S.isMinLength(1))).annotate({
    description: 'Name for a newly created workflow session; defaults to the workflow name or filename',
  }),
  workspace: S.optional(S.String).annotate({ description: 'Workspace for workflow registry storage' }),
});
export type RunWorkflowToolInput = typeof RunWorkflowInputSchema.schema.Type;

/** Discovery never accepts assignments, mailbox profiles, registry workspaces or caller-chosen product scope. */
export const WorkflowRequirementsInputSchema = closedStruct({
  workflowPath: S.Trim.check(S.isMinLength(1)).annotate({
    description: 'Source definition inside this session repository.',
  }),
  job: S.optional(S.Trim.check(S.isMinLength(1))).annotate({
    description: 'One job and its dependencies; omitted means the full workflow.',
  }),
});

/** Validation previews launch bindings, never launch controls or secret-file contents. */
export const WorkflowValidateInputSchema = closedStruct({
  ...Struct.pick(RunWorkflowInputSchema.schema.fields, [
    'workflowPath',
    'runner',
    'command',
    'choice',
    'profile',
    'assignments',
    'job',
    'inputs',
    'env',
    'prompt',
  ]),
  workflowPath: S.Trim.check(S.isMinLength(1)),
});
export type WorkflowValidateInput = typeof WorkflowValidateInputSchema.Type;

const MAX_INPUT_PATHS = 200;
export const WorkflowSpawnChildSchema = closedStruct({
  job: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(MAX_IDENTIFIER_LENGTH)),
  prompt: S.String.check(S.isMinLength(1)).check(S.isMaxLength(32_768)),
  inputs: S.optional(
    S.Record(
      S.String,
      S.mutableKey(S.Union([S.String.check(S.isMaxLength(MAX_TEXT_LENGTH)), S.Finite, S.Boolean])),
    ).check(
      S.makeFilter(
        (value) =>
          Object.keys(value).every(
            S.is(S.String.check(S.isMinLength(1)).check(S.isMaxLength(MAX_IDENTIFIER_LENGTH))),
          ) || 'Invalid record key',
      ),
    ),
  ),
  /** Run-directory paths the child reads; each is sealed and recorded in its immutable assignment. */
  inputPaths: S.optional(
    S.mutable(S.Array(S.String.check(S.isMinLength(1)).check(S.isMaxLength(MAX_TEXT_LENGTH)))).check(
      S.isMaxLength(MAX_INPUT_PATHS),
    ),
  ),
});
export const WorkflowChildStatusSchema = closedStruct({
  invocationId: S.String.check(S.isMinLength(1)).check(S.isMaxLength(MAX_IDENTIFIER_LENGTH)),
});
export const WorkflowAcceptedArtifactsSchema = closedStruct({
  job: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(MAX_IDENTIFIER_LENGTH)),
});
export const WorkflowRunJsonSchema = closedStruct({
  command: S.String.check(S.isMinLength(1)).check(S.isMaxLength(MAX_TEXT_LENGTH)),
  args: S.optional(S.mutable(S.Array(S.String.check(S.isMaxLength(65_536)))).check(S.isMaxLength(1000))),
  input: S.optional(S.Unknown),
});
export const WorkflowChildrenSchema = closedStruct({});
export const WorkflowReportCriteriaSchema = closedStruct({
  results: S.Record(
    S.String,
    S.mutableKey(
      closedStruct({
        status: S.Literals(['checked', 'not-met']),
        feedback: S.optional(S.String.check(S.isMaxLength(MAX_TEXT_LENGTH))),
      }),
    ),
  )
    .check(
      S.makeFilter(
        (value) =>
          Object.keys(value).every(
            S.is(S.String.check(S.isMinLength(1)).check(S.isMaxLength(MAX_IDENTIFIER_LENGTH))),
          ) || 'Invalid record key',
      ),
    )
    .check(
      S.makeFilter(
        (results) =>
          (Object.keys(results).length > 0 && Object.keys(results).length <= 100) ||
          'Report between 1 and 100 criteria.',
      ),
    ),
});

export const RecoverWorkflowInputSchema = workflowStruct({
  dryRun: S.optional(S.Boolean).annotate({ description: 'Print recovery steps without executing.' }),
  job: S.optional(S.String).annotate({
    description: 'Optional job override. Defaults to the failed job recorded on the run.',
  }),
  runKey: S.String.check(S.isMinLength(1)).annotate({ description: 'Run key of the failed workflow to recover.' }),
  runner: S.optional(S.String).annotate({ description: 'Optional runner key override for step command maps.' }),
  workspace: S.optional(S.String).annotate({
    description: 'Workspace containing the failed workflow. Defaults to default.',
  }),
});
export type RecoverWorkflowToolInput = typeof RecoverWorkflowInputSchema.Encoded;

export const ListWorkflowsInputSchema = workflowStruct({
  directory: S.optional(S.String).annotate({
    description: 'Directory to search recursively for *.workflow.yml and *.workflow.yaml files. Defaults to cwd.',
  }),
  filter: S.optional(S.String).annotate({
    description: 'Case-insensitive text filter across workflow path, name, description, and tags.',
  }),
  page: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(1))).annotate({
    description: 'Page number to return. Defaults to 1.',
  }),
  pageSize: S.optional(
    S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(1)).check(S.isLessThanOrEqualTo(100)),
  ).annotate({ description: 'Number of workflows per page. Defaults to 20 and is capped at 100.' }),
  tags: S.optional(S.mutable(S.Array(S.Trim.check(S.isMinLength(1))))).annotate({
    description: 'Exact case-insensitive tag filters. A workflow must contain every supplied tag.',
  }),
});
export type ListWorkflowsToolInput = typeof ListWorkflowsInputSchema.Encoded;

const serverRunSelector = { runKey: S.String.check(S.isMinLength(1)), workspace: S.optional(S.String) };
const serverControlSelector = { ...serverRunSelector, expectedRunId: S.String.check(S.isMinLength(1)) };
/** Server controls require the exact generation, unlike the CLI's broader run-action union. */
export const workflowRunToolInputSchema = S.Union([
  closedStruct({ action: S.Literal('status'), ...serverRunSelector }),
  closedStruct({ action: S.Literal('pause'), ...serverControlSelector, reason: S.optional(S.String) }),
  closedStruct({ action: S.Literal('resume'), ...serverControlSelector }),
  closedStruct({ action: S.Literal('stop'), ...serverControlSelector, reason: S.optional(S.String) }),
  closedStruct({
    action: S.Literal('steer'),
    expectedStepSessionId: S.optional(S.String.check(S.isMinLength(1))),
    ...serverControlSelector,
    step: S.optional(S.Trim.check(S.isMinLength(1))),
    message: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(4000)),
    reason: S.optional(S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(300))).annotate({
      description:
        'What the step is doing wrong or missing. Shown on the approval card; required when approval is needed.',
    }),
  }),
]);

export const WorkflowRunSelectorSchema = closedStruct(serverRunSelector);
export const WorkflowAbandonSchema = closedStruct({
  ...WorkflowRunSelectorSchema.schema.fields,
  /** The failed generation the caller inspected; abandoning any other refuses. */
  expectedRunId: S.optional(S.String.check(S.isMinLength(1))),
});
export const WorkflowFailedFilterSchema = closedStruct({
  runKey: S.optional(S.String.check(S.isMinLength(1))),
  workspace: S.optional(S.String),
  env: S.optional(S.Record(S.String, S.mutableKey(S.String))),
});
export const WorkflowRunListFilterSchema = closedStruct({
  runKey: S.optional(S.String.check(S.isMinLength(1))),
  workspace: S.optional(S.String),
  stage: S.optional(WorkflowStageSchema),
});
export const WorkflowInspectDefinitionSchema = closedStruct({
  path: S.String.check(S.isMinLength(1)),
  template: S.optional(S.Boolean),
  job: S.optional(S.String.check(S.isMinLength(1))),
});
export const WorkflowDeleteDefinitionSchema = closedStruct({
  source: S.Literals(['org', 'personal', 'host']),
  key: S.String.check(S.isMaxLength(200)).check(
    S.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.workflow\.ya?ml$/u, {
      message: 'Use one plain *.workflow.yml or *.workflow.yaml file name.',
    }),
  ),
  /** Hex SHA-256 of the definition content pinned at approval time. */
  expectedSha256: S.optional(S.String.check(S.isPattern(/^[0-9a-f]{64}$/u))),
});
export const WorkflowRecoverSchema = closedStruct({
  ...serverRunSelector,
  dryRun: S.optional(S.Boolean),
  runner: S.optional(S.String),
  /** The failed generation the caller inspected; a recovery for any other refuses. */
  expectedRunId: S.optional(S.String.check(S.isMinLength(1))),
  /** With human approval: rewind the failed run to this job name instead of its failed job. */
  restartFrom: S.optional(S.Trim.check(S.isMinLength(1))),
});
export const WorkflowInspectRunSchema = closedStruct({
  runKey: S.String.check(S.isMinLength(1)),
  workspace: S.String.check(S.isMinLength(1)),
});
export const WorkflowInspectStepSchema = closedStruct({
  ...serverRunSelector,
  step: S.optional(S.Trim.check(S.isMinLength(1))),
  tailBytes: S.optional(
    S.Finite.check(S.isInt())
      .check(S.isGreaterThan(0))
      .check(S.isLessThanOrEqualTo(64 * 1024)),
  ),
  messageLimit: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0)).check(S.isLessThanOrEqualTo(100))),
});
/** JSON-only record comparison for approvals; unsupported values must never disappear silently. */
export const WorkflowRepairRecordJsonSchema = S.Record(S.String, S.mutableKey(S.MutableJson));
export const WorkflowRepairRunSchema = closedStruct({
  ...WorkflowInspectRunSchema.schema.fields,
  stage: WorkflowStageSchema,
  revision: S.String.check(S.isMinLength(1)),
  reason: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(300)),
  record: S.optional(S.Record(S.String, S.mutableKey(S.Unknown))),
  fix: S.optional(S.NullOr(S.String)),
  remove: S.optional(S.mutable(S.Array(WorkflowRepairableFileSchema))),
  force: S.optional(S.Boolean),
});
/** Human-approved budget repair of a failed run. */
export const WorkflowHelpRepairSchema = closedStruct({
  ...WorkflowInspectRunSchema.schema.fields,
  stage: S.Literal('error'),
  revision: S.String.check(S.isMinLength(1)),
  reason: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(300)),
  fixLoopCycle: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))),
  continuations: S.optional(
    S.Record(S.String, S.mutableKey(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)))).check(
      S.makeFilter((value) => Object.keys(value).every(S.is(S.String.check(S.isMinLength(1)))) || 'Invalid record key'),
    ),
  ),
  recomputeRevision: S.optional(S.Boolean),
});
export const WorkflowPauseInputSchema = closedStruct(
  Struct.omit(workflowRunToolInputSchema.members[1].schema.fields, ['action']),
);
export const WorkflowResumeInputSchema = closedStruct(
  Struct.omit(workflowRunToolInputSchema.members[2].schema.fields, ['action']),
);
export const WorkflowStopInputSchema = closedStruct(
  Struct.omit(workflowRunToolInputSchema.members[3].schema.fields, ['action']),
);
export const WorkflowSteerInputSchema = closedStruct(
  Struct.omit(workflowRunToolInputSchema.members[4].schema.fields, ['action']),
);
