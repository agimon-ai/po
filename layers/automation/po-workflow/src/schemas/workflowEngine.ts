import { PoWorkflowAssignmentsSchema, parsePoWorkflowAllocation } from '@agimon-ai/po-core/workflow';
import { Schema as S, SchemaGetter, Effect, SchemaIssue, Struct } from 'effect';
/**
 * Effect Schemas for Workflow YAML Validation
 *
 * DESIGN PATTERNS:
 * - Schema-first development: Effect schemas are the source of truth
 * - Types inferred from schemas via schema.Type
 * - Runtime validation at YAML parse boundary
 *
 * CODING STANDARDS:
 * - Export all schemas and inferred types from this file
 * - Use descriptive names matching the workflow YAML structure
 *
 * AVOID:
 * - Duplicating type definitions manually (use schema.Type)
 * - Validating deep inside services (validate at parse boundary)
 */
import { Check } from 'typebox/value';

import { closedStruct, workflowStruct } from './workflowSchema';

/** Keep JSON-schema transport while sharing neutral reference and role validation with core. */
export const WorkflowAssignmentsSchema = S.Record(S.String, S.mutableKey(S.String))
  .check(
    S.makeFilter((value) => Check(PoWorkflowAssignmentsSchema, value) || 'Malformed explicit workflow assignments.'),
  )
  .annotate({
    description:
      'Exact role-to-stable-profile-reference assignments for this launch. No team or default fills omissions.',
  });

// ─── Workflow YAML schemas ──────────────────────────────────────────────────

const MAX_PORT = 65_535;
const CoercedEnvRecord = S.Record(
  S.String,
  S.mutableKey(
    S.Unknown.pipe(
      S.decodeTo(S.String, { decode: SchemaGetter.transform(String), encode: SchemaGetter.passthrough() }),
    ),
  ),
);

export const WorkflowInputSchema = workflowStruct({
  description: S.optional(S.String),
  required: S.optional(S.Boolean),
  default: S.optional(
    S.Union([S.String, S.Boolean, S.Finite]).pipe(
      S.decodeTo(S.String, { decode: SchemaGetter.transform(String), encode: SchemaGetter.passthrough() }),
    ),
  ),
  type: S.optional(S.String),
  options: S.optional(S.mutable(S.Array(S.String))),
});

export const MatrixEntrySchema = S.Record(S.String, S.mutableKey(S.String));

export const StepCommandMapSchema = S.Record(S.String, S.mutableKey(S.String));

export const StepCommandSchema = S.Union([S.String, StepCommandMapSchema]);

const WorkflowRelativePathSchema = S.String.check(S.isMinLength(1))
  .annotate({ description: 'Path relative to WORKFLOW_RUN_DIR using forward slashes.' })
  .check(
    S.makeFilter(
      (value) =>
        (!value.startsWith('/') &&
          !value.includes('\\') &&
          !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) ||
        'Workflow artifact paths must be safe relative paths without empty, dot, or parent segments.',
    ),
  );

const StepArtifactsSchema = S.mutable(S.Array(WorkflowRelativePathSchema))
  .check(S.isMinLength(1))
  .check(S.makeFilter((paths) => new Set(paths).size === paths.length || 'Step artifact paths must be unique.'))
  .annotate({ description: 'Declared run-directory files that an interactive step must update before stopping.' });

/**
 * Execution settings a step shares between its runners.
 *
 * Deliberately generic: the engine never reads a key, it only interpolates
 * them (`${{ runConfig.<key> }}`, lists joined with commas) and hands the map to
 * a host executor, which owns and validates the keys it understands.
 */
export const RunConfigSchema = S.Record(
  S.String,
  S.mutableKey(S.Union([S.String, S.mutable(S.Array(S.String)), S.Null])),
).annotate({ description: 'Host execution settings shared by customRun and command runners.' });

/** What only an in-process host executor needs, beside the shared `runConfig`. */
export const CustomRunEntrySchema = workflowStruct({
  prompt: S.String.check(S.isMinLength(1)).annotate({
    description: 'Prompt the host executor runs. Interpolated like a command.',
  }),
  systemPrompt: S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'Text the host appends to the agent system prompt. Interpolated like the prompt.',
  }),
  runConfig: S.optional(RunConfigSchema).annotate({ description: "Settings laid over the step's shared runConfig." }),
}).annotate({ description: 'Step executed in-process by a host executor instead of a shell.' });

/**
 * One in-process run for any runner, or one per runner keyed like an
 * interactiveRun map, each with its own prompt and settings.
 */
export const CustomRunSchema = S.Union([CustomRunEntrySchema, S.Record(S.String, S.mutableKey(CustomRunEntrySchema))]);

/**
 * A named custom runner. Selecting it by name, the way a command map's key is
 * selected, runs every customRun step with this `runConfig` over its own.
 */
export const RunnerSchema = workflowStruct({
  runConfig: S.optional(RunConfigSchema).annotate({ description: 'Settings laid over each customRun step runConfig.' }),
}).annotate({ description: 'Named custom runner a launch can select.' });

/**
 * A command a step can run through, as a Liquid template rendered into its
 * shell command. `inProcess` tells a host that runs agent sessions itself that
 * it may run the step in-process from the structured values instead; such a
 * command may leave out `run`, and then no other host can run it.
 */
export const CommandTemplateSchema = S.Union([
  S.String.check(S.isMinLength(1)),
  closedStruct({
    run: S.optional(S.String.check(S.isMinLength(1))).annotate({
      description: 'Liquid template rendered into the shell command. An inProcess command may leave it out.',
    }),
    inProcess: S.optional(S.Boolean).annotate({
      description: 'A host that runs agent sessions may run this command in-process instead of the shell.',
    }),
  }).check(
    S.makeFilter(
      (command) =>
        command.run !== undefined ||
        command.inProcess === true || {
          issue: 'A command without run must set inProcess: true.',
          path: ['run'],
        },
    ),
  ),
]);

