import { z } from 'zod';

import { WorkflowAssignmentsSchema, WorkflowRepairableFileSchema, WorkflowStageSchema } from './workflowEngine';

const MAX_IDENTIFIER_LENGTH = 200;
const MAX_TEXT_LENGTH = 4096;
export const RunWorkflowInputSchema = z.strictObject({
  workflowPath: z.string().describe('Path to the workflow YAML file (e.g., .github/workflows/deploy.yml)'),
  runner: z.string().optional().describe('Preferred runner key for step command maps (e.g. ollama, claude, codex)'),
  command: z
    .string()
    .optional()
    .describe("Command templated interactiveRun steps run through (e.g. pi, claude); defaults to each step's first"),
  choice: z
    .string()
    .optional()
    .describe('Model choice for steps that do not pin one; defaults to the choice named "default"'),
  profile: z
    .string()
    .min(1)
    .optional()
    .describe('Po profile name steps default their runConfig.profile to; run step secrets resolve from it'),
  assignments: WorkflowAssignmentsSchema.optional(),
  job: z.string().optional().describe('Run only this job (and its dependencies)'),
  inputs: z.record(z.string(), z.string()).optional().describe('Workflow dispatch inputs as key-value pairs'),
  env: z.record(z.string(), z.string()).optional().describe('Extra environment variables as key-value pairs'),
  secretFile: z.string().optional().describe('Path to a dotenv-style secrets file'),
  dryRun: z.boolean().optional().describe('Print steps without executing'),
  continueOnError: z.boolean().optional().describe('Continue past step failures'),
  prompt: z.string().optional().describe('User prompt for user_prompt trigger workflows'),
  name: z.string().optional().describe('Name for the workflow run context directory'),
  sessionName: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Name for a newly created workflow session; defaults to the workflow name or filename'),
  workspace: z.string().optional().describe('Workspace for workflow registry storage'),
});
export type RunWorkflowToolInput = z.infer<typeof RunWorkflowInputSchema>;

/** Discovery never accepts assignments, mailbox profiles, registry workspaces or caller-chosen product scope. */
export const WorkflowRequirementsInputSchema = z.strictObject({
  workflowPath: z.string().trim().min(1).describe('Source definition inside this session repository.'),
  job: z.string().trim().min(1).optional().describe('One job and its dependencies; omitted means the full workflow.'),
});

/** Validation previews launch bindings, never launch controls or secret-file contents. */
export const WorkflowValidateInputSchema = RunWorkflowInputSchema.pick({
  workflowPath: true,
  runner: true,
  command: true,
  choice: true,
  profile: true,
  assignments: true,
  job: true,
  inputs: true,
  env: true,
  prompt: true,
}).extend({ workflowPath: z.string().trim().min(1) });
export type WorkflowValidateInput = z.infer<typeof WorkflowValidateInputSchema>;

const MAX_INPUT_PATHS = 200;
export const WorkflowSpawnChildSchema = z.strictObject({
  job: z.string().trim().min(1).max(MAX_IDENTIFIER_LENGTH),
  prompt: z.string().min(1).max(32_768),
  inputs: z
    .record(
      z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
      z.union([z.string().max(MAX_TEXT_LENGTH), z.number().finite(), z.boolean()]),
    )
    .optional(),
  /** Run-directory paths the child reads; each is sealed and recorded in its immutable assignment. */
  inputPaths: z.array(z.string().min(1).max(MAX_TEXT_LENGTH)).max(MAX_INPUT_PATHS).optional(),
});
export const WorkflowChildStatusSchema = z.strictObject({ invocationId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH) });
export const WorkflowAcceptedArtifactsSchema = z.strictObject({
  job: z.string().trim().min(1).max(MAX_IDENTIFIER_LENGTH),
});
export const WorkflowRunJsonSchema = z.strictObject({
  command: z.string().min(1).max(MAX_TEXT_LENGTH),
  args: z.array(z.string().max(65_536)).max(1000).optional(),
  input: z.unknown().optional(),
});
export const WorkflowChildrenSchema = z.strictObject({});
export const WorkflowReportCriteriaSchema = z.strictObject({
  results: z
    .record(
      z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
      z.strictObject({ status: z.enum(['checked', 'not-met']), feedback: z.string().max(MAX_TEXT_LENGTH).optional() }),
    )
    .refine(
      (results) => Object.keys(results).length > 0 && Object.keys(results).length <= 100,
      'Report between 1 and 100 criteria.',
    ),
});

export const RecoverWorkflowInputSchema = z.object({
  dryRun: z.boolean().optional().describe('Print recovery steps without executing.'),
  job: z.string().optional().describe('Optional job override. Defaults to the failed job recorded on the run.'),
  runKey: z.string().min(1).describe('Run key of the failed workflow to recover.'),
  runner: z.string().optional().describe('Optional runner key override for step command maps.'),
  workspace: z.string().optional().describe('Workspace containing the failed workflow. Defaults to default.'),
});
export type RecoverWorkflowToolInput = z.input<typeof RecoverWorkflowInputSchema>;

