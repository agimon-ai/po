import { Schema as S } from 'effect';

import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowReferenceError } from '../../dataTypes/WorkflowReferenceError';
import {
  ChoiceSettingsSchema,
  WorkflowDefinitionSchema,
  WorkflowInstructionsPathSchema,
  WorkflowSchema,
  WorkflowToolsPathSchema,
} from '../../schemas/workflowEngine';
import type {
  Choice,
  CommandTemplate,
  Job,
  RunConfig,
  RunDirectory,
  Step,
  Workflow,
} from '../../schemas/workflowEngine';
import { parseYaml } from '../parseYaml';
import { workflowCommandTemplateVariables } from '../workflowCommandTemplate';
import { dirname, isAbsolute, resolve } from '../workflowHost/path';
import { resolveWorkflowChoice, summarizeSelectionWarnings, type WorkflowSelectionWarning } from '../workflowSelection';
import type { DefinitionCall } from './type';
const CUSTOM_RUN_KEY = 'customRun';
const RUN_CONFIG_KEY = 'runConfig';
const PROMPT_VARIABLE = 'prompt';

const CHOICE_SETTING_KEYS: readonly string[] = Object.keys(ChoiceSettingsSchema.schema.fields);
/** A prompt printed raw would be split and expanded by the shell, so templates must quote it. */
const UNQUOTED_PROMPT_PATTERN = /\{\{-?\s*(prompt|systemPrompt)\s*-?\}\}/;
const LEGACY_INTERPOLATION_MARKER = '${{';
const REMOVED_WORKTREE_KEY = 'worktree';
const REMOVED_WORKTREE_MESSAGE =
  '`worktree:` was removed. Declare `isolation: checkout` and start the run with an isolating launcher such as ' +
  'po-git `worktrees.startWorkflow`; move hook steps into jobs.';

/** The schema strips unknown keys, so a removed block must fail before it can be silently ignored. */
function rejectRemovedKeys(definition: unknown, path: string): void {
  if (definition && typeof definition === 'object' && Object.hasOwn(definition, REMOVED_WORKTREE_KEY)) {
    throw new WorkflowConfigurationError({
      message: `${REMOVED_WORKTREE_MESSAGE} (${path})`,
      code: 'WORKFLOW_REMOVED_KEY',
      context: { path, key: REMOVED_WORKTREE_KEY },
    });
  }
}

/**
 * A declared command's template and host options, whichever form it was written
 * in. `run` is undefined for an in-process command with no shell form.
 */
export function commandTemplateOf(command: CommandTemplate): { run: string | undefined; inProcess: boolean } {
  return typeof command === 'string'
    ? { run: command, inProcess: false }
    : { run: command.run, inProcess: command.inProcess === true };
}

/** Base step/subagent settings, with an optional command-specific override. */
export function choiceSettings(choice: Choice | undefined, command?: string): RunConfig {
  if (!choice) return {};
  const settings: RunConfig = {};
  for (const key of CHOICE_SETTING_KEYS) {
    const value = choice[key];
    if (typeof value === 'string') settings[key] = value;
  }
  const override = command === undefined ? undefined : choice[command];
  if (override && typeof override !== 'string') Object.assign(settings, override);
  return settings;
}

/** Short-lived reader: only this invocation owns access to definition files. */
export class DefinitionReader {
  constructor(private readonly call: DefinitionCall) {}
  async parseWorkflowFile(workflowPath: string, warnings?: WorkflowSelectionWarning[]): Promise<Workflow> {
    this.call.signal.throwIfAborted();
    const resolved = resolve(this.call.cwd, workflowPath);
    if (!(await this.call.exists(resolved))) {
      throw new WorkflowReferenceError({
        message: `Workflow file not found: ${resolved}`,
        code: 'WORKFLOW_FILE_NOT_FOUND',
        context: { path: resolved },
      });
    }

    this.call.signal.throwIfAborted();
    const content = await this.call.readText(resolved);
    this.call.signal.throwIfAborted();
    if (content.includes('github.sha')) await this.call.onGithubSha();
    this.call.signal.throwIfAborted();
    const definition = parseYaml(content);
    rejectRemovedKeys(definition, resolved);
    const workflow = S.decodeUnknownSync(WorkflowDefinitionSchema)(definition) as Workflow;
    this.resolveToolsPaths(workflow, resolved);

    if (workflow.imports) {
      await this.resolveImports(workflow, resolved);
    }

    if (
      (!workflow.jobs || Object.keys(workflow.jobs).length === 0) &&
      !Object.keys(workflow['child-jobs'] ?? {}).length
    ) {
      throw new WorkflowConfigurationError({
        message: 'No jobs found in workflow file',
        code: 'WORKFLOW_NO_JOBS',
        context: { path: resolved },
      });
    }

    this.resolveExtends(workflow);

    const parsed = S.decodeUnknownSync(WorkflowSchema)(this.applyRunConfigDefaults(workflow)) as Workflow;
    const selectionWarnings = this.validateCommandTemplates(parsed);
    this.validateChildJobs(parsed);
    warnings?.push(...selectionWarnings);
    return parsed;
  }