export const ChoiceSettingsSchema = closedStruct({
  model: S.optional(S.String.check(S.isMinLength(1))),
  thinking: S.optional(S.String.check(S.isMinLength(1))),
  subagentModel: S.optional(S.String.check(S.isMinLength(1))),
  subagentThinking: S.optional(S.String.check(S.isMinLength(1))),
});

/**
 * A named model composition: independent step and subagent settings, plus overrides
 * keyed by command name for commands whose model ids differ.
 */
export const ChoiceSchema = S.Record(
  S.String,
  S.mutableKey(S.Union([S.String.check(S.isMinLength(1)), ChoiceSettingsSchema])),
).check(
  S.makeFilter((choice) => {
    const issues: S.FilterIssue[] = [];
    for (const [key, value] of Object.entries(choice)) {
      const setting = Object.hasOwn(ChoiceSettingsSchema.schema.fields, key);
      if (setting !== (typeof value === 'string')) {
        issues.push({
          issue: setting
            ? `Choice ${key} must be a string.`
            : `Choice override "${key}" must be an object of choice settings for that command.`,
          path: [key],
        });
      }
    }
    return issues;
  }),
);

/** One command a step offers, with what it overrides for that command. */
export const CommandRefSchema = closedStruct({
  command: S.String.check(S.isMinLength(1)).annotate({
    description: 'Name of a command declared under the workflow commands.',
  }),
  choice: S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'Choice this command always runs with.',
  }),
  runConfig: S.optional(RunConfigSchema).annotate({
    description: "Settings laid over the step's runConfig for this command.",
  }),
  prompt: S.optional(S.String.check(S.isMinLength(1))),
  systemPrompt: S.optional(S.String.check(S.isMinLength(1))),
});

/** Commands a step offers (the template form), or a legacy command string or runner map. */
export const InteractiveRunSchema = S.Union([
  S.mutable(S.Array(CommandRefSchema)).check(S.isMinLength(1)),
  StepCommandSchema,
]);

export const StrategySchema = workflowStruct({
  'fail-fast': S.optional(S.Boolean),
  matrix: S.optional(
    S.StructWithRest(
      workflowStruct({
        include: S.optional(S.mutable(S.Array(MatrixEntrySchema))),
      }),
      [S.Record(S.String, S.Unknown)],
    ),
  ),
});

const StepFieldsSchema = workflowStruct({
  name: S.optional(S.String),
  uses: S.optional(S.String),
  run: S.optional(StepCommandSchema),
  interactiveRun: S.optional(InteractiveRunSchema),
  customRun: S.optional(CustomRunSchema),
  runConfig: S.optional(RunConfigSchema),
  prompt: S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'Prompt of a templated interactiveRun, interpolated with ${{ }}.',
  }),
  systemPrompt: S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'System prompt of a templated interactiveRun, interpolated with ${{ }}.',
  }),
  choice: S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'Choice this step runs with, whatever the launch selects.',
  }),
  'restart-from': S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'Job a failing run step asks the workflow to restart from, instead of failing the job.',
  }),
  artifacts: S.optional(StepArtifactsSchema),
  'timeout-minutes': S.optional(S.Finite),
  env: S.optional(CoercedEnvRecord),
  secrets: S.optional(
    S.mutable(
      S.Array(
        S.String.check(
          S.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/, { message: 'Secret names are environment variable names.' }),
        ),
      ),
    ).check(S.isMinLength(1)),
  ).annotate({
    description: "Env names a run step's command receives from its Po profile; values never reach logs or run records.",
  }),
  with: S.optional(S.Record(S.String, S.mutableKey(S.String))),
  'working-directory': S.optional(S.String),
  if: S.optional(S.String),
  'continue-on-error': S.optional(S.Boolean),
  'timeout-retries': S.optional(S.Finite),
  'pause-policy': S.optional(S.Literals(['replay', 'protected'])),
  id: S.optional(S.String),
});

const GROUP_STEP_KEYS = new Set(['name', 'id', 'parallel']);

function refineStep(step: Record<string, unknown> & typeof StepFieldsSchema.Type): S.FilterIssue[] {
  const issues: S.FilterIssue[] = [];
  if (step.artifacts && !step.interactiveRun && !step.customRun) {
    issues.push({
      issue: 'Step artifacts are only supported for interactiveRun and customRun steps.',
      path: ['artifacts'],
    });
  }
  const templated = Array.isArray(step.interactiveRun);
  if (templated) {
    if (step.run !== undefined || step.customRun !== undefined) {
      issues.push({
        issue: 'A templated interactiveRun cannot be combined with run or customRun.',
        path: ['interactiveRun'],
      });
    }
    const commands = step.interactiveRun as (typeof CommandRefSchema.Type)[];
    if (step.prompt === undefined && commands.some((entry) => entry.prompt === undefined)) {
      issues.push({
        issue: 'A templated interactiveRun needs a prompt on the step or on every command.',
        path: ['prompt'],
      });
    }
  } else {
    for (const key of ['prompt', 'systemPrompt', 'choice'] as const) {
      if (step[key] !== undefined) {
        issues.push({ issue: `${key} is only supported with a templated interactiveRun.`, path: [key] });
      }
    }
  }
  if (step.secrets !== undefined && (step.run === undefined || step.interactiveRun || step.customRun)) {
    issues.push({ issue: 'secrets are only supported on run steps.', path: ['secrets'] });
  }
  if (step['restart-from'] !== undefined && (step.run === undefined || step.interactiveRun || step.customRun)) {
    issues.push({ issue: 'restart-from is only supported on run steps.', path: ['restart-from'] });
  }
  if (step.parallel !== undefined) {
    for (const [key, value] of Object.entries(step)) {
      if (value !== undefined && !GROUP_STEP_KEYS.has(key)) {
        issues.push({ issue: `A parallel group only takes name and id; move ${key} onto its steps.`, path: [key] });
      }
    }
  }
  return issues;
}

