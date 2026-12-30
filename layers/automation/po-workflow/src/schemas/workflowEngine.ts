/**
 * Zod Schemas for Workflow YAML Validation
 *
 * DESIGN PATTERNS:
 * - Schema-first development: Zod schemas are the source of truth
 * - Types inferred from schemas via z.infer<>
 * - Runtime validation at YAML parse boundary
 *
 * CODING STANDARDS:
 * - Export all schemas and inferred types from this file
 * - Use descriptive names matching the workflow YAML structure
 *
 * AVOID:
 * - Duplicating type definitions manually (use z.infer<>)
 * - Validating deep inside services (validate at parse boundary)
 */

import { PoWorkflowAssignmentsSchema, parsePoWorkflowAllocation } from '@agimon-ai/po-core/workflow';
import { Check } from 'typebox/value';
import { z } from 'zod';

/** Keep JSON-schema transport while sharing neutral reference and role validation with core. */
export const WorkflowAssignmentsSchema = z
  .record(z.string(), z.string())
  .refine((value) => Check(PoWorkflowAssignmentsSchema, value), 'Malformed explicit workflow assignments.')
  .describe('Exact role-to-stable-profile-reference assignments for this launch. No team or default fills omissions.');

// ─── Workflow YAML schemas ──────────────────────────────────────────────────

const MAX_PORT = 65_535;
const CoercedEnvRecord = z.record(z.string(), z.coerce.string());

export const WorkflowInputSchema = z.object({
  description: z.string().optional(),
  required: z.boolean().optional(),
  default: z.union([z.string(), z.boolean(), z.number()]).transform(String).optional(),
  type: z.string().optional(),
  options: z.array(z.string()).optional(),
});

export const MatrixEntrySchema = z.record(z.string(), z.string());

export const StepCommandMapSchema = z.record(z.string(), z.string());

export const StepCommandSchema = z.union([z.string(), StepCommandMapSchema]);

const WorkflowRelativePathSchema = z
  .string()
  .min(1)
  .describe('Path relative to WORKFLOW_RUN_DIR using forward slashes.')
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.includes('\\') &&
      !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'),
    'Workflow artifact paths must be safe relative paths without empty, dot, or parent segments.',
  );

const StepArtifactsSchema = z
  .array(WorkflowRelativePathSchema)
  .min(1)
  .refine((paths) => new Set(paths).size === paths.length, 'Step artifact paths must be unique.')
  .describe('Declared run-directory files that an interactive step must update before stopping.');

/**
 * Execution settings a step shares between its runners.
 *
 * Deliberately generic: the engine never reads a key, it only interpolates
 * them (`${{ runConfig.<key> }}`, lists joined with commas) and hands the map to
 * a host executor, which owns and validates the keys it understands.
 */
export const RunConfigSchema = z
  .record(z.string(), z.union([z.string(), z.array(z.string()), z.null()]))
  .describe('Host execution settings shared by customRun and command runners.');

/** What only an in-process host executor needs, beside the shared `runConfig`. */
export const CustomRunEntrySchema = z
  .object({
    prompt: z.string().min(1).describe('Prompt the host executor runs. Interpolated like a command.'),
    systemPrompt: z
      .string()
      .min(1)
      .optional()
      .describe('Text the host appends to the agent system prompt. Interpolated like the prompt.'),
    runConfig: RunConfigSchema.optional().describe("Settings laid over the step's shared runConfig."),
  })
  .describe('Step executed in-process by a host executor instead of a shell.');

/**
 * One in-process run for any runner, or one per runner keyed like an
 * interactiveRun map, each with its own prompt and settings.
 */
export const CustomRunSchema = z.union([CustomRunEntrySchema, z.record(z.string(), CustomRunEntrySchema)]);

/**
 * A named custom runner. Selecting it by name, the way a command map's key is
 * selected, runs every customRun step with this `runConfig` over its own.
 */
export const RunnerSchema = z
  .object({
    runConfig: RunConfigSchema.optional().describe('Settings laid over each customRun step runConfig.'),
  })
  .describe('Named custom runner a launch can select.');

/**
 * A command a step can run through, as a Liquid template rendered into its
 * shell command. `inProcess` tells a host that runs agent sessions itself that
 * it may run the step in-process from the structured values instead; such a
 * command may leave out `run`, and then no other host can run it.
 */
export const CommandTemplateSchema = z.union([
  z.string().min(1),
  z
    .object({
      run: z
        .string()
        .min(1)
        .optional()
        .describe('Liquid template rendered into the shell command. An inProcess command may leave it out.'),
      inProcess: z
        .boolean()
        .optional()
        .describe('A host that runs agent sessions may run this command in-process instead of the shell.'),
    })
    .strict()
    .refine((command) => command.run !== undefined || command.inProcess === true, {
      message: 'A command without run must set inProcess: true.',
      path: ['run'],
    }),
]);

export const ChoiceSettingsSchema = z
  .object({
    model: z.string().min(1).optional(),
    thinking: z.string().min(1).optional(),
    subagentModel: z.string().min(1).optional(),
    subagentThinking: z.string().min(1).optional(),
  })
  .strict();

/**
 * A named model composition: independent step and subagent settings, plus overrides
 * keyed by command name for commands whose model ids differ.
 */
