import { z } from 'zod';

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
  runKey: z.string().min(1).describe('Run key of the workflow run.'),
  workspace: z.string().optional().describe('Workspace the run belongs to.'),
} as const;

export const workflowRunInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), ...RUN_SELECTOR_FIELDS }).strict(),
  z.object({ action: z.literal('tail'), ...RUN_SELECTOR_FIELDS }).strict(),
  z.object({ action: z.literal(RECOVERY_EVIDENCE_ACTION), ...RUN_SELECTOR_FIELDS }).strict(),
  z.object({ action: z.literal('follow'), ...RUN_SELECTOR_FIELDS }).strict(),
  z.object({ action: z.literal('open'), ...RUN_SELECTOR_FIELDS }).strict(),
  z.object({ action: z.literal('pause'), ...RUN_SELECTOR_FIELDS, reason: z.string().optional() }).strict(),
  z.object({ action: z.literal('resume'), ...RUN_SELECTOR_FIELDS, reason: z.string().optional() }).strict(),
  z.object({ action: z.literal('stop'), ...RUN_SELECTOR_FIELDS, reason: z.string().optional() }).strict(),
  z
    .object({
      action: z.literal(RECOVER_ACTION),
      ...RUN_SELECTOR_FIELDS,
      dryRun: z.boolean().optional(),
      job: z.string().optional(),
      runner: z.string().optional(),
    })
    .strict(),
]);

export type WorkflowRunInput = z.infer<typeof workflowRunInputSchema>;

export const dispatchInputSchema = z
  .object({
    description: z.string().optional().describe('Description shown for the workflow input.'),
    required: z.boolean().optional().describe('Whether the workflow input must be provided.'),
    default: z.string().optional().describe('Default value for the workflow input.'),
    type: z.string().optional().describe('Declared workflow input type.'),
    options: z.array(z.string()).optional().describe('Allowed values for the workflow input.'),
  })
  .passthrough();

export type DispatchInput = z.infer<typeof dispatchInputSchema>;

export const workflowDispatchInputsSchema = z
  .object({
    inputs: z.record(z.string(), dispatchInputSchema).optional().describe('Workflow dispatch input definitions.'),
  })
  .passthrough();

export const workflowCatalogPageSchema = z
  .object({
    directory: z.string().min(1).describe('Directory searched for workflow definitions.'),
    hasNextPage: z.boolean().describe('Whether another catalog page exists.'),
    page: z.number().int().positive().describe('One-based catalog page number.'),
    pageSize: z.number().int().positive().describe('Catalog page size.'),
    workflows: z
      .array(
        z
          .object({
            path: z.string().min(1).describe('Workflow path relative to the catalog directory.'),
            name: z.string().describe('Workflow display name.'),
            description: z.string().describe('Workflow description.'),
            tags: z.array(z.string()).describe('Workflow tags.'),
          })
          .passthrough(),
      )
      .describe('Workflow definitions on this page.'),
  })
  .passthrough();

export const workflowToolsInputSchema = z.union([
  z
    .object({
      action: z.literal('list-failed').describe('Read failed workflow run summaries without changing runs.'),
      ...RUN_SELECTOR_FIELDS,
      runKey: RUN_SELECTOR_FIELDS.runKey.optional(),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe('Match every exact recorded environment key/value pair.'),
    })
    .strict(),
  z
    .object({
      action: z.enum([RECOVERY_EVIDENCE_ACTION, RECOVER_ACTION]),
      ...RUN_SELECTOR_FIELDS,
      dryRun: z.boolean().optional().describe('recover only: print the replay without running it.'),
      runner: z.string().optional().describe('recover only: override the recorded runner.'),
      expectedRunId: z
        .string()
        .min(1)
        .optional()
        .describe('recover only: the failed generation you inspected; a different one refuses.'),
      restartFrom: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('recover only, requires human approval: rewind the failed run to this job name.'),
    })
    .strict(),
  // The same operations as the workflow namespace members of the same names.
  WorkflowValidateInputSchema.extend({
    action: z.literal('validate').describe('Check a workflow and preview its launch bindings without launching.'),
  }),
  WorkflowAbandonSchema.extend({
    action: z.literal('abandon').describe("Give up a failed run and release its lock, after a person's approval."),
  }),
  WorkflowInspectRunSchema.extend({
    action: z.literal('inspect-run').describe('Read every stored state of one run, with its revision.'),
  }),
  WorkflowRepairRunSchema.extend({
    action: z
      .literal('repair-run')
      .describe("Apply a repair against the inspected revision, after a person's approval outside Help mode."),
  }),
  WorkflowHelpRepairSchema.extend({
    action: z.literal('help-repair').describe("Lower a failed run's spent counters with human approval."),
  }),
  WorkflowRunListFilterSchema.extend({
    action: z.literal('list-runs').describe('Read run summaries in every stage without changing runs.'),
  }),
  WorkflowInspectDefinitionSchema.extend({
    action: z.literal('inspect-definition').describe('Parse a workflow or template definition without running it.'),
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