const ParallelStepSchema = workflowStruct({
  ...StepFieldsSchema.fields,
  parallel: S.optionalKey(S.Undefined.annotate({ message: 'Parallel groups cannot be nested.' })),
}).check(S.makeFilter(refineStep));

export const StepSchema = workflowStruct({
  ...StepFieldsSchema.fields,
  parallel: S.optional(S.mutable(S.Array(ParallelStepSchema)).check(S.isMinLength(2))).annotate({
    description: 'Steps run at the same time; their fix requests merge into one repair.',
  }),
}).check(S.makeFilter(refineStep));

/** Persisted detached service identities, checked before replay can signal their groups. */
export const ServiceProcessesSchema = S.mutable(
  S.Array(
    workflowStruct({
      name: S.String,
      pid: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)),
      pgid: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)),
      startedAt: S.String,
      command: S.String,
    }),
  ),
);

export const ServiceDefSchema = workflowStruct({
  name: S.String,
  run: S.String,
  env: S.optional(CoercedEnvRecord),
  'working-directory': S.optional(S.String),
  'ready-check': S.optional(S.Union([S.String, S.Boolean])),
  'ready-timeout': S.optional(S.Finite),
  host: S.optional(S.String),
  port: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(1)).check(S.isLessThanOrEqualTo(MAX_PORT))),
  'port-range': S.optional(
    workflowStruct({
      min: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(1)).check(S.isLessThanOrEqualTo(MAX_PORT)),
      max: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(1)).check(S.isLessThanOrEqualTo(MAX_PORT)),
    }),
  ),
  'service-type': S.optional(S.Literals(['tool', 'service'])),
});

export const PreBlockSchema = workflowStruct({
  services: S.optional(S.mutable(S.Array(ServiceDefSchema))),
  steps: S.optional(S.mutable(S.Array(StepSchema))),
});

export const JobHookBlockSchema = workflowStruct({
  steps: S.optional(S.mutable(S.Array(StepSchema))),
});

const localPathSchema = (label: string) =>
  S.String.check(S.isMinLength(1)).check(
    S.makeFilter(
      (value) =>
        (value.trim().length > 0 &&
          !/^[a-z][a-z0-9+.-]*:/iu.test(value.trimStart()) &&
          value.split('').every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)) ||
        `${label} must be a local filesystem path without URL schemes or control characters.`,
    ),
  );

export const WorkflowToolsPathSchema = localPathSchema('Workflow tools').annotate({
  description: 'Tools folder relative to its declaring YAML file, containing index.mjs and SKILL.md.',
});

export const WorkflowInstructionsPathSchema = localPathSchema('Workflow instructions').annotate({
  description:
    'Instructions file relative to its declaring YAML file. Step sessions read it instead of the AGENTS.md files they would discover.',
});

const ChildJobInputValueSchema = S.Union([S.String.check(S.isMaxLength(4096)), S.Finite, S.Boolean]);

export const ChildJobInputSchema = closedStruct({
  description: S.optional(S.String),
  type: S.Literals(['string', 'number', 'boolean']).pipe(S.withDecodingDefault(Effect.sync(() => 'string'))),
  required: S.optional(S.Boolean),
  default: S.optional(ChildJobInputValueSchema),
  options: S.optional(S.mutable(S.Array(ChildJobInputValueSchema)).check(S.isMinLength(1))),
}).check(
  S.makeFilter((input) => {
    const issues: S.FilterIssue[] = [];
    for (const [key, values] of [
      ['default', input.default === undefined ? [] : [input.default]],
      ['options', input.options ?? []],
    ] as const) {
      for (const value of values) {
        if (typeof value !== input.type) {
          issues.push({ issue: `Input ${key} must match type ${input.type}.`, path: [key] });
        }
      }
    }
    if (input.default !== undefined && input.options && !input.options.includes(input.default)) {
      issues.push({ issue: 'Input default must be one of its options.', path: ['default'] });
    }
    return issues;
  }),
);

export const AcceptanceCriterionSchema = closedStruct({
  description: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(512)),
  'verified-by': S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(128)),
  artifacts: S.optional(StepArtifactsSchema),
});

export const JobCompletionSchema = closedStruct({
  'max-continuations': S.Finite.check(S.isInt())
    .check(S.isGreaterThanOrEqualTo(0))
    .pipe(S.withDecodingDefault(Effect.sync(() => 3))),
});

export const JobIdentitySchema = closedStruct({
  roles: S.mutable(S.Array(S.Trim.check(S.isMinLength(1))))
    .check(S.isMinLength(1))
    .check(S.makeFilter((roles) => new Set(roles).size === roles.length || 'Identity roles must be unique.'))
    .annotate({
      description: 'Roles one member of the run team must hold; every step of the job runs as that member.',
    }),
});