export const ChoiceSchema = z
  .record(z.string(), z.union([z.string().min(1), ChoiceSettingsSchema]))
  .superRefine((choice, context) => {
    for (const [key, value] of Object.entries(choice)) {
      const setting = Object.hasOwn(ChoiceSettingsSchema.shape, key);
      if (setting !== (typeof value === 'string')) {
        context.addIssue({
          code: 'custom',
          message: setting
            ? `Choice ${key} must be a string.`
            : `Choice override "${key}" must be an object of choice settings for that command.`,
          path: [key],
        });
      }
    }
  });

/** One command a step offers, with what it overrides for that command. */
export const CommandRefSchema = z
  .object({
    command: z.string().min(1).describe('Name of a command declared under the workflow commands.'),
    choice: z.string().min(1).optional().describe('Choice this command always runs with.'),
    runConfig: RunConfigSchema.optional().describe("Settings laid over the step's runConfig for this command."),
    prompt: z.string().min(1).optional(),
    systemPrompt: z.string().min(1).optional(),
  })
  .strict();

/** Commands a step offers (the template form), or a legacy command string or runner map. */
export const InteractiveRunSchema = z.union([z.array(CommandRefSchema).min(1), StepCommandSchema]);

export const StrategySchema = z.object({
  'fail-fast': z.boolean().optional(),
  matrix: z
    .looseObject({
      include: z.array(MatrixEntrySchema).optional(),
    })
    .optional(),
});

const StepFieldsSchema = z.object({
  name: z.string().optional(),
  uses: z.string().optional(),
  run: StepCommandSchema.optional(),
  interactiveRun: InteractiveRunSchema.optional(),
  customRun: CustomRunSchema.optional(),
  runConfig: RunConfigSchema.optional(),
  prompt: z.string().min(1).optional().describe('Prompt of a templated interactiveRun, interpolated with ${{ }}.'),
  systemPrompt: z
    .string()
    .min(1)
    .optional()
    .describe('System prompt of a templated interactiveRun, interpolated with ${{ }}.'),
  choice: z.string().min(1).optional().describe('Choice this step runs with, whatever the launch selects.'),
  'restart-from': z
    .string()
    .min(1)
    .optional()
    .describe('Job a failing run step asks the workflow to restart from, instead of failing the job.'),
  artifacts: StepArtifactsSchema.optional(),
  'timeout-minutes': z.number().optional(),
  env: CoercedEnvRecord.optional(),
  secrets: z
    .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Secret names are environment variable names.'))
    .min(1)
    .optional()
    .describe("Env names a run step's command receives from its Po profile; values never reach logs or run records."),
  with: z.record(z.string(), z.string()).optional(),
  'working-directory': z.string().optional(),
  if: z.string().optional(),
  'continue-on-error': z.boolean().optional(),
  'timeout-retries': z.number().optional(),
  'pause-policy': z.enum(['replay', 'protected']).optional(),
  id: z.string().optional(),
});

const GROUP_STEP_KEYS = new Set(['name', 'id', 'parallel']);

function refineStep(step: Record<string, unknown> & z.infer<typeof StepFieldsSchema>, context: z.RefinementCtx): void {
  if (step.artifacts && !step.interactiveRun && !step.customRun) {
    context.addIssue({
      code: 'custom',
      message: 'Step artifacts are only supported for interactiveRun and customRun steps.',
      path: ['artifacts'],
    });
  }
  const templated = Array.isArray(step.interactiveRun);
  if (templated) {
    if (step.run !== undefined || step.customRun !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'A templated interactiveRun cannot be combined with run or customRun.',
        path: ['interactiveRun'],
      });
    }
    const commands = step.interactiveRun as z.infer<typeof CommandRefSchema>[];
    if (step.prompt === undefined && commands.some((entry) => entry.prompt === undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'A templated interactiveRun needs a prompt on the step or on every command.',
        path: ['prompt'],
      });
    }
  } else {
    for (const key of ['prompt', 'systemPrompt', 'choice'] as const) {
      if (step[key] !== undefined) {
        context.addIssue({
          code: 'custom',
          message: `${key} is only supported with a templated interactiveRun.`,
          path: [key],
        });
      }
    }
  }
  if (step.secrets !== undefined && (step.run === undefined || step.interactiveRun || step.customRun)) {
    context.addIssue({
      code: 'custom',
      message: 'secrets are only supported on run steps.',
      path: ['secrets'],
    });
  }
  if (step['restart-from'] !== undefined && (step.run === undefined || step.interactiveRun || step.customRun)) {
    context.addIssue({
      code: 'custom',
      message: 'restart-from is only supported on run steps.',
      path: ['restart-from'],
    });
  }
  if (step.parallel !== undefined) {
    for (const [key, value] of Object.entries(step)) {
      if (value !== undefined && !GROUP_STEP_KEYS.has(key)) {
        context.addIssue({
          code: 'custom',
          message: `A parallel group only takes name and id; move ${key} onto its steps.`,
          path: [key],
        });
      }
    }
  }
}

const ParallelStepSchema = StepFieldsSchema.extend({
  parallel: z.undefined({ error: 'Parallel groups cannot be nested.' }).optional(),
}).superRefine(refineStep);

export const StepSchema = StepFieldsSchema.extend({
  parallel: z
    .array(ParallelStepSchema)
    .min(2)
    .optional()
    .describe('Steps run at the same time; their fix requests merge into one repair.'),
}).superRefine(refineStep);

/** Persisted detached service identities, checked before replay can signal their groups. */
export const ServiceProcessesSchema = z.array(
  z.object({
    name: z.string(),
    pid: z.number().int().positive(),
    pgid: z.number().int().positive(),
    startedAt: z.string(),
    command: z.string(),
  }),
);