export const ListWorkflowsInputSchema = z.object({
  directory: z
    .string()
    .optional()
    .describe('Directory to search recursively for *.workflow.yml and *.workflow.yaml files. Defaults to cwd.'),
  filter: z
    .string()
    .optional()
    .describe('Case-insensitive text filter across workflow path, name, description, and tags.'),
  page: z.number().int().min(1).optional().describe('Page number to return. Defaults to 1.'),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Number of workflows per page. Defaults to 20 and is capped at 100.'),
  tags: z
    .array(z.string().trim().min(1))
    .optional()
    .describe('Exact case-insensitive tag filters. A workflow must contain every supplied tag.'),
});
export type ListWorkflowsToolInput = z.input<typeof ListWorkflowsInputSchema>;

const serverRunSelector = { runKey: z.string().min(1), workspace: z.string().optional() };
const serverControlSelector = { ...serverRunSelector, expectedRunId: z.string().min(1) };
/** Server controls require the exact generation, unlike the CLI's broader run-action union. */
export const workflowRunToolInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status'), ...serverRunSelector }),
  z.strictObject({ action: z.literal('pause'), ...serverControlSelector, reason: z.string().optional() }),
  z.strictObject({ action: z.literal('resume'), ...serverControlSelector }),
  z.strictObject({ action: z.literal('stop'), ...serverControlSelector, reason: z.string().optional() }),
  z.strictObject({
    action: z.literal('steer'),
    expectedStepSessionId: z.string().min(1).optional(),
    ...serverControlSelector,
    step: z.string().trim().min(1).optional(),
    message: z.string().trim().min(1).max(4000),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .optional()
      .describe(
        'What the step is doing wrong or missing. Shown on the approval card; required when approval is needed.',
      ),
  }),
]);

export const WorkflowRunSelectorSchema = z.strictObject(serverRunSelector);
export const WorkflowAbandonSchema = WorkflowRunSelectorSchema.extend({
  /** The failed generation the caller inspected; abandoning any other refuses. */
  expectedRunId: z.string().min(1).optional(),
});
export const WorkflowFailedFilterSchema = z.strictObject({
  runKey: z.string().min(1).optional(),
  workspace: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export const WorkflowRunListFilterSchema = z.strictObject({
  runKey: z.string().min(1).optional(),
  workspace: z.string().optional(),
  stage: WorkflowStageSchema.optional(),
});
export const WorkflowInspectDefinitionSchema = z.strictObject({
  path: z.string().min(1),
  template: z.boolean().optional(),
  job: z.string().min(1).optional(),
});
export const WorkflowDeleteDefinitionSchema = z.strictObject({
  source: z.enum(['org', 'personal', 'host']),
  key: z
    .string()
    .max(200)
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.workflow\.ya?ml$/u,
      'Use one plain *.workflow.yml or *.workflow.yaml file name.',
    ),
  /** Hex SHA-256 of the definition content pinned at approval time. */
  expectedSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
});
export const WorkflowRecoverSchema = z.strictObject({
  ...serverRunSelector,
  dryRun: z.boolean().optional(),
  runner: z.string().optional(),
  /** The failed generation the caller inspected; a recovery for any other refuses. */
  expectedRunId: z.string().min(1).optional(),
  /** With human approval: rewind the failed run to this job name instead of its failed job. */
  restartFrom: z.string().trim().min(1).optional(),
});
export const WorkflowInspectRunSchema = z.strictObject({ runKey: z.string().min(1), workspace: z.string().min(1) });
export const WorkflowInspectStepSchema = z.strictObject({
  ...serverRunSelector,
  step: z.string().trim().min(1).optional(),
  tailBytes: z
    .number()
    .int()
    .positive()
    .max(64 * 1024)
    .optional(),
  messageLimit: z.number().int().positive().max(100).optional(),
});
/** JSON-only record comparison for approvals; unsupported values must never disappear silently. */
export const WorkflowRepairRecordJsonSchema = z.record(z.string(), z.json());
export const WorkflowRepairRunSchema = z.strictObject({
  ...WorkflowInspectRunSchema.shape,
  stage: WorkflowStageSchema,
  revision: z.string().min(1),
  reason: z.string().trim().min(1).max(300),
  record: z.record(z.string(), z.unknown()).optional(),
  fix: z.string().nullable().optional(),
  remove: z.array(WorkflowRepairableFileSchema).optional(),
  force: z.boolean().optional(),
});
/** Human-approved budget repair of a failed run. */
export const WorkflowHelpRepairSchema = z.strictObject({
  ...WorkflowInspectRunSchema.shape,
  stage: z.literal('error'),
  revision: z.string().min(1),
  reason: z.string().trim().min(1).max(300),
  fixLoopCycle: z.number().int().nonnegative().optional(),
  continuations: z.record(z.string().min(1), z.number().int().nonnegative()).optional(),
  recomputeRevision: z.boolean().optional(),
});
export const WorkflowPauseInputSchema = workflowRunToolInputSchema.options[1].omit({ action: true });
export const WorkflowResumeInputSchema = workflowRunToolInputSchema.options[2].omit({ action: true });
export const WorkflowStopInputSchema = workflowRunToolInputSchema.options[3].omit({ action: true });
export const WorkflowSteerInputSchema = workflowRunToolInputSchema.options[4].omit({ action: true });