export const JobSchema = workflowStruct({
  identity: S.optional(JobIdentitySchema),
  tools: S.optional(WorkflowToolsPathSchema),
  instructions: S.optional(WorkflowInstructionsPathSchema),
  runConfig: S.optional(RunConfigSchema),
  inputs: S.optional(
    S.Record(S.String, S.mutableKey(ChildJobInputSchema)).check(
      S.makeFilter((value) => Object.keys(value).every(S.is(S.String.check(S.isMinLength(1)))) || 'Invalid record key'),
    ),
  ),
  children: S.optional(
    S.mutable(S.Array(S.Trim.check(S.isMinLength(1))))
      .check(S.isMinLength(1))
      .check(S.makeFilter((names) => new Set(names).size === names.length || 'Child job names must be unique.')),
  ),
  'acceptance-criteria': S.optional(
    S.Record(S.String, S.mutableKey(AcceptanceCriterionSchema))
      .check(
        S.makeFilter(
          (value) =>
            Object.keys(value).every(S.is(S.String.check(S.isMinLength(1)).check(S.isMaxLength(128)))) ||
            'Invalid record key',
        ),
      )
      .check(
        S.makeFilter(
          (criteria) => Object.keys(criteria).length <= 32 || 'A job may declare at most 32 acceptance criteria.',
        ),
      )
      .check(
        S.makeFilter(
          (criteria) =>
            new TextEncoder().encode(JSON.stringify(criteria)).byteLength <= 24 * 1024 ||
            'Acceptance criteria definitions must fit within 24 KiB, leaving room for status and feedback.',
        ),
      ),
  ),
  completion: S.optional(JobCompletionSchema),
  'max-failures': S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0))).annotate({
    description: 'Child jobs only: failed invocations in a row (default 3) that fail the lead which spawned them.',
  }),
  session: S.optional(S.Literals(['fresh'])).annotate({
    description:
      "fresh starts every run of this job's agent steps in a new session; by default a step that runs again continues its earlier conversation.",
  }),
  'runs-on': S.optional(S.String),
  needs: S.optional(S.Union([S.String, S.mutable(S.Array(S.String))])),
  extends: S.optional(S.Union([S.String, S.mutable(S.Array(S.String))])),
  description: S.optional(S.String),
  strategy: S.optional(StrategySchema),
  steps: S.mutable(S.Array(StepSchema)),
  preJob: S.optional(JobHookBlockSchema),
  postJob: S.optional(JobHookBlockSchema),
  env: S.optional(CoercedEnvRecord),
  if: S.optional(S.String),
  'system-prompt': S.optional(S.String),
  context: S.optional(S.String),
});

export const RepairTriageSchema = workflowStruct(Struct.omit(JobSchema.fields, ['extends', 'needs'])).annotate({
  description: 'Workflow-defined repair triage that runs before jobs in an active repair.',
});

export const AgentDecisionTriggerSchema = workflowStruct({
  steps: S.mutable(S.Array(StepSchema)),
});