export const ServiceDefSchema = z.object({
  name: z.string(),
  run: z.string(),
  env: CoercedEnvRecord.optional(),
  'working-directory': z.string().optional(),
  'ready-check': z.union([z.string(), z.boolean()]).optional(),
  'ready-timeout': z.number().optional(),
  host: z.string().optional(),
  port: z.number().int().min(1).max(MAX_PORT).optional(),
  'port-range': z
    .object({
      min: z.number().int().min(1).max(MAX_PORT),
      max: z.number().int().min(1).max(MAX_PORT),
    })
    .optional(),
  'service-type': z.enum(['tool', 'service']).optional(),
});

export const PreBlockSchema = z.object({
  services: z.array(ServiceDefSchema).optional(),
  steps: z.array(StepSchema).optional(),
});

export const JobHookBlockSchema = z.object({
  steps: z.array(StepSchema).optional(),
});

const localPathSchema = (label: string) =>
  z
    .string()
    .min(1)
    .refine(
      (value) =>
        value.trim().length > 0 &&
        !/^[a-z][a-z0-9+.-]*:/iu.test(value.trimStart()) &&
        value.split('').every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127),
      `${label} must be a local filesystem path without URL schemes or control characters.`,
    );

export const WorkflowToolsPathSchema = localPathSchema('Workflow tools').describe(
  'Tools folder relative to its declaring YAML file, containing index.mjs and SKILL.md.',
);

export const WorkflowInstructionsPathSchema = localPathSchema('Workflow instructions').describe(
  'Instructions file relative to its declaring YAML file. Step sessions read it instead of the AGENTS.md files they would discover.',
);

const ChildJobInputValueSchema = z.union([z.string().max(4096), z.number().finite(), z.boolean()]);

export const ChildJobInputSchema = z
  .object({
    description: z.string().optional(),
    type: z.enum(['string', 'number', 'boolean']).default('string'),
    required: z.boolean().optional(),
    default: ChildJobInputValueSchema.optional(),
    options: z.array(ChildJobInputValueSchema).min(1).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    for (const [key, values] of [
      ['default', input.default === undefined ? [] : [input.default]],
      ['options', input.options ?? []],
    ] as const) {
      for (const value of values) {
        if (typeof value !== input.type) {
          context.addIssue({ code: 'custom', message: `Input ${key} must match type ${input.type}.`, path: [key] });
        }
      }
    }
    if (input.default !== undefined && input.options && !input.options.includes(input.default)) {
      context.addIssue({ code: 'custom', message: 'Input default must be one of its options.', path: ['default'] });
    }
  });

export const AcceptanceCriterionSchema = z
  .object({
    description: z.string().trim().min(1).max(512),
    'verified-by': z.string().trim().min(1).max(128),
    artifacts: StepArtifactsSchema.optional(),
  })
  .strict();

export const JobCompletionSchema = z
  .object({
    'max-continuations': z.number().int().nonnegative().default(3),
  })
  .strict();

export const JobIdentitySchema = z
  .object({
    roles: z
      .array(z.string().trim().min(1))
      .min(1)
      .refine((roles) => new Set(roles).size === roles.length, 'Identity roles must be unique.')
      .describe('Roles one member of the run team must hold; every step of the job runs as that member.'),
  })
  .strict();

export const JobSchema = z.object({
  identity: JobIdentitySchema.optional(),
  tools: WorkflowToolsPathSchema.optional(),
  instructions: WorkflowInstructionsPathSchema.optional(),
  runConfig: RunConfigSchema.optional(),
  inputs: z.record(z.string().min(1), ChildJobInputSchema).optional(),
  children: z
    .array(z.string().trim().min(1))
    .min(1)
    .refine((names) => new Set(names).size === names.length, 'Child job names must be unique.')
    .optional(),
  'acceptance-criteria': z
    .record(z.string().min(1).max(128), AcceptanceCriterionSchema)
    .refine((criteria) => Object.keys(criteria).length <= 32, 'A job may declare at most 32 acceptance criteria.')
    .refine(
      (criteria) => new TextEncoder().encode(JSON.stringify(criteria)).byteLength <= 24 * 1024,
      'Acceptance criteria definitions must fit within 24 KiB, leaving room for status and feedback.',
    )
    .optional(),
  completion: JobCompletionSchema.optional(),
  'max-failures': z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Child jobs only: failed invocations in a row (default 3) that fail the lead which spawned them.'),
  session: z
    .enum(['fresh'])
    .optional()
    .describe(
      "fresh starts every run of this job's agent steps in a new session; by default a step that runs again continues its earlier conversation.",
    ),
  'runs-on': z.string().optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  extends: z.union([z.string(), z.array(z.string())]).optional(),
  description: z.string().optional(),
  strategy: StrategySchema.optional(),
  steps: z.array(StepSchema),
  preJob: JobHookBlockSchema.optional(),
  postJob: JobHookBlockSchema.optional(),
  env: CoercedEnvRecord.optional(),
  if: z.string().optional(),
  'system-prompt': z.string().optional(),
  context: z.string().optional(),
});

export const RepairTriageSchema = JobSchema.omit({
  extends: true,
  needs: true,
}).describe('Workflow-defined repair triage that runs before jobs in an active repair.');

export const AgentDecisionTriggerSchema = z.object({
  steps: z.array(StepSchema),
});

export const WorkflowKeybindingsSchema = z.object({
  STOP: z.string().optional(),
});

