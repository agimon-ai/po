import { pathExists } from '@agimon-ai/po-core/platform';

import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import type { Job, Step, Workflow } from '../../schemas/workflowEngine';
import { WORKFLOW_DECISION_INSTRUCTIONS_ENV, WORKFLOW_RESTART_TARGETS_ENV } from '../StepDecisionService';
import { parsePoRunConfig } from '../stepExecutor';
import { StepRunnerService } from '../StepRunnerService';
import { compatibleCommands } from '../WorkflowCatalogService';
import type { InterpolationContext } from '../workflowEngine/type';
import { dirname, resolve } from '../workflowHost/path';
import { WorkflowParserService } from '../WorkflowParserService';
import { applyWorkflowInputDefaults, collectReachableExecution, resolveWorkflowChoice } from '../workflowSelection';
import type { WorkflowDeferredBinding, WorkflowDiagnostic, WorkflowDoctorOptions } from './types';

const DEFERRED = '__po_validation_runtime_value__';
const MAX_MATRIX_PREVIEW = 256;
const RUN_ENV = [
  'WORKFLOW_RUN_DIR',
  'WORKFLOW_RUN_ID',
  'WORKFLOW_RUN_KEY',
  'WORKFLOW_ID',
  'WORKFLOW_NAME',
  'WORKFLOW_WORKSPACE',
  'WORKFLOW_PHASE',
];
const JOB_ENV = [
  'WORKFLOW_JOB_ID',
  'WORKFLOW_JOB_NAME',
  'WORKFLOW_DECISION_INSTRUCTIONS',
  'WORKFLOW_RESTART_TARGETS',
  'JOB_SYSTEM_PROMPT',
];
const STEP_ENV = ['WORKFLOW_STEP_NAME', 'WORKFLOW_STEP_DISPLAY', 'PROJECT_PATH', 'WORKFLOW_RUN_CONFIG'];
const SHELL_REFERENCE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:[:?+-][^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/gu;

/** A read-only preview. The real parser and step command resolver own interpolation and precedence. */
export async function diagnoseWorkflowBindings(workflow: Workflow, options: WorkflowDoctorOptions) {
  const input = options.bindings!;
  const diagnostics: WorkflowDiagnostic[] = [];
  const deferred: WorkflowDeferredBinding[] = [];
  let location = 'workflow';
  const problem = (code: string, message: string, level: 'error' | 'warning' = 'error') =>
    diagnostics.push({ code, level, location, message });
  const later = (reference: string, reason: string) => deferred.push({ location, reference, reason });
  const inspect = (reference: string, value: string | undefined) => {
    if (reference === 'github.sha' || reference.includes('hashFiles')) {
      later(
        'engine.builtin',
        'Git revision/hash compatibility values require execution-context verification; preview placeholders are not measured evidence.',
      );
    } else if (!/^[A-Za-z]+\.[A-Za-z_][A-Za-z0-9_-]*$/u.test(reference)) {
      problem(
        'unsupported-expression',
        'Use a supported namespace.key interpolation, not operators, nested paths, or arbitrary expressions.',
      );
    } else if (value !== undefined && typeof value !== 'string') {
      problem(
        'invalid-binding-type',
        'Interpolation must resolve to a string value, not an inherited property or another data type.',
      );
    } else if (value?.includes(DEFERRED)) {
      later(reference, 'Provided at execution or child invocation; its actual value is not verified by this preview.');
    } else if (value === undefined) {
      if (reference.startsWith('secrets.'))
        later(
          reference,
          'Secret availability requires execution-time admission. Values are never loaded or returned by validation.',
        );
      else
        problem(
          'missing-binding',
          `Supply ${reference}, declare a default, or remove the reference. It currently resolves to empty or remains unresolved.`,
        );
    }
  };
  const parser = new WorkflowParserService(options.runtime, inspect);
  const runner = input.runner ?? workflow.runner;
  workflow = collectReachableExecution(parser.selectRunner(workflow, runner), { job: input.job });
  if (input.command && !compatibleCommands(workflow)?.includes(input.command)) {
    problem(
      'invalid-command',
      "Select a command offered by every templated step, or omit command to use each step's default.",
    );
  }
  const { choiceName, warnings } = resolveWorkflowChoice({ launchChoice: input.choice, choices: workflow.choices });
  for (const warning of warnings) problem(warning.code, 'Using the default or inherited choice settings.', 'warning');
  if (input.job && !Object.hasOwn(workflow.jobs, input.job)) problem('unknown-job', 'Select a declared root job.');
  const definitions = workflow.on?.workflow_dispatch?.inputs ?? {};
  const inputs = new Map(Object.entries(applyWorkflowInputDefaults(definitions, input.inputs ?? {})));
  for (const [key, definition] of Object.entries(definitions)) {
    const value = inputs.get(key);
    if (definition.required && value === undefined)
      problem('missing-input', `Provide required input ${key} or a default.`);
    if (value !== undefined && definition.options && !definition.options.includes(value))
      problem('invalid-input-option', `Choose a declared option for input ${key}.`);
    if (value !== undefined && definition.type === 'boolean' && !['true', 'false'].includes(value))
      problem('invalid-input-type', `Input ${key} must be true or false.`);
    if (value !== undefined && definition.type === 'number' && (!value.trim() || !Number.isFinite(Number(value))))
      problem('invalid-input-type', `Input ${key} must be a finite number.`);
  }
  const env: Record<string, string> = { ...workflow.env, ...input.env };
  for (const [key, value] of Object.entries(env)) {
    if (value.includes('${{'))
      problem(
        'unexpanded-workflow-env',
        `Workflow env ${key} is literal at launch. Move interpolation to job/step env or supply the resolved launch value.`,
      );
  }
  for (const name of RUN_ENV) env[name] = DEFERRED;
  if (runner) env.WORKFLOW_RUNNER = env.WORKFLOW_CLI_AGENT = runner;
  if (input.command) env.WORKFLOW_COMMAND = input.command;
  if (choiceName) env.WORKFLOW_CHOICE = choiceName;
  if (input.prompt !== undefined)
    later('trigger.prompt', 'Trigger admission and its prompt-dependent result require execution.');
  const steps = new StepRunnerService(options.runtime, parser, { info() {}, warn() {}, error() {} }, undefined, false, {
    custom: async () => {
      throw new WorkflowConfigurationError({ message: 'Validation must never execute a step.' });
    },
  });
  steps.useCommandTemplates({
    commands: workflow.commands,
    choices: workflow.choices,
    command: input.command,
    choice: choiceName,
    profile: input.profile,
  });

  const walk = (list: readonly Step[] | undefined, context: InterpolationContext, prefix: string) => {
    for (const [index, step] of (list ?? []).entries()) {
      options.signal?.throwIfAborted();
      location = `${prefix} › ${step.name ?? `step ${index + 1}`}`;
      if (step.parallel) {
        walk(step.parallel, context, location);
        continue;
      }
      const stepContext = { ...context, runConfig: step.runConfig };
      parser.interpolate(step['working-directory'] ?? '', stepContext);
      const stepEnv: Record<string, string> = { ...context.env };
      // Execution interpolates every step env value against job env, not sibling step overrides.
      for (const [key, value] of Object.entries(step.env ?? {})) stepEnv[key] = parser.interpolate(value, stepContext);
      for (const key of [...RUN_ENV, 'WORKFLOW_JOB_ID', 'WORKFLOW_JOB_NAME']) {
        if (context.env[key] !== undefined) stepEnv[key] = context.env[key];
        else delete stepEnv[key];
      }
      for (const key of STEP_ENV) stepEnv[key] = DEFERRED;
      // A step's process never sees these: the step runner hands them to its outcome policy only.
      delete stepEnv[WORKFLOW_DECISION_INSTRUCTIONS_ENV];
      delete stepEnv[WORKFLOW_RESTART_TARGETS_ENV];
      if (step.if)
        later('step.if', 'Conditions can depend on earlier commands. Validation does not execute shell conditions.');
      for (const secret of step.secrets ?? [])
        later(`secrets.${secret}`, 'Profile-secret availability is checked only at execution.');
      const resolved = steps.previewStepCommand(step, context, runner);
      if (resolved?.templateError) {
        const missing = /undefined variable: ([A-Za-z_][A-Za-z0-9_.]*)/u.exec(resolved.templateError)?.[1];
        problem(
          'command-bindings',
          missing
            ? `Supply command-template value ${missing} in effective runConfig or the selected choice.`
            : 'The selected command/choice could not render. Check the offered command, declared choice, required Liquid values and template filters.',
        );
      }
      if (resolved?.missingRunner)
        problem('missing-runner', 'The selected runner is not offered by this step. Choose a compatible runner.');
      if (!resolved && !step.uses)
        problem('unresolved-step', 'No command or managed customRun resolves for the selected runner.');
      if (resolved?.custom || resolved?.template?.inProcess) {
        const config = {
          ...(resolved.runConfig ?? step.runConfig),
          ...(input.profile && !(resolved.runConfig ?? step.runConfig)?.profile ? { profile: input.profile } : {}),
        };
        try {
          const parsed = parsePoRunConfig(config, resolved.template);
          if (parsed.preset === undefined && options.runtime.workflowHost.implicitStepPreset === undefined)
            problem('missing-preset', 'Set an effective runConfig.preset for this managed agent step.');
        } catch (error) {
          problem(
            'invalid-run-config',
            error instanceof Error
              ? error.message
              : 'Effective runConfig is invalid. Check scalar names and supported string/list shapes.',
          );
        }
        if (Object.values(config).some((value) => JSON.stringify(value).includes('${{')))
          problem(
            'unexpanded-run-config',
            'runConfig values are not interpolated by execution. Supply concrete settings or select a declared choice.',
          );
        later(
          'host.selection',
          'Preset/profile/model/domain availability and provider authentication require host admission, not just YAML validation.',
        );
        const prompt = resolved.custom?.prompt ?? resolved.template?.prompt;
        if (!prompt?.trim()) problem('empty-prompt', 'Provide a nonempty prompt after injection.');
      }
      if (step.uses) later('step.uses', 'Action behavior is not executed or verified by this preview.');
      const rawCommand =
        typeof step.run === 'string'
          ? step.run
          : typeof step.interactiveRun === 'string'
            ? step.interactiveRun
            : undefined;
      if (rawCommand) {
        for (const match of rawCommand.matchAll(SHELL_REFERENCE)) {
          const name = match[1] ?? match[2];
          const value = stepEnv[name] || options.runtime.baseEnvironment[name];
          if (value?.includes(DEFERRED))
            later(`env.${name}`, 'Host injection exists only at execution; its actual value is unverified.');
          else if (value === undefined && /^(WORKFLOW_|WORKTREE_|JOB_SYSTEM_PROMPT$)/u.test(name))
            problem(
              'unknown-host-injection',
              `The command text mentions ${name}, but no known host injection or declared env supplies it. Check its spelling, shell-local assignment, quoting or fallback.`,
              'warning',
            );
        }
      }
      later(
        'shell.execution',
        'Shell expansion, command availability, filesystem effects and produced artifacts require execution. No shell syntax or external-effect success is certified.',
      );
    }
  };
  const base: InterpolationContext = { inputs, env, matrix: {}, secrets: new Map() };
  walk(workflow.pre?.steps, base, 'pre');
  walk(workflow.post?.steps, base, 'post');
  walk(workflow.on?.agent_decision?.steps, base, 'agent_decision');
  for (const [catalog, jobs] of [
    ['jobs', workflow.jobs],
    ['child-jobs', workflow['child-jobs'] ?? {}],
    ['repair', workflow.repair ? { triage: workflow.repair } : {}],
  ] as const) {
    for (const [name, job] of Object.entries(jobs)) {
      location = `${catalog}.${name}`;
      const matrix = job.strategy?.matrix;
      const count =
        matrix?.include?.length ||
        Object.values(matrix ?? {}).reduce<number>(
          (total, value) => total * (Array.isArray(value) ? value.length : 1),
          1,
        );
      if (count > MAX_MATRIX_PREVIEW) {
        later('matrix', 'Matrix exceeds the bounded validation preview. Validate smaller batches before execution.');
        continue;
      }
      const jobInputs =
        catalog === 'child-jobs'
          ? new Map(
              Object.entries(job.inputs ?? {}).map(([key, definition]) => [
                key,
                definition.default === undefined ? DEFERRED : String(definition.default),
              ]),
            )
          : inputs;
      const matrices = parser.expandMatrix(job as Job);
      for (const [matrixIndex, matrix] of matrices.entries()) {
        location = `${catalog}.${name}${matrices.length > 1 ? ` [matrix ${matrixIndex + 1}]` : ''}`;
        options.signal?.throwIfAborted();
        const jobEnv = { ...env };
        for (const key of JOB_ENV.filter((key) => key.startsWith('WORKFLOW_JOB_'))) jobEnv[key] = DEFERRED;
        const context: InterpolationContext = { ...base, inputs: jobInputs, env: jobEnv, matrix };
        for (const [key, value] of Object.entries(job.env ?? {})) jobEnv[key] = parser.interpolate(value, context);
        // Identity cannot be overridden by YAML; the engine restores these after job env.
        for (const key of [...RUN_ENV, ...JOB_ENV.filter((key) => key.startsWith('WORKFLOW_JOB_'))])
          jobEnv[key] = DEFERRED;
        for (const key of JOB_ENV.filter((key) => key !== 'JOB_SYSTEM_PROMPT')) jobEnv[key] = DEFERRED;
        parser.interpolate(workflow['system-prompt'] ?? '', context);
        parser.interpolate(job['system-prompt'] ?? '', context);
        jobEnv.JOB_SYSTEM_PROMPT = DEFERRED;
        const contextSource = job.context ?? jobEnv.CONTEXT_FILE;
        if (contextSource) {
          const contextPath = parser.interpolate(contextSource, context);
          if (
            !contextPath.includes(DEFERRED) &&
            !(await pathExists(
              options.runtime.fs,
              resolve(dirname(input.workflowPath), contextPath),
              options.runtime.ioContext,
            ))
          ) {
            problem(
              'context-file-unavailable',
              'Context file is not present now. Correct its path or ensure an earlier step creates it before this job.',
              'warning',
            );
          }
          jobEnv.WORKFLOW_CONTEXT = jobEnv.WORKFLOW_CONTEXT_FILE = DEFERRED;
        }
        const prefix = location;
        walk(job.preJob?.steps, context, `${prefix}.preJob`);
        walk(job.steps, context, prefix);
        walk(job.postJob?.steps, context, `${prefix}.postJob`);
      }
    }
  }
  return {
    diagnostics: [...new Map(diagnostics.map((entry) => [JSON.stringify(entry), entry])).values()],
    deferred: [...new Map(deferred.map((entry) => [JSON.stringify(entry), entry])).values()],
  };
}