export const WorkflowKeybindingsSchema = workflowStruct({
  STOP: S.optional(S.String),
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

export const RunDirectoryEntrySchema = workflowStruct({
  path: WorkflowRelativePathSchema,
  kind: S.Literals(['file', 'directory']).annotate({ description: 'Filesystem entry kind.' }),
  description: S.String.check(S.isMinLength(1)).annotate({ description: 'Agent-facing purpose of this entry.' }),
  'produced-by': S.optional(S.mutable(S.Array(S.String.check(S.isMinLength(1))))).annotate({
    description: 'Workflow jobs expected to create or update this entry.',
  }),
  'initial-content': S.optional(S.String).annotate({ description: 'Initial content used when creating a file.' }),
}).check(
  S.makeFilter((entry) => {
    const issues: S.FilterIssue[] = [];
    if (entry.kind === 'directory' && entry['initial-content'] !== undefined) {
      issues.push({ issue: 'initial-content is only valid for file entries.', path: ['initial-content'] });
    }
    return issues;
  }),
);

export const RunDirectorySchema = workflowStruct({
  description: S.String.check(S.isMinLength(1)).annotate({
    description: 'Agent-facing purpose of the workflow run directory.',
  }),
  entries: S.mutable(S.Array(RunDirectoryEntrySchema)).annotate({
    description: 'Declared workflow-owned files and directories.',
  }),
}).check(
  S.makeFilter((runDirectory) => {
    const issues: S.FilterIssue[] = [];
    const seen = new Set<string>();
    for (const [index, entry] of runDirectory.entries.entries()) {
      if (RUN_DIRECTORY_BUILT_IN_PATHS.has(entry.path)) {
        issues.push({
          issue: `Run-directory path is owned by workflow-mcp: ${entry.path}`,
          path: ['entries', index, 'path'],
        });
      }
      if (seen.has(entry.path)) {
        issues.push({ issue: `Duplicate run-directory path: ${entry.path}`, path: ['entries', index, 'path'] });
      }
      seen.add(entry.path);
    }
    return issues;
  }),
);

/** Structural validation before import and template references can be resolved. */
export const WorkflowDefinitionSchema = workflowStruct({
  name: S.optional(S.String),
  tools: S.optional(WorkflowToolsPathSchema),
  instructions: S.optional(WorkflowInstructionsPathSchema),
  tags: S.optional(S.mutable(S.Array(S.Trim.check(S.isMinLength(1))))).annotate({
    description: 'Tags used to categorize and filter workflow definitions.',
  }),
  workspace: S.optional(S.String),
  team: S.optional(S.Trim.check(S.isMinLength(1))).annotate({
    description: 'Default team role-bound jobs resolve within; a launch may select another.',
  }),
  runner: S.optional(S.String).annotate({
    description: 'Default runner key for step command maps when no CLI runner is provided.',
  }),
  runners: S.optional(S.Record(S.String, S.mutableKey(RunnerSchema))).annotate({
    description: 'Named custom runners; selecting one lays its runConfig over every customRun step.',
  }),
  commands: S.optional(S.Record(S.String, S.mutableKey(CommandTemplateSchema))).annotate({
    description: 'Command templates a templated interactiveRun selects with --command.',
  }),
  choices: S.optional(S.Record(S.String, S.mutableKey(ChoiceSchema))).annotate({
    description: 'Model compositions a launch selects with --choice; "default" is used when none is named.',
  }),
  runConfig: S.optional(RunConfigSchema).annotate({
    description: 'Defaults laid under the runConfig of every interactiveRun and customRun step; a step key wins.',
  }),
  sessionConfig: S.optional(
    closedStruct({
      majorMode: S.optionalKey(S.Undefined.annotate({ message: 'sessionConfig.majorMode was renamed to preset' })), // retired-name
      preset: S.optional(S.Trim.check(S.isMinLength(1))).annotate({
        description: 'Preset of the workflow session that owns the run; steps keep their runConfig.preset.',
      }),
    }),
  ).annotate({ description: 'Settings for the workflow session a launch creates, not for its step sessions.' }),
  imports: S.optional(S.mutable(S.Array(S.String))),
  'system-prompt': S.optional(S.String),
  'max-workflows': S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0))),
  'launch-command': S.optionalKey(
    S.Undefined.annotate({ message: 'launch-command was removed: runs execute in the Po host. Delete this key.' }),
  ), // retired-name
  launcher: S.optionalKey(
    S.Undefined.annotate({ message: 'launcher was removed with launch-command. Delete this key.' }),
  ), // retired-name
  keybindings: S.optional(WorkflowKeybindingsSchema),
  'run-directory': S.optional(RunDirectorySchema),
  on: S.optional(
    S.StructWithRest(
      workflowStruct({
        workflow_dispatch: S.optional(
          S.NullOr(
            workflowStruct({
              inputs: S.optional(S.Record(S.String, S.mutableKey(WorkflowInputSchema))),
            }),
          ),
        ),
        agent_decision: S.optional(AgentDecisionTriggerSchema),
      }),
      [S.Record(S.String, S.Unknown)],
    ),
  ),
  env: S.optional(CoercedEnvRecord),
  pre: S.optional(PreBlockSchema),
  post: S.optional(PreBlockSchema),
  repair: S.optional(RepairTriageSchema),
  isolation: S.optional(S.Literals(['checkout'])).annotate({
    description: 'Run in its own checkout. Reported to launchers only; the engine never creates one.',
  }),
  jobs: S.Record(S.String, S.mutableKey(JobSchema)),
  'child-jobs': S.optional(
    S.Record(S.String, S.mutableKey(JobSchema)).check(
      S.makeFilter((value) => Object.keys(value).every(S.is(S.String.check(S.isMinLength(1)))) || 'Invalid record key'),
    ),
  ),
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

export const WorkflowSchema = WorkflowDefinitionSchema.check(
  S.makeFilter((workflow) => {
    const issues: S.FilterIssue[] = [];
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
        issues.push({
          issue: 'A job that declares identity.roles runs as its resolved member; remove this profile.',
          path: issuePath,
        });
      }
    }
    if (roleJobs.length > 0) {
      const shared = { runConfig: workflow.runConfig, runners: workflow.runners, commands: workflow.commands };
      for (const issuePath of profilePaths(shared, [])) {
        issues.push({
          issue: 'A profile cannot apply across a workflow whose jobs declare identity.roles.',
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
                issues.push({
                  issue: `Step artifact must reference a declared run-directory file: ${artifact}`,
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
          issues.push({
            issue: `Unknown producing job: ${producer}`,
            path: ['run-directory', 'entries', entryIndex, 'produced-by', producerIndex],
          });
        }
      }
    }
    return issues;
  }),
);

// ─── Runtime schemas ────────────────────────────────────────────────────────

export const WorkflowStageSchema = S.Literals(['running', 'completed', 'error']);
/** Run-directory control files a person may rewrite or remove through a repair; run.json is replaced only as a validated record. */
export const WorkflowRepairableFileSchema = S.Literals([
  'fix.md',
  'proceed.md',
  'stop-request.json',
  'pause-request.json',
  'finalizing.json',
  'recovery-claim.json',
  'recovery-adoption.json',
]);

export const WorkflowOutcomeSchema = S.Literals(['success', 'skipped', 'failed', 'interrupted']);

/**
 * One line of the run progress log.
 *
 * Append-only NDJSON in the run directory, because a run is a detached process
 * and anything held in its memory is invisible to every other process and lost
 * on crash. A reader can tail this to know which job and step a run is on,
 * which the run record cannot express: it carries only a stage.
 */
export const WorkflowExecutionStateSchema = S.Literals([
  'running',
  'pause_requested',
  'paused',
  'resume_requested',
]).annotate({ description: 'Live execution state within a running workflow.' });

export const WorkflowResumeModeSchema = S.Literals(['replay-current', 'continue-next']).annotate({
  description: 'How a paused workflow resumes at its execution cursor.',
});

export const WorkflowExecutionCursorSchema = workflowStruct({
  attempt: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0))),
  executionGeneration: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)),
  revision: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))),
  job: S.optional(S.String),
  matrixIndex: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))),
  phase: S.String,
  requestId: S.optional(S.String.check(S.isUUID())),
  resumeMode: WorkflowResumeModeSchema,
  stepIndex: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))),
  stepName: S.optional(S.String),
});

/** A host-owned handle a reader can follow, such as an agent session or a terminal pane. */
export const StepExecutionRefSchema = workflowStruct({
  kind: S.String.check(S.isMinLength(1)).annotate({
    description: 'Host-defined handle kind, such as session or pane.',
  }),
  id: S.String.check(S.isMinLength(1)),
  label: S.optional(S.String),
});

export const WorkflowProgressEventSchema = workflowStruct({
  at: S.String.annotate({ description: 'ISO timestamp the event was recorded.' }),
  index: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Zero-based position within its parent sequence.',
  }),
  job: S.String.annotate({ description: 'Job the event belongs to.' }),
  /** Present on failures and skips, so a reader can show why without opening the log. */
  reason: S.optional(S.String),
  status: S.Literals(['running', 'completed', 'failed', 'pause_requested', 'paused', 'resumed', 'skipped']).annotate({
    description: 'State the subject moved into.',
  }),
  step: S.optional(S.String).annotate({ description: 'Step name, absent for job-level events.' }),
  group: S.optional(S.String).annotate({
    description: 'Parallel group a step runs in, beside the other steps of that group.',
  }),
  ref: S.optional(StepExecutionRefSchema).annotate({
    description: 'Where a host executor runs the step, once it started.',
  }),
  total: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Length of the parent sequence, when known.',
  }),
  type: S.Literals(['job', 'step']),
});

export const WorkflowRepairStatusSchema = S.Literals(['pending', 'active', 'resolved', 'superseded', 'rejected']);

export const WorkflowRepairJobStatusSchema = S.Literals([
  'pending',
  'running',
  'completed',
  'failed',
  'interrupted',
  'skipped',
]);