const RUN_DIRECTORY_BUILT_IN_PATHS = new Set([
  'run.json',
  'context.md',
  'changelog.md',
  'fix.md',
  'issues',
  'decisions',
  'bin',
  '.workflow',
]);

export const RunDirectoryEntrySchema = z
  .object({
    path: WorkflowRelativePathSchema,
    kind: z.enum(['file', 'directory']).describe('Filesystem entry kind.'),
    description: z.string().min(1).describe('Agent-facing purpose of this entry.'),
    'produced-by': z
      .array(z.string().min(1))
      .optional()
      .describe('Workflow jobs expected to create or update this entry.'),
    'initial-content': z.string().optional().describe('Initial content used when creating a file.'),
  })
  .superRefine((entry, context) => {
    if (entry.kind === 'directory' && entry['initial-content'] !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'initial-content is only valid for file entries.',
        path: ['initial-content'],
      });
    }
  });

export const RunDirectorySchema = z
  .object({
    description: z.string().min(1).describe('Agent-facing purpose of the workflow run directory.'),
    entries: z.array(RunDirectoryEntrySchema).describe('Declared workflow-owned files and directories.'),
  })
  .superRefine((runDirectory, context) => {
    const seen = new Set<string>();
    for (const [index, entry] of runDirectory.entries.entries()) {
      if (RUN_DIRECTORY_BUILT_IN_PATHS.has(entry.path)) {
        context.addIssue({
          code: 'custom',
          message: `Run-directory path is owned by workflow-mcp: ${entry.path}`,
          path: ['entries', index, 'path'],
        });
      }
      if (seen.has(entry.path)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate run-directory path: ${entry.path}`,
          path: ['entries', index, 'path'],
        });
      }
      seen.add(entry.path);
    }
  });

/** Structural validation before import and template references can be resolved. */
export const WorkflowDefinitionSchema = z.object({
  name: z.string().optional(),
  tools: WorkflowToolsPathSchema.optional(),
  instructions: WorkflowInstructionsPathSchema.optional(),
  tags: z
    .array(z.string().trim().min(1))
    .optional()
    .describe('Tags used to categorize and filter workflow definitions.'),
  workspace: z.string().optional(),
  team: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Default team role-bound jobs resolve within; a launch may select another.'),
  runner: z.string().optional().describe('Default runner key for step command maps when no CLI runner is provided.'),
  runners: z
    .record(z.string(), RunnerSchema)
    .optional()
    .describe('Named custom runners; selecting one lays its runConfig over every customRun step.'),
  commands: z
    .record(z.string(), CommandTemplateSchema)
    .optional()
    .describe('Command templates a templated interactiveRun selects with --command.'),
  choices: z
    .record(z.string(), ChoiceSchema)
    .optional()
    .describe('Model compositions a launch selects with --choice; "default" is used when none is named.'),
  runConfig: RunConfigSchema.optional().describe(
    'Defaults laid under the runConfig of every interactiveRun and customRun step; a step key wins.',
  ),
  sessionConfig: z
    .object({
      majorMode: z.never({ error: 'sessionConfig.majorMode was renamed to preset' }).optional(), // retired-name
      preset: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Preset of the workflow session that owns the run; steps keep their runConfig.preset.'),
    })
    .strict()
    .optional()
    .describe('Settings for the workflow session a launch creates, not for its step sessions.'),
  imports: z.array(z.string()).optional(),
  'system-prompt': z.string().optional(),
  'max-workflows': z.number().int().positive().optional(),
  'launch-command': z
    .never({ error: 'launch-command was removed: runs execute in the Po host. Delete this key.' })
    .optional(), // retired-name
  launcher: z.never({ error: 'launcher was removed with launch-command. Delete this key.' }).optional(), // retired-name
  keybindings: WorkflowKeybindingsSchema.optional(),
  'run-directory': RunDirectorySchema.optional(),
  on: z
    .looseObject({
      workflow_dispatch: z
        .object({
          inputs: z.record(z.string(), WorkflowInputSchema).optional(),
        })
        .nullable()
        .optional(),
      agent_decision: AgentDecisionTriggerSchema.optional(),
    })
    .optional(),
  env: CoercedEnvRecord.optional(),
  pre: PreBlockSchema.optional(),
  post: PreBlockSchema.optional(),
  repair: RepairTriageSchema.optional(),
  isolation: z
    .enum(['checkout'])
    .optional()
    .describe('Run in its own checkout. Reported to launchers only; the engine never creates one.'),
  jobs: z.record(z.string(), JobSchema),
  'child-jobs': z.record(z.string().min(1), JobSchema).optional(),
});

/** Where a `runConfig` under this value sets a profile, as schema issue paths. */
function profilePaths(value: unknown, path: (string | number)[]): (string | number)[][] {
  if (Array.isArray(value)) return value.flatMap((item, index) => profilePaths(item, [...path, index]));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'runConfig' && typeof child === 'object' && child !== null && 'profile' in child
      ? [[...path, key, 'profile']]
      : profilePaths(child, [...path, key]),
  );
}

export const WorkflowSchema = WorkflowDefinitionSchema.superRefine((workflow, context) => {
  const declaredFiles = new Set(
    (workflow['run-directory']?.entries ?? []).filter((entry) => entry.kind === 'file').map((entry) => entry.path),
  );
  const roleJobs = [
    ...(['jobs', 'child-jobs'] as const).flatMap((catalog) =>
      Object.entries(workflow[catalog] ?? {}).map(([name, job]) => ({ job, path: [catalog, name] })),
    ),
    ...(workflow.repair ? [{ job: workflow.repair, path: ['repair'] }] : []),
  ].filter(({ job }) => job.identity !== undefined);
  for (const { job, path } of roleJobs) {
    const scope = { runConfig: job.runConfig, preJob: job.preJob, steps: job.steps, postJob: job.postJob };
    for (const issuePath of profilePaths(scope, path)) {
      context.addIssue({
        code: 'custom',
        message: 'A job that declares identity.roles runs as its resolved member; remove this profile.',
        path: issuePath,
      });
    }
  }
  if (roleJobs.length > 0) {
    const shared = { runConfig: workflow.runConfig, runners: workflow.runners, commands: workflow.commands };
    for (const issuePath of profilePaths(shared, [])) {
      context.addIssue({
        code: 'custom',
        message: 'A profile cannot apply across a workflow whose jobs declare identity.roles.',
        path: issuePath,
      });
    }
  }
  for (const catalog of ['jobs', 'child-jobs'] as const) {
    for (const [jobName, job] of Object.entries(workflow[catalog] ?? {})) {
      for (const [stepIndex, step] of job.steps.entries()) {
        const members = step.parallel
          ? step.parallel.map((child, childIndex) => ({ step: child, path: [stepIndex, 'parallel', childIndex] }))
          : [{ step, path: [stepIndex] }];
        for (const member of members) {
          for (const [artifactIndex, artifact] of (member.step.artifacts ?? []).entries()) {
            if (!declaredFiles.has(artifact)) {
              context.addIssue({
                code: 'custom',
                message: `Step artifact must reference a declared run-directory file: ${artifact}`,
                path: [catalog, jobName, 'steps', ...member.path, 'artifacts', artifactIndex],
              });
            }
          }
        }
      }
    }
  }
  for (const [entryIndex, entry] of (workflow['run-directory']?.entries ?? []).entries()) {
    for (const [producerIndex, producer] of (entry['produced-by'] ?? []).entries()) {
      if ((!workflow.jobs[producer] && !workflow['child-jobs']?.[producer]) || producer.startsWith('.')) {
        context.addIssue({
          code: 'custom',
          message: `Unknown producing job: ${producer}`,
          path: ['run-directory', 'entries', entryIndex, 'produced-by', producerIndex],
        });
      }
    }
  }
});

// ─── Runtime schemas ────────────────────────────────────────────────────────

export const WorkflowStageSchema = z.enum(['running', 'completed', 'error']);
/** Run-directory control files a person may rewrite or remove through a repair; run.json is replaced only as a validated record. */
export const WorkflowRepairableFileSchema = z.enum([
  'fix.md',
  'proceed.md',
  'stop-request.json',
  'pause-request.json',
  'finalizing.json',
  'recovery-claim.json',
  'recovery-adoption.json',
]);

export const WorkflowOutcomeSchema = z.enum(['success', 'skipped', 'failed', 'interrupted']);

/**
 * One line of the run progress log.
 *
 * Append-only NDJSON in the run directory, because a run is a detached process
 * and anything held in its memory is invisible to every other process and lost
 * on crash. A reader can tail this to know which job and step a run is on,
 * which the run record cannot express: it carries only a stage.
 */
export const WorkflowExecutionStateSchema = z
  .enum(['running', 'pause_requested', 'paused', 'resume_requested'])
  .describe('Live execution state within a running workflow.');

export const WorkflowResumeModeSchema = z
  .enum(['replay-current', 'continue-next'])
  .describe('How a paused workflow resumes at its execution cursor.');

export const WorkflowExecutionCursorSchema = z.object({
  attempt: z.number().int().positive().optional(),
  executionGeneration: z.number().int().positive(),
  revision: z.number().int().nonnegative().optional(),
  job: z.string().optional(),
  matrixIndex: z.number().int().nonnegative().optional(),
  phase: z.string(),
  requestId: z.string().uuid().optional(),
  resumeMode: WorkflowResumeModeSchema,
  stepIndex: z.number().int().nonnegative().optional(),
  stepName: z.string().optional(),
});

/** A host-owned handle a reader can follow, such as an agent session or a terminal pane. */
export const StepExecutionRefSchema = z.object({
  kind: z.string().min(1).describe('Host-defined handle kind, such as session or pane.'),
  id: z.string().min(1),
  label: z.string().optional(),
});

export const WorkflowProgressEventSchema = z.object({
  at: z.string().describe('ISO timestamp the event was recorded.'),
  index: z.number().int().nonnegative().optional().describe('Zero-based position within its parent sequence.'),
  job: z.string().describe('Job the event belongs to.'),
  /** Present on failures and skips, so a reader can show why without opening the log. */
  reason: z.string().optional(),
  status: z
    .enum(['running', 'completed', 'failed', 'pause_requested', 'paused', 'resumed', 'skipped'])
    .describe('State the subject moved into.'),
  step: z.string().optional().describe('Step name, absent for job-level events.'),
  group: z.string().optional().describe('Parallel group a step runs in, beside the other steps of that group.'),
  ref: StepExecutionRefSchema.optional().describe('Where a host executor runs the step, once it started.'),
  total: z.number().int().nonnegative().optional().describe('Length of the parent sequence, when known.'),
  type: z.enum(['job', 'step']),
});

export const WorkflowRepairStatusSchema = z.enum(['pending', 'active', 'resolved', 'superseded', 'rejected']);

export const WorkflowRepairJobStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'interrupted',
  'skipped',
]);

export const WorkflowRepairJobAttemptSchema = z.object({
  attempt: z.number().int().positive(),
  finishedAt: z.string().optional(),
  startedAt: z.string(),
  status: z.enum(['running', 'completed', 'failed', 'interrupted']),
  workflowRunId: z.string().optional(),
});

export const WorkflowRepairJobSchema = z.object({
  attempts: z.array(WorkflowRepairJobAttemptSchema),
  jobName: z.string(),
  status: WorkflowRepairJobStatusSchema,
});

export const WorkflowRepairRoutingFallbackSchema = z.object({
  reason: z.enum(['missing', 'unknown']),
  requestedTarget: z.string().optional(),
  resolvedTarget: z.string(),
});

export const WorkflowRepairRecordSchema = z.object({
  createdAt: z.string(),
  fixCycle: z.number().int().positive(),
  issueFile: z.string(),
  jobs: z.array(WorkflowRepairJobSchema),
  rejectedAt: z.string().optional(),
  repairId: z.string().regex(/^\d+$/),
  resolvedAt: z.string().optional(),
  restartFrom: z.string(),
  routingFallback: WorkflowRepairRoutingFallbackSchema.optional(),
  schemaVersion: z.literal(1),
  scopeJobs: z.array(z.string()),
  status: WorkflowRepairStatusSchema,
  supersededAt: z.string().optional(),
  supersededBy: z.string().optional(),
  updatedAt: z.string(),
  verificationJob: z.string(),
});

const CmuxWorkflowLauncherMetadataSchema = z.object({
  originSurfaceId: z.string().optional(),
  originWorkspaceId: z.string().optional(),
  surfaceId: z.string().optional(),
  type: z.literal('cmux'),
  workspaceId: z.string(),
});

const TmuxWorkflowLauncherMetadataSchema = z.object({
  originPaneId: z.string().optional(),
  originSessionId: z.string().optional(),
  originSurfaceId: z.string().optional(),
  originWorkspaceId: z.string().optional(),
  paneId: z.string().optional(),
  sessionId: z.string().optional(),
  sessionName: z.string(),
  type: z.literal('tmux'),
  windowId: z.string().optional(),
});

/**
 * Compatibility metadata for the RMUX-backed launcher. The `native` literal is
 * retained for existing run records and cockpit clients; the detached host pid
 * and terminal socket remain the public identity.
 */
const NativeWorkflowLauncherMetadataSchema = z.object({
  pid: z.number().int().positive().optional(),
  type: z.literal('native'),
});

export const WorkflowLauncherMetadataSchema = z.discriminatedUnion('type', [
  CmuxWorkflowLauncherMetadataSchema,
  TmuxWorkflowLauncherMetadataSchema,
  NativeWorkflowLauncherMetadataSchema,
]);

export const WorkflowAllocationSchema = z.unknown().transform((value, context) => {
  try {
    return parsePoWorkflowAllocation(value);
  } catch {
    context.addIssue({ code: 'custom', message: 'Invalid explicit workflow allocation snapshot.' });
    return z.NEVER;
  }
});

/** Only trusted in-process launchers set this metadata, never workflow environment. */
export const WorkflowAdmissionMetadataSchema = z.object({
  allocation: WorkflowAllocationSchema.optional(),
  attemptId: z.string().min(1),
  admissionId: z.string().uuid(),
  ownerSessionId: z.string().min(1),
  launcherSessionId: z.string().min(1),
  reason: z.enum(['launch', 'recover', 'startup', 'resume']),
  previousRun: z
    .object({ runId: z.string(), ownerSessionId: z.string(), runKey: z.string(), registryWorkspace: z.string() })
    .optional(),
  environment: z.record(z.string(), z.string()).optional(),
  ready: z.boolean().optional(),
  binding: z
    .object({
      association: z.object({ coordinator: z.string().min(1), key: z.string().min(1) }),
      epoch: z.object({ admissionId: z.string().uuid(), operationId: z.string().uuid() }),
    })
    .optional(),
  /**
   * What the bound coordinator is owed for this terminal generation. Undelivered settlements are
   * retried until the coordinator acknowledges them, so a held lock is never orphaned.
   */
  settlement: z
    .object({
      outcome: z.enum(['success', 'skipped', 'failed', 'interrupted', 'abandoned']),
      delivered: z.boolean(),
      at: z.string(),
    })
    .optional(),
});
export type WorkflowAdmissionMetadata = z.infer<typeof WorkflowAdmissionMetadataSchema>;
export const WorkflowAdmissionIntentSchema = z.object({
  metadata: WorkflowAdmissionMetadataSchema,
  requestHash: z.string(),
  rejected: z.array(z.string()).optional(),
});
export type WorkflowAdmissionIntent = z.infer<typeof WorkflowAdmissionIntentSchema>;
/** The member one role-bound job execution was admitted as; names and digests only, never secrets. */
export const JobIdentityBindingSchema = z.object({
  team: z.string().min(1),
  teamRevision: z.string().min(1),
  product: z.string().min(1).optional(),
  roles: z.array(z.string().min(1)).min(1),
  ref: z.string().min(1),
  profile: z.string().min(1),
  contentDigest: z.string().min(1),
  policyDigest: z.string().min(1),
});
/** A run directory entry an agent step is held to, as it stood when the step began. */
export const StepArtifactSnapshotSchema = z.object({
  fingerprint: z.string().optional(),
  path: z.string(),
  kind: z.enum(['file', 'directory']).optional(),
  description: z.string().optional(),
  job: z.string().optional(),
  mtimeMs: z.number().optional(),
});
/**
 * One agent step parked on the person's approval. `slot` names the step within its job attempt
 * (`<sequence>/<index>` plus `/<member>` inside a parallel group); `attemptId` is its parked store attempt.
 */
export const WorkflowStepWaitSchema = z.object({
  slot: z.string().min(1),
  stepName: z.string(),
  sessionId: z.string().min(1),
  approvalIds: z.array(z.string()),
  timeoutAttempt: z.number().int().nonnegative(),
  attemptId: z.string().optional(),
  artifactSnapshot: z.array(StepArtifactSnapshotSchema).optional(),
});
export type WorkflowStepWait = z.infer<typeof WorkflowStepWaitSchema>;
/**
 * Where a parked run waits: the job attempt whose step verdicts (`steps.ndjson`, keyed by `epoch`) replay on
 * resume, and the steps that resume in their own sessions. `blocked` says why the last resume was refused.
 */
export const WorkflowRunWaitSchema = z.object({
  epoch: z.string().min(1),
  parkedRunId: z.string(),
  revision: z.string().optional(),
  blocked: z.string().optional(),
  job: z.string().min(1),
  jobAttempt: z.number().int().positive(),
  matrixIndex: z.number().int().nonnegative(),
  entries: z.array(WorkflowStepWaitSchema).min(1),
});
export type WorkflowRunWait = z.infer<typeof WorkflowRunWaitSchema>;
export const WorkflowRunRecordSchema = z.object({
  selectionWarnings: z
    .array(
      z.object({
        code: z.enum(['WORKFLOW_CHOICE_FALLBACK', 'WORKFLOW_INACTIVE_CONFIG', 'WORKFLOW_IMPLICIT_PRESET']),
        resolution: z.enum(['default', 'inherited', 'implicit-preset', 'ignored-inactive']),
        location: z.string().optional(),
        effective: z.string().optional(),
      }),
    )
    .optional(),
  activeRepairId: z.string().regex(/^\d+$/).optional(),
  admission: WorkflowAdmissionMetadataSchema.optional(),
  allocation: WorkflowAllocationSchema.optional(),
  archivedProgress: z.array(WorkflowProgressEventSchema).optional(),
  configuration: z
    .object({
      requireCodeMode: z.boolean().optional(),
      revision: z.string(),
      workflow: z.record(z.string(), z.unknown()),
    })
    .optional(),
  /** Read-only legacy metadata. New runs only write runner. */
  cliAgent: z.string().optional(),
  continueOnError: z.boolean().optional(),
  displayName: z.string(),
  dryRun: z.boolean(),
  env: z.record(z.string(), z.string()).optional(),
  executionCursor: WorkflowExecutionCursorSchema.optional(),
  executionState: WorkflowExecutionStateSchema.optional(),
  errorMessage: z.string().optional(),
  exitCode: z.number().optional(),
  failedJob: z.string().optional(),
  finishedAt: z.string().optional(),
  fixLoopCycle: z.number().int().positive().optional(),
  inputs: z.record(z.string(), z.string()).optional(),
  job: z.string().optional(),
  launcher: WorkflowLauncherMetadataSchema.optional(),
  outcome: WorkflowOutcomeSchema.optional(),
  hostOwner: z.object({ token: z.string().min(1), generation: z.number().int().positive() }).optional(),
  pid: z.number().int().positive().optional(),
  prompt: z.string().optional(),
  /** Forward jumps a repair took through proceed.md, in order; rendered into the read-only context export. */
  proceeds: z
    .array(z.object({ repairId: z.string(), from: z.string(), to: z.string(), skipped: z.array(z.string()) }))
    .optional(),
  runner: z.string().optional(),
  command: z.string().optional().describe('Command the launch selected for templated interactiveRun steps.'),
  choice: z.string().optional().describe('Choice the launch selected for steps that do not pin one.'),
  profile: z
    .string()
    .optional()
    .describe('Po profile name the launch selected as the default runConfig.profile; never its secrets.'),
  team: z.string().min(1).optional().describe('Team pinned at launch; role-bound jobs resolve only within it.'),
  identities: z
    .record(z.string(), JobIdentityBindingSchema)
    .optional()
    .describe('Admitted member of each role-bound job execution, keyed job#matrixIndex.'),
  runId: z.string().uuid().optional(),
  resume: z.object({ reason: z.enum(['released', 'host_shutdown']), at: z.string() }).optional(),
  /** Written only by the registry when a recovery claim promotes the prior generation; never caller input. */
  recoveredFrom: z
    .object({ runId: z.string(), ownerSessionId: z.string(), runKey: z.string(), registryWorkspace: z.string() })
    .optional(),
  /**
   * Recoveries an agent or the person chose for this run key, carried across its generations. A restart or an
   * approval wake resumes the same attempt and is not counted.
   */
  recoveries: z.number().int().positive().optional(),
  /** Set on an interrupted run parked on the person's approval; its decision resumes the waiting steps. */
  wait: WorkflowRunWaitSchema.optional(),
  runKey: z.string(),
  secretFile: z.string().optional(),
  stale: z.boolean().optional(),
  staleReason: z.string().optional(),
  stopping: z.boolean().optional(),
  stoppedByUser: z.boolean().optional(),
  stage: WorkflowStageSchema,
  startedAt: z.string(),
  /**
   * Read-only legacy metadata: the Unix socket a run hosted by the retired CLI answered screen, key and resize
   * requests on. New runs never write it.
   */
  terminalSocket: z.string().optional(),
  failureReason: z.string().optional(),
  /** Read-only legacy metadata from engine-owned worktrees, kept for display. Recovery refuses such runs. */
  worktreeBranch: z.string().optional(),
  worktreePath: z.string().optional(),
  workflowPath: z.string(),
  workflowId: z.string().optional(),
  workflowName: z.string().optional(),
  workflowDescription: z.string().max(512).optional(),
  runDirectory: RunDirectorySchema.optional(),
  workspace: z.string(),
  effectiveStage: WorkflowStageSchema.optional(),
  effectiveOutcome: WorkflowOutcomeSchema.optional(),
  /** Nonsecret session environment fence captured at run admission. */
  environmentBinding: z
    .object({
      environmentId: z.string().min(1),
      generation: z.number().int().nonnegative(),
    })
    .optional(),
});

/** Nonsecret session environment fence persisted on durable workflow run records. */
export const WorkflowEnvironmentBindingSchema = z.object({
  environmentId: z.string().min(1),
  generation: z.number().int().nonnegative(),
});

/** A fix or fail outcome a step reached, in the shape the job routes. */
export const StepDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('complete'), summary: z.string().optional() }),
  z.object({ decision: z.literal('fix'), restartFrom: z.string().min(1), reason: z.string().min(1) }),
  z.object({ decision: z.literal('fail'), reason: z.string().min(1) }),
]);

/** One admitted generation. State lives in the workflow store; `runDir` is only its content root. */
export const WorkflowRunHandleSchema = z.object({
  changelogPath: z.string(),
  contextPath: z.string(),
  displayName: z.string(),
  runDir: z.string(),
  runId: z.string().uuid(),
  runKey: z.string(),
  workspace: z.string(),
});

// ─── Inferred types ─────────────────────────────────────────────────────────

export type WorkflowExecutionCursor = z.infer<typeof WorkflowExecutionCursorSchema>;
export type WorkflowExecutionState = z.infer<typeof WorkflowExecutionStateSchema>;
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;
export type ChildJobInput = z.infer<typeof ChildJobInputSchema>;
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;
export type JobCompletion = z.infer<typeof JobCompletionSchema>;
export type MatrixEntry = z.infer<typeof MatrixEntrySchema>;
export type StepCommandMap = z.infer<typeof StepCommandMapSchema>;
export type StepCommand = z.infer<typeof StepCommandSchema>;
export type CommandTemplate = z.infer<typeof CommandTemplateSchema>;
export type Choice = z.infer<typeof ChoiceSchema>;
export type CommandRef = z.infer<typeof CommandRefSchema>;
export type StepDecision = z.infer<typeof StepDecisionSchema>;
export type Strategy = z.infer<typeof StrategySchema>;
export type Step = z.infer<typeof StepSchema>;
export type RunConfig = z.infer<typeof RunConfigSchema>;
export type CustomRun = z.infer<typeof CustomRunSchema>;
export type CustomRunEntry = z.infer<typeof CustomRunEntrySchema>;
export type Runner = z.infer<typeof RunnerSchema>;
export type StepExecutionRef = z.infer<typeof StepExecutionRefSchema>;
export type ServiceDef = z.infer<typeof ServiceDefSchema>;
export type PreBlock = z.infer<typeof PreBlockSchema>;
export type JobHookBlock = z.infer<typeof JobHookBlockSchema>;
export type Job = z.infer<typeof JobSchema>;
export type RepairTriage = z.infer<typeof RepairTriageSchema>;
export type AgentDecisionTrigger = z.infer<typeof AgentDecisionTriggerSchema>;
export type WorkflowKeybindings = z.infer<typeof WorkflowKeybindingsSchema>;
export type RunDirectoryEntry = z.infer<typeof RunDirectoryEntrySchema>;
export type RunDirectory = z.infer<typeof RunDirectorySchema>;
export type Workflow = z.infer<typeof WorkflowSchema>;
export type WorkflowStage = z.infer<typeof WorkflowStageSchema>;
export type WorkflowRepairableFile = z.infer<typeof WorkflowRepairableFileSchema>;
export type WorkflowOutcome = z.infer<typeof WorkflowOutcomeSchema>;
export type WorkflowRepairStatus = z.infer<typeof WorkflowRepairStatusSchema>;
export type WorkflowResumeMode = z.infer<typeof WorkflowResumeModeSchema>;
export type WorkflowRepairJobStatus = z.infer<typeof WorkflowRepairJobStatusSchema>;
export type WorkflowRepairJobAttempt = z.infer<typeof WorkflowRepairJobAttemptSchema>;
export type WorkflowRepairJob = z.infer<typeof WorkflowRepairJobSchema>;
export type WorkflowRepairRoutingFallback = z.infer<typeof WorkflowRepairRoutingFallbackSchema>;
export type WorkflowProgressEvent = z.infer<typeof WorkflowProgressEventSchema>;
export type WorkflowRepairRecord = z.infer<typeof WorkflowRepairRecordSchema>;
export type WorkflowLauncherMetadata = z.infer<typeof WorkflowLauncherMetadataSchema>;
export type WorkflowLauncherType = WorkflowLauncherMetadata['type'];
export type WorkflowRunRecord = z.infer<typeof WorkflowRunRecordSchema>;
export type WorkflowEnvironmentBinding = z.infer<typeof WorkflowEnvironmentBindingSchema>;
export type WorkflowRunHandle = z.infer<typeof WorkflowRunHandleSchema>;