  /**
   * Read and import-merge a partial workflow definition without concrete schema
   * validation or extends resolution. This is intentionally for inspection only.
   */
  async parseWorkflowTemplateFile(workflowPath: string): Promise<Record<string, unknown>> {
    this.call.signal.throwIfAborted();
    const resolved = resolve(this.call.cwd, workflowPath);
    if (!(await this.call.exists(resolved))) {
      throw new WorkflowReferenceError({
        message: `Workflow file not found: ${resolved}`,
        code: 'WORKFLOW_FILE_NOT_FOUND',
        context: { path: resolved },
      });
    }

    this.call.signal.throwIfAborted();
    const content = await this.call.readText(resolved);
    this.call.signal.throwIfAborted();
    const parsed = parseYaml(content);
    rejectRemovedKeys(parsed, resolved);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new WorkflowConfigurationError({
        message: `Workflow template must be a YAML object: ${resolved}`,
        code: 'WORKFLOW_INVALID_TEMPLATE',
        context: { path: resolved },
      });
    }

    const workflow = parsed as Workflow;
    this.resolveToolsPaths(workflow, resolved);
    workflow.jobs ??= {};
    if (workflow.imports) await this.resolveImports(workflow, resolved);
    workflow.jobs ??= {};
    return workflow as unknown as Record<string, unknown>;
  }

  /** Resolve before merging so imported jobs and defaults keep their declaring file's origin. */
  private resolveToolsPaths(workflow: Workflow, workflowPath: string): void {
    // A stored workflow is a row, not a file in a folder: there is nothing beside it to import or point at.
    const stored = this.call.isStored(workflowPath);
    if (stored && workflow.imports?.length)
      throw new WorkflowConfigurationError({
        message: `Stored workflow ${workflowPath} cannot use imports; put what it needs in the workflow itself.`,
        code: 'WORKFLOW_STORED_IMPORTS_UNSUPPORTED',
        context: { workflowPath },
      });
    for (const declaration of [
      workflow,
      ...Object.values(workflow.jobs ?? {}),
      ...Object.values(workflow['child-jobs'] ?? {}),
      workflow.repair,
    ]) {
      for (const reference of [declaration?.tools, declaration?.instructions])
        if (stored && reference !== undefined && !(typeof reference === 'string' && isAbsolute(reference)))
          throw new WorkflowConfigurationError({
            message: `Stored workflow ${workflowPath} names ${String(reference)} by a relative path; use an absolute path such as /workspace/...`,
            code: 'WORKFLOW_STORED_RELATIVE_PATH',
            context: { workflowPath, reference: String(reference) },
          });
      if (declaration?.tools !== undefined) {
        declaration.tools = resolve(
          dirname(workflowPath),
          S.decodeUnknownSync(WorkflowToolsPathSchema)(declaration.tools),
        );
      }
      if (declaration?.instructions !== undefined) {
        declaration.instructions = resolve(
          dirname(workflowPath),
          S.decodeUnknownSync(WorkflowInstructionsPathSchema)(declaration.instructions),
        );
      }
    }
  }

  /**
   * Check what the schema cannot see once imports and templates are merged:
   * that steps name declared commands, that `parallel` and
   * `restart-from` sit in jobs, and that every command template parses and
   * quotes its prompts.
   */
  validateCommandTemplates(workflow: Workflow): WorkflowSelectionWarning[] {
    const warnings: WorkflowSelectionWarning[] = [];
    const problems: string[] = [];
    const commands = workflow.commands ?? {};
    const choices = workflow.choices ?? {};
    const jobNames = new Set(Object.keys(workflow.jobs));

    for (const [name, command] of Object.entries(commands)) {
      const { run } = commandTemplateOf(command);
      // No shell form leaves no template to check; the schema made it in-process.
      if (run === undefined) continue;
      if (run.includes(LEGACY_INTERPOLATION_MARKER)) {
        problems.push(`Command "${name}" uses \${{ }}; command templates are Liquid, use {{ }} instead.`);
      }
      if (UNQUOTED_PROMPT_PATTERN.test(run)) {
        problems.push(`Command "${name}" prints a prompt unquoted; write {{ prompt | shell }}.`);
      }
      try {
        if (!workflowCommandTemplateVariables(run).includes(PROMPT_VARIABLE)) {
          problems.push(`Command "${name}" never passes {{ prompt | shell }} to the agent.`);
        }
      } catch (error) {
        problems.push(
          `Command "${name}" is not a valid Liquid template: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    for (const [name, choice] of Object.entries(choices)) {
      for (const key of Object.keys(choice)) {
        if (!CHOICE_SETTING_KEYS.includes(key) && !Object.hasOwn(commands, key)) {
          problems.push(`Choice "${name}" overrides "${key}", which is not a declared command.`);
        }
      }
    }

    const checkStep = (step: Step, where: string, inJob: boolean): void => {
      if (Array.isArray(step.interactiveRun)) {
        for (const entry of step.interactiveRun) {
          if (!Object.hasOwn(commands, entry.command)) {
            problems.push(`${where} runs command "${entry.command}", which is not declared under commands.`);
          }
          warnings.push(
            ...resolveWorkflowChoice({ entryChoice: entry.choice, choices, location: 'interactiveRun.choice' })
              .warnings,
          );
        }
      }
      warnings.push(...resolveWorkflowChoice({ stepChoice: step.choice, choices, location: 'step.choice' }).warnings);
      const restartFrom = step['restart-from'];
      if (restartFrom !== undefined) {
        if (!inJob) problems.push(`${where} sets restart-from, which only jobs support.`);
        else if (!jobNames.has(restartFrom)) {
          problems.push(`${where} restarts from "${restartFrom}", which is not a job.`);
        }
      }
      if (step.parallel) {
        if (!inJob) problems.push(`${where} is a parallel group, which only jobs support.`);
        const names = step.parallel.map((child) => child.name).filter((name) => name !== undefined);
        if (new Set(names).size !== names.length) problems.push(`${where} has parallel steps with the same name.`);
        for (const [index, child] of step.parallel.entries()) {
          checkStep(child, `${where} parallel ${child.name ?? index + 1}`, inJob);
        }
      }
    };
    const checkSteps = (steps: Step[] | undefined, where: string, inJob: boolean): void => {
      for (const [index, step] of (steps ?? []).entries()) {
        checkStep(step, `${where} step ${step.name ?? index + 1}`, inJob);
      }
    };
    const checkJob = (job: Job, where: string): void => {
      checkSteps(job.steps, where, true);
      checkSteps(job.preJob?.steps, `${where} preJob`, true);
      checkSteps(job.postJob?.steps, `${where} postJob`, true);
    };

    for (const [name, job] of Object.entries(workflow.jobs)) checkJob(job, `Job "${name}"`);
    for (const [name, job] of Object.entries(workflow['child-jobs'] ?? {})) checkJob(job, `Child job "${name}"`);
    if (workflow.repair) checkJob(workflow.repair as Job, 'Repair');
    checkSteps(workflow.pre?.steps, 'pre', false);
    checkSteps(workflow.post?.steps, 'post', false);
    checkSteps(workflow.on?.agent_decision?.steps, 'agent_decision', false);

    if (problems.length > 0) {
      throw new WorkflowConfigurationError({
        message: `Invalid workflow:\n  - ${problems.join('\n  - ')}`,
        code: 'WORKFLOW_INVALID_COMMAND_TEMPLATE',
        context: { problemCount: problems.length },
      });
    }
    return summarizeSelectionWarnings(warnings);
  }

  /** Child references are checked after imports and extends, never before their definitions arrive. */
  private validateChildJobs(workflow: Workflow): void {
    const problems: string[] = [];
    const children = workflow['child-jobs'] ?? {};
    const declaredFiles = new Set(
      (workflow['run-directory']?.entries ?? []).filter((entry) => entry.kind === 'file').map((entry) => entry.path),
    );
    const agentSteps = (steps: Step[]): Step[] =>
      steps.flatMap((step) =>
        step.parallel ? agentSteps(step.parallel) : step.customRun || step.interactiveRun ? [step] : [],
      );
    for (const [name, child] of Object.entries(children)) {
      if (Object.hasOwn(workflow.jobs, name)) problems.push(`Child job "${name}" collides with a scheduled job.`);
      if (name.startsWith('.')) problems.push(`Child job "${name}" must not be a dot-prefixed template.`);
      if (child.needs !== undefined)
        problems.push(`Child job "${name}" cannot declare needs; it runs only when invoked.`);
      if (
        child.children !== undefined ||
        child['acceptance-criteria'] !== undefined ||
        child.completion !== undefined
      ) {
        problems.push(`Child job "${name}" cannot declare lead completion or nested children.`);
      }
    }
    if (workflow.repair?.['max-failures'] !== undefined)
      problems.push('The repair job declares max-failures, which only child jobs take.');
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const child of job.children ?? []) {
        if (!Object.hasOwn(children, child)) problems.push(`Job "${name}" allows unknown child job "${child}".`);
      }
      if (job['max-failures'] !== undefined)
        problems.push(`Job "${name}" declares max-failures, which only child jobs take.`);
      const criteria = Object.entries(job['acceptance-criteria'] ?? {});
      if (criteria.length === 0 && job.completion !== undefined) {
        problems.push(`Job "${name}" declares completion without acceptance-criteria.`);
      }
      if (criteria.length > 0) {
        if (agentSteps(job.steps).length !== 1)
          problems.push(`Job "${name}" with acceptance-criteria requires exactly one agent step.`);
        if (job.steps.some((step) => step['continue-on-error'] || step.parallel)) {
          problems.push(`Job "${name}" with acceptance-criteria cannot use continue-on-error or parallel lead steps.`);
        }
      }
      for (const [key, criterion] of criteria) {
        const verifier = criterion['verified-by'];
        if (!(job.children ?? []).includes(verifier) || !Object.hasOwn(children, verifier)) {
          problems.push(`Job "${name}" criterion "${key}" verified-by "${verifier}" must name an allowed child job.`);
        } else if (agentSteps(children[verifier]!.steps).length === 0) {
          problems.push(`Job "${name}" criterion "${key}" requires an agent verifier in child job "${verifier}".`);
        }
        for (const artifact of criterion.artifacts ?? []) {
          if (!declaredFiles.has(artifact))
            problems.push(`Job "${name}" criterion "${key}" references undeclared artifact "${artifact}".`);
        }
      }
    }
    if (problems.length > 0)
      throw new WorkflowConfigurationError({
        message: `Invalid workflow:\n  - ${problems.join('\n  - ')}`,
        code: 'WORKFLOW_INVALID_CHILD_JOB',
        context: { problemCount: problems.length },
      });
  }

  /**
   * Lay the workflow's `runConfig` under the one of every agent step, a step
   * with an `interactiveRun` or `customRun`, wherever it sits. A key the step
   * sets itself wins, so a step runs on the workflow default unless it says
   * otherwise.
   */
  private applyRunConfigDefaults(workflow: Workflow): Workflow {
    const visit = (value: unknown, defaults: RunConfig = workflow.runConfig ?? {}): unknown => {
      if (Array.isArray(value)) return value.map((item) => visit(item, defaults));
      if (!value || typeof value !== 'object') return value;
      const object = value as Record<string, unknown>;
      const inherited = Array.isArray(object.steps)
        ? { ...defaults, ...(object[RUN_CONFIG_KEY] as RunConfig | undefined) }
        : defaults;
      const copy: Record<string, unknown> = Object.fromEntries(
        Object.entries(object).map(([key, nested]) => [key, visit(nested, inherited)]),
      );
      if (
        (copy[CUSTOM_RUN_KEY] !== undefined || copy.interactiveRun !== undefined) &&
        Object.keys(inherited).length > 0
      ) {
        copy[RUN_CONFIG_KEY] = { ...inherited, ...(copy[RUN_CONFIG_KEY] as RunConfig | undefined) };
      }
      return copy;
    };
    return visit(workflow) as Workflow;
  }

  /**
   * The workflow as it runs on `runner`.
   *
   * A runner declared under `runners` lays its `runConfig` over the one of
   * every step that has a `customRun`, wherever the step sits: jobs, hooks,
   * triage and trigger steps alike. Any other runner, including a command
   * map's key, leaves the workflow as parsed.
   */
  selectRunner(workflow: Workflow, runner: string | undefined): Workflow {
    const overlay = runner === undefined ? undefined : workflow.runners?.[runner]?.runConfig;
    if (overlay === undefined) return workflow;
    const visit = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(visit);
      if (!value || typeof value !== 'object') return value;
      const copy: Record<string, unknown> = Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, visit(nested)]),
      );
      if (copy[CUSTOM_RUN_KEY] !== undefined) {
        copy[RUN_CONFIG_KEY] = { ...(copy[RUN_CONFIG_KEY] as RunConfig | undefined), ...overlay };
      }
      return copy;
    };
    const { runners, ...rest } = workflow;
    return { ...(visit(rest) as Workflow), runners };
  }

  /**
   * Resolve `imports` references in a workflow.
   * Import paths are resolved relative to the importing workflow file.
   * Imported files provide base sections that the main workflow can override:
   *   - env: merged (main overrides imported)
   *   - pre.steps: imported steps prepended before main steps
   *   - pre.services: imported services prepended before main services
   *   - post.steps: imported steps prepended before main steps
   *   - post.services: imported services prepended before main services
   *   - isolation: scalar default (main wins, otherwise first imported declaration)
   *   - jobs: imported template jobs (dot-prefixed) merged in, main overrides
   *   - system-prompt: concatenated (imported + main)
   *   - commands, choices: merged per name (main overrides imported)
   *   - runConfig, sessionConfig: merged per key (main overrides imported)
   *   - tools, instructions: scalar default (main wins, otherwise first imported selection)
   * Imports are processed in order; earlier merged values act as main overrides.
   * Circular imports are detected and throw an error.
   */
  async resolveImports(workflow: Workflow, workflowPath: string, visited = new Set<string>()): Promise<void> {
    const normalizedPath = resolve(workflowPath);
    if (visited.has(normalizedPath)) {
      throw new WorkflowConfigurationError({
        message: `Circular import detected: ${normalizedPath}`,
        code: 'WORKFLOW_CIRCULAR_IMPORT',
        context: { path: normalizedPath },
      });
    }
    visited.add(normalizedPath);

    const baseDir = normalizedPath.replace(/\/[^/]+$/, '');

    for (const importPath of workflow.imports ?? []) {
      const resolvedImport = resolve(baseDir, importPath);
      this.call.signal.throwIfAborted();
      if (!(await this.call.exists(resolvedImport))) {
        throw new WorkflowReferenceError({
          message: `Imported workflow file not found: ${resolvedImport} (from ${normalizedPath})`,
          code: 'WORKFLOW_IMPORT_NOT_FOUND',
          context: { importPath: resolvedImport, fromPath: normalizedPath },
        });
      }

      this.call.signal.throwIfAborted();
      const importContent = await this.call.readText(resolvedImport);
      this.call.signal.throwIfAborted();
      const imported = parseYaml(importContent) as Workflow;
      rejectRemovedKeys(imported, resolvedImport);
      this.resolveToolsPaths(imported, resolvedImport);

      // Recursively resolve nested imports
      if (imported.imports) {
        await this.resolveImports(imported, resolvedImport, visited);
      }

      // Tools and instructions follow scalar defaults: an explicit main selection wins.
      workflow.tools ??= imported.tools;
      workflow.instructions ??= imported.instructions;
      workflow.isolation ??= imported.isolation;

      // Merge env (main overrides imported)
      if (imported.env) {
        workflow.env = { ...imported.env, ...workflow.env };
      }

      // Merge pre block
      if (imported.pre) {
        if (!workflow.pre) {
          workflow.pre = {};
        }
        if (imported.pre.services) {
          workflow.pre.services = [...imported.pre.services, ...(workflow.pre.services ?? [])];
        }
        if (imported.pre.steps) {
          workflow.pre.steps = [...imported.pre.steps, ...(workflow.pre.steps ?? [])];
        }
      }

      // Merge post block
      if (imported.post) {
        if (!workflow.post) {
          workflow.post = {};
        }
        if (imported.post.services) {
          workflow.post.services = [...imported.post.services, ...(workflow.post.services ?? [])];
        }
        if (imported.post.steps) {
          workflow.post.steps = [...imported.post.steps, ...(workflow.post.steps ?? [])];
        }
      }

      // Merge max-workflows (main overrides imported)
      if (imported['max-workflows'] && !workflow['max-workflows']) {
        workflow['max-workflows'] = imported['max-workflows'];
      }

      // Merge keybindings (main overrides imported per action)
      if (imported.keybindings) {
        workflow.keybindings = { ...imported.keybindings, ...workflow.keybindings };
      }

      // Merge commands and choices (main overrides imported per name, whole entries)
      if (imported.commands) {
        workflow.commands = { ...imported.commands, ...workflow.commands };
      }
      if (imported.choices) {
        workflow.choices = { ...imported.choices, ...workflow.choices };
      }
      if (imported.runConfig) {
        workflow.runConfig = { ...imported.runConfig, ...workflow.runConfig };
      }
      if (imported.sessionConfig) {
        workflow.sessionConfig = { ...imported.sessionConfig, ...workflow.sessionConfig };
      }

      if (imported['run-directory']) {
        workflow['run-directory'] = this.mergeRunDirectories(imported['run-directory'], workflow['run-directory']);
      }

      // Merge repair triage (main overrides imported)
      if (imported.repair && !workflow.repair) {
        workflow.repair = imported.repair;
      }

      // Merge system-prompt (concatenate)
      if (imported['system-prompt']) {
        if (workflow['system-prompt']) {
          workflow['system-prompt'] = `${imported['system-prompt']}\n\n${workflow['system-prompt']}`;
        } else {
          workflow['system-prompt'] = imported['system-prompt'];
        }
      }

      for (const [name, job] of Object.entries(imported['child-jobs'] ?? {})) {
        workflow['child-jobs'] ??= {};
        if (Object.hasOwn(workflow['child-jobs'], name)) {
          throw new WorkflowConfigurationError({
            message: `Duplicate child job "${name}" imported from ${resolvedImport}`,
            code: 'WORKFLOW_DUPLICATE_CHILD_JOB',
            context: { name, importPath: resolvedImport },
          });
        }
        workflow['child-jobs'] = { ...workflow['child-jobs'], [name]: job };
      }

      // Merge jobs (imported jobs used as base, main overrides)
      if (imported.jobs) {
        for (const [name, job] of Object.entries(imported.jobs)) {
          if (!(name in (workflow.jobs ?? {}))) {
            if (!workflow.jobs) {
              workflow.jobs = {};
            }
            workflow.jobs[name] = job;
          }
        }
      }
    }

    // Clean up imports field after resolution
    delete workflow.imports;
  }

  private mergeRunDirectories(base: RunDirectory, override?: RunDirectory): RunDirectory {
    if (!override) return base;
    const entries = new Map(base.entries.map((entry) => [entry.path, entry]));
    for (const entry of override.entries) entries.set(entry.path, entry);
    return {
      description: override.description,
      entries: [...entries.values()],
    };
  }

  /**
   * Resolve `extends` references in jobs.
   * Dot-prefixed jobs (e.g. `.ios-prebuild`) are shared templates.
   * When a job has `extends: .template-name`, it merges:
   *   - steps: template steps prepended before job steps
   *   - preJob.steps: template steps prepended before job preJob steps
   *   - postJob.steps: template steps prepended before job postJob steps
   *   - env: merged (job overrides template)
   *   - system-prompt: concatenated (template + job)
   *   - runs-on, strategy, context, tools: inherited when not set on the job
   * Template jobs are removed from the jobs map after resolution.
   */
  resolveExtends(workflow: Workflow): void {
    const { jobs } = workflow;

    // Separate templates (dot-prefixed) from real jobs
    const templates = new Map<string, Job>();
    for (const [name, job] of Object.entries(jobs)) {
      if (name.startsWith('.')) {
        templates.set(name, job);
      }
    }

    // Resolve extends for each real job
    for (const [name, job] of [...Object.entries(jobs), ...Object.entries(workflow['child-jobs'] ?? {})]) {
      if (name.startsWith('.')) continue;
      if (!job.extends) continue;

      const templateNames = Array.isArray(job.extends) ? job.extends : [job.extends];
      const jobOwnSteps = [...(job.steps ?? [])];
      const jobOwnPreSteps = [...(job.preJob?.steps ?? [])];
      const jobOwnPostSteps = [...(job.postJob?.steps ?? [])];
      const prependedSteps: import('../../schemas/workflowEngine').Step[] = [];
      const prependedPreJobSteps: import('../../schemas/workflowEngine').Step[] = [];
      const prependedPostJobSteps: import('../../schemas/workflowEngine').Step[] = [];

      for (const templateName of templateNames) {
        const template = templates.get(templateName);
        if (!template) {
          throw new WorkflowReferenceError({
            message: `Job "${name}" extends "${templateName}" but template not found`,
            code: 'WORKFLOW_TEMPLATE_NOT_FOUND',
            context: { jobName: name, templateName },
          });
        }

        prependedSteps.push(...(template.steps ?? []));
        prependedPreJobSteps.push(...(template.preJob?.steps ?? []));
        prependedPostJobSteps.push(...(template.postJob?.steps ?? []));
        this.applyTemplate(job, template);
      }

      // Reconstruct steps: all template steps in order, then job's own steps
      job.steps = [...prependedSteps, ...jobOwnSteps];
      this.assignJobHookSteps(job, 'preJob', [...prependedPreJobSteps, ...jobOwnPreSteps]);
      this.assignJobHookSteps(job, 'postJob', [...prependedPostJobSteps, ...jobOwnPostSteps]);

      delete job.extends;
    }

    // Remove template jobs from the map
    for (const name of templates.keys()) {
      delete jobs[name];
    }
  }

  /**
   * Merge a single template into a job.
   * Called once per template when a job extends multiple templates.
   */
  private applyTemplate(job: Job, template: Job): void {
    // Steps: template steps prepended before job steps
    const templateSteps = template.steps ?? [];
    job.steps = [...templateSteps, ...(job.steps ?? [])];
    this.mergeJobHookSteps(job, template, 'preJob');
    this.mergeJobHookSteps(job, template, 'postJob');

    // Env: merge (job overrides template)
    if (template.env || job.env) {
      job.env = { ...template.env, ...job.env };
    }

    // System prompt: concatenate
    if (template['system-prompt'] && job['system-prompt']) {
      job['system-prompt'] = `${template['system-prompt']}\n\n${job['system-prompt']}`;
    } else if (template['system-prompt']) {
      job['system-prompt'] = template['system-prompt'];
    }

    // Scalar fields: inherit from template if not set on job
    if (template['runs-on'] && !job['runs-on']) job['runs-on'] = template['runs-on'];
    if (template.strategy && !job.strategy) job.strategy = template.strategy;
    if (template.context && !job.context) job.context = template.context;
    job.tools ??= template.tools;
    job.instructions ??= template.instructions;
    if (template.runConfig || job.runConfig) job.runConfig = { ...template.runConfig, ...job.runConfig };
    if (!job.identity && template.identity) job.identity = { roles: [...template.identity.roles] };
    job.inputs ??= template.inputs;
    job.children ??= template.children;
    job['acceptance-criteria'] ??= template['acceptance-criteria'];
    job.completion ??= template.completion;
    job['max-failures'] ??= template['max-failures'];
  }

  private mergeJobHookSteps(job: Job, template: Job, hookKey: 'preJob' | 'postJob'): void {
    const templateSteps = template[hookKey]?.steps ?? [];
    const jobSteps = job[hookKey]?.steps ?? [];
    this.assignJobHookSteps(job, hookKey, [...templateSteps, ...jobSteps]);
  }

  private assignJobHookSteps(job: Job, hookKey: 'preJob' | 'postJob', steps: Job['steps']): void {
    if (steps.length > 0) {
      job[hookKey] = { steps };
      return;
    }

    delete job[hookKey];
  }
}