export const WorkflowRepairJobAttemptSchema = workflowStruct({
  attempt: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)),
  finishedAt: S.optional(S.String),
  startedAt: S.String,
  status: S.Literals(['running', 'completed', 'failed', 'interrupted']),
  workflowRunId: S.optional(S.String),
});

export const WorkflowRepairJobSchema = workflowStruct({
  attempts: S.mutable(S.Array(WorkflowRepairJobAttemptSchema)),
  jobName: S.String,
  status: WorkflowRepairJobStatusSchema,
});

export const WorkflowRepairRoutingFallbackSchema = workflowStruct({
  reason: S.Literals(['missing', 'unknown']),
  requestedTarget: S.optional(S.String),
  resolvedTarget: S.String,
});

export const WorkflowRepairRecordSchema = workflowStruct({
  createdAt: S.String,
  fixCycle: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)),
  issueFile: S.String,
  jobs: S.mutable(S.Array(WorkflowRepairJobSchema)),
  rejectedAt: S.optional(S.String),
  repairId: S.String.check(S.isPattern(/^\d+$/)),
  resolvedAt: S.optional(S.String),
  restartFrom: S.String,
  routingFallback: S.optional(WorkflowRepairRoutingFallbackSchema),
  schemaVersion: S.Literal(1),
  scopeJobs: S.mutable(S.Array(S.String)),
  status: WorkflowRepairStatusSchema,
  supersededAt: S.optional(S.String),
  supersededBy: S.optional(S.String),
  updatedAt: S.String,
  verificationJob: S.String,
});

const CmuxWorkflowLauncherMetadataSchema = workflowStruct({
  originSurfaceId: S.optional(S.String),
  originWorkspaceId: S.optional(S.String),
  surfaceId: S.optional(S.String),
  type: S.Literal('cmux'),
  workspaceId: S.String,
});

const TmuxWorkflowLauncherMetadataSchema = workflowStruct({
  originPaneId: S.optional(S.String),
  originSessionId: S.optional(S.String),
  originSurfaceId: S.optional(S.String),
  originWorkspaceId: S.optional(S.String),
  paneId: S.optional(S.String),
  sessionId: S.optional(S.String),
  sessionName: S.String,
  type: S.Literal('tmux'),
  windowId: S.optional(S.String),
});

/**
 * Compatibility metadata for the RMUX-backed launcher. The `native` literal is
 * retained for existing run records and cockpit clients; the detached host pid
 * and terminal socket remain the public identity.
 */
const NativeWorkflowLauncherMetadataSchema = workflowStruct({
  pid: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0))),
  type: S.Literal('native'),
});

export const WorkflowLauncherMetadataSchema = S.Union([
  CmuxWorkflowLauncherMetadataSchema,
  TmuxWorkflowLauncherMetadataSchema,
  NativeWorkflowLauncherMetadataSchema,
]);

export const WorkflowAllocationSchema = S.declareConstructor<ReturnType<typeof parsePoWorkflowAllocation>, unknown>()(
  [],
  () => (value) =>
    Effect.try({
      try: () => parsePoWorkflowAllocation(value),
      catch: () => new SchemaIssue.InvalidValue({ message: 'Invalid explicit workflow allocation snapshot.' }),
    }),
);

/** Only trusted in-process launchers set this metadata, never workflow environment. */
export const WorkflowAdmissionMetadataSchema = workflowStruct({
  allocation: S.optional(WorkflowAllocationSchema),
  attemptId: S.String.check(S.isMinLength(1)),
  admissionId: S.String.check(S.isUUID()),
  ownerSessionId: S.String.check(S.isMinLength(1)),
  launcherSessionId: S.String.check(S.isMinLength(1)),
  reason: S.Literals(['launch', 'recover', 'startup', 'resume']),
  previousRun: S.optional(
    workflowStruct({ runId: S.String, ownerSessionId: S.String, runKey: S.String, registryWorkspace: S.String }),
  ),
  environment: S.optional(S.Record(S.String, S.mutableKey(S.String))),
  ready: S.optional(S.Boolean),
  binding: S.optional(
    workflowStruct({
      association: workflowStruct({
        coordinator: S.String.check(S.isMinLength(1)),
        key: S.String.check(S.isMinLength(1)),
      }),
      epoch: workflowStruct({ admissionId: S.String.check(S.isUUID()), operationId: S.String.check(S.isUUID()) }),
    }),
  ),
  /**
   * What the bound coordinator is owed for this terminal generation. Undelivered settlements are
   * retried until the coordinator acknowledges them, so a held lock is never orphaned.
   */
  settlement: S.optional(
    workflowStruct({
      outcome: S.Literals(['success', 'skipped', 'failed', 'interrupted', 'abandoned']),
      delivered: S.Boolean,
      at: S.String,
    }),
  ),
});
export type WorkflowAdmissionMetadata = typeof WorkflowAdmissionMetadataSchema.Type;
export const WorkflowAdmissionIntentSchema = workflowStruct({
  metadata: WorkflowAdmissionMetadataSchema,
  requestHash: S.String,
  rejected: S.optional(S.mutable(S.Array(S.String))),
});
export type WorkflowAdmissionIntent = typeof WorkflowAdmissionIntentSchema.Type;
/** The member one role-bound job execution was admitted as; names and digests only, never secrets. */
export const JobIdentityBindingSchema = workflowStruct({
  team: S.String.check(S.isMinLength(1)),
  teamRevision: S.String.check(S.isMinLength(1)),
  product: S.optional(S.String.check(S.isMinLength(1))),
  roles: S.mutable(S.Array(S.String.check(S.isMinLength(1)))).check(S.isMinLength(1)),
  ref: S.String.check(S.isMinLength(1)),
  profile: S.String.check(S.isMinLength(1)),
  contentDigest: S.String.check(S.isMinLength(1)),
  policyDigest: S.String.check(S.isMinLength(1)),
});
/** A run directory entry an agent step is held to, as it stood when the step began. */
export const StepArtifactSnapshotSchema = workflowStruct({
  fingerprint: S.optional(S.String),
  path: S.String,
  kind: S.optional(S.Literals(['file', 'directory'])),
  description: S.optional(S.String),
  job: S.optional(S.String),
  mtimeMs: S.optional(S.Finite),
});
/**
 * One agent step parked on the person's approval. `slot` names the step within its job attempt
 * (`<sequence>/<index>` plus `/<member>` inside a parallel group); `attemptId` is its parked store attempt.
 */
