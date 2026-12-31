import { Schema as S } from 'effect';

import { closedStruct, workflowStruct } from './workflowSchema';
import {
  WorkflowAbandonSchema,
  WorkflowHelpRepairSchema,
  WorkflowInspectDefinitionSchema,
  WorkflowRunListFilterSchema,
  WorkflowInspectRunSchema,
  WorkflowRepairRunSchema,
  WorkflowValidateInputSchema,
} from './workflowTools';

const RECOVERY_EVIDENCE_ACTION = 'recovery-evidence';
const RECOVER_ACTION = 'recover';
const RUN_SELECTOR_FIELDS = {
  runKey: S.String.check(S.isMinLength(1)).annotate({ description: 'Run key of the workflow run.' }),
  workspace: S.optional(S.String).annotate({ description: 'Workspace the run belongs to.' }),
} as const;

export const workflowRunInputSchema = S.Union([
  closedStruct({ action: S.Literal('status'), ...RUN_SELECTOR_FIELDS }),
  closedStruct({ action: S.Literal('tail'), ...RUN_SELECTOR_FIELDS }),
  closedStruct({ action: S.Literal(RECOVERY_EVIDENCE_ACTION), ...RUN_SELECTOR_FIELDS }),
  closedStruct({ action: S.Literal('follow'), ...RUN_SELECTOR_FIELDS }),
  closedStruct({ action: S.Literal('open'), ...RUN_SELECTOR_FIELDS }),
  closedStruct({ action: S.Literal('pause'), ...RUN_SELECTOR_FIELDS, reason: S.optional(S.String) }),
  closedStruct({ action: S.Literal('resume'), ...RUN_SELECTOR_FIELDS, reason: S.optional(S.String) }),
  closedStruct({ action: S.Literal('stop'), ...RUN_SELECTOR_FIELDS, reason: S.optional(S.String) }),
  closedStruct({
    action: S.Literal(RECOVER_ACTION),
    ...RUN_SELECTOR_FIELDS,
    dryRun: S.optional(S.Boolean),
    job: S.optional(S.String),
    runner: S.optional(S.String),
  }),
]);

export type WorkflowRunInput = typeof workflowRunInputSchema.Type;

export const dispatchInputSchema = S.StructWithRest(
  workflowStruct({
    description: S.optional(S.String).annotate({ description: 'Description shown for the workflow input.' }),
    required: S.optional(S.Boolean).annotate({ description: 'Whether the workflow input must be provided.' }),
    default: S.optional(S.String).annotate({ description: 'Default value for the workflow input.' }),
    type: S.optional(S.String).annotate({ description: 'Declared workflow input type.' }),
    options: S.optional(S.mutable(S.Array(S.String))).annotate({
      description: 'Allowed values for the workflow input.',
    }),
  }),
  [S.Record(S.String, S.Unknown)],
);

export type DispatchInput = typeof dispatchInputSchema.Type;

export const workflowDispatchInputsSchema = S.StructWithRest(
  workflowStruct({
    inputs: S.optional(S.Record(S.String, S.mutableKey(dispatchInputSchema))).annotate({
      description: 'Workflow dispatch input definitions.',
    }),
  }),
  [S.Record(S.String, S.Unknown)],
);

export const workflowCatalogPageSchema = S.StructWithRest(
  workflowStruct({
    directory: S.String.check(S.isMinLength(1)).annotate({
      description: 'Directory searched for workflow definitions.',
    }),
    hasNextPage: S.Boolean.annotate({ description: 'Whether another catalog page exists.' }),
    page: S.Finite.check(S.isInt())
      .check(S.isGreaterThan(0))
      .annotate({ description: 'One-based catalog page number.' }),
    pageSize: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)).annotate({ description: 'Catalog page size.' }),
    workflows: S.mutable(
      S.Array(
        S.StructWithRest(
          workflowStruct({
            path: S.String.check(S.isMinLength(1)).annotate({
              description: 'Workflow path relative to the catalog directory.',
            }),
            name: S.String.annotate({ description: 'Workflow display name.' }),
            description: S.String.annotate({ description: 'Workflow description.' }),
            tags: S.mutable(S.Array(S.String)).annotate({ description: 'Workflow tags.' }),
          }),
          [S.Record(S.String, S.Unknown)],
        ),
      ),
    ).annotate({ description: 'Workflow definitions on this page.' }),
  }),
  [S.Record(S.String, S.Unknown)],
);

export const workflowToolsInputSchema = S.Union([
  closedStruct({
    action: S.Literal('list-failed').annotate({
      description: 'Read failed workflow run summaries without changing runs.',
    }),
    ...RUN_SELECTOR_FIELDS,
    runKey: S.optional(RUN_SELECTOR_FIELDS.runKey),
    env: S.optional(S.Record(S.String, S.mutableKey(S.String))).annotate({
      description: 'Match every exact recorded environment key/value pair.',
    }),
  }),
  closedStruct({
    action: S.Literals([RECOVERY_EVIDENCE_ACTION, RECOVER_ACTION]),
    ...RUN_SELECTOR_FIELDS,
    dryRun: S.optional(S.Boolean).annotate({ description: 'recover only: print the replay without running it.' }),
    runner: S.optional(S.String).annotate({ description: 'recover only: override the recorded runner.' }),
    expectedRunId: S.optional(S.String.check(S.isMinLength(1))).annotate({
      description: 'recover only: the failed generation you inspected; a different one refuses.',
    }),
    restartFrom: S.optional(S.Trim.check(S.isMinLength(1))).annotate({
      description: 'recover only, requires human approval: rewind the failed run to this job name.',
    }),
  }),
  // The same operations as the workflow namespace members of the same names.
  closedStruct({
    ...WorkflowValidateInputSchema.schema.fields,
    action: S.Literal('validate').annotate({
      description: 'Check a workflow and preview its launch bindings without launching.',
    }),
  }),
  closedStruct({
    ...WorkflowAbandonSchema.schema.fields,
    action: S.Literal('abandon').annotate({
      description: "Give up a failed run and release its lock, after a person's approval.",
    }),
  }),
  closedStruct({
    ...WorkflowInspectRunSchema.schema.fields,
    action: S.Literal('inspect-run').annotate({
      description: 'Read every stored state of one run, with its revision.',
    }),
  }),
  closedStruct({
    ...WorkflowRepairRunSchema.schema.fields,
    action: S.Literal('repair-run').annotate({
      description: "Apply a repair against the inspected revision, after a person's approval outside Help mode.",
    }),
  }),
  closedStruct({
    ...WorkflowHelpRepairSchema.schema.fields,
    action: S.Literal('help-repair').annotate({
      description: "Lower a failed run's spent counters with human approval.",
    }),
  }),
  closedStruct({
    ...WorkflowRunListFilterSchema.schema.fields,
    action: S.Literal('list-runs').annotate({
      description: 'Read run summaries in every stage without changing runs.',
    }),
  }),
  closedStruct({
    ...WorkflowInspectDefinitionSchema.schema.fields,
    action: S.Literal('inspect-definition').annotate({
      description: 'Parse a workflow or template definition without running it.',
    }),
  }),
]);

/** The workflow namespace member each extra workflow_tools action calls. */
export const WORKFLOW_TOOLS_MEMBER_ACTIONS = {
  validate: 'validate',
  abandon: 'abandon',
  'inspect-run': 'inspectRun',
  'repair-run': 'repairRun',
  'help-repair': 'helpRepair',
  'list-runs': 'listRuns',
  'inspect-definition': 'inspectDefinition',
} as const;