export const WorkflowStepWaitSchema = workflowStruct({
  slot: S.String.check(S.isMinLength(1)),
  stepName: S.String,
  sessionId: S.String.check(S.isMinLength(1)),
  approvalIds: S.mutable(S.Array(S.String)),
  timeoutAttempt: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
  attemptId: S.optional(S.String),
  artifactSnapshot: S.optional(S.mutable(S.Array(StepArtifactSnapshotSchema))),
});
export type WorkflowStepWait = typeof WorkflowStepWaitSchema.Type;
/**
 * Where a parked run waits: the job attempt whose step verdicts (`steps.ndjson`, keyed by `epoch`) replay on
 * resume, and the steps that resume in their own sessions. `blocked` says why the last resume was refused.
 */
export const WorkflowRunWaitSchema = workflowStruct({
  epoch: S.String.check(S.isMinLength(1)),
  parkedRunId: S.String,
  revision: S.optional(S.String),
  blocked: S.optional(S.String),
  job: S.String.check(S.isMinLength(1)),
  jobAttempt: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)),
  matrixIndex: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
  entries: S.mutable(S.Array(WorkflowStepWaitSchema)).check(S.isMinLength(1)),
});
export type WorkflowRunWait = typeof WorkflowRunWaitSchema.Type;
export const WorkflowRunRecordSchema = workflowStruct({
  selectionWarnings: S.optional(
    S.mutable(
      S.Array(
        workflowStruct({
          code: S.Literals(['WORKFLOW_CHOICE_FALLBACK', 'WORKFLOW_INACTIVE_CONFIG', 'WORKFLOW_IMPLICIT_PRESET']),
          resolution: S.Literals(['default', 'inherited', 'implicit-preset', 'ignored-inactive']),
          location: S.optional(S.String),
          effective: S.optional(S.String),
        }),
      ),
    ),
  ),
  activeRepairId: S.optional(S.String.check(S.isPattern(/^\d+$/))),
  admission: S.optional(WorkflowAdmissionMetadataSchema),
  allocation: S.optional(WorkflowAllocationSchema),
  archivedProgress: S.optional(S.mutable(S.Array(WorkflowProgressEventSchema))),
  configuration: S.optional(
    workflowStruct({
      requireCodeMode: S.optional(S.Boolean),
      revision: S.String,
      workflow: S.Record(S.String, S.mutableKey(S.Unknown)),
    }),
  ),
  /** Read-only legacy metadata. New runs only write runner. */
  cliAgent: S.optional(S.String),
  continueOnError: S.optional(S.Boolean),
  displayName: S.String,
  dryRun: S.Boolean,
  env: S.optional(S.Record(S.String, S.mutableKey(S.String))),
  executionCursor: S.optional(WorkflowExecutionCursorSchema),
  executionState: S.optional(WorkflowExecutionStateSchema),
  errorMessage: S.optional(S.String),
  exitCode: S.optional(S.Finite),
  failedJob: S.optional(S.String),
  finishedAt: S.optional(S.String),
  fixLoopCycle: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0))),
  inputs: S.optional(S.Record(S.String, S.mutableKey(S.String))),
  job: S.optional(S.String),
  launcher: S.optional(WorkflowLauncherMetadataSchema),
  outcome: S.optional(WorkflowOutcomeSchema),
  hostOwner: S.optional(
    workflowStruct({
      token: S.String.check(S.isMinLength(1)),
      generation: S.Finite.check(S.isInt()).check(S.isGreaterThan(0)),
    }),
  ),
  pid: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0))),
  prompt: S.optional(S.String),
  /** Forward jumps a repair took through proceed.md, in order; rendered into the read-only context export. */
  proceeds: S.optional(
    S.mutable(
      S.Array(
        workflowStruct({ repairId: S.String, from: S.String, to: S.String, skipped: S.mutable(S.Array(S.String)) }),
      ),
    ),
  ),
  runner: S.optional(S.String),
  command: S.optional(S.String).annotate({
    description: 'Command the launch selected for templated interactiveRun steps.',
  }),
  choice: S.optional(S.String).annotate({ description: 'Choice the launch selected for steps that do not pin one.' }),
  profile: S.optional(S.String).annotate({
    description: 'Po profile name the launch selected as the default runConfig.profile; never its secrets.',
  }),
  team: S.optional(S.String.check(S.isMinLength(1))).annotate({
    description: 'Team pinned at launch; role-bound jobs resolve only within it.',
  }),
  identities: S.optional(S.Record(S.String, S.mutableKey(JobIdentityBindingSchema))).annotate({
    description: 'Admitted member of each role-bound job execution, keyed job#matrixIndex.',
  }),
  runId: S.optional(S.String.check(S.isUUID())),
  resume: S.optional(workflowStruct({ reason: S.Literals(['released', 'host_shutdown']), at: S.String })),
  /** Written only by the registry when a recovery claim promotes the prior generation; never caller input. */
  recoveredFrom: S.optional(
    workflowStruct({ runId: S.String, ownerSessionId: S.String, runKey: S.String, registryWorkspace: S.String }),
  ),
  /**
   * Recoveries an agent or the person chose for this run key, carried across its generations. A restart or an
   * approval wake resumes the same attempt and is not counted.
   */
  recoveries: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThan(0))),
  /** Set on an interrupted run parked on the person's approval; its decision resumes the waiting steps. */
  wait: S.optional(WorkflowRunWaitSchema),
  runKey: S.String,
  secretFile: S.optional(S.String),
  stale: S.optional(S.Boolean),
  staleReason: S.optional(S.String),
  stopping: S.optional(S.Boolean),
  stoppedByUser: S.optional(S.Boolean),
  stage: WorkflowStageSchema,
  startedAt: S.String,
  /**
   * Read-only legacy metadata: the Unix socket a run hosted by the retired CLI answered screen, key and resize
   * requests on. New runs never write it.
   */
  terminalSocket: S.optional(S.String),
  failureReason: S.optional(S.String),
  /** Read-only legacy metadata from engine-owned worktrees, kept for display. Recovery refuses such runs. */
  worktreeBranch: S.optional(S.String),
  worktreePath: S.optional(S.String),
  workflowPath: S.String,
  workflowId: S.optional(S.String),
  workflowName: S.optional(S.String),
  workflowDescription: S.optional(S.String.check(S.isMaxLength(512))),
  runDirectory: S.optional(RunDirectorySchema),
  workspace: S.String,
  effectiveStage: S.optional(WorkflowStageSchema),
  effectiveOutcome: S.optional(WorkflowOutcomeSchema),
  /** Nonsecret session environment fence captured at run admission. */
  environmentBinding: S.optional(
    workflowStruct({
      environmentId: S.String.check(S.isMinLength(1)),
      generation: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
    }),
  ),
});

/** Nonsecret session environment fence persisted on durable workflow run records. */
export const WorkflowEnvironmentBindingSchema = workflowStruct({
  environmentId: S.String.check(S.isMinLength(1)),
  generation: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
});

/** A fix or fail outcome a step reached, in the shape the job routes. */
export const StepDecisionSchema = S.Union([
  workflowStruct({ decision: S.Literal('complete'), summary: S.optional(S.String) }),
  workflowStruct({
    decision: S.Literal('fix'),
    restartFrom: S.String.check(S.isMinLength(1)),
    reason: S.String.check(S.isMinLength(1)),
  }),
  workflowStruct({ decision: S.Literal('fail'), reason: S.String.check(S.isMinLength(1)) }),
]);

/** One admitted generation. State lives in the workflow store; `runDir` is only its content root. */
export const WorkflowRunHandleSchema = workflowStruct({
  changelogPath: S.String,
  contextPath: S.String,
  displayName: S.String,
  runDir: S.String,
  runId: S.String.check(S.isUUID()),
  runKey: S.String,
  workspace: S.String,
});

// ─── Inferred types ─────────────────────────────────────────────────────────

export type WorkflowExecutionCursor = typeof WorkflowExecutionCursorSchema.Type;
export type WorkflowExecutionState = typeof WorkflowExecutionStateSchema.Type;
export type WorkflowInput = typeof WorkflowInputSchema.Type;
export type ChildJobInput = typeof ChildJobInputSchema.Type;
export type AcceptanceCriterion = typeof AcceptanceCriterionSchema.Type;
export type JobCompletion = typeof JobCompletionSchema.Type;
export type MatrixEntry = typeof MatrixEntrySchema.Type;
export type StepCommandMap = typeof StepCommandMapSchema.Type;
export type StepCommand = typeof StepCommandSchema.Type;
export type CommandTemplate = typeof CommandTemplateSchema.Type;
export type Choice = typeof ChoiceSchema.Type;
export type CommandRef = typeof CommandRefSchema.Type;
export type StepDecision = typeof StepDecisionSchema.Type;
export type Strategy = typeof StrategySchema.Type;
export type Step = typeof StepSchema.Type;
export type RunConfig = typeof RunConfigSchema.Type;
export type CustomRun = typeof CustomRunSchema.Type;
export type CustomRunEntry = typeof CustomRunEntrySchema.Type;
export type Runner = typeof RunnerSchema.Type;
export type StepExecutionRef = typeof StepExecutionRefSchema.Type;
export type ServiceDef = typeof ServiceDefSchema.Type;
export type PreBlock = typeof PreBlockSchema.Type;
export type JobHookBlock = typeof JobHookBlockSchema.Type;
export type Job = typeof JobSchema.Type;
export type RepairTriage = typeof RepairTriageSchema.Type;
export type AgentDecisionTrigger = typeof AgentDecisionTriggerSchema.Type;
export type WorkflowKeybindings = typeof WorkflowKeybindingsSchema.Type;
export type RunDirectoryEntry = typeof RunDirectoryEntrySchema.Type;
export type RunDirectory = typeof RunDirectorySchema.Type;
export type Workflow = typeof WorkflowSchema.Type;
export type WorkflowStage = typeof WorkflowStageSchema.Type;
export type WorkflowRepairableFile = typeof WorkflowRepairableFileSchema.Type;
export type WorkflowOutcome = typeof WorkflowOutcomeSchema.Type;
export type WorkflowRepairStatus = typeof WorkflowRepairStatusSchema.Type;
export type WorkflowResumeMode = typeof WorkflowResumeModeSchema.Type;
export type WorkflowRepairJobStatus = typeof WorkflowRepairJobStatusSchema.Type;
export type WorkflowRepairJobAttempt = typeof WorkflowRepairJobAttemptSchema.Type;
export type WorkflowRepairJob = typeof WorkflowRepairJobSchema.Type;
export type WorkflowRepairRoutingFallback = typeof WorkflowRepairRoutingFallbackSchema.Type;
export type WorkflowProgressEvent = typeof WorkflowProgressEventSchema.Type;
export type WorkflowRepairRecord = typeof WorkflowRepairRecordSchema.Type;
export type WorkflowLauncherMetadata = typeof WorkflowLauncherMetadataSchema.Type;
export type WorkflowLauncherType = WorkflowLauncherMetadata['type'];
export type WorkflowRunRecord = typeof WorkflowRunRecordSchema.Type;
export type WorkflowEnvironmentBinding = typeof WorkflowEnvironmentBindingSchema.Type;
export type WorkflowRunHandle = typeof WorkflowRunHandleSchema.Type;
